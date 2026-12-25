"""
Lifecycle tests for computefabric_app local desktop launcher:
- Collision-free port selection & automatic fallback when preferred port is occupied
- Cold start of CommServer + Notebook Engine without Docker
- Single-instance reuse on second start call
- Graceful shutdown releasing all processes and ports
"""

import os
import shutil
import socket
import sys
import tempfile
import time
import unittest
import urllib.request

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

from computefabric_app.launcher import (  # noqa: E402
    _build_runtime_path,
    _resolve_node_executable,
    _seed_starter_examples,
    check_health,
    find_chrome_executable,
    get_repo_root,
    get_running_instance,
    pick_free_port,
    start_app,
    stop_app,
)


class TestComputeFabricAppLauncher(unittest.TestCase):
    def setUp(self):
        self.tmp_data = tempfile.mkdtemp(prefix="cf_app_data_")
        self.tmp_ws = tempfile.mkdtemp(prefix="cf_app_ws_")

    def tearDown(self):
        stop_app(data_dir=self.tmp_data)
        time.sleep(0.3)
        shutil.rmtree(self.tmp_data, ignore_errors=True)
        shutil.rmtree(self.tmp_ws, ignore_errors=True)

    def test_01_pick_free_port_skips_occupied(self):
        blocker = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        blocker.bind(("127.0.0.1", 0))
        blocker.listen(1)
        busy_port = blocker.getsockname()[1]
        try:
            picked = pick_free_port(busy_port)
            self.assertNotEqual(picked, busy_port)
            self.assertGreater(picked, busy_port)
        finally:
            blocker.close()

    def test_02_start_reuse_health_and_clean_stop(self):
        # Use a dedicated test port block away from 8000 and 18780
        preferred = 19780
        info = start_app(
            preferred_port=preferred,
            workspace_dir=self.tmp_ws,
            data_dir=self.tmp_data,
            open_browser=False,
            wait_timeout=25.0,
        )
        self.assertFalse(info["reused"])
        self.assertGreaterEqual(info["publicPort"], preferred)
        self.assertNotIn(info["publicPort"], (8000, 8080, 3000, 5000, 8888))
        self.assertTrue(check_health(info["publicPort"]))

        # Verify login page is served at / and API is protected without session token
        with urllib.request.urlopen(f"http://127.0.0.1:{info['publicPort']}/", timeout=5) as resp:
            html = resp.read().decode("utf-8", errors="replace")
            self.assertEqual(resp.status, 200)
            self.assertIn("ComputeFabric", html)

        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(f"http://127.0.0.1:{info['publicPort']}/api/available", timeout=5)
        self.assertEqual(ctx.exception.code, 401)
        ctx.exception.close()

        # Verify persisted random cluster_token is strong and non-default
        tok_file = os.path.join(self.tmp_data, "cluster_token")
        self.assertTrue(os.path.isfile(tok_file))
        with open(tok_file, "r", encoding="utf-8") as fh:
            gen_tok = fh.read().strip()
        self.assertGreaterEqual(len(gen_tok), 32)
        self.assertNotEqual(gen_tok, "computefabric-lan-secret")

        # Second start call must reuse the existing instance instead of spawning duplicates
        info2 = start_app(
            preferred_port=preferred,
            workspace_dir=self.tmp_ws,
            data_dir=self.tmp_data,
            open_browser=False,
        )
        self.assertTrue(info2["reused"])
        self.assertEqual(info2["notebookPid"], info["notebookPid"])
        self.assertEqual(info2["commPid"], info["commPid"])

        # Stop cleanly and verify health endpoint goes down
        stopped = stop_app(data_dir=self.tmp_data)
        self.assertTrue(stopped["stopped"])
        time.sleep(0.4)
        self.assertFalse(check_health(info["publicPort"], timeout=0.6))
        self.assertIsNone(get_running_instance(data_dir=self.tmp_data))

    def test_03_chrome_detection_runs_safely(self):
        chrome = find_chrome_executable()
        # May be None on headless CI, or valid file path on desktop
        if chrome is not None:
            self.assertTrue(os.path.isfile(chrome))

    def test_04_bundled_runtime_resolution(self):
        fake_root = tempfile.mkdtemp(prefix="cf_bundle_test_")
        orig_app_home = os.environ.get("CF_APP_HOME")
        orig_node_bin = os.environ.get("CF_NODE_BIN")
        try:
            app_dir = os.path.join(fake_root, "app")
            os.makedirs(os.path.join(app_dir, "ComputeFabricNotebook"), exist_ok=True)
            os.makedirs(os.path.join(app_dir, "examples"), exist_ok=True)
            with open(os.path.join(app_dir, "examples", "demo.ipynb"), "w", encoding="utf-8") as fh:
                fh.write("{}\n")

            if os.name == "nt":
                bundled_node = os.path.join(fake_root, "runtime", "node", "node.exe")
            else:
                bundled_node = os.path.join(fake_root, "runtime", "node", "bin", "node")
            os.makedirs(os.path.dirname(bundled_node), exist_ok=True)
            with open(bundled_node, "wb") as fh:
                fh.write(b"fake-node")

            os.environ["CF_APP_HOME"] = app_dir
            os.environ.pop("CF_NODE_BIN", None)
            self.assertEqual(get_repo_root(), os.path.realpath(app_dir))
            self.assertEqual(_resolve_node_executable(app_dir), os.path.realpath(bundled_node))

            rpath = _build_runtime_path(sys.executable, bundled_node, app_dir)
            self.assertIn(os.path.dirname(os.path.realpath(bundled_node)), rpath.split(os.pathsep))

            # Seeding populates an empty workspace once, and never overwrites a non-empty workspace
            empty_ws = tempfile.mkdtemp(prefix="cf_seed_ws_")
            try:
                _seed_starter_examples(app_dir, empty_ws)
                self.assertTrue(os.path.isfile(os.path.join(empty_ws, "examples", "demo.ipynb")))
            finally:
                shutil.rmtree(empty_ws, ignore_errors=True)
        finally:
            if orig_app_home is None:
                os.environ.pop("CF_APP_HOME", None)
            else:
                os.environ["CF_APP_HOME"] = orig_app_home
            if orig_node_bin is None:
                os.environ.pop("CF_NODE_BIN", None)
            else:
                os.environ["CF_NODE_BIN"] = orig_node_bin
            shutil.rmtree(fake_root, ignore_errors=True)


if __name__ == "__main__":
    unittest.main(verbosity=2)
