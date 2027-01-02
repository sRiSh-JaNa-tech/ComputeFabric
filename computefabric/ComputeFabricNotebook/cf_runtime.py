import base64
import concurrent.futures
import hashlib
import hmac
import inspect
import json
import math
import os
import sys
import textwrap
import time
import uuid

import cloudpickle
import requests


def _send_to_bucket(method: str, url: str, headers: dict = None, body=None):
    """Talk to a storage bucket through a presigned URL.

    Errors do not contain the URL, because its signature gives access to the blob. The
    Head's auth headers must not be added here: they are not for the bucket.
    """
    try:
        resp = requests.request(method, url, headers=headers, data=body, stream=True, timeout=(10, 300))
    except requests.RequestException as e:
        raise RuntimeError(f"Could not reach the blob storage bucket ({type(e).__name__})") from None
    if not resp.ok:
        resp.close()
        what = "Upload to" if method == "PUT" else "Download from"
        raise RuntimeError(f"{what} the blob storage bucket failed (HTTP {resp.status_code})")
    return resp


def _encode_json_safe(val):
    """Encode common Python return values without pickle; raise TypeError if unsupported."""
    if val is None or isinstance(val, (bool, int, str)):
        return val
    if isinstance(val, float):
        if math.isnan(val):
            return {"__cf_type__": "float", "value": "nan"}
        if math.isinf(val):
            return {"__cf_type__": "float", "value": "inf" if val > 0 else "-inf"}
        return val
    if isinstance(val, tuple):
        return {"__cf_type__": "tuple", "items": [_encode_json_safe(x) for x in val]}
    if isinstance(val, set):
        return {"__cf_type__": "set", "items": [_encode_json_safe(x) for x in val]}
    if isinstance(val, list):
        return [_encode_json_safe(x) for x in val]
    if isinstance(val, dict):
        out = {}
        for k, v in val.items():
            if not isinstance(k, str):
                raise TypeError("Non-string dict key")
            out[k] = _encode_json_safe(v)
        return out
    # Version-independent NumPy ndarray envelope (avoids NumPy 2.x <-> 1.26.x pickle incompatibilities)
    try:
        import numpy as np

        if isinstance(val, np.ndarray) and val.dtype != object and val.nbytes <= 16 * 1024 * 1024:
            return {
                "__cf_type__": "ndarray_bytes",
                "dtype": str(val.dtype),
                "shape": list(val.shape),
                "b64": base64.b64encode(np.ascontiguousarray(val).tobytes()).decode("ascii"),
            }
        if isinstance(val, np.generic):
            return _encode_json_safe(val.item())
    except Exception:
        pass
    raise TypeError(f"Unsupported JSON-safe type: {type(val).__name__}")


def _decode_json_safe(val):
    if isinstance(val, dict):
        cf_type = val.get("__cf_type__")
        if cf_type == "float":
            v = val.get("value")
            if v == "nan":
                return float("nan")
            if v == "inf":
                return float("inf")
            if v == "-inf":
                return float("-inf")
        if cf_type == "ndarray_bytes":
            import numpy as np

            raw = base64.b64decode(val["b64"].encode("ascii"))
            return np.frombuffer(raw, dtype=np.dtype(val["dtype"])).reshape(val["shape"]).copy()
        if cf_type == "tuple":
            return tuple(_decode_json_safe(x) for x in val.get("items", []))
        if cf_type == "set":
            return {_decode_json_safe(x) for x in val.get("items", [])}
        return {k: _decode_json_safe(v) for k, v in val.items()}
    if isinstance(val, list):
        return [_decode_json_safe(x) for x in val]
    return val


def _extract_callable_source(fn):
    try:
        src = textwrap.dedent(inspect.getsource(fn))
        return src, getattr(fn, "__name__", None)
    except Exception:
        return None, getattr(fn, "__name__", None)


class RemoteFuture:
    """Represents an asynchronous task running on a ComputeAgent worker container."""

    def __init__(self, future, task_id: str, target: str):
        self._future = future
        self.task_id = task_id
        self.target = target

    def result(self, timeout=None):
        return self._future.result(timeout=timeout)

    def done(self) -> bool:
        return self._future.done()


