"""
Comprehensive backend & API test suite for all Jupyter features in ComputeFabricNotebook.
Runs cleanly via `python -m unittest discover -s tests -v` or `pytest`.
"""

import io
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import unittest

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NOTEBOOK_DIR = os.path.join(REPO_ROOT, "ComputeFabricNotebook")
if NOTEBOOK_DIR not in sys.path:
    sys.path.insert(0, NOTEBOOK_DIR)

# Isolate test workspace before importing main
_TEST_WS = tempfile.mkdtemp(prefix="cf_nb_test_ws_")
os.environ["CF_WORKSPACE_DIR"] = _TEST_WS

import main as nb_app  # noqa: E402
from workspace_manager import TerminalSession, WorkspaceManager  # noqa: E402


class TestJupyterBackendFeatures(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        nb_app.app.config["TESTING"] = True
        nb_app.workspace_manager = WorkspaceManager(_TEST_WS)
        nb_app.terminal_session = TerminalSession(nb_app.workspace_manager.root)
        cls.client = nb_app.app.test_client()
        cls.client.environ_base["HTTP_X_CF_NOTEBOOK_TOKEN"] = nb_app.NOTEBOOK_SESSION_TOKEN

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(_TEST_WS, ignore_errors=True)

    def setUp(self):
        self.client.post("/api/kernel/restart", json={"sessionId": "default"})

    # ── 0. Authentication, CSRF, Origin, Host & Deserialization Security ──

    def test_00_security_auth_csrf_cors_host_and_headers(self):
        anon = nb_app.app.test_client()
        self.assertEqual(anon.post("/api/execute", json={"code": "1+1"}).status_code, 401)
        self.assertEqual(anon.post("/api/terminal/exec", json={"command": "echo hi"}).status_code, 401)
        self.assertEqual(anon.get("/api/fs/browse").status_code, 401)

        # Unauthenticated root returns login HTML with security headers and zero CORS wildcard
        root_res = anon.get("/")
        self.assertEqual(root_res.status_code, 200)
        self.assertIn(b"Sign in to Notebook", root_res.data)
        self.assertNotIn("Access-Control-Allow-Origin", root_res.headers)
        self.assertEqual(root_res.headers.get("X-Frame-Options"), "DENY")
        self.assertEqual(root_res.headers.get("X-Content-Type-Options"), "nosniff")
        self.assertIn("default-src 'self'", root_res.headers.get("Content-Security-Policy", ""))

        # DNS rebinding Host header & cross-origin Origin rejected
        bad_host = anon.get("/health", headers={"Host": "evil.example:18780"})
        self.assertEqual(bad_host.status_code, 403)
        bad_origin = anon.post(
            "/api/execute",
            json={"code": "1+1"},
            headers={"Origin": "https://evil.example", "X-CF-Notebook-Token": nb_app.NOTEBOOK_SESSION_TOKEN},
        )
        self.assertEqual(bad_origin.status_code, 403)

        # Query-token login sets HttpOnly cookie and strips token via redirect
        login_res = anon.get(f"/?token={nb_app.NOTEBOOK_SESSION_TOKEN}")
        self.assertEqual(login_res.status_code, 302)
        set_cookie = login_res.headers.get("Set-Cookie", "")
        self.assertIn("HttpOnly", set_cookie)
        self.assertIn("SameSite=Strict", set_cookie)

        # Cookie auth without X-CF-CSRF rejected on POST; accepted with valid CSRF header
        no_csrf = anon.post("/api/execute", json={"code": "2+2"})
        self.assertEqual(no_csrf.status_code, 403)
        with_csrf = anon.post(
            "/api/execute",
            json={"code": "2+2"},
            headers={"X-CF-CSRF": nb_app.CF_CSRF_TOKEN},
        )
        self.assertEqual(with_csrf.status_code, 200)

        # Unsafe pickle deserialization blocked by default
        import base64
        import cloudpickle

        raw_pickle = base64.b64encode(cloudpickle.dumps({"a": 1})).decode("ascii")
        blocked = nb_app._deserialize({"__cf_type__": "cloudpickle", "__cf_data__": raw_pickle})
        self.assertEqual(blocked, raw_pickle)
        # JSON-safe tuple & set roundtrip cleanly without pickle
        self.assertEqual(nb_app._deserialize(nb_app._serialize((1, "x"))), (1, "x"))
        self.assertEqual(nb_app._deserialize(nb_app._serialize({1, 2})), {1, 2})

    # ── 1. Core Execution & Local Interrupt ────────────────────────────────

    def test_01_local_execution_and_ansi_cr_preserved(self):
        code = 'print("\\x1b[32mGREEN\\x1b[0m")\nprint("step 1\\rstep 2")\n2 + 3'
        res = self.client.post("/api/execute", json={"code": code, "sessionId": "default"})
        self.assertEqual(res.status_code, 200)
        data = res.get_json()
        self.assertIsNone(data["error"])
        self.assertIn("\x1b[32mGREEN\x1b[0m", data["output"])
        self.assertIn("step 1\rstep 2", data["output"])
        self.assertGreaterEqual(data["executionCount"], 1)

    def test_02_local_kernel_interrupt(self):
        result_holder = {}

        def _run_slow():
            r = self.client.post(
                "/api/execute",
                json={"code": "import time\nfor _ in range(100): time.sleep(0.1)", "sessionId": "default"},
            )
            result_holder["status"] = r.status_code
            result_holder["json"] = r.get_json()

        t = threading.Thread(target=_run_slow)
        t.start()
        time.sleep(0.4)

        t0 = time.perf_counter()
        ires = self.client.post("/api/interrupt/current", json={"sessionId": "default"})
        self.assertEqual(ires.status_code, 200)
        self.assertTrue(ires.get_json().get("interrupted"))

        t.join(timeout=4.0)
        self.assertFalse(t.is_alive(), "Slow local cell should have exited after interrupt")
        self.assertLess(time.perf_counter() - t0, 3.5)
        self.assertIn("KeyboardInterrupt", result_holder["json"]["error"] or "")

    # ── 2. Tab Autocomplete & Shift+Tab Inspection ─────────────────────────

    def test_03_autocomplete_and_inspection(self):
        setup_code = (
            "import math\n"
            "def compute_metric(alpha: float, beta: float = 1.0):\n"
            "    '''Compute weighted metric for tests.'''\n"
            "    return alpha * beta\n"
            "my_custom_var = 42\n"
        )
        r = self.client.post("/api/execute", json={"code": setup_code, "sessionId": "default"})
        self.assertIsNone(r.get_json()["error"])

        # Complete attribute on module
        comp1 = self.client.post("/api/complete", json={"code": "math.sq", "cursorPos": 7, "sessionId": "default"}).get_json()
        self.assertTrue(any("sqrt" in m for m in comp1["matches"]), f"Expected sqrt in {comp1['matches']}")

        # Complete user variable
        comp2 = self.client.post("/api/complete", json={"code": "my_cust", "cursorPos": 7, "sessionId": "default"}).get_json()
        self.assertIn("my_custom_var", comp2["matches"])

        # Inspect user function docstring & signature
        insp = self.client.post("/api/inspect", json={"code": "compute_metric(", "cursorPos": 15, "sessionId": "default"}).get_json()
        self.assertTrue(insp["found"])
        self.assertEqual(insp["name"], "compute_metric")
        self.assertIn("Compute weighted metric", insp["docstring"])
        self.assertIn("alpha", insp["signature"])

    # ── 3. Rich MIME Outputs (DataFrame HTML, LaTeX, Markdown, SVG, JSON, Plot)

    def test_04_rich_mime_outputs_and_matplotlib(self):
        # Pandas DataFrame -> text/html
        r_df = self.client.post(
            "/api/execute",
            json={"code": "import pandas as pd\npd.DataFrame({'a': [1, 2], 'b': ['x', 'y']})", "sessionId": "default"},
        ).get_json()
        self.assertIsNone(r_df["error"])
        rich = r_df.get("richOutputs") or []
        self.assertTrue(any("text/html" in (o.get("data") or {}) for o in rich), f"Expected HTML table in {rich}")
        html_str = next(o["data"]["text/html"] for o in rich if "text/html" in (o.get("data") or {}))
        self.assertIn("<table", html_str)

        # IPython.display objects: HTML, Latex, Markdown, SVG, JSON
        display_code = (
            "from IPython.display import display, HTML, Latex, Markdown, SVG, JSON\n"
            "display(HTML('<b>hello-rich</b>'))\n"
            "display(Latex(r'$$E = mc^2$$'))\n"
            "display(Markdown('**bold-md**'))\n"
            "display(SVG('<svg width=\"10\" height=\"10\"><circle cx=\"5\" cy=\"5\" r=\"4\"/></svg>'))\n"
            "display(JSON({'status': 'ok', 'items': [1, 2, 3]}))\n"
        )
        r_disp = self.client.post("/api/execute", json={"code": display_code, "sessionId": "default"}).get_json()
        self.assertIsNone(r_disp["error"])
        mimes = set()
        for o in r_disp.get("richOutputs") or []:
            mimes.update((o.get("data") or {}).keys())
        for expected in ("text/html", "text/latex", "text/markdown", "image/svg+xml", "application/json"):
            self.assertIn(expected, mimes)

        # Matplotlib plot -> images
        plot_code = "import matplotlib.pyplot as plt\nplt.plot([1, 2, 3], [2, 4, 1])\nplt.show()"
        r_plot = self.client.post("/api/execute", json={"code": plot_code, "sessionId": "default"}).get_json()
        self.assertIsNone(r_plot["error"])
        self.assertEqual(len(r_plot["images"]), 1)

    # ── 4. Multi-Session Isolation, Kernelspecs & Variable Inspector ───────

    def test_05_multi_session_kernelspecs_and_variables(self):
        specs = self.client.get("/api/kernelspecs").get_json()["kernelspecs"]
        self.assertGreaterEqual(len(specs), 2)
        self.assertTrue(any(s["name"] == "python3" for s in specs))

        # Create isolated second session
        created = self.client.post("/api/sessions", json={"name": "Second.ipynb", "kernelName": "python3-clean"})
        self.assertEqual(created.status_code, 201)
        sid2 = created.get_json()["session"]["sessionId"]

        self.client.post("/api/execute", json={"code": "shared_name = 'from_default'", "sessionId": "default"})
        self.client.post("/api/execute", json={"code": "shared_name = 'from_second'\narr = [1, 2, 3]", "sessionId": sid2})

        vars1 = {v["name"]: v for v in self.client.get("/api/variables?sessionId=default").get_json()["variables"]}
        vars2 = {v["name"]: v for v in self.client.get(f"/api/variables?sessionId={sid2}").get_json()["variables"]}
        self.assertIn("from_default", vars1["shared_name"]["preview"])
        self.assertIn("from_second", vars2["shared_name"]["preview"])
        self.assertEqual(vars2["arr"]["shape"], "len=3")

        # Variable deep preview (list -> json, missing -> 404)
        prev_arr = self.client.get(f"/api/variables/arr/preview?sessionId={sid2}")
        self.assertEqual(prev_arr.status_code, 200)
        prev_json = prev_arr.get_json()
        self.assertEqual(prev_json["kind"], "json")
        self.assertEqual(prev_json["data"], [1, 2, 3])

        self.client.post("/api/execute", json={"code": "cfg = {'lr': 0.01, 'epochs': 5}", "sessionId": sid2})
        prev_dict = self.client.get(f"/api/variables/cfg/preview?sessionId={sid2}").get_json()
        self.assertEqual(prev_dict["kind"], "json")
        self.assertEqual(prev_dict["data"]["epochs"], 5)

        prev_missing = self.client.get(f"/api/variables/does_not_exist/preview?sessionId={sid2}")
        self.assertEqual(prev_missing.status_code, 404)

        # Delete variable
        del_v = self.client.delete(f"/api/variables/arr?sessionId={sid2}").get_json()
        self.assertTrue(del_v["deleted"])
        vars2_after = [v["name"] for v in self.client.get(f"/api/variables?sessionId={sid2}").get_json()["variables"]]
        self.assertNotIn("arr", vars2_after)

        # Switch kernel & shut down session
        sw = self.client.post(f"/api/sessions/{sid2}/kernel", json={"kernelName": "python3"}).get_json()
        self.assertEqual(sw["session"]["kernelName"], "python3")

        sd = self.client.delete(f"/api/sessions/{sid2}").get_json()
        self.assertTrue(sd["deleted"])

    # ── 5. Interactive Line-Breakpoint Debugger ────────────────────────────

    def test_06_interactive_debugger_breakpoints_and_stepping(self):
        code = "a = 10\nb = 20\nc = a + b\nprint('sum =', c)\n"
        start = self.client.post(
            "/api/debug/start",
            json={"sessionId": "default", "code": code, "breakpoints": [3]},
        ).get_json()
        self.assertTrue(start["paused"])
        self.assertEqual(start["line"], 3)
        local_names = {v["name"]: v["preview"] for v in start["locals"]}
        self.assertEqual(local_names.get("a"), "10")
        self.assertEqual(local_names.get("b"), "20")

        step1 = self.client.post("/api/debug/command", json={"sessionId": "default", "command": "step_over"}).get_json()
        self.assertTrue(step1["paused"])
        self.assertEqual(step1["line"], 4)
        local_names2 = {v["name"]: v["preview"] for v in step1["locals"]}
        self.assertEqual(local_names2.get("c"), "30")

        done = self.client.post("/api/debug/command", json={"sessionId": "default", "command": "continue"}).get_json()
        self.assertTrue(done["finished"])
        self.assertIn("sum = 30", done["output"])

    # ── 6. Workspace File Browser, Upload, Persistence & Security ──────────

    def test_07_workspace_files_crud_upload_and_path_guard(self):
        # Path traversal blocked
        bad = self.client.get("/api/files?path=../../etc")
        self.assertEqual(bad.status_code, 400)

        # Create folder, notebook, file
        r_dir = self.client.post("/api/files/create", json={"path": "", "name": "demo_dir", "kind": "folder"})
        self.assertEqual(r_dir.status_code, 201)

        r_nb = self.client.post("/api/files/create", json={"path": "demo_dir", "name": "sample", "kind": "notebook"})
        self.assertEqual(r_nb.status_code, 201)
        self.assertEqual(r_nb.get_json()["path"], "demo_dir/sample.ipynb")

        # Write & read back
        w = self.client.put("/api/files/content", json={"path": "demo_dir/notes.csv", "content": "col1,col2\n1,2\n3,4\n"})
        self.assertEqual(w.status_code, 200)
        rd = self.client.get("/api/files/content?path=demo_dir/notes.csv").get_json()
        self.assertIn("col1,col2", rd["content"])

        # Upload file
        up = self.client.post(
            "/api/files/upload",
            data={"path": "demo_dir", "file": (io.BytesIO(b"hello upload"), "uploaded.txt")},
            content_type="multipart/form-data",
        )
        self.assertEqual(up.status_code, 201)

        # Rename file
        rn = self.client.post("/api/files/rename", json={"path": "demo_dir/uploaded.txt", "newName": "renamed.txt"})
        self.assertEqual(rn.status_code, 200)

        # List directory
        listing = self.client.get("/api/files?path=demo_dir").get_json()
        names = [e["name"] for e in listing["entries"]]
        self.assertIn("sample.ipynb", names)
        self.assertIn("notes.csv", names)
        self.assertIn("renamed.txt", names)

        # Delete entry
        dl = self.client.delete("/api/files?path=demo_dir/renamed.txt")
        self.assertEqual(dl.status_code, 200)

        # Copy, move into folder, and download
        cp = self.client.post("/api/files/copy", json={"src": "demo_dir/notes.csv", "dst": ""})
        self.assertEqual(cp.status_code, 201)
        self.assertEqual(cp.get_json()["path"], "demo_dir/notes_copy.csv")

        sub_dir = self.client.post("/api/files/create", json={"path": "demo_dir", "name": "archive", "kind": "folder"})
        self.assertEqual(sub_dir.status_code, 201)

        mv = self.client.post("/api/files/move", json={"src": "demo_dir/notes_copy.csv", "dst": "demo_dir/archive"})
        self.assertEqual(mv.status_code, 200)
        self.assertEqual(mv.get_json()["path"], "demo_dir/archive/notes_copy.csv")

        dl_file = self.client.get("/api/files/download?path=demo_dir/archive/notes_copy.csv")
        self.assertEqual(dl_file.status_code, 200)
        self.assertIn(b"col1,col2", dl_file.data)
        dl_file.close()

        # Quick Open recursive workspace file search
        search_res = self.client.get("/api/files/search?q=notes_copy").get_json()
        matched_paths = [f["path"] for f in search_res["files"]]
        self.assertIn("demo_dir/archive/notes_copy.csv", matched_paths)

        # Offline vendor assets served locally (no CDN required)
        for asset in (
            "/static/vendor/codemirror/codemirror.min.js",
            "/static/vendor/codemirror/codemirror.min.css",
            "/static/vendor/marked/marked.min.js",
            "/static/vendor/katex/katex.min.js",
            "/static/vendor/katex/katex.min.css",
        ):
            r_asset = self.client.get(asset)
            self.assertEqual(r_asset.status_code, 200, f"Missing offline vendor asset: {asset}")
            r_asset.close()

    # ── 7. Checkpoints & Revision History ──────────────────────────────────

    def test_08_checkpoints_create_list_restore_delete(self):
        nb_v1 = {"cells": [{"cell_type": "code", "source": ["x = 1"]}], "nbformat": 4, "nbformat_minor": 5}
        c1 = self.client.post(
            "/api/checkpoints",
            json={"notebookKey": "demo.ipynb", "notebook": nb_v1, "label": "v1 snapshot"},
        )
        self.assertEqual(c1.status_code, 201)
        cp_id = c1.get_json()["checkpoint"]["id"]

        cps = self.client.get("/api/checkpoints?notebookKey=demo.ipynb").get_json()["checkpoints"]
        self.assertEqual(len(cps), 1)
        self.assertEqual(cps[0]["label"], "v1 snapshot")

        restored = self.client.post("/api/checkpoints/restore", json={"notebookKey": "demo.ipynb", "id": cp_id}).get_json()
        self.assertEqual(restored["checkpoint"]["notebook"]["cells"][0]["source"], ["x = 1"])

        d = self.client.delete(f"/api/checkpoints/{cp_id}?notebookKey=demo.ipynb")
        self.assertEqual(d.status_code, 200)

    # ── 8. Multi-Format Export (HTML, Markdown, LaTeX, Slides, PDF) ────────

    def test_09_multi_format_export(self):
        sample_nb = {
            "cells": [
                {"cell_type": "markdown", "source": ["# Report Title\n", "Summary text."]},
                {
                    "cell_type": "code",
                    "execution_count": 1,
                    "source": ["print('exported-ok')"],
                    "outputs": [{"output_type": "stream", "text": ["exported-ok\n"]}],
                },
            ],
            "nbformat": 4,
            "nbformat_minor": 5,
        }
        for fmt, ext, marker in [
            ("html", ".html", "<h1>Report Title</h1>"),
            ("markdown", ".md", "```python"),
            ("latex", ".tex", "\\documentclass"),
            ("slides", ".slides.html", "class='slide active'"),
            ("pdf_html", ".html", "window.print()"),
        ]:
            res = self.client.post("/api/export", json={"notebook": sample_nb, "format": fmt, "title": "MyReport"})
            self.assertEqual(res.status_code, 200)
            payload = res.get_json()
            self.assertEqual(payload["ext"], ext)
            self.assertIn(marker, payload["content"])

    # ── 9. Integrated Stateful Terminal ────────────────────────────────────

    def test_10_integrated_terminal_stateful_cwd(self):
        r1 = self.client.post("/api/terminal/exec", json={"command": "echo term_ok"}).get_json()
        self.assertEqual(r1["exitCode"], 0)
        self.assertIn("term_ok", r1["stdout"])

        os.makedirs(os.path.join(_TEST_WS, "sub_term"), exist_ok=True)
        r_cd = self.client.post("/api/terminal/exec", json={"command": "cd sub_term"}).get_json()
        self.assertEqual(r_cd["exitCode"], 0)
        self.assertTrue(r_cd["cwd"].endswith("sub_term"))

        r_pwd = self.client.post("/api/terminal/exec", json={"command": "pwd"}).get_json()
        self.assertIn("sub_term", r_pwd["stdout"])

        # Move back to workspace root
        self.client.post("/api/terminal/exec", json={"command": "cd .."})

    def test_12_terminal_file_manipulation_builtins_and_completion(self):
        # Reset terminal cwd to test workspace
        r_cd_root = self.client.post("/api/terminal/cd", json={"path": ""}).get_json()
        self.assertEqual(os.path.realpath(r_cd_root["cwd"]), os.path.realpath(_TEST_WS))

        # mkdir -p, cd, touch, && chaining
        r1 = self.client.post("/api/terminal/exec", json={"command": "mkdir -p proj/sub && cd proj && touch a.txt b.txt"}).get_json()
        self.assertEqual(r1["exitCode"], 0, r1)
        self.assertTrue(r1["cwd"].endswith("proj"))

        # Tab completion inside proj
        comp = self.client.post("/api/terminal/complete", json={"line": "cat a."}).get_json()
        self.assertEqual(comp["line"], "cat a.txt")

        # ls -la lists created entries
        r_ls = self.client.post("/api/terminal/exec", json={"command": "ls -la"}).get_json()
        self.assertEqual(r_ls["exitCode"], 0)
        self.assertIn("a.txt", r_ls["stdout"])
        self.assertIn("sub/", r_ls["stdout"])

        # cp, mv, cat, head, tail
        self.client.put("/api/files/content", json={"path": "proj/a.txt", "content": "l1\nl2\nl3\n"})
        r_cp = self.client.post("/api/terminal/exec", json={"command": "cp a.txt sub/ && mv b.txt sub/b_moved.txt"}).get_json()
        self.assertEqual(r_cp["exitCode"], 0, r_cp)
        r_head = self.client.post("/api/terminal/exec", json={"command": "head -n 2 sub/a.txt"}).get_json()
        self.assertEqual(r_head["stdout"].strip(), "l1\nl2")
        r_tail = self.client.post("/api/terminal/exec", json={"command": "tail -n 1 sub/a.txt"}).get_json()
        self.assertEqual(r_tail["stdout"].strip(), "l3")

        # cd - goes back and cd - returns; then rm -rf cleans up
        self.client.post("/api/terminal/exec", json={"command": "cd sub"})
        r_prev = self.client.post("/api/terminal/exec", json={"command": "cd -"}).get_json()
        self.assertTrue(r_prev["cwd"].endswith("proj"))

        r_rm = self.client.post("/api/terminal/exec", json={"command": "cd .. && rm -rf proj"}).get_json()
        self.assertEqual(r_rm["exitCode"], 0, r_rm)
        self.assertFalse(os.path.exists(os.path.join(_TEST_WS, "proj")))

    def test_11_workspace_root_switch_and_shutdown_route(self):
        sub = os.path.join(_TEST_WS, "switched_ws")
        os.makedirs(sub, exist_ok=True)

        cur = self.client.get("/api/workspace/root").get_json()
        self.assertEqual(os.path.realpath(cur["root"]), os.path.realpath(_TEST_WS))

        br = self.client.get("/api/fs/browse").get_json()
        self.assertEqual(os.path.realpath(br["current"]), os.path.realpath(_TEST_WS))
        self.assertIn("switched_ws", [d["name"] for d in br["directories"]])
        self.assertGreaterEqual(len(br["roots"]), 1)

        sw = self.client.post("/api/workspace/root", json={"path": sub})
        self.assertEqual(sw.status_code, 200)
        self.assertEqual(os.path.realpath(sw.get_json()["root"]), os.path.realpath(sub))
        self.assertEqual(os.path.realpath(sw.get_json()["cwd"]), os.path.realpath(sub))

        # Invalid directory rejected
        bad = self.client.post("/api/workspace/root", json={"path": os.path.join(_TEST_WS, "does_not_exist_xyz")})
        self.assertEqual(bad.status_code, 404)

        # Switch back
        self.client.post("/api/workspace/root", json={"path": _TEST_WS})

        # Shutdown route responds cleanly in TESTING mode
        sd = self.client.post("/api/app/shutdown")
        self.assertEqual(sd.status_code, 200)
        self.assertEqual(sd.get_json()["status"], "shutting_down")


if __name__ == "__main__":
    unittest.main(verbosity=2)
