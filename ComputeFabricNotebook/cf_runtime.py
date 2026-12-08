import base64
import concurrent.futures
import inspect
import math
import sys
import textwrap
import uuid

import cloudpickle
import requests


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


class ComputeFabricRuntime:
    """Cluster-aware distributed execution helpers exposed as `cf` inside notebook cells."""

    def __init__(self, comm_server_url: str, cluster_token: str = ""):
        self.comm_server_url = comm_server_url.rstrip("/")
        self.cluster_token = cluster_token
        self._executor = concurrent.futures.ThreadPoolExecutor(max_workers=32)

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

    def _execute_callable(self, fn, args, kwargs, target="auto", timeout=300, require_gpu=False):
        task_id = f"cf-submit-{uuid.uuid4().hex[:10]}"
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
            print("[cf] No worker containers connected; executing locally.", flush=True)
            return fn(*args, **kwargs)
        resp.raise_for_status()
        data = resp.json()
        if data.get("output"):
            print(data["output"], end="" if data["output"].endswith("\n") else "\n", flush=True)
        if data.get("error"):
            raise RuntimeError(f"Remote execution error on {data.get('nodeName')}: {data['error']}")
        if data.get("result_b64"):
            return cloudpickle.loads(base64.b64decode(data["result_b64"].encode("ascii")))
        return None

    def submit(self, fn, *args, target="auto", timeout=300, require_gpu=False, **kwargs) -> RemoteFuture:
        """Asynchronously submit a Python callable to an auto-selected or named worker."""
        task_id = f"cf-future-{uuid.uuid4().hex[:10]}"
        fut = self._executor.submit(self._execute_callable, fn, args, kwargs, target, timeout, require_gpu)
        return RemoteFuture(fut, task_id=task_id, target=target)

    def gather(self, futures, timeout=None):
        """Wait for a list of RemoteFutures and return their results in order."""
        return [f.result(timeout=timeout) for f in futures]

    def map(self, fn, items, chunk_size=None, timeout=300, fallback_local=True, require_gpu=False):
        """Distribute `fn(item)` across all connected worker containers in parallel."""
        item_list = list(items)
        if not item_list:
            return []

        try:
            workers = self.cluster_info()
        except Exception:
            workers = []

        workers = [w for w in workers if not require_gpu or w.get("gpuCount", 0) > 0]
        if not workers:
            if fallback_local and not require_gpu:
                print("[cf.map] No worker containers connected; executing locally.", flush=True)
                return [fn(x) for x in item_list]
            msg = "No GPU worker nodes connected to distribute cf.map(require_gpu=True)" if require_gpu else "No worker containers connected to distribute cf.map()"
            raise RuntimeError(msg)

        total_slots = max(1, sum(max(1, w.get("maxConcurrent", 1)) for w in workers))
        if chunk_size is None:
            num_chunks = min(len(item_list), total_slots * 2)
            chunk_size = max(1, math.ceil(len(item_list) / num_chunks))

        chunks = [item_list[i : i + chunk_size] for i in range(0, len(item_list), chunk_size)]
        fn_b64 = base64.b64encode(cloudpickle.dumps(fn)).decode("ascii")
        fn_source, fn_name = _extract_callable_source(fn)
        py_version = f"{sys.version_info.major}.{sys.version_info.minor}"

        batch_id = f"batch-{uuid.uuid4().hex[:8]}"
        batch_tasks = []
        for idx, chunk in enumerate(chunks):
            batch_tasks.append(
                {
                    "taskId": f"cf-map-{uuid.uuid4().hex[:8]}-{idx}",
                    "type": "execute",
                    "requireGpu": bool(require_gpu),
                    "payload": {
                        "mode": "map_chunk",
                        "py_version": py_version,
                        "fn_source": fn_source,
                        "fn_name": fn_name,
                        "fn_b64": fn_b64,
                        "items_b64": base64.b64encode(cloudpickle.dumps(chunk)).decode("ascii"),
                    },
                }
            )

        resp = requests.post(
            f"{self.comm_server_url}/distribute/batch",
            headers=self._headers(),
            json={
                "batchId": batch_id,
                "tasks": batch_tasks,
                "maxRetries": 2,
                "timeoutMs": int(timeout * 1000),
                "requireGpu": bool(require_gpu),
            },
            timeout=timeout + 15,
        )
        resp.raise_for_status()
        body = resp.json()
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
            chunk_res = cloudpickle.loads(base64.b64decode(r["result_b64"].encode("ascii")))
            combined.extend(chunk_res)

        print(
            f"[cf.map] Completed {len(item_list)} item(s) across {len(used_nodes)} worker(s): {', '.join(sorted(used_nodes))}",
            flush=True,
        )
        return combined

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
