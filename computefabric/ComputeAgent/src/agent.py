import ast
import asyncio
import concurrent.futures
import concurrent.futures.process
import gc
import hashlib
import hmac
import ipaddress
import multiprocessing
import queue
import re
import secrets
import subprocess
import urllib.parse
import urllib.request

import cloudpickle
import psutil
from IPython.core.interactiveshell import InteractiveShell
from traitlets.config import Config

try:
    from .cf_worker_runtime import WorkerComputeFabricRuntime
    from .dist_worker import run_distributed_callable
    from .imports import *
    from .ops_handlers import (
        UPDATE_EXIT_CODE,
        handle_patch_apply,
        handle_patch_scan,
        handle_ssm_action,
        handle_ssm_run,
    )
except ImportError:
    from cf_worker_runtime import WorkerComputeFabricRuntime
    from dist_worker import run_distributed_callable
    from imports import *
    from ops_handlers import (
        UPDATE_EXIT_CODE,
        handle_patch_apply,
        handle_patch_scan,
        handle_ssm_action,
        handle_ssm_run,
    )

load_dotenv()

agent_log_fd = os.dup(1)


def agent_log(*args, **kwargs):
    msg = " ".join(map(str, args))
    try:
        os.write(agent_log_fd, (msg + "\n").encode("utf-8"))
    except Exception:
        pass


app = Flask(__name__)

# In-memory state mimicking a Jupyter kernel
kernel_globals = {}
jupyter_shell = None
pending_rpcs = {}
pending_rpc_lock = threading.Lock()


def _cf_rpc_call(action: str, payload: dict, timeout: float = 310):
    ws = state.active_ws
    if not ws or not state.is_connected:
        raise RuntimeError("Worker is not connected to Head CommServer.")
    request_id = f"rpc-{secrets.token_hex(8)}"
    reply_q = queue.Queue(maxsize=1)
    with pending_rpc_lock:
        pending_rpcs[request_id] = reply_q
    try:
        ws_send_json(
            ws,
            {
                "type": "cf_rpc",
                "requestId": request_id,
                "action": action,
                "payload": payload,
            },
        )
        resp = reply_q.get(timeout=timeout)
        status_code = resp.get("statusCode", 200)
        body = resp.get("body") or {}
        if status_code >= 400:
            raise RuntimeError(body.get("error") or f"Cluster RPC failed ({status_code})")
        return body
    finally:
        with pending_rpc_lock:
            pending_rpcs.pop(request_id, None)


cf_worker_runtime = WorkerComputeFabricRuntime(_cf_rpc_call)


def _disabled_input(prompt=""):
    raise RuntimeError(
        "Interactive input() is disabled in remote notebook execution to prevent thread blocking."
    )


def _create_jupyter_shell(user_ns):
    cfg = Config()
    cfg.InteractiveShell.colors = "nocolor"
    cfg.HistoryManager.enabled = False
    shell = InteractiveShell(config=cfg, user_ns=user_ns)
    shell.showtraceback = lambda *a, **kw: None
    shell.showsyntaxerror = lambda *a, **kw: None
    shell.displayhook.write_output_prompt = lambda: None
    return shell


def _init_kernel_globals():
    global kernel_globals, jupyter_shell
    kernel_globals.clear()
    jupyter_shell = _create_jupyter_shell(kernel_globals)
    kernel_globals["input"] = _disabled_input
    kernel_globals["cf"] = cf_worker_runtime


_init_kernel_globals()

_SKIP_TYPES = (
    types.ModuleType,
    types.FunctionType,
    types.BuiltinFunctionType,
    types.MethodType,
    type,
    WorkerComputeFabricRuntime,
)
_SKIP_KEYS = {"input", "builtins", "__builtins__", "cf", "In", "Out", "get_ipython", "exit", "quit", "open"}


def _is_cacheable(key: str, val) -> bool:
    if key.startswith("_"):
        return False
    if key in _SKIP_KEYS:
        return False
    if isinstance(val, _SKIP_TYPES):
        return False
    return True


def _serialize(val):
    """Serialize a Python value into a JSON-safe typed envelope."""
    if isinstance(val, (int, float, str, bool, type(None))):
        return val
    if isinstance(val, list):
        try:
            json.dumps(val)
            return val
        except (TypeError, ValueError):
            return {"__cf_type__": "list", "__cf_data__": [_serialize(x) for x in val]}

    if isinstance(val, dict):
        try:
            json.dumps(val)
            return val
        except (TypeError, ValueError):
            return {
                "__cf_type__": "dict",
                "__cf_data__": {str(k): _serialize(v) for k, v in val.items()},
            }

    try:
        import pandas as pd

        if isinstance(val, pd.DataFrame):
            return {
                "__cf_type__": "dataframe",
                "__cf_data__": val.to_json(orient="split"),
                "__cf_columns__": list(val.columns),
                "__cf_dtypes__": {c: str(val[c].dtype) for c in val.columns},
            }
        if isinstance(val, pd.Series):
            return {
                "__cf_type__": "series",
                "__cf_data__": val.to_json(orient="split"),
                "__cf_name__": val.name,
                "__cf_dtype__": str(val.dtype),
            }
    except Exception:
        pass

    try:
        import numpy as np

        if isinstance(val, np.ndarray):
            if val.dtype != object:
                return {
                    "__cf_type__": "ndarray",
                    "__cf_data__": val.tolist(),
                    "__cf_dtype__": str(val.dtype),
                    "__cf_shape__": list(val.shape),
                }
            data_list = val.tolist()
            try:
                json.dumps(data_list)
                return {
                    "__cf_type__": "ndarray",
                    "__cf_data__": data_list,
                    "__cf_dtype__": str(val.dtype),
                    "__cf_shape__": list(val.shape),
                }
            except (TypeError, ValueError):
                pass
        if isinstance(val, (np.integer, np.floating)):
            return val.item()
    except Exception:
        pass

    try:
        raw = cloudpickle.dumps(val)
        return {
            "__cf_type__": "cloudpickle",
            "__cf_data__": base64.b64encode(raw).decode("ascii"),
        }
    except Exception:
        return {"__cf_type__": "repr", "__cf_data__": repr(val)}


def _deserialize(val):
    """Reconstruct a Python object from a typed envelope."""
    if not isinstance(val, dict) or "__cf_type__" not in val:
        return val

    cf_type = val["__cf_type__"]
    cf_data = val.get("__cf_data__")

    if cf_type == "dataframe":
        try:
            import pandas as pd

            return pd.read_json(io.StringIO(cf_data), orient="split")
        except Exception as e:
            agent_log(f"[deserialize] DataFrame failed: {e}")
            return cf_data

    if cf_type == "series":
        try:
            import pandas as pd

            s = pd.read_json(io.StringIO(cf_data), orient="split", typ="series")
            s.name = val.get("__cf_name__")
            return s
        except Exception as e:
            agent_log(f"[deserialize] Series failed: {e}")
            return cf_data

    if cf_type == "ndarray":
        try:
            import numpy as np

            return np.array(cf_data, dtype=val.get("__cf_dtype__"))
        except Exception as e:
            agent_log(f"[deserialize] ndarray failed: {e}")
            return cf_data

    if cf_type == "tuple":
        return tuple(_deserialize(item) for item in (cf_data or []))

    if cf_type == "set":
        return {_deserialize(item) for item in (cf_data or [])}

    if cf_type == "cloudpickle":
        try:
            return cloudpickle.loads(base64.b64decode(cf_data.encode("ascii")))
        except Exception as e:
            agent_log(f"[deserialize] cloudpickle failed: {e}")
            return cf_data

    if cf_type == "list":
        return [_deserialize(item) for item in cf_data]

    if cf_type == "dict":
        return {k: _deserialize(v) for k, v in cf_data.items()}

    if cf_type == "repr":
        return cf_data

    return val


