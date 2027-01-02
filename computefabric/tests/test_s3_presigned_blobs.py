"""Presigned S3 transfers of blobs, against a small S3 server that checks every signature."""

import base64
import hashlib
import hmac
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

import requests

from test_blobs_parquet_torchrun import AGENT_SRC_DIR, REPO_ROOT, _free_port

from cf_runtime import ComputeFabricRuntime

COMM_DIR = os.path.join(REPO_ROOT, "comm_server")
ACCESS_KEY = "AKIDEXAMPLE"
SECRET_KEY = "secret/with+special=characters"
BUCKET = "cf-blobs"
REGION = "eu-central-1"


def _run_node(script: str, arg=None):
    """Run a script with the built module as `s3` and return the JSON it prints."""
    out = subprocess.run(
        ["node", "-e", f"const s3 = require('./dist/store/s3Presign.js'); const arg = JSON.parse(process.argv[1]); {script}", json.dumps(arg)],
        cwd=COMM_DIR,
        capture_output=True,
        text=True,
        timeout=20,
    )
    if out.returncode != 0:
        raise AssertionError(out.stderr)
    return json.loads(out.stdout)


def _expected_signature(method, path, query, headers) -> str:
    """SigV4 as in the AWS documentation, written without the code under test."""
    signed = query["X-Amz-SignedHeaders"].split(";")
    canonical_query = "&".join(
        f"{urllib.parse.quote(k, safe='-_.~')}={urllib.parse.quote(v, safe='-_.~')}"
        for k, v in sorted(query.items())
        if k != "X-Amz-Signature"
    )
    lines = [method, path, canonical_query, *(f"{h}:{headers[h].strip()}" for h in signed), "", ";".join(signed)]
    request_hash = hashlib.sha256("\n".join([*lines, "UNSIGNED-PAYLOAD"]).encode()).hexdigest()
    _, scope = query["X-Amz-Credential"].split("/", 1)
    to_sign = "\n".join(["AWS4-HMAC-SHA256", query["X-Amz-Date"], scope, request_hash])
    key = b"AWS4" + SECRET_KEY.encode()
    for part in scope.split("/"):
        key = hmac.new(key, part.encode(), hashlib.sha256).digest()
    return hmac.new(key, to_sign.encode(), hashlib.sha256).hexdigest()


