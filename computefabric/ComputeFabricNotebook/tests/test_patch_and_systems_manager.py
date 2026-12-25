import base64
import hashlib
import io
import json
import os
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import unittest

import requests

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
NOTEBOOK_DIR = os.path.join(REPO_ROOT, "ComputeFabricNotebook")
AGENT_SRC_DIR = os.path.join(REPO_ROOT, "ComputeAgent", "src")
COMM_SERVER_DIR = os.path.join(REPO_ROOT, "comm_server")

for p in (AGENT_SRC_DIR, NOTEBOOK_DIR):
    if p not in sys.path:
        sys.path.insert(0, p)

import ops_handlers
from cf_runtime import ComputeFabricRuntime


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class OpsHandlersUnitTests(unittest.TestCase):
    def test_build_hash_normalizes_crlf_and_lf(self):
        with tempfile.TemporaryDirectory() as d1, tempfile.TemporaryDirectory() as d2:
            with open(os.path.join(d1, "agent.py"), "wb") as f:
                f.write(b"print('hello')\r\nx = 1\r\n")
            with open(os.path.join(d2, "agent.py"), "wb") as f:
                f.write(b"print('hello')\nx = 1\n")
            h1 = ops_handlers.compute_agent_build_hash(d1)
            h2 = ops_handlers.compute_agent_build_hash(d2)
            self.assertEqual(len(h1), 16)
            self.assertEqual(h1, h2)

    def test_patch_scan_returns_runtime_and_packages(self):
        scan = ops_handlers.handle_patch_scan(started_at=time.time() - 5)
        self.assertTrue(scan["ok"])
        self.assertEqual(scan["pythonMinor"], f"{sys.version_info.major}.{sys.version_info.minor}")
        self.assertEqual(len(scan["agentBuildHash"]), 16)
        self.assertIsInstance(scan["packages"], dict)
        self.assertGreater(len(scan["packages"]), 0)
        self.assertIsInstance(scan["freeDiskGB"], float)

    def test_ssm_run_python_and_shell(self):
        py_res = ops_handlers.handle_ssm_run({"mode": "python", "command": "print(6 * 7)"})
        self.assertTrue(py_res["ok"])
        self.assertEqual(py_res["exitCode"], 0)
        self.assertIn("42", py_res["stdout"])

        sh_res = ops_handlers.handle_ssm_run({"mode": "shell", "command": "echo cf-ssm-ok"})
        self.assertTrue(sh_res["ok"])
        self.assertIn("cf-ssm-ok", sh_res["stdout"])

    def test_ssm_action_doctor_and_prune(self):
        doc = ops_handlers.handle_ssm_action({"action": "doctor"}, started_at=time.time() - 3)
        self.assertTrue(doc["ok"])
        self.assertIn("runtime", doc)
        self.assertIn("freeDiskGB", doc)
        self.assertIn("memoryUsedPercent", doc)
        self.assertIsInstance(doc["uptimeSeconds"], int)
        self.assertGreaterEqual(doc["uptimeSeconds"], 2)

        pruned = ops_handlers.handle_ssm_action({"action": "prune_storage"})
        self.assertTrue(pruned["ok"])
        self.assertIn("freedMB", pruned)

    def test_agent_update_rejects_bad_sha256_and_extracts_valid_bundle(self):
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tf:
            data = b"# updated test module\nVALUE = 99\n"
            info = tarfile.TarInfo(name="updated_mod.py")
            info.size = len(data)
            tf.addfile(info, io.BytesIO(data))
        raw = buf.getvalue()
        good_sha = hashlib.sha256(raw).hexdigest()
        b64 = base64.b64encode(raw).decode("ascii")

        bad = ops_handlers.handle_patch_apply(
            {"mode": "agent_update", "bundleBase64": b64, "expectedSha256": "0" * 64}
        )
        self.assertFalse(bad["ok"])
        self.assertIn("SHA-256 mismatch", bad["error"])

        with tempfile.TemporaryDirectory() as tmp_src:
            orig_src_dir = ops_handlers._src_dir
            try:
                ops_handlers._src_dir = lambda: tmp_src
                dry = ops_handlers.handle_patch_apply(
                    {"mode": "agent_update", "bundleBase64": b64, "expectedSha256": good_sha, "dryRun": True}
                )
                self.assertTrue(dry["ok"])
                self.assertTrue(dry["dryRun"])
                self.assertFalse(os.path.exists(os.path.join(tmp_src, "updated_mod.py")))

                res = ops_handlers.handle_patch_apply(
                    {"mode": "agent_update", "bundleBase64": b64, "expectedSha256": good_sha}
                )
            finally:
                ops_handlers._src_dir = orig_src_dir

            self.assertTrue(res["ok"])
            self.assertIn("updated_mod.py", res["updatedFiles"])
            with open(os.path.join(tmp_src, "updated_mod.py"), "rb") as fh:
                self.assertIn(b"VALUE = 99", fh.read())

    def test_supervisor_exit_43_hot_respawn(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            marker = os.path.join(tmpdir, "runs.txt")
            ids_file = os.path.join(tmpdir, "ids.txt")
            child = os.path.join(tmpdir, "fake_agent.py")
            with open(child, "w", encoding="utf-8") as fh:
                fh.write(
                    "import os, sys\n"
                    f"marker = {marker!r}\n"
                    f"ids_file = {ids_file!r}\n"
                    "count = 0\n"
                    "if os.path.exists(marker):\n"
                    "    count = int(open(marker).read().strip() or '0')\n"
                    "count += 1\n"
                    "open(marker, 'w').write(str(count))\n"
                    "open(ids_file, 'a').write(os.getenv('CF_NODE_ID', '') + '\\n')\n"
                    "sys.exit(43 if count == 1 else 42)\n"
                )
            runner = (
                "import sys; sys.path.insert(0, " + repr(AGENT_SRC_DIR) + "); "
                "import supervisor; "
                "supervisor._build_worker_cmd = lambda: [sys.executable, " + repr(child) + "]; "
                "sys.exit(supervisor.run_supervisor())"
            )
            t0 = time.perf_counter()
            proc = subprocess.run([sys.executable, "-c", runner], capture_output=True, text=True, timeout=10)
            elapsed = time.perf_counter() - t0
            self.assertEqual(proc.returncode, 42)
            with open(marker, "r", encoding="utf-8") as fh:
                self.assertEqual(int(fh.read().strip()), 2)
            with open(ids_file, "r", encoding="utf-8") as fh:
                seen_ids = [line.strip() for line in fh if line.strip()]
            self.assertEqual(len(seen_ids), 2)
            self.assertEqual(seen_ids[0], seen_ids[1])
            self.assertLess(elapsed, 4.0)


class _MockWorkerClient:
    """Minimal WebSocket worker for live integration tests against real comm_server."""

    def __init__(self, ws_url: str, token: str, node_id: str, node_name: str, scan_override=None, fail_patch=False):
        self.ws_url = ws_url
        self.token = token
        self.node_id = node_id
        self.node_name = node_name
        self.scan_override = scan_override or {}
        self.fail_patch = fail_patch
        self.executed_tasks = []
        self.received_rollbacks = []
        self.rpc_responses = {}
        self._stop = threading.Event()
        self._ready = threading.Event()
        self._ws = None
        self._thread = threading.Thread(target=self._run, daemon=True)

    def start(self):
        self._thread.start()
        if not self._ready.wait(timeout=8):
            raise RuntimeError(f"Mock worker {self.node_id} did not connect")

    def stop(self):
        self._stop.set()
        if self._ws:
            try:
                self._ws.close()
            except Exception:
                pass
        self._thread.join(timeout=3)

    def rpc_get_param(self, name: str, timeout=5.0):
        req_id = f"rpc-{int(time.time() * 1000)}-{name}"
        ev = threading.Event()
        self.rpc_responses[req_id] = {"event": ev, "data": None}
        self._ws.send(json.dumps({"type": "cf_rpc", "requestId": req_id, "action": "get_param", "payload": {"name": name}}))
        ev.wait(timeout=timeout)
        return self.rpc_responses.pop(req_id, {}).get("data")

    def _run(self):
        import websocket

        def on_open(ws):
            self._ws = ws
            ws.send(
                json.dumps(
                    {
                        "type": "register",
                        "role": "worker",
                        "origin": "lan",
                        "nodeId": self.node_id,
                        "nodeName": self.node_name,
                        "token": self.token,
                        "maxConcurrent": 2,
                        "specs": {
                            "CPU": {"cores": 4, "physicalCores": 4, "loadPercent": 10},
                            "RAM": {"total": 8 * (1024 ** 3), "free": 6 * (1024 ** 3)},
                            "GPU": [],
                            "Runtime": ops_handlers.get_runtime_summary(),
                        },
                    }
                )
            )
            self._ready.set()

        def on_message(ws, message):
            data = json.loads(message)
            mtype = data.get("type")
            if mtype == "specs":
                ws.send(
                    json.dumps(
                        {
                            "type": "specs_result",
                            "nodeId": self.node_id,
                            "taskId": data.get("taskId"),
                            "specs": {
                                "CPU": {"cores": 4, "physicalCores": 4, "loadPercent": 10},
                                "RAM": {"total": 8 * (1024 ** 3), "free": 6 * (1024 ** 3)},
                                "GPU": [],
                                "Runtime": ops_handlers.get_runtime_summary(),
                            },
                        }
                    )
                )
            elif mtype == "cf_rpc_result":
                slot = self.rpc_responses.get(data.get("requestId"))
                if slot:
                    slot["data"] = data.get("body")
                    slot["event"].set()
            elif mtype == "execute":
                self.executed_tasks.append(data.get("taskId"))
                ws.send(
                    json.dumps(
                        {
                            "type": "execute_result",
                            "nodeId": self.node_id,
                            "taskId": data.get("taskId"),
                            "output": f"ran-on-{self.node_id}\n",
                            "error": None,
                        }
                    )
                )
            elif mtype == "patch_scan":
                scan = {
                    "ok": True,
                    "pythonVersion": f"{sys.version_info.major}.{sys.version_info.minor}.0",
                    "pythonMinor": f"{sys.version_info.major}.{sys.version_info.minor}",
                    "agentVersion": ops_handlers.AGENT_VERSION,
                    "agentBuildHash": ops_handlers.compute_agent_build_hash(AGENT_SRC_DIR),
                    "runtimeType": "baremetal",
                    "freeDiskGB": 20.0,
                    "packages": {"cloudpickle": "3.0.0", "psutil": "6.0.0", "requests": "2.32.0"},
                }
                scan.update(self.scan_override)
                ws.send(json.dumps({"type": "ops_result", "requestId": data["requestId"], "nodeId": self.node_id, "result": scan}))
            elif mtype == "patch_apply":
                payload = data.get("payload") or {}
                mode = payload.get("mode")
                if mode == "rollback":
                    self.received_rollbacks.append(payload.get("packages"))
                    res = {"ok": True, "mode": "rollback", "stdout": "rolled back"}
                elif self.fail_patch:
                    res = {"ok": False, "mode": mode, "error": "Simulated canary failure"}
                else:
                    res = {
                        "ok": True,
                        "mode": mode,
                        "stdout": "synced ok",
                        "rollbackPackages": ["cloudpickle==3.0.0"],
                    }
                ws.send(json.dumps({"type": "ops_result", "requestId": data["requestId"], "nodeId": self.node_id, "result": res}))
            elif mtype == "ssm_run":
                res = ops_handlers.handle_ssm_run(data.get("payload") or {})
                ws.send(json.dumps({"type": "ops_result", "requestId": data["requestId"], "nodeId": self.node_id, "result": res}))
            elif mtype == "ssm_action":
                res = ops_handlers.handle_ssm_action(data.get("payload") or {})
                ws.send(json.dumps({"type": "ops_result", "requestId": data["requestId"], "nodeId": self.node_id, "result": res}))

        ws_app = websocket.WebSocketApp(self.ws_url, on_open=on_open, on_message=on_message)
        ws_app.run_forever()


class PatchAndSystemsIntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmpdir = tempfile.mkdtemp(prefix="cf-ops-test-")
        cls.port = _free_port()
        cls.token = "cf-ops-test-secret"
        cls.base_url = f"http://127.0.0.1:{cls.port}"
        cls.ws_url = f"ws://127.0.0.1:{cls.port}"
        cls.headers = {"X-CF-Token": cls.token}

        env = os.environ.copy()
        env["PORT"] = str(cls.port)
        env["PUBLIC_PORT"] = ""
        env["NOTEBOOK_UPSTREAM_URL"] = ""
        env["ENABLE_LAN_DISCOVERY"] = "false"
        env["CF_CLUSTER_TOKEN"] = cls.token
        env["SQLITE_DB_PATH"] = os.path.join(cls.tmpdir, "ops.db")
        env["CF_AGENT_SRC_DIR"] = AGENT_SRC_DIR

        dist_entry = os.path.join(COMM_SERVER_DIR, "dist", "index.js")
        if not os.path.isfile(dist_entry):
            raise RuntimeError("comm_server/dist/index.js not built; run npm run build first")

        cls.proc = subprocess.Popen(
            ["node", dist_entry],
            cwd=COMM_SERVER_DIR,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )

        deadline = time.time() + 12
        while time.time() < deadline:
            try:
                r = requests.get(f"{cls.base_url}/health", timeout=1)
                if r.status_code == 200:
                    break
            except Exception:
                pass
            time.sleep(0.2)
        else:
            cls.proc.terminate()
            raise RuntimeError("comm_server failed to start in integration test")

        cls.worker_a = _MockWorkerClient(
            cls.ws_url,
            cls.token,
            "node-alpha",
            "worker-alpha",
            scan_override={"agentBuildHash": "0000000000000000"},
            fail_patch=True,
        )
        cls.worker_b = _MockWorkerClient(
            cls.ws_url,
            cls.token,
            "node-beta",
            "worker-beta",
            scan_override={"packages": {"cloudpickle": "3.0.0", "psutil": "6.0.0", "requests": "2.32.0"}},
            fail_patch=False,
        )
        cls.worker_a.start()
        cls.worker_b.start()
        time.sleep(0.3)

    @classmethod
    def tearDownClass(cls):
        cls.worker_a.stop()
        cls.worker_b.stop()
        cls.proc.terminate()
        try:
            cls.proc.wait(timeout=5)
        except Exception:
            cls.proc.kill()
        shutil.rmtree(cls.tmpdir, ignore_errors=True)

    def test_01_agent_bundle_parity_and_auth(self):
        unauth = requests.get(f"{self.base_url}/_cf/agent-bundle/meta", timeout=5)
        self.assertEqual(unauth.status_code, 401)

        meta = requests.get(f"{self.base_url}/_cf/agent-bundle/meta", headers=self.headers, timeout=5)
        self.assertEqual(meta.status_code, 200)
        mjson = meta.json()
        py_hash = ops_handlers.compute_agent_build_hash(AGENT_SRC_DIR)
        self.assertEqual(mjson["buildHash"], py_hash)

        tar_resp = requests.get(f"{self.base_url}/_cf/agent-bundle.tar.gz", headers=self.headers, timeout=10)
        self.assertEqual(tar_resp.status_code, 200)
        self.assertEqual(tar_resp.headers.get("X-CF-Build-Hash"), py_hash)
        actual_sha = hashlib.sha256(tar_resp.content).hexdigest()
        self.assertEqual(actual_sha, mjson["sha256"])

        # Reproducibility check: bundle SHA-256 must stay identical across seconds during rolling deploys
        time.sleep(1.1)
        tar_resp2 = requests.get(f"{self.base_url}/_cf/agent-bundle.tar.gz", headers=self.headers, timeout=10)
        self.assertEqual(hashlib.sha256(tar_resp2.content).hexdigest(), actual_sha)

        with tarfile.open(fileobj=io.BytesIO(tar_resp.content), mode="r:gz") as tf:
            names = tf.getnames()
            self.assertIn("agent.py", names)
            self.assertIn("ops_handlers.py", names)

    def test_02_parameter_store_and_cf_get_param(self):
        r = requests.post(
            f"{self.base_url}/ssm/params",
            headers=self.headers,
            json={"name": "API_SECRET", "value": "super-secret-value-42", "isSecret": True},
            timeout=5,
        )
        self.assertEqual(r.status_code, 200)
        params = r.json()["params"]
        sec = next(p for p in params if p["name"] == "API_SECRET")
        self.assertTrue(sec["isSecret"])
        self.assertNotEqual(sec["value"], "super-secret-value-42")

        # Head cf.get_param() decrypts transparently
        cf = ComputeFabricRuntime(self.base_url, self.token)
        self.assertEqual(cf.get_param("API_SECRET"), "super-secret-value-42")
        self.assertEqual(cf.get_param("MISSING_KEY", "fallback"), "fallback")

        # Worker cf_rpc get_param decrypts transparently
        rpc_res = self.worker_b.rpc_get_param("API_SECRET")
        self.assertTrue(rpc_res["found"])
        self.assertEqual(rpc_res["value"], "super-secret-value-42")

        del_res = requests.delete(f"{self.base_url}/ssm/params/API_SECRET", headers=self.headers, timeout=5)
        self.assertEqual(del_res.status_code, 200)

    def test_03_tags_targeted_run_command_and_audit(self):
        tag_res = requests.post(
            f"{self.base_url}/ssm/nodes/node-beta/tags",
            headers=self.headers,
            json={"tags": ["gpu-lab", "tier1"]},
            timeout=5,
        )
        self.assertEqual(tag_res.status_code, 200)
        self.assertIn("gpu-lab", tag_res.json()["tags"])

        cmd_res = requests.post(
            f"{self.base_url}/ssm/command",
            headers=self.headers,
            json={"target": "@tag:gpu-lab", "mode": "python", "command": "print('tagged-hello')"},
            timeout=15,
        )
        self.assertEqual(cmd_res.status_code, 200)
        cmd = cmd_res.json()["command"]
        self.assertEqual(cmd["status"], "succeeded")
        self.assertEqual(len(cmd["results"]), 1)
        self.assertEqual(cmd["results"][0]["nodeId"], "node-beta")
        self.assertIn("tagged-hello", cmd["results"][0]["stdout"])

        hist = requests.get(f"{self.base_url}/ssm/commands", headers=self.headers, timeout=5).json()
        self.assertTrue(any(c["id"] == cmd["id"] for c in hist["commands"]))

    def test_04_drain_excludes_node_from_scheduler(self):
        d_res = requests.post(
            f"{self.base_url}/ssm/nodes/node-alpha/drain",
            headers=self.headers,
            json={"draining": True},
            timeout=5,
        )
        self.assertEqual(d_res.status_code, 200)
        self.assertTrue(d_res.json()["draining"])

        self.worker_a.executed_tasks.clear()
        self.worker_b.executed_tasks.clear()
        for idx in range(3):
            ex = requests.post(
                f"{self.base_url}/execute",
                headers=self.headers,
                json={"type": "execute", "nodeId": "auto", "taskId": f"drain-check-{idx}", "payload": {"code": "1+1"}},
                timeout=10,
            )
            self.assertEqual(ex.status_code, 200)
            self.assertIn("ran-on-node-beta", ex.json().get("output", ""))

        self.assertEqual(len(self.worker_a.executed_tasks), 0)
        self.assertEqual(len(self.worker_b.executed_tasks), 3)

        # Resume node-alpha
        r_res = requests.post(
            f"{self.base_url}/ssm/nodes/node-alpha/drain",
            headers=self.headers,
            json={"draining": False},
            timeout=5,
        )
        self.assertFalse(r_res.json()["draining"])

    def test_05_patch_compliance_canary_halt_and_rollback(self):
        # Compliance scan should mark node-alpha as OUTDATED_AGENT and node-beta as COMPLIANT
        b_res = requests.post(
            f"{self.base_url}/patch/baselines",
            headers=self.headers,
            json={"id": "default", "name": "Test Baseline", "packages": ["cloudpickle>=2.0", "psutil>=5.0"], "minFreeDiskGB": 1.0},
            timeout=5,
        )
        self.assertEqual(b_res.status_code, 200)

        py_minor = f"{sys.version_info.major}.{sys.version_info.minor}"
        comp = requests.get(
            f"{self.base_url}/patch/compliance",
            params={"headPythonMinor": py_minor},
            headers=self.headers,
            timeout=15,
        ).json()
        by_id = {n["nodeId"]: n["compliance"]["status"] for n in comp["nodes"]}
        self.assertEqual(by_id["node-alpha"], "OUTDATED_AGENT")
        self.assertEqual(by_id["node-beta"], "COMPLIANT")

        # Canary rollout starting with failing node-alpha must halt before node-beta
        halt = requests.post(
            f"{self.base_url}/patch/apply",
            headers=self.headers,
            json={"mode": "pip_sync", "nodeIds": ["node-alpha", "node-beta"], "canary": True},
            timeout=15,
        ).json()
        self.assertEqual(halt["run"]["status"], "halted_canary")
        self.assertTrue(halt["run"]["haltedOnCanary"])
        self.assertTrue(halt["run"]["results"][1]["skipped"])

        # Successful patch on node-beta records rollback snapshot & supports rollback
        ok_run = requests.post(
            f"{self.base_url}/patch/apply",
            headers=self.headers,
            json={"mode": "pip_sync", "nodeIds": ["node-beta"], "canary": False},
            timeout=15,
        ).json()
        self.assertEqual(ok_run["run"]["status"], "succeeded")
        run_id = ok_run["run"]["id"]
        self.assertIn("node-beta", ok_run["run"]["rollback"])

        rb = requests.post(f"{self.base_url}/patch/rollback/{run_id}", headers=self.headers, timeout=15).json()
        self.assertEqual(rb["runStatus"], "succeeded")
        self.assertEqual(self.worker_b.received_rollbacks[-1], ["cloudpickle==3.0.0"])

    def test_06_flask_proxy_supports_both_positional_and_keyword_comm_calls(self):
        import main as nb_main

        orig_url = nb_main.COMM_SERVER_URL
        orig_token = nb_main.CLUSTER_TOKEN
        try:
            nb_main.COMM_SERVER_URL = self.base_url
            nb_main.CLUSTER_TOKEN = self.token
            client = nb_main.app.test_client()
            client.environ_base["HTTP_X_CF_NOTEBOOK_TOKEN"] = nb_main.NOTEBOOK_SESSION_TOKEN

            # Positional payload route (remove nonexistent node -> 404 JSON, never 500 TypeError)
            rm = client.post("/api/nodes/nonexistent-node/remove", json={"block": False})
            self.assertEqual(rm.status_code, 404)

            # Keyword params/json_body routes (patch & ssm)
            comp = client.get("/api/patch/compliance")
            self.assertEqual(comp.status_code, 200)
            self.assertEqual(comp.get_json()["status"], "success")

            params_r = client.get("/api/ssm/params")
            self.assertEqual(params_r.status_code, 200)
            self.assertEqual(params_r.get_json()["status"], "success")

            # Slash-delimited secret parameter via query-param routes
            p_set = client.post("/api/ssm/params", json={"name": "/prod/db/key", "value": "slash-secret", "isSecret": True})
            self.assertEqual(p_set.status_code, 200)
            p_val = client.get("/api/ssm/params/value?name=%2Fprod%2Fdb%2Fkey")
            self.assertEqual(p_val.status_code, 200)
            self.assertEqual(p_val.get_json()["value"], "slash-secret")
            p_del = client.delete("/api/ssm/params?name=%2Fprod%2Fdb%2Fkey")
            self.assertEqual(p_del.status_code, 200)

            # Compound version specifiers + PEP-503 normalization
            b_comp = client.post(
                "/api/patch/baselines",
                json={"id": "default", "name": "Compound Baseline", "packages": ["cloudpickle>=2.0,<4.0", "psutil~=6.0"]},
            )
            self.assertEqual(b_comp.status_code, 200)
            c_ok = client.get("/api/patch/compliance").get_json()
            beta = next(n for n in c_ok["nodes"] if n["nodeId"] == "node-beta")
            self.assertEqual(beta["compliance"]["status"], "COMPLIANT")

            b_fail = client.post(
                "/api/patch/baselines",
                json={"id": "default", "name": "Compound Baseline", "packages": ["cloudpickle~=2.0"]},
            )
            self.assertEqual(b_fail.status_code, 200)
            c_drift = client.get("/api/patch/compliance").get_json()
            beta2 = next(n for n in c_drift["nodes"] if n["nodeId"] == "node-beta")
            self.assertEqual(beta2["compliance"]["status"], "DRIFTED")
        finally:
            nb_main.COMM_SERVER_URL = orig_url
            nb_main.CLUSTER_TOKEN = orig_token

    def test_07_security_pip_arg_injection_and_agent_update_guards(self):
        # Pip spec validation rejects CLI flags and URL/VCS installs
        for evil in (
            "--index-url=http://evil.example/simple",
            "-r",
            "/etc/passwd",
            "git+https://evil.example/pkg.git",
            "pkg @ https://evil.example/a.whl",
        ):
            r = requests.post(
                f"{self.base_url}/patch/apply",
                headers=self.headers,
                json={"mode": "pip_sync", "nodeIds": ["node-beta"], "packages": [evil]},
                timeout=5,
            )
            self.assertEqual(r.status_code, 400, f"Head should reject unsafe spec {evil!r}")
            worker_res = ops_handlers.handle_patch_apply({"mode": "pip_sync", "packages": [evil]})
            self.assertFalse(worker_res["ok"], f"Worker should reject unsafe spec {evil!r}")

        # Agent update requires 64-char SHA-256 and blocks cross-origin bundleUrl
        missing_sha = ops_handlers.handle_patch_apply(
            {"mode": "agent_update", "bundleUrl": f"{self.base_url}/_cf/agent-bundle.tar.gz"}
        )
        self.assertFalse(missing_sha["ok"])
        self.assertIn("expectedSha256", missing_sha["error"])

        bad_origin = ops_handlers.handle_patch_apply(
            {
                "mode": "agent_update",
                "bundleUrl": "https://attacker.example/evil.tar.gz",
                "allowedBaseUrl": self.base_url,
                "expectedSha256": "a" * 64,
            }
        )
        self.assertFalse(bad_origin["ok"])
        self.assertIn("origin mismatch", bad_origin["error"])


if __name__ == "__main__":
    unittest.main()
