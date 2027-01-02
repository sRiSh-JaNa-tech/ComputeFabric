import base64
import concurrent.futures
import hashlib
import hmac
import http.client
import inspect
import math
import os
import sys
import textwrap
import time
import urllib.error
import urllib.request
import uuid

import cloudpickle


def _open_bucket_url(method: str, url: str, headers: dict = None, body=None):
    """Talk to a storage bucket through a presigned URL.

    Errors do not contain the URL, because its signature gives access to the blob.
    """
    what = "Upload to" if method == "PUT" else "Download from"
    try:
        request = urllib.request.Request(url, data=body, headers=headers or {}, method=method)
        return urllib.request.urlopen(request, timeout=300)
    except urllib.error.HTTPError as e:
        e.close()
        raise RuntimeError(f"{what} the blob storage bucket failed (HTTP {e.code})") from None
    except (OSError, http.client.HTTPException) as e:
        raise RuntimeError(f"Could not reach the blob storage bucket ({type(e).__name__})") from None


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


def _decode_remote_result(data: dict):
    if "result_json" in data and data["result_json"] is not None:
        return _decode_json_safe(data["result_json"])
    if data.get("result_b64"):
        if os.getenv("CF_ALLOW_UNSAFE_PICKLE", "false").strip().lower() != "true":
            raise RuntimeError(
                "Refusing unsafe cloudpickle result deserialization "
                "(return JSON/tuple/dict/ndarray types or set CF_ALLOW_UNSAFE_PICKLE=true)"
            )
        token = (os.getenv("CF_CLUSTER_TOKEN") or "").strip()
        sig = data.get("result_sig") or ""
        if token:
            if not sig:
                raise RuntimeError("Missing HMAC signature on remote pickle result")
            expected = hmac.new(
                token.encode("utf-8"),
                data["result_b64"].encode("ascii"),
                hashlib.sha256,
            ).hexdigest()
            if not hmac.compare_digest(sig, expected):
                raise RuntimeError("Invalid HMAC signature on remote pickle result")
        return cloudpickle.loads(base64.b64decode(data["result_b64"].encode("ascii")))
    return None


def _extract_callable_source(fn):
    try:
        src = textwrap.dedent(inspect.getsource(fn))
        return src, getattr(fn, "__name__", None)
    except Exception:
        return None, getattr(fn, "__name__", None)


class WorkerRemoteFuture:
    """Represents an asynchronous task dispatched through the Head CommServer."""

    def __init__(self, future, task_id: str, target: str):
        self._future = future
        self.task_id = task_id
        self.target = target

    def result(self, timeout=None):
        return self._future.result(timeout=timeout)

    def done(self) -> bool:
        return self._future.done()


class WorkerExperimentRun:
    """Context manager for logging parameters & metrics from remote workers via Head RPC."""

    def __init__(self, runtime, run_data: dict):
        self._runtime = runtime
        self.data = run_data or {}
        self.run_id = self.data.get("id", "")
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


