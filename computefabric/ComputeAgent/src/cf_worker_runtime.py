import base64
import concurrent.futures
import hashlib
import hmac
import inspect
import math
import os
import sys
import textwrap
import time
import uuid

import cloudpickle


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


class WorkerComputeFabricRuntime:
    """Provides `cf.map`, `cf.submit`, `cf.gather`, and `cf.cluster_info` inside worker cells."""

    def __init__(self, rpc_call):
        self._rpc_call = rpc_call
        self._executor = concurrent.futures.ThreadPoolExecutor(max_workers=32)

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

    def map(self, fn, items, chunk_size=None, timeout=300):
        item_list = list(items)
        if not item_list:
            return []

        workers = self.cluster_info()
        if not workers:
            return [fn(x) for x in item_list]

        total_slots = max(1, sum(max(1, w.get("maxConcurrent", 1)) for w in workers))
        if chunk_size is None:
            num_chunks = min(len(item_list), total_slots * 2)
            chunk_size = max(1, math.ceil(len(item_list) / num_chunks))

        chunks = [item_list[i : i + chunk_size] for i in range(0, len(item_list), chunk_size)]
        fn_b64 = base64.b64encode(cloudpickle.dumps(fn)).decode("ascii")
        fn_source, fn_name = _extract_callable_source(fn)
        py_version = f"{sys.version_info.major}.{sys.version_info.minor}"
        batch_id = f"batch-{uuid.uuid4().hex[:8]}"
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