class ExperimentRun:
    """Context manager for tracking parameters, metrics, and artifacts in ComputeFabric."""

    def __init__(self, runtime, run_data: dict):
        self._runtime = runtime
        self.data = run_data or {}
        self.run_id = self.data.get("id", "")
        self.experiment_id = self.data.get("experimentId", "")
        self.experiment_name = self.data.get("experimentName", "default")
        self.name = self.data.get("name", self.run_id)

    def log_param(self, key: str, value):
        return self._runtime.log_param(key, value, run_id=self.run_id)

    def log_params(self, params: dict):
        return self._runtime.log_params(params, run_id=self.run_id)

    def log_metric(self, key: str, value: float, step: int = 0):
        return self._runtime.log_metric(key, value, step=step, run_id=self.run_id)

    def log_metrics(self, metrics: dict, step: int = 0):
        return self._runtime.log_metrics(metrics, step=step, run_id=self.run_id)

    def log_artifact(self, path_or_bytes, name: str = None, mime_type: str = None):
        return self._runtime.log_artifact(path_or_bytes, name=name, mime_type=mime_type, run_id=self.run_id)

    def end(self, status: str = "finished"):
        return self._runtime.end_run(status=status, run_id=self.run_id)

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        self.end(status="failed" if exc_type is not None else "finished")
        return False