class _FakeS3(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _reply(self, status, body=b""):
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _handle(self):
        server = self.server
        url = urllib.parse.urlsplit(self.path)
        query = dict(urllib.parse.parse_qsl(url.query))
        headers = {k.lower(): v for k, v in self.headers.items()}
        body = self.rfile.read(int(headers.get("content-length", 0)))
        server.requests.append((self.command, url.path, headers))
        if server.fail_with:
            return self._reply(server.fail_with)
        expected = _expected_signature(self.command, url.path, query, headers)
        age = datetime.now(timezone.utc) - datetime.strptime(query["X-Amz-Date"], "%Y%m%dT%H%M%S%z")
        if query["X-Amz-Signature"] != expected or age > timedelta(seconds=int(query["X-Amz-Expires"])):
            return self._reply(403)
        # Like S3, which refuses requests that are authenticated twice.
        if "authorization" in headers:
            return self._reply(400)
        if self.command == "PUT":
            digest = base64.b64encode(hashlib.sha256(body).digest()).decode()
            if "x-amz-checksum-sha256" not in query["X-Amz-SignedHeaders"] or headers["x-amz-checksum-sha256"] != digest:
                return self._reply(400)
            server.objects[url.path] = body
            return self._reply(200)
        if url.path not in server.objects:
            return self._reply(404)
        return self._reply(200, server.objects[url.path])

    do_GET = do_PUT = _handle


class TestS3Presign(unittest.TestCase):
    def test_signature_matches_the_aws_documentation(self):
        # "Example: GET Object" in "Authenticating Requests: Using Query Parameters (AWS Signature Version 4)"
        url = _run_node(
            """console.log(JSON.stringify(s3.presignUrl(
              { region: 'us-east-1', accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' },
              { method: 'GET', origin: new URL('https://examplebucket.s3.amazonaws.com'), path: ['test.txt'],
                expiresInSec: 86400, now: new Date('2013-05-24T00:00:00Z') })))"""
        )
        self.assertTrue(url.startswith("https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&"))
        self.assertIn("X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request", url)
        self.assertTrue(url.endswith("X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404"))

    def test_encoding_follows_rfc_3986(self):
        encoded = _run_node("console.log(JSON.stringify(s3.encodeRfc3986(arg)))", "a b/c+d=e~f!'()*_-.ü")
        self.assertEqual(encoded, "a%20b%2Fc%2Bd%3De~f%21%27%28%29%2A_-.%C3%BC")

    def test_settings(self):
        complete = {
            "CF_S3_ENDPOINT": "http://minio:9000",
            "CF_S3_BUCKET": BUCKET,
            "CF_S3_REGION": REGION,
            "CF_S3_ACCESS_KEY_ID": ACCESS_KEY,
            "CF_S3_SECRET_ACCESS_KEY": SECRET_KEY,
        }
        cases = [
            ({}, None),
            ({name: " " for name in complete}, None),
            (complete, "http://minio:9000/"),
            ({**complete, "CF_S3_ENDPOINT": ""}, f"https://s3.{REGION}.amazonaws.com/"),
            ({**complete, "CF_S3_SECRET_ACCESS_KEY": ""}, "error: missing CF_S3_SECRET_ACCESS_KEY"),
            (
                {"CF_S3_ENDPOINT": "http://minio:9000", "CF_S3_BUCKET": BUCKET, "CF_S3_REGION": REGION},
                "error: missing CF_S3_ACCESS_KEY_ID, CF_S3_SECRET_ACCESS_KEY",
            ),
            ({**complete, "CF_S3_ENDPOINT": "minio"}, "error: CF_S3_ENDPOINT is not a URL"),
            ({**complete, "CF_S3_ENDPOINT": "ftp://minio"}, "error: CF_S3_ENDPOINT must start with http:// or https://"),
            ({**complete, "CF_S3_ENDPOINT": "file:///etc"}, "error: CF_S3_ENDPOINT must start with http:// or https://"),
            (
                {**complete, "CF_S3_ENDPOINT": "http://user:hidden@minio"},
                "error: CF_S3_ENDPOINT must not contain credentials, a query or a fragment",
            ),
            ({**complete, "CF_S3_BUCKET": "a/../b"}, "error: CF_S3_BUCKET is not a bucket name"),
            ({**complete, "CF_S3_REGION": "eu/x"}, "error: CF_S3_REGION is not a region name"),
        ]
        results = _run_node(
            """console.log(JSON.stringify(arg.map((env) => {
              try { const c = s3.readS3Config(env); return c && c.endpoint.href; } catch (e) { return 'error: ' + e.message; }
            })))""",
            [env for env, _ in cases],
        )
        self.assertEqual(results, [expected for _, expected in cases])

    def test_the_endpoint_can_have_a_path(self):
        url = _run_node(
            """console.log(JSON.stringify(new s3.S3Presigner({ endpoint: new URL('http://proxy:8080/s%203/'), bucket: 'b',
              region: 'r', accessKeyId: 'a', secretAccessKey: 's' }).downloadUrl('ab')))"""
        )
        self.assertTrue(url.startswith("http://proxy:8080/s%203/b/ab?"), url)


class TestS3Transfers(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp_dir = tempfile.mkdtemp(prefix="cf-s3-test-")
        cls.addClassCleanup(shutil.rmtree, cls.tmp_dir, ignore_errors=True)
        cls.token = "s3-presign-test-token-123456"

        cls.s3 = ThreadingHTTPServer(("127.0.0.1", 0), _FakeS3)
        cls.s3.objects, cls.s3.requests, cls.s3.fail_with = {}, [], None
        threading.Thread(target=cls.s3.serve_forever, daemon=True).start()
        cls.addClassCleanup(cls.s3.server_close)
        cls.addClassCleanup(cls.s3.shutdown)

        s3_env = {
            "CF_S3_ENDPOINT": f"http://127.0.0.1:{cls.s3.server_port}",
            "CF_S3_BUCKET": BUCKET,
            "CF_S3_REGION": REGION,
            "CF_S3_ACCESS_KEY_ID": ACCESS_KEY,
            "CF_S3_SECRET_ACCESS_KEY": SECRET_KEY,
        }
        cls.base_url = cls._start_head("s3", s3_env)
        # Without the secret the Head has to go on with its own disk.
        cls.local_url = cls._start_head("local", {**s3_env, "CF_S3_SECRET_ACCESS_KEY": ""})

        # Its own home directory, so that it can't find blobs in the cache of this process.
        worker_home = os.path.join(cls.tmp_dir, "worker-home")
        os.makedirs(worker_home)
        cls._start(
            [sys.executable, os.path.join(AGENT_SRC_DIR, "agent.py")],
            AGENT_SRC_DIR,
            {
                "COMM_SERVER_URL": cls.base_url.replace("http", "ws"),
                "CF_CLUSTER_TOKEN": cls.token,
                "CF_NODE_NAME": "s3-worker",
                "PORT": str(_free_port()),
                "CF_DATA_DIR": os.path.join(cls.tmp_dir, "worker-data"),
                "HOME": worker_home,
                "USERPROFILE": worker_home,
            },
        )
        cls.rt = ComputeFabricRuntime(cls.base_url, cluster_token=cls.token)
        deadline = time.time() + 20
        while not cls.rt.cluster_info():
            if time.time() > deadline:
                raise RuntimeError("Worker failed to register")
            time.sleep(0.25)

    @classmethod
    def _start(cls, command, cwd, env, log=subprocess.DEVNULL):
        process = subprocess.Popen(
            command, cwd=cwd, env={**os.environ, **env}, stdin=subprocess.DEVNULL, stdout=log, stderr=log
        )

        def stop():
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()

        cls.addClassCleanup(stop)

    @classmethod
    def _start_head(cls, name, env) -> str:
        port = _free_port()
        log = open(os.path.join(cls.tmp_dir, f"{name}.log"), "wb")
        cls.addClassCleanup(log.close)
        cls._start(
            ["node", os.path.join(COMM_DIR, "dist", "index.js")],
            COMM_DIR,
            {
                "PORT": str(port),
                "PUBLIC_PORT": "0",
                "SQLITE_DB_PATH": os.path.join(cls.tmp_dir, name, "head.db"),
                "CF_BLOB_DIR": os.path.join(cls.tmp_dir, name, "blobs"),
                "CF_CLUSTER_TOKEN": cls.token,
                "ENABLE_LAN_DISCOVERY": "false",
                **env,
            },
            log,
        )
        deadline = time.time() + 12
        while time.time() < deadline:
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=1):
                    return f"http://127.0.0.1:{port}"
            except OSError:
                time.sleep(0.15)
        raise RuntimeError("CommServer failed to start")

    def setUp(self):
        self.s3.requests.clear()
        home = tempfile.mkdtemp(dir=self.tmp_dir)
        patch = mock.patch.dict(os.environ, {"HOME": home, "USERPROFILE": home})
        patch.start()
        self.addCleanup(patch.stop)

    def _blobs_on_head(self, base_url=None):
        resp = requests.get(f"{base_url or self.base_url}/blobs", headers={"X-CF-Token": self.token}, timeout=5)
        return {b["sha256"] for b in resp.json()["blobs"]}

    def test_blobs_go_straight_to_the_bucket_and_back(self):
        path = os.path.join(self.tmp_dir, "weights.json")
        for payload in (os.urandom(3 * 1024 * 1024 + 7), b""):
            with open(path, "wb") as fh:
                fh.write(payload)
            sha = hashlib.sha256(payload).hexdigest()
            for source in (path, payload):
                with self.subTest(size=len(payload), source=type(source).__name__):
                    self.s3.objects.clear()
                    ref = self.rt.put_blob(source, name="weights.json")
                    self.assertEqual(ref["sha256"], sha)
                    self.assertEqual(ref["sizeBytes"], len(payload))
                    self.assertEqual(ref["mimeType"], "application/json")
                    self.assertEqual(self.s3.objects, {f"/{BUCKET}/{sha}": payload})
            self.assertEqual(self.rt.get_blob(ref, as_bytes=True), payload)
            self.assertNotIn(sha, self._blobs_on_head())

        self.assertEqual([m for m, _, _ in self.s3.requests], ["PUT", "PUT", "GET"] * 2)
        for _, _, headers in self.s3.requests:
            self.assertNotIn("x-cf-token", headers)
            self.assertNotIn(self.token, str(headers))

    def test_workers_use_the_bucket_too(self):
        shard = os.path.join(self.tmp_dir, "part-0.parquet")
        with open(shard, "wb") as fh:
            fh.write(os.urandom(64) * 1000)

        def double(local_path):
            with open(local_path, "rb") as fh:
                data = fh.read()
            return {"size": len(data), "ref": cf.put_blob(data * 2, name="doubled.bin")}  # noqa: F821

        result = self.rt.map_parquet([shard], double, timeout=30, fallback_local=False)[0]
        self.assertEqual(result["size"], 64_000)
        doubled = self.rt.get_blob(result["ref"], as_bytes=True)
        self.assertEqual(len(doubled), 128_000)
        self.assertEqual([m for m, _, _ in self.s3.requests], ["PUT", "GET", "PUT", "GET"])
        self.assertEqual(self._blobs_on_head(), set())

    def test_damaged_data_is_refused_on_both_ways(self):
        payload = b"checked" * 100
        sha = hashlib.sha256(payload).hexdigest()
        upload = self.rt._presign_upload(sha, len(payload))
        # The same size with other content, and then the right content with another size.
        for body, headers in [
            (payload[::-1], upload["headers"]),
            (payload + b"!", {**upload["headers"], "content-length": str(len(payload) + 1)}),
        ]:
            self.assertGreaterEqual(requests.put(upload["url"], data=body, headers=headers, timeout=5).status_code, 400)
        self.assertNotIn(f"/{BUCKET}/{sha}", self.s3.objects)

        self.s3.objects[f"/{BUCKET}/{sha}"] = b"changed in the bucket"
        with self.assertRaisesRegex(RuntimeError, "integrity"):
            self.rt.get_blob(sha)
        cache = os.path.join(os.path.expanduser("~"), ".cache", "computefabric", "blobs")
        self.assertEqual(os.listdir(cache), [])

    def test_errors_do_not_show_the_signed_url(self):
        self.s3.fail_with = 503
        self.addCleanup(setattr, self.s3, "fail_with", None)
        for call in (lambda: self.rt.put_blob(b"data"), lambda: self.rt.get_blob("1" * 64)):
            with self.assertRaises(RuntimeError) as ctx:
                call()
            self.assertIn("HTTP 503", str(ctx.exception))
            self.assertNotIn("X-Amz", str(ctx.exception))

    def test_presign_endpoint_checks_its_input(self):
        def post(body, token=self.token):
            return requests.post(f"{self.base_url}/blobs/presign", json=body, headers={"X-CF-Token": token}, timeout=5)

        sha = "a" * 64
        self.assertEqual(post({"sha256": sha, "sizeBytes": 1}, token="wrong").status_code, 401)
        for body in (
            {},
            {"sha256": sha},
            {"sha256": sha, "sizeBytes": None},
            {"sha256": sha, "sizeBytes": -1},
            {"sha256": sha, "sizeBytes": 1.5},
            {"sha256": "../" + sha, "sizeBytes": 1},
            {"sha256": sha, "sizeBytes": 5 * 1024**3 + 1},
        ):
            self.assertEqual(post(body).status_code, 400, body)
        ok = post({"sha256": sha, "sizeBytes": 5 * 1024**3})
        self.assertEqual(ok.headers["Cache-Control"], "no-store")
        self.assertNotIn(SECRET_KEY, ok.text)

    def test_incomplete_settings_keep_blobs_on_the_head(self):
        rt = ComputeFabricRuntime(self.local_url, cluster_token=self.token)
        ref = rt.put_blob(b"stays local", name="local.bin")
        self.assertEqual(rt.get_blob(ref, as_bytes=True), b"stays local")
        self.assertIn(ref["sha256"], self._blobs_on_head(self.local_url))
        self.assertEqual(self.s3.requests, [])
        self.assertEqual(requests.get(f"{self.local_url}/blobs/{'0' * 64}", headers={"X-CF-Token": self.token}, timeout=5).status_code, 404)
        with open(os.path.join(self.tmp_dir, "local.log"), encoding="utf-8") as fh:
            log = fh.read()
        self.assertIn("missing CF_S3_SECRET_ACCESS_KEY", log)
        self.assertNotIn(ACCESS_KEY, log)


if __name__ == "__main__":
    unittest.main(verbosity=2)
