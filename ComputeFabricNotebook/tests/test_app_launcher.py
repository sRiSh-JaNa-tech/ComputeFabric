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

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

from computefabric_app.launcher import (  # noqa: E402
    check_health,
    find_chrome_executable,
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

        # Verify UI HTML is served through CommServer proxy on publicPort
        with urllib.request.urlopen(f"http://127.0.0.1:{info['publicPort']}/", timeout=5) as resp:
            html = resp.read().decode("utf-8", errors="replace")
            self.assertEqual(resp.status, 200)
            self.assertIn("ComputeFabric", html)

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


if __name__ == "__main__":
    unittest.main(verbosity=2)
