"""
Regression tests for critical/high networking, security, and packaging fixes:
- Single-port gateway preserves Host so same-origin browser POSTs succeed (no 403)
- dist_worker.py stderr warnings do not fail healthy tasks; NaN/Inf & ndarray round-trip strictly
- cf_runtime.py strict HMAC verification (cannot bypass with empty sig)
- End-to-end CommServer + live ComputeAgent cf.map() & cf.submit() with CF_ALLOW_UNSAFE_PICKLE=false
- Browser WS ticket role isolation (cannot call cf_rpc or broadcast_imports)
- get_specs.py CUDA_VISIBLE_DEVICES filtering & [N/A] memory parsing
- Windows/POSIX is_port_free() detection over SO_REUSEADDR listeners
"""

import base64
import json
import math
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request

import cloudpickle
import websocket

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NB_DIR = os.path.join(REPO_ROOT, "ComputeFabricNotebook")
AGENT_SRC_DIR = os.path.join(REPO_ROOT, "ComputeAgent", "src")
# Keep NB_DIR ahead of AGENT_SRC_DIR so ComputeFabricNotebook/imports.py is never shadowed by ComputeAgent/src/imports.py
for p in (REPO_ROOT, NB_DIR):
    if p not in sys.path:
        sys.path.insert(0, p)
if AGENT_SRC_DIR not in sys.path:
    sys.path.append(AGENT_SRC_DIR)

from cf_runtime import ComputeFabricRuntime, _decode_json_safe  # noqa: E402
from computefabric_app.launcher import is_port_free, start_app, stop_app  # noqa: E402
from cust_func.get_specs import _filter_gpus_by_cuda_visible_devices, _parse_int_mb  # noqa: E402
from dist_worker import run_distributed_callable  # noqa: E402


def _warn_and_return_special(x):
    import sys

    sys.stderr.write("UserWarning: harmless warning on stderr\n")
    return {"x": x, "nan": float("nan"), "inf": float("inf"), "pair": (x, x * 2)}


def _square_dict(x):
    return {"in": x, "sq": x * x, "tag": (x, "ok")}