class StreamingCapture:
    def __init__(self, ws, node_id, task_id, target_fds=(1, 2)):
        self.ws = ws
        self.node_id = node_id
        self.task_id = task_id
        self.target_fds = target_fds
        self.pipes = {}
        self.original_fds = {}
        self.threads = []
        self.stop_event = threading.Event()
        self.output_queue = queue.Queue()
        self.captured_stdout = []
        self.captured_stderr = []

    def _read_pipe(self, pipe_read, fd_name):
        while not self.stop_event.is_set():
            try:
                data = os.read(pipe_read, 4096)
                if not data:
                    break
                text = data.decode("utf-8", errors="replace")
                if text:
                    if fd_name == "stdout":
                        self.captured_stdout.append(text)
                    else:
                        self.captured_stderr.append(text)
                    self.output_queue.put({"text": text, "stream": fd_name})
            except Exception:
                break

    def _send_queue(self):
        while not self.stop_event.is_set() or not self.output_queue.empty():
            try:
                item = self.output_queue.get(timeout=0.1)
                text_buffer = [item["text"]]
                stream_type = item["stream"]

                while not self.output_queue.empty():
                    next_item = self.output_queue.queue[0]
                    if next_item["stream"] == stream_type:
                        text_buffer.append(self.output_queue.get()["text"])
                    else:
                        break

                combined_text = "".join(text_buffer)
                if self.ws:
                    try:
                        ws_send_json(
                            self.ws,
                            {
                                "type": "execute_output",
                                "nodeId": self.node_id,
                                "taskId": self.task_id,
                                "data": combined_text,
                                "stream": stream_type,
                            },
                        )
                    except Exception:
                        pass
                time.sleep(0.05)
            except queue.Empty:
                continue
            except Exception:
                break

    def __enter__(self):
        self.sender_thread = threading.Thread(target=self._send_queue, daemon=True)
        self.sender_thread.start()

        for fd in self.target_fds:
            fd_name = "stdout" if fd == 1 else "stderr"
            try:
                pipe_read, pipe_write = os.pipe()
                self.pipes[fd] = (pipe_read, pipe_write)
                self.original_fds[fd] = os.dup(fd)
                os.dup2(pipe_write, fd)
                os.close(pipe_write)

                t = threading.Thread(target=self._read_pipe, args=(pipe_read, fd_name), daemon=True)
                t.start()
                self.threads.append(t)
            except Exception as e:
                agent_log(f"Error redirecting FD {fd}: {e}")
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        try:
            sys.stdout.flush()
            sys.stderr.flush()
            if os.name == "nt":
                import ctypes

                ctypes.cdll.msvcrt.fflush(None)
        except Exception:
            pass

        time.sleep(0.1)
        self.stop_event.set()

        for fd, original in self.original_fds.items():
            try:
                os.dup2(original, fd)
                os.close(original)
            except Exception:
                pass

        for fd in self.target_fds:
            if fd in self.pipes:
                try:
                    os.close(self.pipes[fd][0])
                except Exception:
                    pass

        if hasattr(self, "sender_thread"):
            self.sender_thread.join(timeout=1.0)


def _load_or_create_node_id(node_name: str) -> str:
    explicit = os.getenv("CF_NODE_ID", "").strip()
    if explicit:
        return explicit

    safe_name = "".join(c if c.isalnum() or c in ("-", "_") else "_" for c in node_name)[:48] or "worker"
    id_file = os.getenv("CF_NODE_ID_FILE", "").strip()
    if not id_file:
        id_file = os.path.join(os.path.expanduser("~"), ".computefabric", f"node_id_{safe_name}")

    try:
        if os.path.isfile(id_file):
            with open(id_file, "r", encoding="utf-8") as fh:
                saved = fh.read().strip()
            if saved:
                return saved
    except Exception:
        pass

    generated = f"{node_name}-{''.join(secrets.choice(string.ascii_lowercase + string.digits) for _ in range(6))}"
    try:
        os.makedirs(os.path.dirname(id_file), exist_ok=True)
        with open(id_file, "w", encoding="utf-8") as fh:
            fh.write(generated + "\n")
    except Exception:
        pass
    return generated


NODE_NAME = os.getenv("CF_NODE_NAME") or socket.gethostname() or "worker"
NODE_ID = _load_or_create_node_id(NODE_NAME)
CLUSTER_TOKEN = os.getenv("CF_CLUSTER_TOKEN", "")
COMM_SERVER_URL = os.getenv("COMM_SERVER_URL", "").strip()
AGENT_MODE = os.getenv("CF_AGENT_MODE", "client").strip().lower()
LISTEN_HOST = os.getenv("CF_LISTEN_HOST", "0.0.0.0").strip()
LISTEN_PORT = int(os.getenv("CF_LISTEN_PORT", "8765"))
ON_START_HOOK = os.getenv("CF_ON_START_HOOK", "").strip()
ON_DISCONNECT_HOOK = os.getenv("CF_ON_DISCONNECT_HOOK", "").strip()
DISCOVERY_PORT = int(os.getenv("CF_DISCOVERY_PORT", "5381"))
DISCOVERY_SUBNET = os.getenv("CF_DISCOVERY_SUBNET", "").strip()
HEAD_CANDIDATES = os.getenv("CF_HEAD_CANDIDATES", "").strip()
DISCOVERY_PORTS = [
    int(p.strip())
    for p in os.getenv("CF_DISCOVERY_PORTS", "18780,8000,5380").split(",")
    if p.strip().isdigit()
]
MAX_CONCURRENT_TASKS = max(1, int(os.getenv("CF_MAX_CONCURRENT_TASKS", str(min(4, os.cpu_count() or 1)))))
GPU_PER_TASK = os.getenv("CF_GPU_PER_TASK", "0").strip().lower() in ("1", "true", "yes")
NODE_ORIGIN = os.getenv("CF_NODE_ORIGIN", "cloud" if AGENT_MODE == "server" else "lan").strip().lower()
EVICT_EXIT_CODE = 42
STARTED_AT = time.time()

ws_send_lock = threading.Lock()


