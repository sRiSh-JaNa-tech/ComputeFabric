"""
Unit & live integration tests for Multi-Head Token-Matched Discovery:
- Multiple Heads responding over HTTP /_cf/discover (only matching CF_CLUSTER_TOKEN selected)
- Zero plaintext token leakage on discovery endpoints
- Multiple Heads responding over UDP (worker does NOT stop at first wrong-token reply)
- Live end-to-end test against real CommServer /_cf/discover endpoint
"""

import hashlib
import http.server
import json
import os
import shutil
import socket
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
AGENT_SRC = os.path.join(REPO_ROOT, "ComputeAgent", "src")
for p in (REPO_ROOT, AGENT_SRC):
    if p not in sys.path:
        sys.path.insert(0, p)

import agent as cf_agent  # noqa: E402
from computefabric_app.launcher import start_app, stop_app  # noqa: E402


def _make_proof(token: str, nonce: str) -> str:
    return hashlib.sha256(f"cf-discover:{token}:{nonce}".encode("utf-8")).hexdigest()


def _start_mock_http_head(cluster_name: str, token: str):
    """Spin up a lightweight HTTP server implementing GET /_cf/discover?nonce=..."""
    raw_responses = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            parsed = urllib.parse.urlparse(self.path)
            if parsed.path != "/_cf/discover":
                self.send_response(404)
                self.end_headers()
                return
            qs = urllib.parse.parse_qs(parsed.query)
            nonce = (qs.get("nonce") or [""])[0]
            body = json.dumps(
                {
                    "service": "computefabric-head",
                    "clusterName": cluster_name,
                    "wsPort": self.server.server_port,
                    "requiresToken": bool(token),
                    "nonce": nonce,
                    "tokenProof": _make_proof(token, nonce),
                }
            ).encode("utf-8")
            raw_responses.append(body.decode("utf-8"))
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format, *args):
            return

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, srv.server_port, raw_responses


