"""Blob garbage collection: POST /blobs/gc collects orphaned blobs and nothing else."""

import hashlib
import json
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
from unittest import mock

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NB_DIR = os.path.join(REPO_ROOT, "ComputeFabricNotebook")
if NB_DIR not in sys.path:
    sys.path.insert(0, NB_DIR)

from cf_runtime import ComputeFabricRuntime


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class TestBlobGarbageCollection(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp_dir = tempfile.mkdtemp(prefix="cf-blob-gc-")
        cls.blob_dir = os.path.join(cls.tmp_dir, "blobs")
        cls.comm_port = _free_port()
        cls.token = "blob-gc-token-123456"
        cls.base_url = f"http://127.0.0.1:{cls.comm_port}"
        cls.db_path = os.path.join(cls.tmp_dir, "gc.db")

        comm_entry = os.path.join(REPO_ROOT, "comm_server", "dist", "index.js")
        comm_env = {
            **os.environ,
            "PORT": str(cls.comm_port),
            "PUBLIC_PORT": "0",
            "SQLITE_DB_PATH": cls.db_path,
            "CF_BLOB_DIR": cls.blob_dir,
            "CF_CLUSTER_TOKEN": cls.token,
            "ENABLE_LAN_DISCOVERY": "false",
        }
        cls.comm_proc = subprocess.Popen(
            ["node", comm_entry],
            cwd=os.path.join(REPO_ROOT, "comm_server"),
            env=comm_env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )

        deadline = time.time() + 20
        while time.time() < deadline:
            try:
                req = urllib.request.Request(
                    f"{cls.base_url}/blobs", headers={"X-CF-Token": cls.token}
                )
                urllib.request.urlopen(req, timeout=2)
                break
            except Exception:
                if cls.comm_proc.poll() is not None:
                    raise RuntimeError("comm_server exited during startup")
                time.sleep(0.2)
        else:
            raise RuntimeError("comm_server did not become ready")

        cls.rt = ComputeFabricRuntime(cls.base_url, cluster_token=cls.token)

    @classmethod
    def tearDownClass(cls):
        proc = getattr(cls, "comm_proc", None)
        if proc is not None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except Exception:
                proc.kill()
        shutil.rmtree(cls.tmp_dir, ignore_errors=True)

    # ── helpers ──────────────────────────────────────────────────────────────

    def _gc(self, body):
        req = urllib.request.Request(
            f"{self.base_url}/blobs/gc",
            data=json.dumps(body).encode(),
            headers={"X-CF-Token": self.token, "Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            return json.loads(resp.read().decode())

    def _blob_path(self, sha):
        return os.path.join(self.blob_dir, sha)

    def _gc_audit_events(self):
        req = urllib.request.Request(
            f"{self.base_url}/audit/events?action=blobs_gc&limit=100",
            headers={"X-CF-Token": self.token},
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            return json.loads(resp.read().decode())["events"]

    def _clean_sweep(self):
        return self._gc({"dryRun": False, "olderThanHours": 0})

    def _age(self, sha, seconds):
        old = time.time() - seconds
        for suffix in ("", ".meta.json"):
            p = self._blob_path(sha) + suffix
            if os.path.exists(p):
                os.utime(p, (old, old))

    def _put_orphan(self, payload: bytes) -> str:
        return self.rt.put_blob(payload, name="orphan.bin")["sha256"]

    # ── tests ────────────────────────────────────────────────────────────────

    def test_dry_run_reports_but_deletes_nothing(self):
        sha = self._put_orphan(b"dry-run orphan payload")
        self._age(sha, 3 * 24 * 3600)

        out = self._gc({"dryRun": True, "olderThanHours": 1})
        self.assertTrue(out["dryRun"])
        self.assertIn(sha, out["candidates"])
        self.assertEqual(out["deletedCount"], 0)
        self.assertTrue(os.path.exists(self._blob_path(sha)), "dry run deleted a blob")

    def test_referenced_blob_is_never_collected(self):
        payload = b"referenced artifact payload"
        with self.rt.start_run(experiment="gc-exp", name="gc-run") as run:
            art = run.log_artifact(payload, name="model.pt")
        sha = art["sha256"]
        self._age(sha, 30 * 24 * 3600)

        out = self._gc({"dryRun": False, "olderThanHours": 1})
        self.assertNotIn(sha, out["candidates"])
        self.assertTrue(os.path.exists(self._blob_path(sha)), "collected a referenced blob")

    def test_partial_upload_without_metadata_is_collected(self):
        # An upload that died before its .meta.json was written leaves a bare
        # sha file that listBlobs() never returns. GC has to see it too.
        self._clean_sweep()
        sha = hashlib.sha256(b"partial upload payload").hexdigest()
        path = self._blob_path(sha)
        with open(path, "wb") as fh:
            fh.write(b"partial")
        self.assertFalse(os.path.exists(path + ".meta.json"))
        self._age(sha, 3 * 24 * 3600)

        out = self._gc({"dryRun": False, "olderThanHours": 1})
        self.assertEqual(out["deletedCount"], 1)
        self.assertIn(sha, out["candidates"])
        self.assertFalse(os.path.exists(path), "partial upload file survived collection")

    def test_dry_run_must_be_boolean(self):
        req = urllib.request.Request(
            f"{self.base_url}/blobs/gc",
            data=json.dumps({"dryRun": 1}).encode(),
            headers={"X-CF-Token": self.token, "Content-Type": "application/json"},
            method="POST",
        )
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(req, timeout=10)
        self.assertEqual(ctx.exception.code, 400)

    def test_one_audit_event_per_real_sweep(self):
        before = len(self._gc_audit_events())
        self._gc({"dryRun": True, "olderThanHours": 1})
        self.assertEqual(len(self._gc_audit_events()), before, "dry run wrote an audit event")
        self._gc({"dryRun": False, "olderThanHours": 1})
        after = self._gc_audit_events()
        self.assertEqual(len(after), before + 1, "real sweep did not write exactly one audit event")
        self.assertTrue(self._gc({"dryRun": False, "olderThanHours": 1})["auditLogged"])
        # The ops audit view filters on ok/denied/error.
        self.assertEqual(self._gc_audit_events()[0]["outcome"], "ok")

    def test_null_or_coerced_older_than_hours_keeps_the_grace_window(self):
        # null is what a client sends for "not set". It must not shrink the
        # window to zero: that deletes blobs mid-upload.
        # null is "not set", so it takes the default window.
        sha = self._put_orphan(b"fresh payload for null")
        out = self._gc({"dryRun": False, "olderThanHours": None})
        self.assertEqual(out["olderThanHours"], 24)
        self.assertTrue(os.path.exists(self._blob_path(sha)), "null dropped the grace window")

        # Everything that is not a valid window is refused rather than coerced.
        for value in ([], "abc", True, {}, -1, -0.5):
            with self.subTest(value=value):
                sha = self._put_orphan(b"fresh payload " + repr(value).encode())
                req = urllib.request.Request(
                    f"{self.base_url}/blobs/gc",
                    data=json.dumps({"dryRun": False, "olderThanHours": value}).encode(),
                    headers={"X-CF-Token": self.token, "Content-Type": "application/json"},
                    method="POST",
                )
                with self.assertRaises(urllib.error.HTTPError) as ctx:
                    urllib.request.urlopen(req, timeout=10)
                self.assertEqual(ctx.exception.code, 400)
                self.assertTrue(
                    os.path.exists(self._blob_path(sha)),
                    f"olderThanHours={value!r} was coerced and deleted a fresh blob",
                )

    def test_dry_run_reports_reclaimable_bytes(self):
        self._clean_sweep()
        payload = b"reclaimable payload " * 10
        sha = self._put_orphan(payload)
        self._age(sha, 3 * 24 * 3600)

        out = self._gc({"dryRun": True, "olderThanHours": 1})
        self.assertEqual(out["deletedCount"], 0)
        self.assertEqual(out["reclaimedBytes"], len(payload))
        self.assertEqual(out["candidates"], [sha])

    def test_blob_referenced_only_by_a_shard_result_is_kept(self):
        sha = self._put_orphan(b"shard input payload")
        with self.rt.start_run(experiment="gc-shard", name="shard-run") as run:
            run_id = run.run_id
        # A batch shard can hand a blob ref back in result_json without ever
        # writing a run_artifacts row.
        import sqlite3

        conn = sqlite3.connect(self.db_path)
        try:
            conn.execute(
                "INSERT OR REPLACE INTO batch_shards "
                "(batch_id, shard_index, task_id, status, result_json, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                ("batch-1", 0, "task-1", "done", json.dumps({"output_blob": sha}), int(time.time() * 1000)),
            )
            conn.commit()
        finally:
            conn.close()
        self._age(sha, 3 * 24 * 3600)

        out = self._gc({"dryRun": False, "olderThanHours": 1})
        self.assertNotIn(sha, out["candidates"])
        self.assertTrue(os.path.exists(self._blob_path(sha)), "collected a shard input")

    def test_young_orphan_is_skipped(self):
        # A blob whose upload finished but whose run_artifacts row has not been
        # written yet looks orphaned. The grace window is what keeps it alive.
        sha = self._put_orphan(b"mid-upload payload")

        out = self._gc({"dryRun": False, "olderThanHours": 1})
        self.assertNotIn(sha, out["candidates"])
        self.assertTrue(os.path.exists(self._blob_path(sha)), "collected a blob inside the grace window")

    def test_old_orphan_is_collected_once(self):
        # Clear orphans left behind by earlier tests so the count below is ours.
        self._clean_sweep()
        sha = self._put_orphan(b"old orphan payload")
        self._age(sha, 3 * 24 * 3600)

        out = self._gc({"dryRun": False, "olderThanHours": 1})
        self.assertEqual(out["deletedCount"], 1)
        self.assertGreater(out["reclaimedBytes"], 0)
        self.assertIn(sha, out["sample"])
        self.assertFalse(os.path.exists(self._blob_path(sha)), "orphan survived collection")

        again = self._gc({"dryRun": False, "olderThanHours": 1})
        self.assertEqual(again["deletedCount"], 0)


if __name__ == "__main__":
    unittest.main()


class TestBlobGcRbac(unittest.TestCase):
    """The Flask proxy is the only place a role is checked for a sweep."""

    def test_developer_and_viewer_cannot_trigger_a_sweep(self):
        import main as nb_main

        saved = {k: os.environ.get(k) for k in ("CF_DEVELOPER_TOKENS", "CF_VIEWER_TOKENS")}
        try:
            os.environ["CF_DEVELOPER_TOKENS"] = "gc-dev-token"
            os.environ["CF_VIEWER_TOKENS"] = "gc-view-token"
            client = nb_main.app.test_client()
            for token in ("gc-dev-token", "gc-view-token"):
                with self.subTest(token=token):
                    resp = client.post(
                        "/api/blobs/gc",
                        json={"dryRun": True},
                        headers={"X-CF-Notebook-Token": token},
                    )
                    self.assertEqual(resp.status_code, 403)
        finally:
            for key, value in saved.items():
                if value is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = value

class TestBlobGcProxyValidation(unittest.TestCase):
    """The proxy rejects bodies the CommServer would only half-understand."""

    def _client(self):
        import main as nb_main

        return nb_main, nb_main.app.test_client(), nb_main.NOTEBOOK_SESSION_TOKEN

    def test_non_object_body_is_rejected(self):
        _, client, token = self._client()
        for body in ([], ["dryRun"], "text"):
            with self.subTest(body=body):
                resp = client.post(
                    "/api/blobs/gc",
                    json=body,
                    headers={"X-CF-Notebook-Token": token},
                )
                self.assertEqual(resp.status_code, 400, resp.get_data(as_text=True))

    def test_non_finite_or_negative_hours_are_rejected(self):
        _, client, token = self._client()
        for hours in (float("nan"), float("inf"), -1):
            with self.subTest(hours=hours):
                resp = client.post(
                    "/api/blobs/gc",
                    data=json.dumps({"olderThanHours": hours}),
                    content_type="application/json",
                    headers={"X-CF-Notebook-Token": token},
                )
                self.assertEqual(resp.status_code, 400, resp.get_data(as_text=True))

    def test_null_hours_is_treated_as_not_set(self):
        # A valid body reaches the CommServer; null must not become a 400 here.
        nb_main, client, token = self._client()
        with mock.patch.object(nb_main, "_proxy_comm", return_value=("ok", 200)) as proxy:
            resp = client.post(
                "/api/blobs/gc",
                json={"dryRun": True, "olderThanHours": None},
                headers={"X-CF-Notebook-Token": token},
            )
        self.assertNotEqual(resp.status_code, 400)
        self.assertEqual(proxy.call_args.kwargs["json_body"], {"dryRun": True})