class WorkerComputeFabricRuntime:
    """Provides `cf.map`, `cf.submit`, `cf.gather`, `cf.start_run`, and `cf.cluster_info` inside worker cells."""

    def __init__(self, rpc_call):
        self._rpc_call = rpc_call
        self._executor = concurrent.futures.ThreadPoolExecutor(max_workers=32)
        self._active_run_id = None

    def cluster_info(self):
        resp = self._rpc_call("cluster_info", {}, timeout=10)
        agents = resp.get("agents", [])
        summary = []
        for a in agents:
            specs = a.get("specs") or {}
            cpu = specs.get("CPU") or {}
            ram = specs.get("RAM") or {}
            summary.append(
                {
                    "nodeId": a.get("nodeId"),
                    "nodeName": a.get("nodeName") or a.get("nodeId"),
                    "ip": a.get("ip"),
                    "status": a.get("status", "idle"),
                    "activeTasks": a.get("activeTasks", 0),
                    "maxConcurrent": a.get("maxConcurrent", 1),
                    "cores": cpu.get("physicalCores") or cpu.get("cores") or 1,
                    "cpuLoadPercent": cpu.get("loadPercent"),
                    "ramFreeGB": round((ram.get("free") or 0) / (1024 ** 3), 2),
                    "ramTotalGB": round((ram.get("total") or 0) / (1024 ** 3), 2),
                }
            )
        return summary

    def get_param(self, name: str, default=None):
        """Fetch a parameter or secret from ComputeFabric Systems Manager Parameter Store."""
        key = str(name or "").strip()
        if not key:
            return default
        try:
            resp = self._rpc_call("get_param", {"name": key}, timeout=10)
            if isinstance(resp, dict) and resp.get("found"):
                return resp.get("value")
            return default
        except Exception:
            return default

    def _execute_callable(self, fn, args, kwargs, target="auto", timeout=300, task_id=None):
        task_id = task_id or f"cf-submit-{uuid.uuid4().hex[:10]}"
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
        data = self._rpc_call(
            "execute",
            {
                "type": "execute",
                "nodeId": target,
                "taskId": task_id,
                "payload": payload,
                "timeoutMs": int(timeout * 1000),
            },
            timeout=timeout + 15,
        )
        if data.get("output"):
            print(data["output"], end="" if data["output"].endswith("\n") else "\n", flush=True)
        if data.get("error"):
            raise RuntimeError(f"Remote execution error on {data.get('nodeName')}: {data['error']}")
        return _decode_remote_result(data)

    def submit(self, fn, *args, target="auto", timeout=300, **kwargs) -> WorkerRemoteFuture:
        task_id = f"cf-future-{uuid.uuid4().hex[:10]}"
        fut = self._executor.submit(self._execute_callable, fn, args, kwargs, target, timeout, task_id)
        return WorkerRemoteFuture(fut, task_id=task_id, target=target)

    def gather(self, futures, timeout=None):
        if timeout is None:
            return [f.result() for f in futures]
        deadline = time.monotonic() + float(timeout)
        results = []
        for f in futures:
            results.append(f.result(timeout=max(0.0, deadline - time.monotonic())))
        return results

    def map(self, fn, items, chunk_size=None, timeout=300, require_gpu=False, checkpoint_id=None, resume=True):
        item_list = list(items)
        if not item_list:
            return []

        workers = self.cluster_info()
        if not workers:
            if require_gpu:
                raise RuntimeError("No GPU worker nodes connected for cf.map(require_gpu=True)")
            return [fn(x) for x in item_list]

        total_slots = max(1, sum(max(1, w.get("maxConcurrent", 1)) for w in workers))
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
        batch_tasks = [
            {
                "taskId": f"cf-map-{uuid.uuid4().hex[:8]}-{idx}",
                "type": "execute",
                "payload": {
                    "items_b64": base64.b64encode(cloudpickle.dumps(chunk)).decode("ascii"),
                },
            }
            for idx, chunk in enumerate(chunks)
        ]

        waves = max(1, math.ceil(len(chunks) / total_slots))
        body = self._rpc_call(
            "distribute_batch",
            {
                "batchId": batch_id,
                "sharedPayload": shared_payload,
                "tasks": batch_tasks,
                "maxRetries": 2,
                "timeoutMs": int(timeout * 1000),
                "requireGpu": bool(require_gpu),
                "checkpoint": bool(checkpoint_id),
                "resume": bool(resume),
            },
            timeout=max(timeout + 30, timeout * waves + 30),
        )
        results = body.get("results", [])
        combined = []
        used_nodes = set()
        for r in results:
            if r.get("nodeName"):
                used_nodes.add(r["nodeName"])
            if r.get("output"):
                print(r["output"], end="" if r["output"].endswith("\n") else "\n", flush=True)
            if r.get("error"):
                raise RuntimeError(f"Distributed chunk {r.get('index')} failed: {r['error']}")
            chunk_res = _decode_remote_result(r)
            combined.extend(chunk_res)

        print(
            f"[cf.map] Completed {len(item_list)} item(s) across {len(used_nodes)} worker(s): {', '.join(sorted(used_nodes))}",
            flush=True,
        )
        return combined

    def start_run(self, experiment: str = "default", name: str = None, params: dict = None, tags: dict = None):
        resp = self._rpc_call(
            "exp_start_run",
            {
                "experiment": str(experiment or "default"),
                "name": name,
                "params": params or {},
                "tags": tags or {},
            },
            timeout=15,
        )
        run_data = resp.get("run") or {}
        self._active_run_id = run_data.get("id")
        return WorkerExperimentRun(self, run_data)

    def log_param(self, key: str, value, run_id: str = None):
        return self.log_params({str(key): value}, run_id=run_id)

    def log_params(self, params: dict, run_id: str = None):
        rid = run_id or self._active_run_id
        if not rid:
            raise RuntimeError("No active experiment run. Call cf.start_run() or pass run_id=...")
        return self._rpc_call("exp_log_params", {"runId": rid, "params": params or {}}, timeout=15)

    def log_metric(self, key: str, value: float, step: int = 0, run_id: str = None):
        rid = run_id or self._active_run_id
        if not rid:
            raise RuntimeError("No active experiment run. Call cf.start_run() or pass run_id=...")
        return self._rpc_call(
            "exp_log_metric",
            {"runId": rid, "key": str(key), "value": float(value), "step": int(step)},
            timeout=15,
        )

    def log_metrics(self, metrics: dict, step: int = 0, run_id: str = None):
        rid = run_id or self._active_run_id
        if not rid:
            raise RuntimeError("No active experiment run. Call cf.start_run() or pass run_id=...")
        batch = [{"key": str(k), "value": float(v), "step": int(step)} for k, v in (metrics or {}).items()]
        return self._rpc_call("exp_log_metric", {"runId": rid, "metrics": batch}, timeout=15)

    def end_run(self, status: str = "finished", run_id: str = None):
        rid = run_id or self._active_run_id
        if not rid:
            return None
        res = self._rpc_call("exp_end_run", {"runId": rid, "status": str(status)}, timeout=15)
        if rid == self._active_run_id:
            self._active_run_id = None
        return res

    def put_blob(self, path_or_bytes, name: str = None, mime_type: str = None) -> dict:
        """Upload bytes or a local file to the content-addressed blob store.

        The data goes straight to the S3 bucket if the Head has one, otherwise to the Head over RPC.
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
        digest = hashlib.sha256()
        size = 0
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
            size += len(chunk)
        sha = digest.hexdigest()
        source.seek(0)
        try:
            upload = self._rpc_call("blob_presign", {"sha256": sha, "sizeBytes": size}, timeout=15).get("upload")
        except RuntimeError as e:
            if "Unknown cf_rpc action" not in str(e):
                raise
            upload = None  # a Head from before this action existed
        if upload:
            ct = mime_type or "application/octet-stream"
            _open_bucket_url("PUT", upload["url"], {**upload["headers"], "Content-Type": ct}, source).close()
            return {"__cf_blob__": sha, "sha256": sha, "sizeBytes": size, "name": blob_name, "mimeType": ct}

        raw = source.read()
        resp = self._rpc_call(
            "blob_put",
            {
                "dataB64": base64.b64encode(raw).decode("ascii"),
                "expectedSha256": sha,
                "name": blob_name,
                "mimeType": mime_type or "application/octet-stream",
            },
            timeout=60,
        )
        meta = resp.get("blob") or {"sha256": sha, "sizeBytes": len(raw), "name": blob_name}
        return {
            "__cf_blob__": meta["sha256"],
            "sha256": meta["sha256"],
            "sizeBytes": meta.get("sizeBytes", len(raw)),
            "name": meta.get("name", blob_name),
            "mimeType": meta.get("mimeType", mime_type or "application/octet-stream"),
        }

    def log_artifact(self, path_or_bytes, name: str = None, mime_type: str = None, run_id: str = None) -> dict:
        """Upload bytes or a local file as a blob and attach it to an experiment run via Head RPC."""
        rid = run_id or self._active_run_id
        if not rid:
            raise RuntimeError("No active experiment run. Call cf.start_run() or pass run_id=...")
        blob_ref = self.put_blob(path_or_bytes, name=name, mime_type=mime_type)
        resp = self._rpc_call(
            "exp_log_artifact",
            {
                "runId": rid,
                "name": blob_ref["name"],
                "blobId": blob_ref["sha256"],
                "sizeBytes": blob_ref["sizeBytes"],
                "sha256": blob_ref["sha256"],
                "mimeType": blob_ref.get("mimeType", mime_type or "application/octet-stream"),
            },
            timeout=20,
        )
        return resp.get("artifact") or blob_ref

    def get_blob(self, blob_ref, dest_path: str = None, as_bytes: bool = False):
        """Fetch and SHA-256 verify a blob from Head (cached on local disk)."""
        sha = blob_ref.get("__cf_blob__") or blob_ref.get("sha256") if isinstance(blob_ref, dict) else str(blob_ref)
        sha = str(sha or "").strip().lower()
        if len(sha) != 64:
            raise ValueError(f"Invalid blob reference: {blob_ref!r}")

        cache_dir = os.path.join(os.path.expanduser("~"), ".cache", "computefabric", "blobs")
        os.makedirs(cache_dir, exist_ok=True)
        cache_path = os.path.join(cache_dir, sha)

        if not os.path.isfile(cache_path):
            resp = self._rpc_call("blob_get", {"sha256": sha}, timeout=60)
            if resp.get("downloadUrl"):
                source = _open_bucket_url("GET", resp["downloadUrl"])
            else:
                import io

                source = io.BytesIO(base64.b64decode(str(resp.get("dataB64") or "").encode("ascii")))
            tmp_path = f"{cache_path}.{uuid.uuid4().hex[:6]}.tmp"
            digest = hashlib.sha256()
            try:
                with source, open(tmp_path, "wb") as fh:
                    for chunk in iter(lambda: source.read(1024 * 256), b""):
                        digest.update(chunk)
                        fh.write(chunk)
                actual = digest.hexdigest()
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