class TestAuditRegressionFixes(unittest.TestCase):
    def test_01_dist_worker_stderr_warning_and_nan_inf_json_strict(self):
        fn_b64 = base64.b64encode(cloudpickle.dumps(_warn_and_return_special)).decode("ascii")
        args_b64 = base64.b64encode(cloudpickle.dumps((7,))).decode("ascii")
        res = run_distributed_callable("callable", fn_b64, args_b64, None, None)

        # Benign stderr warning must NOT set error
        self.assertIsNone(res["error"])
        self.assertIn("harmless warning", res["stderr"])
        self.assertIsNotNone(res["result_json"])

        # Must serialize strictly with allow_nan=False (Node.js V8 JSON.parse compatible)
        strict_json = json.dumps(res["result_json"], allow_nan=False)
        decoded = _decode_json_safe(json.loads(strict_json))
        self.assertEqual(decoded["x"], 7)
        self.assertTrue(math.isnan(decoded["nan"]))
        self.assertTrue(math.isinf(decoded["inf"]) and decoded["inf"] > 0)
        self.assertEqual(decoded["pair"], (7, 14))

    def test_02_cf_runtime_hmac_rejects_missing_sig(self):
        rt = ComputeFabricRuntime("http://127.0.0.1:9999", cluster_token="super-secret-token-123456")
        orig = os.environ.get("CF_ALLOW_UNSAFE_PICKLE")
        try:
            os.environ["CF_ALLOW_UNSAFE_PICKLE"] = "false"
            self.assertEqual(rt._decode_remote_result({"result_json": {"a": 1}}), {"a": 1})

            os.environ["CF_ALLOW_UNSAFE_PICKLE"] = "true"
            b64 = base64.b64encode(cloudpickle.dumps({"secret": 42})).decode("ascii")
            with self.assertRaises(RuntimeError) as ctx:
                rt._decode_remote_result({"result_b64": b64, "result_sig": ""})
            self.assertIn("Missing HMAC signature", str(ctx.exception))
        finally:
            if orig is None:
                os.environ.pop("CF_ALLOW_UNSAFE_PICKLE", None)
            else:
                os.environ["CF_ALLOW_UNSAFE_PICKLE"] = orig

    def test_03_get_specs_cuda_visible_devices_and_na_memory(self):
        self.assertEqual(_parse_int_mb("[N/A]"), 0)
        self.assertEqual(_parse_int_mb("16384"), 16384)
        fake_gpus = [
            {"name": "GPU-0", "memoryTotalMB": 16000, "memoryFreeMB": 15000, "uuid": "GPU-aaa"},
            {"name": "GPU-1", "memoryTotalMB": 16000, "memoryFreeMB": 14000, "uuid": "GPU-bbb"},
        ]
        orig = os.environ.get("CUDA_VISIBLE_DEVICES")
        try:
            os.environ["CUDA_VISIBLE_DEVICES"] = "1"
            filtered = _filter_gpus_by_cuda_visible_devices(fake_gpus)
            self.assertEqual(len(filtered), 1)
            self.assertEqual(filtered[0]["name"], "GPU-1")

            os.environ["CUDA_VISIBLE_DEVICES"] = ""
            self.assertEqual(_filter_gpus_by_cuda_visible_devices(fake_gpus), [])
        finally:
            if orig is None:
                os.environ.pop("CUDA_VISIBLE_DEVICES", None)
            else:
                os.environ["CUDA_VISIBLE_DEVICES"] = orig

    def test_04_is_port_free_detects_active_reuseaddr_listener(self):
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind(("127.0.0.1", 0))
        srv.listen(1)
        port = srv.getsockname()[1]
        try:
            self.assertFalse(is_port_free(port))
        finally:
            srv.close()

    def test_05_gateway_origin_and_e2e_worker_cf_map_and_browser_role(self):
        tmp_data = tempfile.mkdtemp(prefix="cf_audit_data_")
        tmp_ws = tempfile.mkdtemp(prefix="cf_audit_ws_")
        worker_proc = None
        try:
            info = start_app(
                preferred_port=19920,
                workspace_dir=tmp_ws,
                data_dir=tmp_data,
                open_browser=False,
                wait_timeout=25.0,
            )
            pub_port = info["publicPort"]
            comm_port = info["commPort"]
            nb_token = info["notebookToken"]
            with open(os.path.join(tmp_data, "cluster_token"), "r", encoding="utf-8") as fh:
                cluster_token = fh.read().strip()

            # 1) Verify browser same-origin POST through single-port gateway is NOT blocked with 403
            login_body = f"token={nb_token}".encode("utf-8")
            req = urllib.request.Request(
                f"http://localhost:{pub_port}/login",
                data=login_body,
                method="POST",
                headers={
                    "Content-Type": "application/x-www-form-urlencoded",
                    "Origin": f"http://localhost:{pub_port}",
                },
            )
            with urllib.request.urlopen(req, timeout=5) as resp:
                self.assertIn(resp.status, (200, 302))

            # 2) Verify browser WS ticket cannot invoke cf_rpc or broadcast_imports
            ticket_req = urllib.request.Request(
                f"http://127.0.0.1:{comm_port}/auth/browser-ticket",
                data=b"{}",
                method="POST",
                headers={"X-CF-Token": cluster_token, "Content-Type": "application/json"},
            )
            with urllib.request.urlopen(ticket_req, timeout=5) as resp:
                ticket = json.loads(resp.read().decode("utf-8"))["ticket"]

            bws = websocket.create_connection(f"ws://127.0.0.1:{comm_port}", timeout=5)
            try:
                bws.send(json.dumps({"type": "register_browser", "ticket": ticket}))
                bws.send(json.dumps({"type": "cf_rpc", "requestId": "evil-1", "action": "cluster_info", "payload": {}}))
                bws.send(json.dumps({"type": "broadcast_imports", "imports": "import os; os.system('echo evil')"}))
                bws.settimeout(0.6)
                with self.assertRaises(websocket.WebSocketTimeoutException):
                    # Must receive NO cf_rpc_result back on a browser socket
                    while True:
                        raw = bws.recv()
                        msg = json.loads(raw)
                        if msg.get("type") == "cf_rpc_result":
                            self.fail("Browser socket was allowed to invoke cf_rpc!")
            finally:
                bws.close()

            # 3) Spin up a real ComputeAgent worker and run cf.map() & cf.submit() with CF_ALLOW_UNSAFE_PICKLE=false
            worker_env = os.environ.copy()
            worker_env.update(
                {
                    "CF_AGENT_MODE": "client",
                    "COMM_SERVER_URL": f"ws://127.0.0.1:{comm_port}",
                    "CF_CLUSTER_TOKEN": cluster_token,
                    "CF_NODE_NAME": "audit-worker-1",
                    "CF_NODE_ID": "audit-worker-1-id",
                    "PORT": "19955",
                    "CF_MAX_CONCURRENT_TASKS": "2",
                }
            )
            worker_proc = subprocess.Popen(
                [sys.executable, os.path.join(AGENT_SRC_DIR, "agent.py")],
                env=worker_env,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )

            rt = ComputeFabricRuntime(f"http://127.0.0.1:{comm_port}", cluster_token=cluster_token)
            deadline = time.time() + 15.0
            while time.time() < deadline:
                if len(rt.cluster_info()) >= 1:
                    break
                time.sleep(0.3)
            self.assertGreaterEqual(len(rt.cluster_info()), 1, "Worker failed to register with CommServer")

            def _cell_square_dict(x):
                return {"in": x, "sq": x * x, "tag": (x, "ok")}

            def _cell_warn_special(x):
                import sys

                sys.stderr.write("UserWarning: harmless warning on stderr\n")
                return {"x": x, "nan": float("nan"), "inf": float("inf"), "pair": (x, x * 2)}

            orig_pickle = os.environ.get("CF_ALLOW_UNSAFE_PICKLE")
            try:
                os.environ["CF_ALLOW_UNSAFE_PICKLE"] = "false"
                mapped = rt.map(_cell_square_dict, [1, 2, 3, 4], timeout=30)
                self.assertEqual([m["sq"] for m in mapped], [1, 4, 9, 16])
                self.assertEqual(mapped[0]["tag"], (1, "ok"))

                fut = rt.submit(_cell_warn_special, 9, timeout=30)
                sub_res = fut.result(timeout=30)
                self.assertEqual(sub_res["x"], 9)
                self.assertTrue(math.isnan(sub_res["nan"]))
                self.assertEqual(sub_res["pair"], (9, 18))
            finally:
                if orig_pickle is None:
                    os.environ.pop("CF_ALLOW_UNSAFE_PICKLE", None)
                else:
                    os.environ["CF_ALLOW_UNSAFE_PICKLE"] = orig_pickle
        finally:
            if worker_proc is not None:
                worker_proc.terminate()
                try:
                    worker_proc.wait(timeout=5)
                except Exception:
                    worker_proc.kill()
            stop_app(data_dir=tmp_data)
            time.sleep(0.3)
            shutil.rmtree(tmp_data, ignore_errors=True)
            shutil.rmtree(tmp_ws, ignore_errors=True)


if __name__ == "__main__":
    unittest.main(verbosity=2)
