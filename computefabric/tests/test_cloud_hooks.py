"""
Unit & live integration tests for Zero-Account Cloud Lifecycle Hooks:
- Resolve hook (custom resolveCmd) automatically updates stale cloud endpoint & reconnects
- Pre-connect hook (preConnectCmd) executes with CF_CLOUD_* env context
- PATCH /cloud-nodes/:id updates URL & hooks in place
- POST /cloud-nodes/:id/run-hook resolves new endpoint after simulated VM stop/start IP change
- lastError is preserved across ws.on('error') + ws.on('close') instead of being wiped to null
- AWS EC2 hook validation rejects malformed/shell-injection instanceId/region/securityGroupId
- ComputeAgent persistent NODE_ID and worker lifecycle hooks (run_lifecycle_hook)
"""

import asyncio
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

from ComputeAgent.src import agent as cf_agent  # noqa: E402


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _http_json(url: str, method: str = "GET", body=None, token: str = ""):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Content-Type": "application/json"}
    if token:
        headers["X-CF-Token"] = token
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        try:
            return err.code, json.loads(raw)
        except Exception:
            return err.code, {"error": raw}


class _MockCloudWorkerServer:
    """Minimal WebSocket server mimicking ComputeAgent in --mode server."""

    def __init__(self, node_id: str, node_name: str, token: str):
        self.node_id = node_id
        self.node_name = node_name
        self.token = token
        self.port = _free_port()
        self._loop = None
        self._stop_fut = None
        self._thread = None
        self._ready = threading.Event()

    def start(self):
        import websockets

        async def _handler(ws):
            await ws.send(
                json.dumps(
                    {
                        "type": "register",
                        "nodeId": self.node_id,
                        "nodeName": self.node_name,
                        "role": "worker",
                        "origin": "cloud",
                        "token": self.token,
                        "maxConcurrent": 2,
                        "specs": {"CPU": {"cores": 2, "physicalCores": 2}},
                    }
                )
            )
            try:
                async for raw in ws:
                    msg = json.loads(raw)
                    if msg.get("type") == "specs":
                        await ws.send(
                            json.dumps(
                                {
                                    "type": "specs_result",
                                    "nodeId": self.node_id,
                                    "taskId": msg.get("taskId"),
                                    "specs": {"CPU": {"cores": 2, "physicalCores": 2}},
                                }
                            )
                        )
            except Exception:
                pass

        def _runner():
            self._loop = asyncio.new_event_loop()
            asyncio.set_event_loop(self._loop)

            async def _serve():
                self._stop_fut = self._loop.create_future()
                async with websockets.serve(_handler, "127.0.0.1", self.port):
                    self._ready.set()
                    await self._stop_fut

            self._loop.run_until_complete(_serve())
            self._loop.close()

        self._thread = threading.Thread(target=_runner, daemon=True)
        self._thread.start()
        self._ready.wait(timeout=5)
        return self

    def stop(self):
        if self._loop and self._stop_fut and not self._stop_fut.done():
            self._loop.call_soon_threadsafe(self._stop_fut.set_result, True)
        if self._thread:
            self._thread.join(timeout=3)