class ComputeFabricRuntime:
    """Cluster-aware distributed execution helpers exposed as `cf` inside notebook cells."""

    def __init__(self, comm_server_url: str, cluster_token: str = ""):
        self.comm_server_url = comm_server_url.rstrip("/")
        self.cluster_token = cluster_token
        self._executor = concurrent.futures.ThreadPoolExecutor(max_workers=32)
        self._active_run_id = None

    def _headers(self):
        return {"X-CF-Token": self.cluster_token} if self.cluster_token else {}

    def cluster_info(self):
        """Return currently connected worker containers and their capacity."""
        resp = requests.get(
            f"{self.comm_server_url}/available",
            headers=self._headers(),
            timeout=5,
        )
        resp.raise_for_status()
        agents = resp.json().get("agents", [])
        summary = []
        for a in agents:
            specs = a.get("specs") or {}
            cpu = specs.get("CPU") or {}
            ram = specs.get("RAM") or {}
            gpus = specs.get("GPU") or []
            summary.append(
                {
                    "nodeId": a.get("nodeId"),
                    "nodeName": a.get("nodeName") or a.get("nodeId"),
                    "origin": a.get("origin", "lan"),
                    "ip": a.get("ip"),
                    "status": a.get("status", "idle"),
                    "activeTasks": a.get("activeTasks", 0),
                    "maxConcurrent": a.get("maxConcurrent", 1),
                    "cores": cpu.get("physicalCores") or cpu.get("cores") or 1,
                    "cpuLoadPercent": cpu.get("loadPercent"),
                    "ramFreeGB": round((ram.get("free") or 0) / (1024 ** 3), 2),
                    "ramTotalGB": round((ram.get("total") or 0) / (1024 ** 3), 2),
                    "gpuCount": len(gpus),
                    "gpus": gpus,
                }
            )
        return summary

    def _decode_remote_result(self, data: dict, field_json: str = "result_json", field_b64: str = "result_b64"):
        if field_json in data and data[field_json] is not None:
            return _decode_json_safe(data[field_json])
        if data.get(field_b64):
            allow_pickle = os.getenv("CF_ALLOW_UNSAFE_PICKLE", "false").strip().lower() == "true"
            if not allow_pickle:
                raise RuntimeError(
                    "Refusing unsafe cloudpickle result deserialization from worker "
                    "(return JSON/tuple/dict types or set CF_ALLOW_UNSAFE_PICKLE=true)"
                )
            sig = data.get("result_sig") or ""
            if self.cluster_token:
                if not sig:
                    raise RuntimeError("Missing HMAC signature on remote pickle result")
                expected = hmac.new(
                    self.cluster_token.encode("utf-8"),
                    data[field_b64].encode("ascii"),
                    hashlib.sha256,
                ).hexdigest()
                if not hmac.compare_digest(sig, expected):
                    raise RuntimeError("Invalid HMAC signature on remote pickle result")
            return cloudpickle.loads(base64.b64decode(data[field_b64].encode("ascii")))
        return None

    def _execute_callable(self, fn, args, kwargs, target="auto", timeout=300, require_gpu=False, task_id=None):
        task_id = task_id or f"cf-submit-{uuid.uuid4().hex[:10]}"
        effective_target = "auto-gpu" if (require_gpu and target == "auto") else target
        fn_source, fn_name = _extract_callable_source(fn)
        payload = {
            "mode": "callable",
            "py_version": f"{sys.version_info.major}.{sys.version_info.minor}",
            "fn_source": fn_source,
            "fn_name": fn_name,
            "fn_b64": base64.b64encode(cloudpickle.dumps(fn)).decode("ascii"),
            "args_b64": base64.b64encode(cloudpickle.dumps(args)).decode("ascii"),
            "kwargs_b64": base64.b64encode(cloudpickle.dumps(kwargs)).decode("ascii"),
        }
        resp = requests.post(
            f"{self.comm_server_url}/execute",
            headers=self._headers(),
            json={
                "type": "execute",
                "nodeId": effective_target,
                "taskId": task_id,
                "payload": payload,
                "timeoutMs": int(timeout * 1000),
                "requireGpu": bool(require_gpu),
            },
            timeout=timeout + 10,
        )
        if resp.status_code == 503:
            if require_gpu:
                raise RuntimeError("No GPU worker nodes connected to execute cf.submit(require_gpu=True)")
            print("[cf] No worker containers connected; executing locally.", flush=True)
            return fn(*args, **kwargs)
        resp.raise_for_status()
        data = resp.json()
        if data.get("output"):
            print(data["output"], end="" if data["output"].endswith("\n") else "\n", flush=True)
        if data.get("error"):
            raise RuntimeError(f"Remote execution error on {data.get('nodeName')}: {data['error']}")
        return self._decode_remote_result(data)

    def submit(self, fn, *args, target="auto", timeout=300, require_gpu=False, **kwargs) -> RemoteFuture:
        """Asynchronously submit a Python callable to an auto-selected or named worker."""
        task_id = f"cf-future-{uuid.uuid4().hex[:10]}"
        fut = self._executor.submit(self._execute_callable, fn, args, kwargs, target, timeout, require_gpu, task_id)
        return RemoteFuture(fut, task_id=task_id, target=target)

    def gather(self, futures, timeout=None):
        """Wait for a list of RemoteFutures and return their results in order."""
        if timeout is None:
            return [f.result() for f in futures]
        deadline = time.monotonic() + float(timeout)
        results = []
        for f in futures:
            remaining = max(0.0, deadline - time.monotonic())
            results.append(f.result(timeout=remaining))
        return results

    def map(
        self,
        fn,
        items,
        chunk_size=None,
        timeout=300,
        fallback_local=True,
        require_gpu=False,
        checkpoint_id=None,
        resume=True,
        max_retries=2,
    ):
        """Distribute `fn(item)` across all connected worker containers in parallel.

        Pass `checkpoint_id="my-sweep"` to persist shard progress in SQLite so interrupted
        or preempted batches resume automatically without re-running finished shards.
        """
        item_list = list(items)
        if not item_list:
            return []

        try:
            workers = self.cluster_info()
        except Exception:
            workers = []

        workers = [w for w in workers if not require_gpu or w.get("gpuCount", 0) > 0]
        if not workers and not checkpoint_id:
            if fallback_local and not require_gpu:
                print("[cf.map] No worker containers connected; executing locally.", flush=True)
                return [fn(x) for x in item_list]
            msg = "No GPU worker nodes connected to distribute cf.map(require_gpu=True)" if require_gpu else "No worker containers connected to distribute cf.map()"
            raise RuntimeError(msg)

        total_slots = max(1, sum(max(1, w.get("maxConcurrent", 1)) for w in workers)) if workers else 1
        if chunk_size is None:
            num_chunks = min(len(item_list), total_slots * 2)
            chunk_size = max(1, math.ceil(len(item_list) / num_chunks))

        chunks = [item_list[i : i + chunk_size] for i in range(0, len(item_list), chunk_size)]
        fn_b64 = base64.b64encode(cloudpickle.dumps(fn)).decode("ascii")
        fn_source, fn_name = _extract_callable_source(fn)
        py_version = f"{sys.version_info.major}.{sys.version_info.minor}"

        batch_id = str(checkpoint_id).strip() if checkpoint_id else f"batch-{uuid.uuid4().hex[:8]}"
        shared_payload = {
            "mode": "map_chunk",
            "py_version": py_version,
            "fn_source": fn_source,
            "fn_name": fn_name,
            "fn_b64": fn_b64,
        }
        batch_tasks = []
        for idx, chunk in enumerate(chunks):
            batch_tasks.append(
                {
                    "taskId": f"cf-map-{batch_id}-{idx}",
                    "type": "execute",
                    "requireGpu": bool(require_gpu),
                    "payload": {
                        "items_b64": base64.b64encode(cloudpickle.dumps(chunk)).decode("ascii"),
                    },
                }
            )

        waves = max(1, math.ceil(len(chunks) / total_slots))
        http_timeout = max(timeout + 30, timeout * waves + 30)
        try:
            resp = requests.post(
                f"{self.comm_server_url}/distribute/batch",
                headers=self._headers(),
                json={
                    "batchId": batch_id,
                    "checkpointId": str(checkpoint_id).strip() if checkpoint_id else None,
                    "resume": bool(resume and checkpoint_id),
                    "sharedPayload": shared_payload,
                    "tasks": batch_tasks,
                    "maxRetries": int(max_retries),
                    "timeoutMs": int(timeout * 1000),
                    "requireGpu": bool(require_gpu),
                },
                timeout=http_timeout,
            )
        except (requests.Timeout, KeyboardInterrupt):
            try:
                requests.post(
                    f"{self.comm_server_url}/interrupt",
                    headers=self._headers(),
                    json={"batchId": batch_id},
                    timeout=5,
                )
            except Exception:
                pass
            raise
        resp.raise_for_status()
        body = resp.json()
        results = body.get("results", [])
        resumed_count = int(body.get("resumedCount", 0) or 0)

        combined = []
        used_nodes = set()
        for r in results:
            if r.get("nodeName"):
                used_nodes.add(r["nodeName"])
            if r.get("output"):
                print(r["output"], end="" if r["output"].endswith("\n") else "\n", flush=True)
            if r.get("error"):
                raise RuntimeError(f"Distributed chunk {r.get('index')} failed: {r['error']}")
            chunk_res = self._decode_remote_result(r)
            combined.extend(chunk_res)

        resume_note = f" ({resumed_count}/{len(chunks)} shards resumed from checkpoint '{batch_id}')" if resumed_count else ""
        print(
            f"[cf.map] Completed {len(item_list)} item(s) across {len(used_nodes)} worker(s): {', '.join(sorted(used_nodes))}{resume_note}",
            flush=True,
        )
        return combined

    # ── Experiment Tracking API ──────────────────────────────────────────────

    def start_run(self, experiment: str = "default", name: str = None, params: dict = None, tags: dict = None) -> ExperimentRun:
        """Start a tracked experiment run (usable as a context manager)."""
        import urllib.parse

        exp_name = str(experiment or "default").strip() or "default"
        encoded = urllib.parse.quote(exp_name, safe="")
        resp = requests.post(
            f"{self.comm_server_url}/experiments/{encoded}/runs",
            headers=self._headers(),
            json={
                "experimentName": exp_name,
                "name": name,
                "params": params or {},
                "tags": tags or {},
                "nodeId": "head",
            },
            timeout=10,
        )
        resp.raise_for_status()
        run_data = resp.json().get("run") or {}
        self._active_run_id = run_data.get("id")
        return ExperimentRun(self, run_data)

    def log_param(self, key: str, value, run_id: str = None):
        return self.log_params({str(key): value}, run_id=run_id)

    def log_params(self, params: dict, run_id: str = None):
        rid = run_id or self._active_run_id
        if not rid:
            raise RuntimeError("No active experiment run. Call cf.start_run() first or pass run_id=...")
        resp = requests.patch(
            f"{self.comm_server_url}/runs/{rid}",
            headers=self._headers(),
            json={"params": params or {}},
            timeout=10,
        )
        resp.raise_for_status()
        return resp.json().get("run")

    def log_metric(self, key: str, value: float, step: int = 0, run_id: str = None):
        rid = run_id or self._active_run_id
        if not rid:
            raise RuntimeError("No active experiment run. Call cf.start_run() first or pass run_id=...")
        resp = requests.post(
            f"{self.comm_server_url}/runs/{rid}/metrics",
            headers=self._headers(),
            json={"key": str(key), "value": float(value), "step": int(step)},
            timeout=10,
        )
        resp.raise_for_status()
        return resp.json()

    def log_metrics(self, metrics: dict, step: int = 0, run_id: str = None):
        rid = run_id or self._active_run_id
        if not rid:
            raise RuntimeError("No active experiment run. Call cf.start_run() first or pass run_id=...")
        batch = [{"key": str(k), "value": float(v), "step": int(step)} for k, v in (metrics or {}).items()]
        resp = requests.post(
            f"{self.comm_server_url}/runs/{rid}/metrics",
            headers=self._headers(),
            json={"metrics": batch},
            timeout=10,
        )
        resp.raise_for_status()
        return resp.json()

    def end_run(self, status: str = "finished", run_id: str = None):
        rid = run_id or self._active_run_id
        if not rid:
            return None
        resp = requests.patch(
            f"{self.comm_server_url}/runs/{rid}",
            headers=self._headers(),
            json={"status": str(status), "finishedAt": int(time.time() * 1000)},
            timeout=10,
        )
        resp.raise_for_status()
        if rid == self._active_run_id:
            self._active_run_id = None
        return resp.json().get("run")

    def list_experiments(self):
        resp = requests.get(f"{self.comm_server_url}/experiments", headers=self._headers(), timeout=10)
        resp.raise_for_status()
        return resp.json().get("experiments", [])

    def list_runs(self, experiment: str = None, limit: int = 100):
        params = {"limit": int(limit)}
        if experiment:
            params["experiment"] = str(experiment)
        resp = requests.get(f"{self.comm_server_url}/runs", headers=self._headers(), params=params, timeout=10)
        resp.raise_for_status()
        return resp.json().get("runs", [])

    # ── Content-Addressed Blob / Artifact Store API ──────────────────────────

    def put_blob(self, path_or_bytes, name: str = None, mime_type: str = None) -> dict:
        """Upload a local file or bytes to the content-addressed blob store.

        The data goes straight to the S3 bucket if the Head has one, otherwise to the Head.
        """
        import io

        if isinstance(path_or_bytes, (bytes, bytearray)):
            source = io.BytesIO(path_or_bytes)
            blob_name = name or "blob.bin"
        else:
            fpath = os.path.realpath(str(path_or_bytes))
            source = open(fpath, "rb")
            blob_name = name or os.path.basename(fpath)
        with source:
            return self._put_blob_stream(source, blob_name, mime_type)

    def _put_blob_stream(self, source, blob_name: str, mime_type: str = None) -> dict:
        import mimetypes

        digest = hashlib.sha256()
        size = 0
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
            size += len(chunk)
        sha = digest.hexdigest()
        source.seek(0)
        # requests sends an empty file with chunked encoding, which has no length.
        body = source if size else b""
        ct = mime_type or mimetypes.guess_type(blob_name)[0] or "application/octet-stream"
        headers = {
            **self._headers(),
            "Content-Type": ct,
            "X-CF-Blob-Name": blob_name,
            "X-CF-SHA256": sha,
        }
        upload = self._presign_upload(sha, size)
        if upload:
            _send_to_bucket("PUT", upload["url"], {**upload["headers"], "Content-Type": ct}, body).close()
            meta = {"sha256": sha, "sizeBytes": size, "name": blob_name, "mimeType": ct}
        else:
            resp = requests.put(
                f"{self.comm_server_url}/blobs/{sha}",
                headers=headers,
                data=body,
                timeout=120,
            )
            resp.raise_for_status()
            meta = resp.json().get("blob") or {"sha256": sha, "sizeBytes": size, "name": blob_name, "mimeType": ct}
        return {
            "__cf_blob__": meta["sha256"],
            "sha256": meta["sha256"],
            "sizeBytes": meta.get("sizeBytes", size),
            "name": meta.get("name", blob_name),
            "mimeType": meta.get("mimeType", ct),
        }

    def _presign_upload(self, sha: str, size: int):
        """A presigned upload, or None if the blob has to go through the Head."""
        resp = requests.post(
            f"{self.comm_server_url}/blobs/presign",
            headers=self._headers(),
            json={"sha256": sha, "sizeBytes": size},
            timeout=10,
        )
        if resp.status_code == 404:  # a Head from before this endpoint existed
            return None
        if resp.status_code == 400:
            raise RuntimeError(resp.json().get("error") or "The Head refused the upload")
        resp.raise_for_status()
        return resp.json().get("upload")

    def get_blob(self, blob_ref, dest_path: str = None, as_bytes: bool = False):
        """Download and SHA-256 verify a blob from the Head store (cached locally)."""
        sha = blob_ref.get("__cf_blob__") or blob_ref.get("sha256") if isinstance(blob_ref, dict) else str(blob_ref)
        sha = str(sha or "").strip().lower()
        if len(sha) != 64:
            raise ValueError(f"Invalid blob reference: {blob_ref!r}")

        cache_dir = os.path.join(os.path.expanduser("~"), ".cache", "computefabric", "blobs")
        os.makedirs(cache_dir, exist_ok=True)
        cache_path = os.path.join(cache_dir, sha)

        if not os.path.isfile(cache_path):
            resp = requests.get(
                f"{self.comm_server_url}/blobs/{sha}",
                headers=self._headers(),
                stream=True,
                timeout=120,
                allow_redirects=False,
            )
            if resp.is_redirect:
                # Followed by hand, so that the cluster token is not sent to the bucket.
                location = requests.compat.urljoin(resp.url, resp.headers["Location"])
                resp.close()
                resp = _send_to_bucket("GET", location)
            resp.raise_for_status()
            tmp_path = f"{cache_path}.{uuid.uuid4().hex[:6]}.tmp"
            h = hashlib.sha256()
            try:
                with open(tmp_path, "wb") as fh:
                    for chunk in resp.iter_content(chunk_size=1024 * 256):
                        if chunk:
                            h.update(chunk)
                            fh.write(chunk)
                actual = h.hexdigest()
                if actual != sha:
                    raise RuntimeError(f"Blob integrity error (expected {sha[:12]}, got {actual[:12]})")
                os.replace(tmp_path, cache_path)
            except Exception:
                if os.path.exists(tmp_path):
                    os.remove(tmp_path)
                raise

        if as_bytes:
            with open(cache_path, "rb") as fh:
                return fh.read()
        if dest_path:
            import shutil as _shutil

            os.makedirs(os.path.dirname(os.path.realpath(dest_path)), exist_ok=True)
            _shutil.copy2(cache_path, dest_path)
            return os.path.realpath(dest_path)
        return cache_path

    def log_artifact(self, path_or_bytes, name: str = None, mime_type: str = None, run_id: str = None) -> dict:
        """Upload a file/bytes as a blob and attach it to an experiment run."""
        rid = run_id or self._active_run_id
        if not rid:
            raise RuntimeError("No active experiment run. Call cf.start_run() first or pass run_id=...")
        blob_ref = self.put_blob(path_or_bytes, name=name, mime_type=mime_type)
        resp = requests.post(
            f"{self.comm_server_url}/runs/{rid}/artifacts",
            headers=self._headers(),
            json={
                "name": blob_ref["name"],
                "blobId": blob_ref["sha256"],
                "sizeBytes": blob_ref["sizeBytes"],
                "sha256": blob_ref["sha256"],
                "mimeType": blob_ref["mimeType"],
            },
            timeout=15,
        )
        resp.raise_for_status()
        return resp.json().get("artifact") or blob_ref

    # ── Sharded Parquet / Data Partition Processing ──────────────────────────

    def map_parquet(self, path_or_glob, fn, checkpoint_id: str = None, timeout: int = 300, fallback_local: bool = True):
        """Distribute per-file Parquet/data processing across workers using content-addressed blobs."""
        import glob as _glob

        if isinstance(path_or_glob, (list, tuple)):
            raw_items = list(path_or_glob)
        else:
            spec = str(path_or_glob)
            if os.path.isdir(spec):
                raw_items = sorted(_glob.glob(os.path.join(spec, "*.parquet")))
            else:
                raw_items = sorted(_glob.glob(spec))
                if not raw_items and os.path.isfile(spec):
                    raw_items = [spec]
        if not raw_items:
            raise FileNotFoundError(f"No Parquet/data files matched: {path_or_glob}")

        shard_refs = []
        for item in raw_items:
            if isinstance(item, dict) and "__cf_blob__" in item:
                shard_refs.append(item)
            else:
                shard_refs.append(self.put_blob(item))

        try:
            workers = self.cluster_info()
        except Exception:
            workers = []

        if not workers and fallback_local and not checkpoint_id:
            print("[cf.map_parquet] No worker containers connected; executing locally.", flush=True)
            return [fn(self.get_blob(ref)) for ref in shard_refs]

        def _run_parquet_shard(shard_ref):
            import builtins as _builtins

            local_cf = getattr(_builtins, "cf", None)
            if local_cf is None:
                raise RuntimeError("ComputeFabric worker runtime `cf` is unavailable in this execution context")
            local_file = local_cf.get_blob(shard_ref)
            return fn(local_file)

        return self.map(
            _run_parquet_shard,
            shard_refs,
            chunk_size=1,
            timeout=timeout,
            fallback_local=False,
            checkpoint_id=checkpoint_id,
        )

    # ── Multi-Node / Multi-GPU PyTorch Coordinator ───────────────────────────

    def torchrun(
        self,
        code_or_fn,
        nodes: str = "@all",
        node_ids=None,
        nproc_per_node=1,
        master_port: int = 29500,
        master_addr: str = "",
        env: dict = None,
        timeout: int = 600,
    ) -> dict:
        """Coordinate a multi-node / multi-GPU PyTorch training script across cluster workers."""
        if callable(code_or_fn):
            src, fn_name = _extract_callable_source(code_or_fn)
            if not src or not fn_name:
                raise ValueError("Could not extract source from callable; pass a Python script string instead.")
            code = f"{src}\n\nif __name__ == '__main__':\n    {fn_name}()\n"
        else:
            code = str(code_or_fn)

        resp = requests.post(
            f"{self.comm_server_url}/orchestrate/torchrun",
            headers=self._headers(),
            json={
                "code": code,
                "target": str(nodes or "@all"),
                "nodeIds": list(node_ids) if node_ids else None,
                "nprocPerNode": nproc_per_node,
                "masterPort": int(master_port),
                "masterAddr": str(master_addr or ""),
                "env": env or {},
                "timeoutSec": int(timeout),
            },
            timeout=int(timeout) + 30,
        )
        data = resp.json()
        for r in data.get("results") or []:
            if r.get("stdout"):
                print(f"[rank {r.get('nodeRank')} @ {r.get('nodeName')}]\n{r['stdout']}", end="", flush=True)
            if r.get("stderr"):
                print(f"[rank {r.get('nodeRank')} stderr @ {r.get('nodeName')}]\n{r['stderr']}", end="", flush=True)
        if resp.status_code >= 400 or data.get("status") != "success":
            raise RuntimeError(data.get("error") or f"torchrun failed: {data}")
        return data

    # ── @cf.remote(...) Zero-Cold-Start / Auto-Burst Decorator ───────────────

    def _find_matching_worker(self, target="auto", require_gpu=False, gpu_mem_gb=0):
        try:
            workers = self.cluster_info()
        except Exception:
            return None
        for w in workers:
            if target not in ("auto", "auto-gpu", "@all", "@gpu"):
                if w.get("nodeId") != target and w.get("nodeName") != target:
                    continue
            if require_gpu or target in ("auto-gpu", "@gpu") or gpu_mem_gb > 0:
                gpus = w.get("gpus") or []
                if not gpus:
                    continue
                if gpu_mem_gb > 0:
                    max_mem_gb = 0.0
                    for g in gpus:
                        mem_mb = g.get("memoryTotalMB") or g.get("memory_total_mb") or 0
                        mem_bytes = g.get("memoryTotal") or g.get("vramTotal") or 0
                        gb = (float(mem_mb) / 1024.0) if mem_mb else (float(mem_bytes) / (1024 ** 3))
                        if gb > max_mem_gb:
                            max_mem_gb = gb
                    if max_mem_gb < float(gpu_mem_gb):
                        continue
            return w
        return None

    def trigger_cloud_burst(self, target: str, idle_stop_min: int = None, wait_sec: int = 30) -> dict:
        payload = {"target": str(target), "waitSec": int(wait_sec)}
        if idle_stop_min is not None:
            payload["idleShutdownMinutes"] = float(idle_stop_min)
        resp = requests.post(
            f"{self.comm_server_url}/cloud-burst/trigger",
            headers=self._headers(),
            json=payload,
            timeout=int(wait_sec) + 15,
        )
        resp.raise_for_status()
        return resp.json()

    def remote(
        self,
        fn=None,
        *,
        target: str = "auto",
        require_gpu: bool = False,
        gpu_mem_gb: float = 0,
        auto_burst: str = None,
        idle_stop_min: float = None,
        timeout: int = 300,
    ):
        """Decorator turning any Python function into a cluster-routed remote callable.

        Usage:
            @cf.remote(require_gpu=True, auto_burst="aws-g5-spot", idle_stop_min=15)
            def train(lr):
                ...

            res = train(1e-3)          # synchronous call
            fut = train.submit(1e-3)   # async RemoteFuture
            out = train.map([1e-3, 1e-4])  # parallel fan-out
        """
        runtime = self

        def _decorate(func):
            def _ensure_target():
                matched = runtime._find_matching_worker(
                    target=target, require_gpu=require_gpu, gpu_mem_gb=gpu_mem_gb
                )
                if matched:
                    return matched["nodeId"] if target not in ("auto", "auto-gpu", "@all", "@gpu") else target
                if auto_burst:
                    burst_info = runtime.trigger_cloud_burst(
                        auto_burst, idle_stop_min=idle_stop_min, wait_sec=30
                    )
                    return burst_info.get("nodeId") or target
                return target

            def _wrapper(*args, **kwargs):
                eff_target = _ensure_target()
                return runtime._execute_callable(
                    func,
                    args,
                    kwargs,
                    target=eff_target,
                    timeout=timeout,
                    require_gpu=bool(require_gpu or gpu_mem_gb > 0),
                )

            def _submit(*args, **kwargs):
                eff_target = _ensure_target()
                return runtime.submit(
                    func,
                    *args,
                    target=eff_target,
                    timeout=timeout,
                    require_gpu=bool(require_gpu or gpu_mem_gb > 0),
                    **kwargs,
                )

            def _map(items, checkpoint_id=None, chunk_size=None):
                _ensure_target()
                return runtime.map(
                    func,
                    items,
                    chunk_size=chunk_size,
                    timeout=timeout,
                    require_gpu=bool(require_gpu or gpu_mem_gb > 0),
                    checkpoint_id=checkpoint_id,
                )

            _wrapper.__name__ = getattr(func, "__name__", "remote_fn")
            _wrapper.__doc__ = getattr(func, "__doc__", None)
            _wrapper.submit = _submit
            _wrapper.map = _map
            _wrapper._cf_original = func
            return _wrapper

        if callable(fn):
            return _decorate(fn)
        return _decorate

    def get_param(self, name: str, default=None):
        """Fetch a Systems Manager parameter (decrypts secrets transparently on Head)."""
        import urllib.parse

        key = str(name or "").strip()
        if not key:
            return default
        encoded = urllib.parse.quote(key, safe="")
        try:
            resp = requests.get(
                f"{self.comm_server_url}/ssm/params/{encoded}/value",
                headers=self._headers(),
                timeout=10,
            )
            if resp.status_code == 404:
                return default
            resp.raise_for_status()
            data = resp.json()
            if data.get("found"):
                return data.get("value")
            return default
        except Exception:
            return default