class TestMultiHeadTokenDiscovery(unittest.TestCase):
    def test_01_http_multi_head_selects_only_matching_token_and_never_leaks_secret(self):
        srv_a, port_a, raw_a = _start_mock_http_head("Head-Alice", "alice-secret-111")
        srv_b, port_b, raw_b = _start_mock_http_head("Head-Bob", "bob-secret-222")
        srv_c, port_c, raw_c = _start_mock_http_head("Head-Charlie", "charlie-secret-333")
        try:
            ports = [port_a, port_b, port_c]

            # Worker with Bob's token finds all 3 Heads, matches ONLY Bob
            res_bob = cf_agent.discover_all_heads(
                token="bob-secret-222",
                timeout_sec=0.25,
                discovery_port=1,  # skip real LAN UDP
                subnet="",
                candidates="127.0.0.1",
                ports=ports,
                include_local=False,
            )
            self.assertEqual(len(res_bob["allHeads"]), 3)
            self.assertEqual(len(res_bob["matchingHeads"]), 1)
            self.assertIsNotNone(res_bob["selected"])
            self.assertEqual(res_bob["selected"]["clusterName"], "Head-Bob")
            self.assertEqual(res_bob["selected"]["wsPort"], port_b)

            # Plaintext secrets must NEVER appear in any discovery payload
            for raw_list, secret in [(raw_a, "alice-secret-111"), (raw_b, "bob-secret-222"), (raw_c, "charlie-secret-333")]:
                self.assertTrue(len(raw_list) > 0)
                for payload in raw_list:
                    self.assertNotIn(secret, payload)

            # Worker with wrong token discovers all 3 Heads but selects NONE
            res_wrong = cf_agent.discover_all_heads(
                token="wrong-token-999",
                timeout_sec=0.25,
                discovery_port=1,
                subnet="",
                candidates="127.0.0.1",
                ports=ports,
                include_local=False,
            )
            self.assertEqual(len(res_wrong["allHeads"]), 3)
            self.assertEqual(len(res_wrong["matchingHeads"]), 0)
            self.assertIsNone(res_wrong["selected"])
        finally:
            srv_a.shutdown()
            srv_b.shutdown()
            srv_c.shutdown()
            srv_a.server_close()
            srv_b.server_close()
            srv_c.server_close()

    def test_02_udp_collects_multiple_heads_and_skips_earlier_wrong_token_head(self):
        # Mock UDP responder simulating 2 Heads answering the same probe:
        # 1st reply (immediate): Wrong-Head on port 18881
        # 2nd reply (60ms later): Right-Head on port 18882
        stop_ev = threading.Event()
        srv_sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        srv_sock.bind(("127.0.0.1", 0))
        udp_port = srv_sock.getsockname()[1]
        srv_sock.settimeout(0.1)

        def _udp_beacon():
            replied_nonces = set()
            while not stop_ev.is_set():
                try:
                    data, addr = srv_sock.recvfrom(4096)
                except socket.timeout:
                    continue
                except OSError:
                    break
                text = data.decode("utf-8", errors="ignore").strip()
                if text.startswith("COMPUTEFABRIC_DISCOVER:"):
                    nonce = text.split(":", 1)[1].strip()
                    if nonce in replied_nonces:
                        continue
                    replied_nonces.add(nonce)
                    # Immediate reply from a competing wrong-token Head
                    wrong_reply = json.dumps(
                        {
                            "service": "computefabric-head",
                            "clusterName": "Competing-Head",
                            "wsPort": 18881,
                            "requiresToken": True,
                            "nonce": nonce,
                            "tokenProof": _make_proof("other-student-token", nonce),
                        }
                    ).encode("utf-8")
                    srv_sock.sendto(wrong_reply, addr)
                    # Slightly delayed reply from the matching Head
                    time.sleep(0.06)
                    right_reply = json.dumps(
                        {
                            "service": "computefabric-head",
                            "clusterName": "My-Head",
                            "wsPort": 18882,
                            "requiresToken": True,
                            "nonce": nonce,
                            "tokenProof": _make_proof("my-campus-token", nonce),
                        }
                    ).encode("utf-8")
                    srv_sock.sendto(right_reply, addr)

        t = threading.Thread(target=_udp_beacon, daemon=True)
        t.start()
        try:
            heads = cf_agent._discover_lan_heads_udp(
                token="my-campus-token",
                timeout_sec=0.6,
                discovery_port=udp_port,
                broadcast_addr="127.0.0.1",
            )
            self.assertEqual(len(heads), 2, f"Expected both UDP Heads collected, got {heads}")
            matched = [h for h in heads if h["tokenMatched"]]
            self.assertEqual(len(matched), 1)
            self.assertEqual(matched[0]["clusterName"], "My-Head")
            self.assertEqual(matched[0]["wsPort"], 18882)
        finally:
            stop_ev.set()
            srv_sock.close()
            t.join(timeout=1.0)

    def test_03_live_comm_server_discover_endpoint_matches_token(self):
        tmp_data = tempfile.mkdtemp(prefix="cf_disc_data_")
        tmp_ws = tempfile.mkdtemp(prefix="cf_disc_ws_")
        prev_tok = os.environ.get("CF_CLUSTER_TOKEN")
        os.environ["CF_CLUSTER_TOKEN"] = "college-secret-777"
        try:
            info = start_app(
                preferred_port=19820,
                workspace_dir=tmp_ws,
                data_dir=tmp_data,
                open_browser=False,
                wait_timeout=25.0,
            )
            pub_port = info["publicPort"]

            # Matching token succeeds
            ok_res = cf_agent.discover_all_heads(
                token="college-secret-777",
                timeout_sec=0.25,
                discovery_port=1,
                subnet="",
                candidates="127.0.0.1",
                ports=[pub_port],
                include_local=False,
            )
            self.assertIsNotNone(ok_res["selected"])
            self.assertEqual(ok_res["selected"]["wsPort"], pub_port)
            self.assertTrue(ok_res["selected"]["tokenMatched"])

            # Mismatching token does NOT match
            bad_res = cf_agent.discover_all_heads(
                token="wrong-college-secret",
                timeout_sec=0.25,
                discovery_port=1,
                subnet="",
                candidates="127.0.0.1",
                ports=[pub_port],
                include_local=False,
            )
            self.assertEqual(len(bad_res["allHeads"]), 1)
            self.assertIsNone(bad_res["selected"])
        finally:
            stop_app(data_dir=tmp_data)
            if prev_tok is None:
                os.environ.pop("CF_CLUSTER_TOKEN", None)
            else:
                os.environ["CF_CLUSTER_TOKEN"] = prev_tok
            time.sleep(0.3)
            shutil.rmtree(tmp_data, ignore_errors=True)
            shutil.rmtree(tmp_ws, ignore_errors=True)


if __name__ == "__main__":
    unittest.main(verbosity=2)