class TestCloudLifecycleHooks(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp_dir = tempfile.mkdtemp(prefix="cf_hooks_test_")
        cls.comm_port = _free_port()
        cls.token = "cf-hooks-test-token"
        cls.base_url = f"http://127.0.0.1:{cls.comm_port}"
        cls.db_path = os.path.join(cls.tmp_dir, "hooks_test.db")
        comm_entry = os.path.join(REPO_ROOT, "comm_server", "dist", "index.js")
        if not os.path.isfile(comm_entry):
            raise RuntimeError("comm_server/dist/index.js must be built before running hook tests")

        env = {
            **os.environ,
            "PORT": str(cls.comm_port),
            "PUBLIC_PORT": "0",
            "SQLITE_DB_PATH": cls.db_path,
            "CF_CLUSTER_TOKEN": cls.token,
            "ENABLE_LAN_DISCOVERY": "false",
            "CF_ENABLE_CUSTOM_HOOKS": "true",
            "CF_HOOK_COOLDOWN_MS": "1000",
        }
        cls.comm_proc = subprocess.Popen(
            ["node", comm_entry],
            cwd=os.path.join(REPO_ROOT, "comm_server"),
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )

        # Wait for /health
        deadline = time.time() + 12
        while time.time() < deadline:
            try:
                code, _ = _http_json(f"{cls.base_url}/health")
                if code == 200:
                    break
            except Exception:
                pass
            time.sleep(0.15)
        else:
            raise RuntimeError("CommServer test instance did not become healthy")

    @classmethod
    def tearDownClass(cls):
        if getattr(cls, "comm_proc", None):
            cls.comm_proc.terminate()
            try:
                cls.comm_proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                cls.comm_proc.kill()
        shutil.rmtree(cls.tmp_dir, ignore_errors=True)

    def test_01_aws_ec2_hook_validation_rejects_bad_inputs(self):
        code, body = _http_json(
            f"{self.base_url}/cloud-nodes",
            method="POST",
            token=self.token,
            body={
                "label": "bad-aws",
                "hooks": {"provider": "aws-ec2", "instanceId": "i-1234; echo pwned"},
            },
        )
        self.assertEqual(code, 400)
        self.assertIn("Instance ID", body.get("error", ""))

        code2, body2 = _http_json(
            f"{self.base_url}/cloud-nodes",
            method="POST",
            token=self.token,
            body={
                "label": "bad-sg",
                "hooks": {
                    "provider": "aws-ec2",
                    "instanceId": "i-0051ebf23db0822d7",
                    "securityGroupId": "not-an-sg",
                },
            },
        )
        self.assertEqual(code2, 400)
        self.assertIn("Security Group", body2.get("error", ""))

    def test_02_last_error_preserved_on_unreachable_cloud_node(self):
        dead_port = _free_port()
        code, body = _http_json(
            f"{self.base_url}/cloud-nodes",
            method="POST",
            token=self.token,
            body={"label": "dead-node", "wsUrl": f"ws://127.0.0.1:{dead_port}", "token": self.token},
        )
        self.assertIn(code, (202, 502))
        cloud_id = body["cloudNode"]["id"]
        time.sleep(0.4)

        _, list_body = _http_json(f"{self.base_url}/cloud-nodes", token=self.token)
        rec = next(c for c in list_body["cloudNodes"] if c["id"] == cloud_id)
        self.assertTrue(rec["lastError"], f"Expected preserved lastError, got: {rec}")
        self.assertIn("ECONNREFUSED", rec["lastError"])

        _, avail = _http_json(f"{self.base_url}/available", token=self.token)
        disc = next(d for d in avail["disconnected"] if d["cloudId"] == cloud_id)
        self.assertTrue(disc["lastError"])
        self.assertIn("ECONNREFUSED", disc["lastError"])

        _http_json(f"{self.base_url}/cloud-nodes/{cloud_id}", method="DELETE", token=self.token)

    def test_03_resolve_and_preconnect_hooks_follow_restarted_worker_port(self):
        worker1 = _MockCloudWorkerServer("cloud-hook-worker-1", "hook-worker", self.token).start()
        worker2 = _MockCloudWorkerServer("cloud-hook-worker-1", "hook-worker", self.token).start()
        try:
            endpoint_file = os.path.join(self.tmp_dir, "endpoint.txt")
            marker_file = os.path.join(self.tmp_dir, "preconnect.txt")
            with open(endpoint_file, "w", encoding="utf-8") as fh:
                fh.write(f"ws://127.0.0.1:{worker1.port}\n")

            resolve_cmd = f'"{sys.executable}" -c "print(open(r\'{endpoint_file}\').read().strip())"'
            preconnect_cmd = (
                f'"{sys.executable}" -c '
                f'"import os; open(r\'{marker_file}\', \'w\').write(os.environ.get(\'CF_HOOK_EVENT\', \'\') + \':\' + os.environ.get(\'CF_CLOUD_WS_URL\', \'\'))"'
            )

            # Add cloud node WITHOUT wsUrl — resolveCmd supplies worker1's endpoint
            code, add_res = _http_json(
                f"{self.base_url}/cloud-nodes",
                method="POST",
                token=self.token,
                body={
                    "label": "hooked-vm",
                    "token": self.token,
                    "hooks": {
                        "provider": "custom",
                        "resolveCmd": resolve_cmd,
                        "preConnectCmd": preconnect_cmd,
                    },
                },
            )
            self.assertEqual(code, 200, add_res)
            self.assertTrue(add_res["cloudNode"]["connected"])
            self.assertEqual(add_res["cloudNode"]["wsUrl"], f"ws://127.0.0.1:{worker1.port}")
            cloud_id = add_res["cloudNode"]["id"]

            self.assertTrue(os.path.isfile(marker_file))
            with open(marker_file, "r", encoding="utf-8") as fh:
                self.assertIn(f"add:ws://127.0.0.1:{worker1.port}", fh.read())

            # Simulate VM stopping (worker1 dies) and restarting on a new IP/port (worker2)
            worker1.stop()
            with open(endpoint_file, "w", encoding="utf-8") as fh:
                fh.write(f"ws://127.0.0.1:{worker2.port}\n")
            time.sleep(0.3)

            # Trigger manual hook refresh — CommServer must update ws_url and reconnect to worker2
            code_h, hook_res = _http_json(
                f"{self.base_url}/cloud-nodes/{cloud_id}/run-hook",
                method="POST",
                token=self.token,
                body={},
            )
            self.assertEqual(code_h, 200, hook_res)
            self.assertTrue(hook_res["changed"])
            self.assertEqual(hook_res["wsUrl"], f"ws://127.0.0.1:{worker2.port}")
            self.assertTrue(hook_res["reconnected"])

            # Verify PATCH /cloud-nodes/:id updates label/hooks cleanly
            code_p, patch_res = _http_json(
                f"{self.base_url}/cloud-nodes/{cloud_id}",
                method="PATCH",
                token=self.token,
                body={"label": "hooked-vm-renamed", "reconnect": False},
            )
            self.assertEqual(code_p, 200, patch_res)
            self.assertEqual(patch_res["cloudNode"]["label"], "hooked-vm-renamed")

            _http_json(f"{self.base_url}/cloud-nodes/{cloud_id}", method="DELETE", token=self.token)
        finally:
            worker1.stop()
            worker2.stop()

    def test_04_worker_persistent_node_id_and_lifecycle_hook(self):
        id_file = os.path.join(self.tmp_dir, "persisted_node_id")
        old_env_id = os.environ.pop("CF_NODE_ID", None)
        old_env_file = os.environ.get("CF_NODE_ID_FILE")
        os.environ["CF_NODE_ID_FILE"] = id_file
        try:
            first_id = cf_agent._load_or_create_node_id("test-vm")
            second_id = cf_agent._load_or_create_node_id("test-vm")
            self.assertEqual(first_id, second_id)
            self.assertTrue(first_id.startswith("test-vm-"))
        finally:
            if old_env_id is not None:
                os.environ["CF_NODE_ID"] = old_env_id
            if old_env_file is not None:
                os.environ["CF_NODE_ID_FILE"] = old_env_file
            else:
                os.environ.pop("CF_NODE_ID_FILE", None)

        hook_marker = os.path.join(self.tmp_dir, "worker_boot_hook.txt")
        cmd = f'"{sys.executable}" -c "import os; open(r\'{hook_marker}\', \'w\').write(os.environ.get(\'CF_HOOK_EVENT\', \'\'))"'
        ok = cf_agent.run_lifecycle_hook("start", cmd, timeout=10.0)
        self.assertTrue(ok)
        with open(hook_marker, "r", encoding="utf-8") as fh:
            self.assertEqual(fh.read().strip(), "start")

    def test_05_security_custom_hooks_disabled_by_default_and_cloud_tokens_encrypted(self):
        import sqlite3

        # Verify cloud_nodes.token is encrypted at rest (never stored plaintext in SQLite)
        conn = sqlite3.connect(self.db_path)
        try:
            dead_port = _free_port()
            _http_json(
                f"{self.base_url}/cloud-nodes",
                method="POST",
                token=self.token,
                body={"label": "enc-check", "wsUrl": f"ws://127.0.0.1:{dead_port}", "token": "my-node-secret-999"},
            )
            rows = conn.execute("SELECT token FROM cloud_nodes WHERE label = 'enc-check'").fetchall()
            self.assertEqual(len(rows), 1)
            stored_tok = rows[0][0]
            self.assertTrue(stored_tok.startswith("enc:v1:"), f"Expected encrypted token, got {stored_tok}")
            self.assertNotIn("my-node-secret-999", stored_tok)
        finally:
            conn.close()

        # Verify custom hooks are disabled by default when CF_ENABLE_CUSTOM_HOOKS is omitted
        def_port = _free_port()
        def_db = os.path.join(self.tmp_dir, "default_hooks_disabled.db")
        comm_entry = os.path.join(REPO_ROOT, "comm_server", "dist", "index.js")
        env = {
            **os.environ,
            "PORT": str(def_port),
            "PUBLIC_PORT": "0",
            "SQLITE_DB_PATH": def_db,
            "CF_CLUSTER_TOKEN": "strong-non-default-test-token-1234",
            "ENABLE_LAN_DISCOVERY": "false",
        }
        env.pop("CF_ENABLE_CUSTOM_HOOKS", None)
        proc = subprocess.Popen(
            ["node", comm_entry],
            cwd=os.path.join(REPO_ROOT, "comm_server"),
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        try:
            deadline = time.time() + 10
            while time.time() < deadline:
                try:
                    c, _ = _http_json(f"http://127.0.0.1:{def_port}/health")
                    if c == 200:
                        break
                except Exception:
                    pass
                time.sleep(0.15)
            code, body = _http_json(
                f"http://127.0.0.1:{def_port}/cloud-nodes",
                method="POST",
                token="strong-non-default-test-token-1234",
                body={
                    "label": "blocked-custom",
                    "wsUrl": "ws://127.0.0.1:8765",
                    "hooks": {"provider": "custom", "resolveCmd": "echo ws://127.0.0.1:8765"},
                },
            )
            self.assertEqual(code, 400)
            self.assertIn("disabled", body.get("error", "").lower())
        finally:
            proc.terminate()
            proc.wait(timeout=5)


if __name__ == "__main__":
    unittest.main(verbosity=2)