def _sanitize_for_json(obj):
    if isinstance(obj, float):
        if obj != obj:
            return {"__cf_type__": "float", "__cf_data__": "nan"}
        if obj == float("inf"):
            return {"__cf_type__": "float", "__cf_data__": "inf"}
        if obj == float("-inf"):
            return {"__cf_type__": "float", "__cf_data__": "-inf"}
        return obj
    if isinstance(obj, dict):
        return {k: _sanitize_for_json(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_sanitize_for_json(v) for v in obj]
    return obj


def ws_send_json(ws, payload):
    try:
        raw = json.dumps(payload, allow_nan=False)
    except ValueError:
        raw = json.dumps(_sanitize_for_json(payload), allow_nan=False)
    with ws_send_lock:
        ws.send(raw)


def _style_fig_for_dark_bg(fig):
    fig.patch.set_facecolor("#0f172a")
    for ax in fig.get_axes():
        ax.set_facecolor("#1e293b")
        ax.tick_params(colors="#e2e8f0", which="both")
        ax.xaxis.label.set_color("#e2e8f0")
        ax.yaxis.label.set_color("#e2e8f0")
        ax.title.set_color("#e2e8f0")
        for spine in ax.spines.values():
            spine.set_edgecolor("#475569")


def _capture_matplotlib_figures():
    images = []
    try:
        for fig_num in plt.get_fignums():
            fig = plt.figure(fig_num)
            _style_fig_for_dark_bg(fig)
            buf = io.BytesIO()
            fig.savefig(
                buf,
                format="png",
                dpi=100,
                bbox_inches="tight",
                facecolor="#0f172a",
                edgecolor="none",
            )
            buf.seek(0)
            images.append(base64.b64encode(buf.getvalue()).decode("utf-8"))
            buf.close()
        plt.close("all")
    except Exception:
        pass
    return images


def _patch_plt_show(image_list):
    try:
        original_show = plt.show

        def patched_show(*args, **kwargs):
            for fig_num in plt.get_fignums():
                fig = plt.figure(fig_num)
                _style_fig_for_dark_bg(fig)
                buf = io.BytesIO()
                fig.savefig(
                    buf,
                    format="png",
                    dpi=100,
                    bbox_inches="tight",
                    facecolor="#0f172a",
                    edgecolor="none",
                )
                buf.seek(0)
                image_list.append(base64.b64encode(buf.getvalue()).decode("utf-8"))
                buf.close()
            plt.close("all")

        plt.show = patched_show
        return original_show
    except Exception:
        return None


class AgentState:
    def __init__(self):
        self.is_connected = False
        self.server_url = None
        self.retry_count = 0
        self.last_heartbeat = None
        self.active_ws = None
        self.evicted = False
        self.evict_reason = None
        self.force_fast_reconnect = False
        self.heal_count = 0
        self.last_heal_reason = None


state = AgentState()
task_queue = queue.Queue()
TASK_THREAD_ID = None
_EXECUTING_CELL = False
pool_lock = threading.Lock()
gpu_rr_lock = threading.Lock()
gpu_rr_counter = 0
_gpu_pools: dict[str, concurrent.futures.ProcessPoolExecutor] = {}
_cached_gpu_tokens: list[str] | None = None


def _pin_worker_gpu(gpu_token: str | None):
    if gpu_token is not None:
        os.environ["CUDA_VISIBLE_DEVICES"] = str(gpu_token)


def _ensure_src_on_pythonpath():
    src_dir = os.path.dirname(os.path.abspath(__file__))
    existing_pp = os.environ.get("PYTHONPATH", "")
    parts = [p for p in existing_pp.split(os.pathsep) if p]
    if src_dir not in parts:
        os.environ["PYTHONPATH"] = os.pathsep.join([src_dir] + parts) if parts else src_dir


def _create_process_pool(max_workers: int = None, pinned_gpu_token: str | None = None):
    _ensure_src_on_pythonpath()
    kwargs = {
        "max_workers": max_workers or MAX_CONCURRENT_TASKS,
        "mp_context": multiprocessing.get_context("spawn"),
    }
    if pinned_gpu_token is not None:
        kwargs["initializer"] = _pin_worker_gpu
        kwargs["initargs"] = (pinned_gpu_token,)
    return concurrent.futures.ProcessPoolExecutor(**kwargs)


process_pool: concurrent.futures.ProcessPoolExecutor | None = None


def _shutdown_pool_tree(old_pool):
    if old_pool is None:
        return
    procs = list((getattr(old_pool, "_processes", None) or {}).values())
    try:
        old_pool.shutdown(wait=False, cancel_futures=True)
    except Exception:
        pass
    for p in procs:
        try:
            if p.is_alive():
                p.terminate()
        except Exception:
            pass


def _get_assignable_gpu_tokens() -> list[str]:
    global _cached_gpu_tokens
    if _cached_gpu_tokens is not None:
        return _cached_gpu_tokens
    cvd = os.getenv("CUDA_VISIBLE_DEVICES")
    if cvd is not None:
        raw = cvd.strip()
        if raw == "" or raw in ("-1", "NoDevFiles"):
            _cached_gpu_tokens = []
        else:
            _cached_gpu_tokens = [t.strip() for t in raw.split(",") if t.strip()]
        return _cached_gpu_tokens
    try:
        gpus = get_system_info().get("GPU") or []
    except Exception:
        gpus = []
    _cached_gpu_tokens = [str(i) for i in range(len(gpus))]
    return _cached_gpu_tokens


def get_process_pool(gpu_token: str | None = None):
    global process_pool
    with pool_lock:
        if gpu_token is not None:
            pool = _gpu_pools.get(gpu_token)
            if pool is None:
                pool = _create_process_pool(max_workers=1, pinned_gpu_token=gpu_token)
                _gpu_pools[gpu_token] = pool
            return pool
        if process_pool is None:
            process_pool = _create_process_pool()
        return process_pool


def recreate_process_pool(reason: str, broken_pool=None, gpu_token: str | None = None):
    """Self-heal a broken ProcessPoolExecutor safely (prevents thundering-herd pool destruction)."""
    global process_pool
    with pool_lock:
        if gpu_token is not None:
            current = _gpu_pools.get(gpu_token)
            if broken_pool is not None and current is not broken_pool:
                return current
            old_pool = current
            new_pool = _create_process_pool(max_workers=1, pinned_gpu_token=gpu_token)
            _gpu_pools[gpu_token] = new_pool
        else:
            if broken_pool is not None and process_pool is not broken_pool:
                return process_pool
            old_pool = process_pool
            new_pool = _create_process_pool()
            process_pool = new_pool
        state.heal_count += 1
        state.last_heal_reason = f"ProcessPool recreated: {reason}"
    _shutdown_pool_tree(old_pool)
    agent_log(f"[Self-Heal] {state.last_heal_reason}")
    return new_pool


def _next_gpu_id():
    global gpu_rr_counter
    if not GPU_PER_TASK:
        return None
    tokens = _get_assignable_gpu_tokens()
    if not tokens:
        return None
    with gpu_rr_lock:
        tok = tokens[gpu_rr_counter % len(tokens)]
        gpu_rr_counter += 1
    return tok


def _compute_discovery_proof(token: str, nonce: str, server_salt: str = "") -> str:
    if server_salt:
        return hmac.new(
            (token or "").encode("utf-8"),
            f"cf-discover:{server_salt}:{nonce}".encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()
    return hashlib.sha256(f"cf-discover:{token}:{nonce}".encode("utf-8")).hexdigest()


def _get_pinned_head_id() -> str:
    env_pin = os.getenv("CF_PINNED_HEAD_ID", "").strip()
    if env_pin:
        return env_pin
    if os.getenv("CF_TRUST_FIRST_HEAD", "false").strip().lower() == "true":
        pin_file = os.path.join(os.path.expanduser("~"), ".computefabric", "pinned_head_id")
        try:
            if os.path.isfile(pin_file):
                with open(pin_file, "r", encoding="utf-8") as fh:
                    return fh.read().strip()
        except Exception:
            pass
    return ""


def _record_pinned_head_if_enabled(head_id: str) -> None:
    if not head_id:
        return
    if os.getenv("CF_TRUST_FIRST_HEAD", "false").strip().lower() != "true":
        return
    pin_file = os.path.join(os.path.expanduser("~"), ".computefabric", "pinned_head_id")
    if os.path.isfile(pin_file):
        return
    try:
        os.makedirs(os.path.dirname(pin_file), exist_ok=True)
        with open(pin_file, "w", encoding="utf-8") as fh:
            fh.write(head_id + "\n")
    except Exception:
        pass


def _discovery_token_matches(info: dict, token: str, nonce: str) -> bool:
    if not token:
        return False
    pinned = _get_pinned_head_id()
    remote_head_id = str(info.get("headId") or "").strip()
    if pinned and (not remote_head_id or not hmac.compare_digest(pinned, remote_head_id)):
        return False
    proof = info.get("tokenProof")
    if isinstance(proof, str) and proof:
        server_salt = str(info.get("serverSalt") or "")
        expected = _compute_discovery_proof(token, nonce or "", server_salt=server_salt)
        matched = hmac.compare_digest(proof.strip().lower(), expected.lower())
        if matched and remote_head_id:
            _record_pinned_head_if_enabled(remote_head_id)
        return matched
    return False


def _discover_lan_heads_udp(
    token: str = None,
    timeout_sec: float = 1.8,
    discovery_port: int = None,
    broadcast_addr: str = "255.255.255.255",
    nonce: str = None,
):
    """Broadcast a nonce-challenged UDP probe and collect ALL responding Head CommServers."""
    token = CLUSTER_TOKEN if token is None else token
    port = DISCOVERY_PORT if discovery_port is None else int(discovery_port)
    nonce = nonce or secrets.token_hex(12)
    probe_bytes = f"COMPUTEFABRIC_DISCOVER:{nonce}".encode("utf-8")

    found = {}
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        t_start = time.monotonic()
        sock.sendto(probe_bytes, (broadcast_addr, port))
        resent = False
        deadline = t_start + max(0.2, float(timeout_sec))

        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            if not resent and (time.monotonic() - t_start) >= min(0.35, timeout_sec * 0.4):
                try:
                    sock.sendto(probe_bytes, (broadcast_addr, port))
                except Exception:
                    pass
                resent = True

            sock.settimeout(min(remaining, 0.25))
            try:
                data, addr = sock.recvfrom(4096)
            except socket.timeout:
                continue
            except OSError:
                break

            try:
                info = json.loads(data.decode("utf-8"))
            except Exception:
                continue
            if info.get("service") != "computefabric-head":
                continue

            ws_port = int(info.get("wsPort") or 18780)
            host = addr[0]
            key = (host, ws_port)
            if key not in found:
                latency_ms = round((time.monotonic() - t_start) * 1000.0, 1)
                matched = _discovery_token_matches(info, token, nonce)
                found[key] = {
                    "host": host,
                    "wsPort": ws_port,
                    "url": f"ws://{host}:{ws_port}",
                    "clusterName": info.get("clusterName") or "ComputeFabric",
                    "requiresToken": bool(info.get("requiresToken", False)),
                    "tokenMatched": matched,
                    "source": "udp",
                    "latencyMs": latency_ms,
                }
    except Exception:
        pass
    finally:
        sock.close()

    return sorted(found.values(), key=lambda h: h["latencyMs"])


def _probe_http_head(host: str, port: int, nonce: str, token: str, timeout_sec: float = 0.45):
    """Probe a single host:port HTTP /_cf/discover endpoint and verify its tokenProof."""
    q = urllib.parse.urlencode({"nonce": nonce})
    url = f"http://{host}:{port}/_cf/discover?{q}"
    t0 = time.monotonic()
    try:
        req = urllib.request.Request(url, method="GET")
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            if resp.status != 200:
                return None
            info = json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None

    if info.get("service") != "computefabric-head":
        return None

    ws_port = int(info.get("wsPort") or port)
    latency_ms = round((time.monotonic() - t0) * 1000.0, 1)
    return {
        "host": host,
        "wsPort": ws_port,
        "url": f"ws://{host}:{ws_port}",
        "clusterName": info.get("clusterName") or "ComputeFabric",
        "requiresToken": bool(info.get("requiresToken", False)),
        "tokenMatched": _discovery_token_matches(info, token, nonce),
        "source": "http",
        "latencyMs": latency_ms,
    }


def _expand_discovery_hosts(subnet: str = "", candidates: str = "", include_local: bool = True):
    hosts = []
    seen = set()

    def _add(h):
        h = (h or "").strip()
        if h and h not in seen:
            seen.add(h)
            hosts.append(h)

    if candidates:
        for item in candidates.split(","):
            _add(item)

    if subnet:
        try:
            net = ipaddress.ip_network(subnet.strip(), strict=False)
            # Cap subnet scan to /22 (1024 hosts) to stay fast & polite on campus Wi-Fi
            if net.num_addresses <= 1024:
                for ip in net.hosts():
                    _add(str(ip))
        except ValueError:
            agent_log(f"Ignoring invalid CF_DISCOVERY_SUBNET: {subnet}")

    if include_local:
        _add("host.docker.internal")
        _add("127.0.0.1")

    return hosts


def _discover_heads_http(
    hosts: list,
    ports: list,
    token: str = None,
    nonce: str = None,
    timeout_sec: float = 0.45,
    max_workers: int = 64,
):
    """Probe candidate hosts/ports in parallel over HTTP /_cf/discover."""
    token = CLUSTER_TOKEN if token is None else token
    nonce = nonce or secrets.token_hex(12)
    targets = [(h, int(p)) for h in hosts for p in ports]
    if not targets:
        return []

    found = {}
    pool_size = min(max_workers, max(1, len(targets)))
    with concurrent.futures.ThreadPoolExecutor(max_workers=pool_size) as pool:
        futs = [pool.submit(_probe_http_head, h, p, nonce, token, timeout_sec) for h, p in targets]
        for fut in concurrent.futures.as_completed(futs):
            try:
                res = fut.result()
            except Exception:
                res = None
            if res:
                key = (res["host"], res["wsPort"])
                if key not in found or res["latencyMs"] < found[key]["latencyMs"]:
                    found[key] = res

    return sorted(found.values(), key=lambda h: h["latencyMs"])


def discover_all_heads(
    token: str = None,
    timeout_sec: float = 1.8,
    discovery_port: int = None,
    broadcast_addr: str = "255.255.255.255",
    subnet: str = None,
    candidates: str = None,
    ports: list = None,
    include_local: bool = True,
    http_timeout_sec: float = 0.45,
):
    """
    Discover ALL ComputeFabric Head servers across UDP LAN broadcast and HTTP /_cf/discover,
    returning all discovered Heads and selecting the lowest-latency Head whose token matches.
    """
    token = CLUSTER_TOKEN if token is None else token
    subnet = DISCOVERY_SUBNET if subnet is None else subnet
    candidates = HEAD_CANDIDATES if candidates is None else candidates
    ports = DISCOVERY_PORTS if ports is None else ports
    nonce = secrets.token_hex(12)

    combined = {}

    udp_heads = _discover_lan_heads_udp(
        token=token,
        timeout_sec=timeout_sec,
        discovery_port=discovery_port,
        broadcast_addr=broadcast_addr,
        nonce=nonce,
    )
    for h in udp_heads:
        combined[(h["host"], h["wsPort"])] = h

    http_hosts = _expand_discovery_hosts(subnet=subnet, candidates=candidates, include_local=include_local)
    if http_hosts and ports:
        http_heads = _discover_heads_http(
            hosts=http_hosts,
            ports=ports,
            token=token,
            nonce=nonce,
            timeout_sec=http_timeout_sec,
        )
        for h in http_heads:
            key = (h["host"], h["wsPort"])
            if key not in combined:
                combined[key] = h

    all_heads = sorted(combined.values(), key=lambda h: h["latencyMs"])
    matching = [h for h in all_heads if h["tokenMatched"]]
    selected = matching[0] if matching else None
    return {
        "allHeads": all_heads,
        "matchingHeads": matching,
        "selected": selected,
    }


def _discover_lan_head(timeout_sec=1.8):
    """Discover all Heads on the network and return the URL of the one matching CF_CLUSTER_TOKEN."""
    result = discover_all_heads(timeout_sec=timeout_sec)
    all_heads = result["allHeads"]
    selected = result["selected"]

    if all_heads:
        summary = ", ".join(
            f"{h['clusterName']}@{h['url']} [{'MATCH' if h['tokenMatched'] else 'token-mismatch'}, {h['source']}, {h['latencyMs']}ms]"
            for h in all_heads
        )
        agent_log(f"Discovered {len(all_heads)} Head(s) on network: {summary}")

    if selected:
        return selected["url"]

    if all_heads:
        agent_log(
            f"Found {len(all_heads)} Head(s), but NONE matched this worker's CF_CLUSTER_TOKEN. "
            "Refusing to connect to an unauthorized cluster."
        )
    return None


def connect_host():
    """Resolve Head CommServer WebSocket URL (explicit env -> token-matched multi-Head discovery)."""
    if COMM_SERVER_URL and COMM_SERVER_URL.lower() != "auto":
        url = COMM_SERVER_URL
        if url.startswith("https://"):
            url = url.replace("https://", "wss://", 1)
        elif url.startswith("http://"):
            url = url.replace("http://", "ws://", 1)
        agent_log(f"Using configured COMM_SERVER_URL: {url}")
        return url

    agent_log(
        f"Searching network for ComputeFabric Head matching cluster token "
        f"(UDP:{DISCOVERY_PORT}, HTTP ports:{DISCOVERY_PORTS}"
        f"{f', subnet:{DISCOVERY_SUBNET}' if DISCOVERY_SUBNET else ''})..."
    )
    discovered = _discover_lan_head()
    if discovered:
        agent_log(f"Matched Head CommServer: {discovered}")
        return discovered

    raise RuntimeError(
        "No matching Head server found via network discovery. "
        "Verify CF_CLUSTER_TOKEN matches your Head, or set COMM_SERVER_URL=ws://<HEAD_LAN_IP>:18780 "
        "or CF_DISCOVERY_SUBNET=<subnet>/24."
    )


def _handle_distributed_task(ws, data):
    """Run stateless cf.map/cf.submit workloads concurrently in the worker ProcessPoolExecutor."""
    task_id = data.get("taskId")
    payload = data.get("payload") or {}
    mode = payload.get("mode", "callable")
    fn_b64 = payload.get("fn_b64")
    fn_source = payload.get("fn_source")
    fn_name = payload.get("fn_name")
    py_version = payload.get("py_version")
    args_b64 = payload.get("args_b64")
    kwargs_b64 = payload.get("kwargs_b64")
    items_b64 = payload.get("items_b64")

    def _run():
        gpu_id = _next_gpu_id()
        last_exc = None
        for attempt in range(2):
            pool = get_process_pool(gpu_token=gpu_id)
            try:
                future = pool.submit(
                    run_distributed_callable,
                    mode,
                    fn_b64,
                    args_b64,
                    kwargs_b64,
                    items_b64,
                    gpu_id,
                    fn_source,
                    fn_name,
                    py_version,
                )
                res = future.result()
                if state.active_ws and state.is_connected:
                    ws_send_json(
                        state.active_ws,
                        {
                            "type": "execute_result",
                            "nodeId": NODE_ID,
                            "taskId": task_id,
                            "output": res.get("output", ""),
                            "error": res.get("error"),
                            "images": [],
                            "result_json": res.get("result_json"),
                            "result_b64": res.get("result_b64"),
                            "result_sig": res.get("result_sig"),
                        },
                    )
                return
            except (concurrent.futures.process.BrokenProcessPool, EOFError, BrokenPipeError) as exc:
                last_exc = exc
                recreate_process_pool(
                    f"{type(exc).__name__} on task {task_id}",
                    broken_pool=pool,
                    gpu_token=gpu_id,
                )
            except Exception:
                last_exc = None
                if state.active_ws and state.is_connected:
                    ws_send_json(
                        state.active_ws,
                        {
                            "type": "execute_result",
                            "nodeId": NODE_ID,
                            "taskId": task_id,
                            "output": "",
                            "error": traceback.format_exc(),
                            "images": [],
                        },
                    )
                return

        if state.active_ws and state.is_connected:
            ws_send_json(
                state.active_ws,
                {
                    "type": "execute_result",
                    "nodeId": NODE_ID,
                    "taskId": task_id,
                    "output": "",
                    "error": f"Worker pool crashed and recovered; retry failed: {last_exc}",
                    "images": [],
                },
            )

    threading.Thread(target=_run, daemon=True).start()


def _is_safe_import_code(code_str: str) -> bool:
    import ast

    try:
        tree = ast.parse(code_str, mode="exec")
    except SyntaxError:
        return False
    return bool(tree.body) and all(isinstance(node, (ast.Import, ast.ImportFrom)) for node in tree.body)


def process_queue_tasks():
    global kernel_globals, TASK_THREAD_ID, _EXECUTING_CELL
    TASK_THREAD_ID = threading.get_ident()
    while True:
        try:
            data = task_queue.get()
            if data is None:
                continue
            ws = state.active_ws
            if not ws or not state.is_connected:
                agent_log(f"Skipping task, ws closed: {data.get('type')}")
                continue

            msg_type = data.get("type")
            agent_log(f"Executing: {msg_type}")
            _EXECUTING_CELL = msg_type == "execute"

            if msg_type == "specs":
                specs = get_system_info()
                ws_send_json(
                    ws,
                    {
                        "type": "specs_result",
                        "nodeId": NODE_ID,
                        "taskId": data.get("taskId"),
                        "specs": specs,
                    },
                )

            elif msg_type == "execute":
                payload = data.get("payload") or {}
                mode = payload.get("mode", "cell")

                if mode in ("callable", "map_chunk"):
                    _handle_distributed_task(ws, data)
                    continue

                stdout_capture = io.StringIO()
                stderr_capture = io.StringIO()
                error_msg = None
                captured_images = []

                task_id = data.get("taskId")
                code = payload.get("code", "")
                before_snapshot = {
                    k: repr(v) if isinstance(v, (int, float, str, bool)) else id(v)
                    for k, v in kernel_globals.items()
                    if _is_cacheable(k, v)
                }

                original_show = _patch_plt_show(captured_images)
                cap = StreamingCapture(ws, NODE_ID, task_id)

                try:
                    with contextlib.redirect_stdout(stdout_capture), contextlib.redirect_stderr(
                        stderr_capture
                    ), cap:
                        res = jupyter_shell.run_cell(code, store_history=False)
                        kernel_globals["input"] = _disabled_input
                        kernel_globals["cf"] = cf_worker_runtime

                        err = res.error_before_exec or res.error_in_exec
                        if err is not None:
                            if isinstance(err, KeyboardInterrupt):
                                error_msg = "Execution interrupted by user (KeyboardInterrupt)"
                            else:
                                error_msg = "".join(
                                    traceback.format_exception(type(err), err, err.__traceback__)
                                )
                        else:
                            try:
                                transformed = jupyter_shell.transform_cell(code)
                                tree = ast.parse(transformed)
                                import_statements = [
                                    ast.unparse(node)
                                    for node in tree.body
                                    if isinstance(node, (ast.Import, ast.ImportFrom))
                                ]
                                if import_statements:
                                    ws_send_json(
                                        ws,
                                        {
                                            "type": "broadcast_imports",
                                            "nodeId": NODE_ID,
                                            "imports": "\n".join(import_statements),
                                        },
                                    )
                            except Exception:
                                pass
                except KeyboardInterrupt:
                    error_msg = "Execution interrupted by user (KeyboardInterrupt)"
                    agent_log("Execution interrupted.")
                except Exception:
                    error_msg = traceback.format_exc()

                captured_images.extend(_capture_matplotlib_figures())

                if original_show is not None:
                    try:
                        plt.show = original_show
                    except Exception:
                        pass

                updated_vars = {}
                for k, v in list(kernel_globals.items()):
                    if not _is_cacheable(k, v):
                        continue
                    marker = repr(v) if isinstance(v, (int, float, str, bool)) else id(v)
                    if k not in before_snapshot or before_snapshot[k] != marker:
                        updated_vars[k] = _serialize(v)

                full_output = stdout_capture.getvalue() + "".join(cap.captured_stdout)
                full_stderr = stderr_capture.getvalue() + "".join(cap.captured_stderr)
                if full_stderr and not error_msg:
                    full_output = f"{full_output}{full_stderr}"

                ws_send_json(
                    ws,
                    {
                        "type": "execute_result",
                        "nodeId": NODE_ID,
                        "taskId": task_id,
                        "output": full_output,
                        "error": error_msg,
                        "images": captured_images,
                        "updatedVars": updated_vars,
                    },
                )

            elif msg_type == "import_sync":
                imports_code = (data.get("payload") or {}).get("imports", "")
                if imports_code and _is_safe_import_code(imports_code):
                    try:
                        exec(compile(imports_code, "<import_sync>", "exec"), kernel_globals)
                        agent_log(f"Synced imports:\n{imports_code}")
                    except Exception as e:
                        agent_log(f"Error syncing imports: {e}")

            elif msg_type == "var_sync":
                vars_data = (data.get("payload") or {}).get("vars", {})
                if vars_data:
                    updated = []
                    for k, v in vars_data.items():
                        try:
                            kernel_globals[k] = _deserialize(v)
                            updated.append(k)
                        except Exception as e:
                            agent_log(f"var_sync: failed to set '{k}': {e}")
                    agent_log(f"var_sync: updated {len(updated)} variable(s)")

            elif msg_type == "reset_kernel":
                _init_kernel_globals()
                agent_log("Kernel globals reset by cluster coordinator.")

        except BaseException as e:
            agent_log(f"Error processing task: {e}")
        finally:
            _EXECUTING_CELL = False


def _handle_eviction(reason: str, ws=None):
    state.evicted = True
    state.evict_reason = reason
    state.is_connected = False
    state.active_ws = None
    agent_log(f"[Evicted] {reason}")
    if ws is not None:
        try:
            ws.close()
        except Exception:
            pass
    # Exit with EVICT_EXIT_CODE so cf-cloud-worker supervisor stops cleanly instead of thrashing
    threading.Timer(0.25, lambda: os._exit(EVICT_EXIT_CODE)).start()


def _dispatch_incoming_message(ws, message):
    try:
        data = json.loads(message)
        msg_type = data.get("type")
        if msg_type == "auth_error":
            msg = data.get("message") or "Authentication rejected"
            code = data.get("code")
            agent_log(f"Authentication rejected ({code}): {msg}")
            if code == "node_blocked":
                _handle_eviction(msg, ws)
                return
            ws.close()
            return
        if msg_type == "evict":
            reason = data.get("reason") or "Removed from cluster by Head"
            _handle_eviction(reason, ws)
            return
        if msg_type == "reconnect":
            agent_log("[Reconnect] Requested by Head; resetting WebSocket...")
            state.retry_count = 0
            state.force_fast_reconnect = True
            try:
                ws.close()
            except Exception:
                pass
            return
        if msg_type == "interrupt":
            agent_log("Interrupt received!")
            if TASK_THREAD_ID is not None and _EXECUTING_CELL:
                import ctypes

                set_async_exc = ctypes.pythonapi.PyThreadState_SetAsyncExc
                set_async_exc.argtypes = [ctypes.c_ulong, ctypes.py_object]
                set_async_exc.restype = ctypes.c_int
                res = set_async_exc(ctypes.c_ulong(TASK_THREAD_ID), ctypes.py_object(KeyboardInterrupt))
                if res > 1:
                    set_async_exc(ctypes.c_ulong(TASK_THREAD_ID), ctypes.py_object())
            return
        if msg_type == "cf_rpc_result":
            req_id = data.get("requestId")
            with pending_rpc_lock:
                q = pending_rpcs.get(req_id)
            if q is not None:
                try:
                    q.put_nowait(data)
                except queue.Full:
                    pass
            return

        if msg_type in ("patch_scan", "patch_apply", "ssm_run", "ssm_action"):
            req_id = data.get("requestId") or data.get("taskId")
            payload = data.get("payload") or {}

            def _trigger_hot_respawn():
                agent_log("[Ops] Exiting with code 43 for supervisor hot-respawn...")
                try:
                    ws.close()
                except Exception:
                    pass
                os._exit(UPDATE_EXIT_CODE)

            def _run_ops_msg():
                try:
                    if msg_type == "patch_scan":
                        res = handle_patch_scan(started_at=STARTED_AT)
                    elif msg_type == "patch_apply":
                        effective_payload = dict(payload)
                        if effective_payload.get("mode") == "agent_update" and not effective_payload.get("bundleBase64"):
                            srv = (state.server_url or "").strip()
                            if srv.startswith("ws://") or srv.startswith("wss://"):
                                http_base = ("https://" + srv[6:]) if srv.startswith("wss://") else ("http://" + srv[5:])
                                http_base = http_base.rstrip("/")
                                effective_payload["allowedBaseUrl"] = http_base
                                effective_payload["bundleUrl"] = http_base + "/_cf/agent-bundle.tar.gz"
                            else:
                                effective_payload.pop("bundleUrl", None)
                        res = handle_patch_apply(effective_payload, trigger_update_exit_cb=_trigger_hot_respawn)
                    elif msg_type == "ssm_run":
                        res = handle_ssm_run(payload)
                    else:
                        res = handle_ssm_action(payload, trigger_restart_cb=_trigger_hot_respawn, started_at=STARTED_AT)
                except Exception as exc:
                    res = {"ok": False, "error": str(exc)}
                try:
                    ws_send_json(
                        ws,
                        {
                            "type": "ops_result",
                            "requestId": req_id,
                            "nodeId": NODE_ID,
                            "nodeName": NODE_NAME,
                            "opType": msg_type,
                            "result": res,
                        },
                    )
                except Exception as send_err:
                    agent_log(f"[Ops] Failed to send ops_result ({msg_type}): {send_err}")

            threading.Thread(target=_run_ops_msg, daemon=True).start()
            return
        if msg_type == "execute" and (data.get("payload") or {}).get("mode") in (
            "callable",
            "map_chunk",
        ):
            _handle_distributed_task(ws, data)
            return
        task_queue.put(data)
    except Exception as e:
        agent_log(f"Error queueing message: {e}")


def _make_register_payload():
    return {
        "type": "register",
        "nodeId": NODE_ID,
        "nodeName": NODE_NAME,
        "role": "worker",
        "origin": NODE_ORIGIN,
        "token": CLUSTER_TOKEN,
        "maxConcurrent": MAX_CONCURRENT_TASKS,
        "specs": get_system_info(),
    }


def _start_heartbeat_thread(ws):
    def send_heartbeat():
        beat_count = 0
        while state.is_connected and state.active_ws is ws and not state.evicted:
            try:
                beat_count += 1
                payload = {"type": "heartbeat", "nodeId": NODE_ID}
                if beat_count % 3 == 0:
                    payload["specs"] = get_system_info()
                ws_send_json(ws, payload)
                state.last_heartbeat = time.time()
            except Exception:
                break
            time.sleep(5)

    threading.Thread(target=send_heartbeat, daemon=True).start()


def _self_heal_loop():
    """Periodic watchdog inside the worker process to cure memory/socket issues."""
    while not state.evicted:
        time.sleep(30)
        try:
            mem_pct = psutil.virtual_memory().percent
            if mem_pct >= 85.0:
                gc.collect()
                state.heal_count += 1
                state.last_heal_reason = f"High RAM ({mem_pct:.1f}%): ran gc.collect()"
                agent_log(f"[Self-Heal] {state.last_heal_reason}")

            if state.is_connected and state.last_heartbeat and (time.time() - state.last_heartbeat) > 35:
                ws = state.active_ws
                state.heal_count += 1
                state.last_heal_reason = "Stale heartbeat (>35s): recycled WebSocket"
                agent_log(f"[Self-Heal] {state.last_heal_reason}")
                if ws is not None:
                    try:
                        ws.close()
                    except Exception:
                        pass
        except Exception:
            pass


class _ServerWsAdapter:
    """Thread-safe WebSocket wrapper for asyncio websockets server connections."""

    def __init__(self, ws, loop):
        self._ws = ws
        self._loop = loop

    def send(self, raw: str):
        fut = asyncio.run_coroutine_threadsafe(self._ws.send(raw), self._loop)
        return fut.result(timeout=15)

    def close(self):
        try:
            asyncio.run_coroutine_threadsafe(self._ws.close(), self._loop)
        except Exception:
            pass


def _redact_secrets(text: str) -> str:
    if not text:
        return text
    redacted = re.sub(
        r"((?:TOKEN|SECRET|PASSWORD|API_KEY|KEY)=)([^\s'\"&;]+)",
        r"\1[REDACTED]",
        text,
        flags=re.IGNORECASE,
    )
    redacted = re.sub(r"(--token\s+)([^\s]+)", r"\1[REDACTED]", redacted)
    return redacted


def run_lifecycle_hook(event: str, command: str, timeout: float = 15.0) -> bool:
    """Run an optional worker lifecycle hook command safely without crashing the worker."""
    cmd = (command or "").strip()
    if not cmd:
        return True
    env = {
        **os.environ,
        "CF_HOOK_EVENT": event,
        "CF_NODE_ID": NODE_ID,
        "CF_NODE_NAME": NODE_NAME,
        "CF_AGENT_MODE": AGENT_MODE,
        "CF_LISTEN_PORT": str(LISTEN_PORT),
    }
    try:
        agent_log(f"[Hook:{event}] Running: {_redact_secrets(cmd)}")
        res = subprocess.run(
            cmd,
            shell=True,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=timeout,
            env=env,
        )
        out = (res.stdout or "").strip()
        err = (res.stderr or "").strip()
        if out:
            agent_log(f"[Hook:{event}] stdout: {_redact_secrets(out[:400])}")
        if res.returncode != 0:
            agent_log(f"[Hook:{event}] exited {res.returncode}: {_redact_secrets(err[:400])}")
            return False
        return True
    except Exception as exc:
        agent_log(f"[Hook:{event}] error: {exc}")
        return False


def _start_server_mode():
    import ssl
    import websockets

    bind_host = LISTEN_HOST
    tls_cert = os.getenv("CF_TLS_CERT", "").strip()
    tls_key = os.getenv("CF_TLS_KEY", "").strip()
    ssl_ctx = None
    if tls_cert and tls_key:
        ssl_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ssl_ctx.load_cert_chain(certfile=tls_cert, keyfile=tls_key)
    scheme = "wss" if ssl_ctx else "ws"
    agent_log(f"[Server Mode] Listening for Head connection on {scheme}://{bind_host}:{LISTEN_PORT}")

    async def handle_head(ws):
        headers = getattr(getattr(ws, "request", None), "headers", None) or getattr(ws, "request_headers", {})
        header_token = headers.get("X-CF-Token") or headers.get("x-cf-token") or ""
        if not CLUSTER_TOKEN or not hmac.compare_digest(header_token, CLUSTER_TOKEN):
            await ws.close(4001, "Unauthorized")
            return

        loop = asyncio.get_running_loop()
        adapter = _ServerWsAdapter(ws, loop)
        prev_ws = state.active_ws
        state.is_connected = True
        state.active_ws = adapter
        state.server_url = f"listen://{bind_host}:{LISTEN_PORT}"
        state.last_heartbeat = time.time()
        if prev_ws is not None and prev_ws is not adapter:
            try:
                prev_ws.close()
            except Exception:
                pass

        try:
            reg_payload = await asyncio.to_thread(_make_register_payload)
            await ws.send(json.dumps(reg_payload, allow_nan=False))
            _start_heartbeat_thread(adapter)
            agent_log("[Server Mode] Head connected and worker registered.")

            async for message in ws:
                _dispatch_incoming_message(adapter, message)
        except Exception as e:
            agent_log(f"[Server Mode] Connection ended: {e}")
        finally:
            if state.active_ws is adapter:
                state.is_connected = False
                state.active_ws = None
                with pending_rpc_lock:
                    for q in pending_rpcs.values():
                        try:
                            q.put_nowait({"statusCode": 503, "body": {"error": "Head disconnected"}})
                        except Exception:
                            pass
                if ON_DISCONNECT_HOOK and not state.evicted:
                    threading.Thread(
                        target=run_lifecycle_hook,
                        args=("disconnect", ON_DISCONNECT_HOOK),
                        daemon=True,
                    ).start()

    async def run_ws_server():
        nonlocal bind_host
        serve_kwargs = {"max_size": 64 * 1024 * 1024, "ping_interval": 15, "ping_timeout": 10}
        if ssl_ctx is not None:
            serve_kwargs["ssl"] = ssl_ctx
        try:
            async with websockets.serve(handle_head, bind_host, LISTEN_PORT, **serve_kwargs):
                await asyncio.Future()
        except OSError:
            if bind_host == "::":
                agent_log("[Server Mode] IPv6 bind '::' unavailable; falling back to 0.0.0.0")
                bind_host = "0.0.0.0"
                async with websockets.serve(handle_head, bind_host, LISTEN_PORT, **serve_kwargs):
                    await asyncio.Future()
            else:
                raise

    while not state.evicted:
        try:
            asyncio.run(run_ws_server())
        except Exception as e:
            agent_log(f"[Server Mode] Server error: {e}")
            time.sleep(3)


def start_agent():
    if not CLUSTER_TOKEN or CLUSTER_TOKEN == "computefabric-lan-secret":
        if os.getenv("CF_ALLOW_INSECURE_DEV", "false").strip().lower() != "true":
            agent_log(
                "[Security] Refusing to start worker without a non-default CF_CLUSTER_TOKEN."
            )
            return
    if ON_START_HOOK:
        run_lifecycle_hook("start", ON_START_HOOK)

    if AGENT_MODE == "server":
        _start_server_mode()
        return

    while not state.evicted:
        try:
            if not state.server_url or state.retry_count >= 10:
                state.server_url = connect_host()
                state.retry_count = 0

            agent_log(f"[Attempt {state.retry_count + 1}/10] Connecting to {state.server_url}...")

            def on_message(ws, message):
                _dispatch_incoming_message(ws, message)

            def on_error(ws, error):
                agent_log(f"WebSocket error: {error}")

            def on_close(ws, close_status_code, close_msg):
                state.is_connected = False
                state.active_ws = None
                with pending_rpc_lock:
                    for q in pending_rpcs.values():
                        try:
                            q.put_nowait({"statusCode": 503, "body": {"error": "Disconnected from Head CommServer"}})
                        except Exception:
                            pass
                agent_log("Disconnected from server.")
                if ON_DISCONNECT_HOOK and not state.evicted:
                    threading.Thread(
                        target=run_lifecycle_hook,
                        args=("disconnect", ON_DISCONNECT_HOOK),
                        daemon=True,
                    ).start()

            def on_open(ws):
                state.is_connected = True
                state.active_ws = ws
                state.retry_count = 0
                state.last_heartbeat = time.time()
                agent_log("Connected to server.")

                ws_send_json(ws, _make_register_payload())
                _start_heartbeat_thread(ws)

            ws = websocket.WebSocketApp(
                state.server_url,
                on_open=on_open,
                on_message=on_message,
                on_error=on_error,
                on_close=on_close,
            )
            ws.run_forever(ping_interval=15, ping_timeout=10)
        except Exception as e:
            agent_log(f"Agent error: {e}")

        if state.force_fast_reconnect:
            state.force_fast_reconnect = False
            time.sleep(0.2)
        else:
            state.retry_count += 1
            time.sleep(min(15, 2 + state.retry_count))


@app.route("/")
def dashboard():
    return render_template_string(
        """
    <!DOCTYPE html>
    <html>
    <head>
        <title>Compute Agent Dashboard</title>
        <style>
            body { background-color: #0f172a; color: #e2e8f0; font-family: Arial, sans-serif; text-align: center; padding: 40px; }
            .card { background: #1e293b; padding: 20px; margin: 20px auto; width: 420px; border-radius: 10px; box-shadow: 0 0 10px rgba(0,0,0,0.5); }
            .online { color: #22c55e; }
            .offline { color: #ef4444; }
        </style>
    </head>
    <body>
        <h1>ComputeFabric Worker Container</h1>
        <div class="card">
            <p><strong>Node Name:</strong> {{ node_name }}</p>
            <p><strong>Node ID:</strong> {{ node_id }}</p>
            <p><strong>Concurrency:</strong> {{ max_concurrent }} worker process(es)</p>
            <p>Status:
                {% if is_connected %}
                    <span class="online">Connected</span>
                {% else %}
                    <span class="offline">Disconnected</span>
                {% endif %}
            </p>
            <p><strong>Server URL:</strong> {{ server_url }}</p>
        </div>
    </body>
    </html>
    """,
        node_name=NODE_NAME,
        node_id=NODE_ID,
        max_concurrent=MAX_CONCURRENT_TASKS,
        is_connected=state.is_connected,
        server_url=state.server_url,
    )


@app.route("/health")
def health():
    return jsonify(
        {
            "status": "evicted" if state.evicted else "ok",
            "pid": os.getpid(),
            "node_id": NODE_ID,
            "mode": AGENT_MODE,
            "connected": state.is_connected,
            "evicted": state.evicted,
            "heal_count": state.heal_count,
            "uptime_s": round(time.time() - STARTED_AT, 1),
        }
    )


@app.route("/status")
def get_status():
    return jsonify(
        {
            "node_id": NODE_ID,
            "node_name": NODE_NAME,
            "mode": AGENT_MODE,
            "origin": NODE_ORIGIN,
            "is_connected": state.is_connected,
            "server_url": state.server_url,
            "last_heartbeat": state.last_heartbeat,
            "max_concurrent": MAX_CONCURRENT_TASKS,
            "evicted": state.evicted,
            "evict_reason": state.evict_reason,
            "heal_count": state.heal_count,
            "last_heal_reason": state.last_heal_reason,
            "uptime_s": round(time.time() - STARTED_AT, 1),
        }
    )


@app.route("/specs")
def get_specs():
    return jsonify(get_system_info())


def main():
    if not CLUSTER_TOKEN or CLUSTER_TOKEN == "computefabric-lan-secret":
        if os.getenv("CF_ALLOW_INSECURE_DEV", "false").strip().lower() != "true":
            agent_log(
                "[Security] Refusing to start worker without a non-default CF_CLUSTER_TOKEN."
            )
            raise SystemExit(2)

    threading.Thread(target=process_queue_tasks, daemon=True).start()
    threading.Thread(target=start_agent, daemon=True).start()
    threading.Thread(target=_self_heal_loop, daemon=True).start()

    port = int(os.getenv("PORT", 5000))
    # Default health HTTP server to loopback in both client & server modes (override via CF_HEALTH_HOST=0.0.0.0)
    health_host = os.getenv("CF_HEALTH_HOST", "127.0.0.1").strip() or "127.0.0.1"
    serve(app, host=health_host, port=port, threads=16)


if __name__ == "__main__":
    main()
