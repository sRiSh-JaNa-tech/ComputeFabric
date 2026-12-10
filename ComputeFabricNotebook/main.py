import ast
import atexit
import json
import logging
import os
import queue
import signal
import threading
import time
import types

import cloudpickle
import websocket
from flask import send_file
from IPython.core.interactiveshell import InteractiveShell
from traitlets.config import Config

from cf_runtime import ComputeFabricRuntime
from imports import *
from kernel_manager import KernelManager, discover_kernelspecs
from workspace_manager import TerminalSession, WorkspaceManager, browse_host_directories, export_notebook

load_dotenv()

app = Flask(__name__)
CORS(app)

log = logging.getLogger("werkzeug")
log.setLevel(logging.ERROR)

# ── Cluster Configuration ────────────────────────────────────────────────────
COMM_SERVER_URL = os.getenv("COMM_SERVER_URL", "http://localhost:5380").rstrip("/")
COMM_SERVER_WS_URL = (
    COMM_SERVER_URL.replace("https://", "wss://", 1).replace("http://", "ws://", 1)
)
COMM_SERVER_PUBLIC_PORT = int(os.getenv("COMM_SERVER_PUBLIC_PORT", "5380"))
CLUSTER_TOKEN = os.getenv("CF_CLUSTER_TOKEN", "")

cf_runtime = ComputeFabricRuntime(COMM_SERVER_URL, CLUSTER_TOKEN)


def _comm_headers():
    return {"X-CF-Token": CLUSTER_TOKEN} if CLUSTER_TOKEN else {}


# In-memory state mimicking a Jupyter kernel
kernel_globals = {}

_SKIP_TYPES = (
    types.ModuleType,
    types.FunctionType,
    types.BuiltinFunctionType,
    types.MethodType,
    type,
    ComputeFabricRuntime,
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
    """Reconstruct a Python object from a typed envelope sent by workers."""
    if not isinstance(val, dict) or "__cf_type__" not in val:
        return val

    cf_type = val["__cf_type__"]
    cf_data = val.get("__cf_data__")

    if cf_type == "dataframe":
        try:
            import pandas as pd

            return pd.read_json(io.StringIO(cf_data), orient="split")
        except Exception:
            return cf_data

    if cf_type == "series":
        try:
            import pandas as pd

            s = pd.read_json(io.StringIO(cf_data), orient="split", typ="series")
            s.name = val.get("__cf_name__")
            return s
        except Exception:
            return cf_data

    if cf_type == "ndarray":
        try:
            import numpy as np

            return np.array(cf_data, dtype=val.get("__cf_dtype__"))
        except Exception:
            return cf_data

    if cf_type == "cloudpickle":
        try:
            return cloudpickle.loads(base64.b64decode(cf_data.encode("ascii")))
        except Exception:
            return cf_data

    if cf_type == "list":
        return [_deserialize(item) for item in cf_data]

    if cf_type == "dict":
        return {k: _deserialize(v) for k, v in cf_data.items()}

    if cf_type == "repr":
        return cf_data

    return val


def _sync_globals_to_cache():
    """Push serializable kernel_globals to comm_server's SQLite-backed state store."""
    try:
        payload = {
            key: _serialize(val)
            for key, val in list(kernel_globals.items())
            if _is_cacheable(key, val)
        }
        if not payload:
            return
        requests.put(
            f"{COMM_SERVER_URL}/vars/batch",
            headers=_comm_headers(),
            json={"vars": payload, "originNodeId": "notebook-engine"},
            timeout=5,
        )
    except Exception as e:
        print(f"[Cache] ERROR syncing globals: {e}", flush=True)


input_lock = threading.Lock()
input_state = {
    "is_blocked": False,
    "prompt": "",
    "response": None,
    "event": threading.Event(),
}


def _custom_input(prompt=""):
    global input_state
    with input_lock:
        input_state["is_blocked"] = True
        input_state["prompt"] = str(prompt)
        input_state["response"] = None
        input_state["event"].clear()

    input_state["event"].wait()

    with input_lock:
        input_state["is_blocked"] = False
        resp = input_state["response"]
        print(f"{prompt}{resp}")
        return resp


kernel_manager = KernelManager(cf_runtime, _custom_input)
workspace_manager = WorkspaceManager()
terminal_session = TerminalSession(workspace_manager.root)

# Keep kernel_globals & jupyter_shell pointing at the default session for full compatibility
_default_session = kernel_manager.get_or_create("default")
kernel_globals = _default_session.user_ns
jupyter_shell = _default_session.shell


def _init_kernel_globals(session_id: str = "default"):
    global kernel_globals, jupyter_shell
    sess = kernel_manager.get_or_create(session_id)
    sess.reset()
    if sess.session_id == "default":
        kernel_globals = sess.user_ns
        jupyter_shell = sess.shell


class _StreamTee:
    """Thread-safe sys.stdout/sys.stderr tee for Windows host execution."""

    def __init__(self, target_list, output_queue, stream_name, orig_stream):
        self.target_list = target_list
        self.output_queue = output_queue
        self.stream_name = stream_name
        self.orig_stream = orig_stream
        self.encoding = getattr(orig_stream, "encoding", "utf-8")

    def write(self, text):
        if not text:
            return 0
        s = str(text)
        self.target_list.append(s)
        self.output_queue.put({"text": s, "stream": self.stream_name})
        return len(s)

    def flush(self):
        return None

    def isatty(self):
        return False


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
        self._use_python_streams = (os.name == "nt")
        self._orig_stdout = None
        self._orig_stderr = None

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
                        self.ws.send(
                            json.dumps(
                                {
                                    "type": "execute_output",
                                    "nodeId": self.node_id,
                                    "taskId": self.task_id,
                                    "data": combined_text,
                                    "stream": stream_type,
                                }
                            )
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

        if self._use_python_streams:
            self._orig_stdout = sys.stdout
            self._orig_stderr = sys.stderr
            sys.stdout = _StreamTee(self.captured_stdout, self.output_queue, "stdout", self._orig_stdout)
            sys.stderr = _StreamTee(self.captured_stderr, self.output_queue, "stderr", self._orig_stderr)
            return self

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
                print(f"Error redirecting FD {fd}: {e}")
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        if self._use_python_streams:
            if self._orig_stdout is not None:
                sys.stdout = self._orig_stdout
            if self._orig_stderr is not None:
                sys.stderr = self._orig_stderr
            self.stop_event.set()
            if hasattr(self, "sender_thread"):
                self.sender_thread.join(timeout=1.0)
            return

        try:
            sys.stdout.flush()
            sys.stderr.flush()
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


ws_client = None
_last_local_reset_ts = 0.0


def start_ws_client():
    global ws_client
    while True:
        try:
            def on_message(ws, message):
                try:
                    data = json.loads(message)
                    msg_type = data.get("type")
                    if msg_type == "import_sync":
                        imports_code = (data.get("payload") or {}).get("imports", "")
                        if imports_code:
                            exec(imports_code, kernel_globals)
                    elif msg_type == "var_sync":
                        vars_data = (data.get("payload") or {}).get("vars", {})
                        for k, v in vars_data.items():
                            try:
                                kernel_globals[k] = _deserialize(v)
                            except Exception:
                                pass
                    elif msg_type == "reset_kernel":
                        if time.time() - _last_local_reset_ts > 2.5:
                            _init_kernel_globals()
                except Exception:
                    pass

            def on_open(ws):
                ws.send(
                    json.dumps(
                        {
                            "type": "register",
                            "nodeId": "notebook-engine",
                            "nodeName": "Head Notebook",
                            "role": "notebook",
                            "token": CLUSTER_TOKEN,
                        }
                    )
                )
                print(f"Notebook connected to CommServer at {COMM_SERVER_WS_URL}", flush=True)

            ws = websocket.WebSocketApp(
                COMM_SERVER_WS_URL,
                on_open=on_open,
                on_message=on_message,
            )
            ws_client = ws
            ws.run_forever()
        except Exception as e:
            print(f"[WS CLIENT ERROR] {e}", flush=True)
        time.sleep(3)


threading.Thread(target=start_ws_client, daemon=True).start()


def _style_fig_for_dark_bg(fig):
    fig.patch.set_facecolor("#0f1117")
    for ax in fig.get_axes():
        ax.set_facecolor("#14171e")
        ax.tick_params(colors="#eceef3", which="both")
        ax.xaxis.label.set_color("#eceef3")
        ax.yaxis.label.set_color("#eceef3")
        ax.title.set_color("#eceef3")
        for spine in ax.spines.values():
            spine.set_edgecolor("#343a4a")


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
                facecolor="#0f1117",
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
                    facecolor="#0f1117",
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


def _execute_local_code(code: str, task_id: str, session_id: str = "default"):
    sess = kernel_manager.get_or_create(session_id)
    sync_cb = _sync_globals_to_cache if sess.session_id == "default" else None
    return sess.execute(
        code=code,
        task_id=task_id,
        streaming_capture_cls=StreamingCapture,
        ws_client=ws_client,
        sync_cb=sync_cb,
    )


@app.after_request
def _disable_ui_cache(response):
    if request.path == "/" or request.path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        response.headers["Pragma"] = "no-cache"
    return response


@app.route("/")
def read_root():
    return render_template("index.html")


@app.route("/health")
def health():
    return jsonify({"status": "ok"})


@app.route("/get_version")
def getVersion():
    return jsonify({"version": platform.python_version()})


@app.route("/api/cluster_config")
def cluster_config():
    return jsonify(
        {
            "wsPort": COMM_SERVER_PUBLIC_PORT,
            "token": CLUSTER_TOKEN,
        }
    )


@app.route("/api/available", methods=["GET"])
def api_available():
    try:
        resp = requests.get(
            f"{COMM_SERVER_URL}/available",
            headers=_comm_headers(),
            timeout=5,
        )
        resp.raise_for_status()
        return jsonify(resp.json())
    except Exception as e:
        return jsonify({"status": "error", "agents": [], "error": str(e)}), 502


def _proxy_comm(method: str, path: str, payload=None, *, params=None, json_body=None, timeout: float = 10):
    body_to_send = json_body if json_body is not None else payload
    try:
        resp = requests.request(
            method,
            f"{COMM_SERVER_URL}{path}",
            headers=_comm_headers(),
            params=params,
            json=body_to_send,
            timeout=timeout,
        )
        try:
            body = resp.json()
        except Exception:
            body = {"status": "error", "error": resp.text}
        return jsonify(body), resp.status_code
    except Exception as e:
        return jsonify({"status": "error", "error": f"CommServer unavailable: {e}"}), 502


@app.route("/api/cloud-nodes", methods=["GET", "POST"])
def api_cloud_nodes():
    if request.method == "POST":
        return _proxy_comm("POST", "/cloud-nodes", request.get_json(silent=True) or {}, timeout=20)
    return _proxy_comm("GET", "/cloud-nodes")


@app.route("/api/cloud-nodes/batch", methods=["POST"])
def api_cloud_nodes_batch():
    return _proxy_comm("POST", "/cloud-nodes/batch", request.get_json(silent=True) or {}, timeout=20)


@app.route("/api/cloud-nodes/<cloud_id>", methods=["PATCH", "DELETE"])
def api_modify_cloud_node(cloud_id):
    if request.method == "PATCH":
        return _proxy_comm("PATCH", f"/cloud-nodes/{cloud_id}", request.get_json(silent=True) or {}, timeout=20)
    return _proxy_comm("DELETE", f"/cloud-nodes/{cloud_id}")


@app.route("/api/cloud-nodes/<cloud_id>/run-hook", methods=["POST"])
def api_run_cloud_node_hook(cloud_id):
    return _proxy_comm("POST", f"/cloud-nodes/{cloud_id}/run-hook", request.get_json(silent=True) or {}, timeout=20)


@app.route("/api/nodes/<node_id>/remove", methods=["POST"])
def api_remove_node(node_id):
    return _proxy_comm("POST", f"/nodes/{node_id}/remove", request.get_json(silent=True) or {})


@app.route("/api/nodes/<node_id>/reconnect", methods=["POST"])
def api_reconnect_node(node_id):
    return _proxy_comm("POST", f"/nodes/{node_id}/reconnect", request.get_json(silent=True) or {}, timeout=20)


@app.route("/api/nodes/blocked", methods=["GET"])
def api_blocked_nodes():
    return _proxy_comm("GET", "/nodes/blocked")


@app.route("/api/nodes/<node_id>/unblock", methods=["POST"])
def api_unblock_node(node_id):
    return _proxy_comm("POST", f"/nodes/{node_id}/unblock", {})


@app.route("/api/execute", methods=["POST"])
@app.route("/api/execute/<node_id>", methods=["POST"])
def execute_code(node_id="current"):
    global kernel_globals
    data = request.get_json() or {}
    code = data.get("code", "")
    task_id = data.get("taskId") or str(uuid.uuid4())
    timeout_ms = data.get("timeoutMs", 300000)
    session_id = data.get("sessionId") or "default"

    if node_id != "current":
        payload = {
            "type": "execute",
            "nodeId": node_id,
            "taskId": task_id,
            "timeoutMs": timeout_ms,
            "payload": {
                "mode": "cell",
                "codeId": str(uuid.uuid4()),
                "code": code,
            },
        }
        try:
            resp = requests.post(
                f"{COMM_SERVER_URL}/execute",
                headers=_comm_headers(),
                json=payload,
                timeout=(timeout_ms / 1000.0) + 10,
            )
            result = resp.json()
            if resp.status_code >= 400:
                return jsonify(result), resp.status_code
            updated_vars = result.pop("updatedVars", None)
            if isinstance(updated_vars, dict):
                sess = kernel_manager.get_or_create(session_id)
                for k, v in updated_vars.items():
                    try:
                        sess.user_ns[k] = _deserialize(v)
                    except Exception:
                        pass
            return jsonify(result)
        except Exception as e:
            return jsonify({"error": f"CommServer Error: {str(e)}"}), 500

    return jsonify(_execute_local_code(code, task_id, session_id=session_id))


@app.route("/api/execute_parallel", methods=["POST"])
def execute_parallel():
    """Run multiple cells concurrently across the cluster (and/or locally)."""
    data = request.get_json() or {}
    cell_specs = data.get("cells") or []
    session_id = data.get("sessionId") or "default"
    if not cell_specs:
        return jsonify({"error": "cells array is required"}), 400

    remote_tasks = []
    remote_indices = []
    results = [None] * len(cell_specs)

    for idx, spec in enumerate(cell_specs):
        node_id = spec.get("nodeId") or "auto"
        task_id = spec.get("taskId") or str(uuid.uuid4())
        code = spec.get("code", "")
        if node_id == "current":
            results[idx] = {**_execute_local_code(code, task_id, session_id=session_id), "cellId": spec.get("cellId")}
        else:
            remote_indices.append(idx)
            remote_tasks.append(
                {
                    "taskId": task_id,
                    "type": "execute",
                    "targetNodeId": node_id,
                    "payload": {
                        "mode": "cell",
                        "codeId": str(uuid.uuid4()),
                        "code": code,
                    },
                }
            )

    if remote_tasks:
        try:
            resp = requests.post(
                f"{COMM_SERVER_URL}/distribute/batch",
                headers=_comm_headers(),
                json={"tasks": remote_tasks, "maxRetries": 2},
                timeout=315,
            )
            resp.raise_for_status()
            batch_results = resp.json().get("results", [])
            for r_idx, orig_idx in enumerate(remote_indices):
                res_item = batch_results[r_idx] if r_idx < len(batch_results) else {"error": "Missing result"}
                updated_vars = res_item.pop("updatedVars", None)
                if isinstance(updated_vars, dict):
                    for k, v in updated_vars.items():
                        try:
                            kernel_globals[k] = _deserialize(v)
                        except Exception:
                            pass
                results[orig_idx] = {**res_item, "cellId": cell_specs[orig_idx].get("cellId")}
        except Exception as e:
            for orig_idx in remote_indices:
                results[orig_idx] = {
                    "cellId": cell_specs[orig_idx].get("cellId"),
                    "error": f"Parallel distribution failed: {str(e)}",
                }

    return jsonify({"status": "success", "results": results})


@app.route("/api/interrupt/<node_id>", methods=["POST"])
def interrupt_code(node_id):
    data = request.get_json(silent=True) or {}
    task_id = data.get("taskId")
    session_id = data.get("sessionId") or "default"
    if node_id != "current":
        target_node = "all" if node_id == "auto" and not task_id else node_id
        try:
            resp = requests.post(
                f"{COMM_SERVER_URL}/interrupt",
                headers=_comm_headers(),
                json={"nodeId": target_node, "taskId": task_id},
                timeout=5,
            )
            resp.raise_for_status()
            return jsonify({"status": "sent"})
        except Exception as e:
            return jsonify({"error": f"CommServer Error: {str(e)}"}), 500
    sess = kernel_manager.get_or_create(session_id)
    interrupted = sess.interrupt()
    return jsonify(
        {
            "status": "interrupted" if interrupted else "idle",
            "interrupted": interrupted,
            "sessionId": sess.session_id,
        }
    )


@app.route("/api/interrupt/task/<task_id>", methods=["POST"])
def interrupt_task(task_id):
    try:
        resp = requests.post(
            f"{COMM_SERVER_URL}/interrupt",
            headers=_comm_headers(),
            json={"taskId": task_id},
            timeout=5,
        )
        resp.raise_for_status()
        return jsonify(resp.json())
    except Exception as e:
        return jsonify({"error": f"CommServer Error: {str(e)}"}), 500


@app.route("/api/kernel/restart", methods=["POST"])
def restart_kernel():
    global _last_local_reset_ts
    data = request.get_json(silent=True) or {}
    session_id = data.get("sessionId") or "default"
    if session_id == "default":
        _last_local_reset_ts = time.time()
    _init_kernel_globals(session_id)
    if session_id == "default":
        try:
            requests.post(
                f"{COMM_SERVER_URL}/kernel/reset",
                headers=_comm_headers(),
                timeout=5,
            )
        except Exception:
            pass
    return jsonify(
        {
            "status": "success",
            "sessionId": session_id,
            "message": "Local and cluster kernel state reset.",
        }
    )


# ── Completion, Inspection, Variables, Kernelspecs, Sessions & Debugger ──────


@app.route("/api/complete", methods=["POST"])
def api_complete():
    data = request.get_json(silent=True) or {}
    code = data.get("code", "")
    cursor_pos = data.get("cursorPos", len(code))
    session_id = data.get("sessionId") or "default"
    sess = kernel_manager.get_or_create(session_id)
    return jsonify(sess.complete(code, cursor_pos))


@app.route("/api/inspect", methods=["POST"])
def api_inspect():
    data = request.get_json(silent=True) or {}
    code = data.get("code", "")
    cursor_pos = data.get("cursorPos", len(code))
    session_id = data.get("sessionId") or "default"
    sess = kernel_manager.get_or_create(session_id)
    return jsonify(sess.inspect_symbol(code, cursor_pos))


@app.route("/api/variables", methods=["GET"])
def api_variables():
    session_id = request.args.get("sessionId") or "default"
    sess = kernel_manager.get_or_create(session_id)
    return jsonify({"sessionId": sess.session_id, "variables": sess.list_variables()})


@app.route("/api/variables/<name>", methods=["DELETE"])
def api_delete_variable(name):
    session_id = request.args.get("sessionId") or "default"
    sess = kernel_manager.get_or_create(session_id)
    deleted = sess.delete_variable(name)
    return jsonify({"deleted": deleted, "name": name})


@app.route("/api/kernelspecs", methods=["GET"])
def api_kernelspecs():
    return jsonify({"kernelspecs": discover_kernelspecs()})


@app.route("/api/sessions", methods=["GET", "POST"])
def api_sessions():
    if request.method == "POST":
        data = request.get_json(silent=True) or {}
        sess = kernel_manager.create_session(
            name=data.get("name", "Untitled.ipynb"),
            kernel_name=data.get("kernelName", "python3"),
        )
        return jsonify({"session": sess.to_dict()}), 201
    return jsonify({"sessions": kernel_manager.list_sessions()})


@app.route("/api/sessions/<session_id>", methods=["DELETE"])
def api_delete_session(session_id):
    ok = kernel_manager.delete_session(session_id)
    return jsonify({"deleted": ok, "sessionId": session_id})


@app.route("/api/sessions/<session_id>/kernel", methods=["POST"])
def api_switch_kernel(session_id):
    data = request.get_json(silent=True) or {}
    kernel_name = data.get("kernelName", "python3")
    sess = kernel_manager.switch_kernel(session_id, kernel_name)
    return jsonify({"session": sess.to_dict()})


@app.route("/api/debug/start", methods=["POST"])
def api_debug_start():
    data = request.get_json(silent=True) or {}
    session_id = data.get("sessionId") or "default"
    code = data.get("code", "")
    breakpoints = data.get("breakpoints") or []
    sess = kernel_manager.get_or_create(session_id)
    return jsonify(sess.start_debug(code, breakpoints))


@app.route("/api/debug/command", methods=["POST"])
def api_debug_command():
    data = request.get_json(silent=True) or {}
    session_id = data.get("sessionId") or "default"
    cmd = data.get("command", "step_over")
    sess = kernel_manager.get_or_create(session_id)
    return jsonify(sess.debug_command(cmd))


@app.route("/api/debug/state", methods=["GET"])
def api_debug_state():
    session_id = request.args.get("sessionId") or "default"
    sess = kernel_manager.get_or_create(session_id)
    if not sess.active_debugger:
        return jsonify({"paused": False, "finished": True, "line": None, "stack": [], "locals": []})
    return jsonify(sess.active_debugger.get_state())


@app.route("/api/debug/stop", methods=["POST"])
def api_debug_stop():
    data = request.get_json(silent=True) or {}
    session_id = data.get("sessionId") or "default"
    sess = kernel_manager.get_or_create(session_id)
    sess.stop_debug()
    return jsonify({"status": "stopped"})


# ── Workspace File Browser, Checkpoints, Export & Integrated Terminal ────────


@app.route("/api/files", methods=["GET", "DELETE"])
def api_files():
    rel_path = request.args.get("path", "")
    try:
        if request.method == "DELETE":
            return jsonify(workspace_manager.delete_entry(rel_path))
        return jsonify(workspace_manager.list_dir(rel_path))
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    except FileNotFoundError as e:
        return jsonify({"error": str(e)}), 404


@app.route("/api/files/content", methods=["GET", "PUT"])
def api_file_content():
    try:
        if request.method == "PUT":
            data = request.get_json(silent=True) or {}
            return jsonify(workspace_manager.write_file(data.get("path", ""), data.get("content", "")))
        rel_path = request.args.get("path", "")
        return jsonify(workspace_manager.read_file(rel_path))
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    except FileNotFoundError as e:
        return jsonify({"error": str(e)}), 404


@app.route("/api/files/create", methods=["POST"])
def api_file_create():
    data = request.get_json(silent=True) or {}
    try:
        res = workspace_manager.create_entry(
            data.get("path", ""), data.get("name", ""), data.get("kind", "file")
        )
        return jsonify(res), 201
    except FileExistsError as e:
        return jsonify({"error": str(e)}), 409
    except (ValueError, FileNotFoundError) as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/files/rename", methods=["POST"])
def api_file_rename():
    data = request.get_json(silent=True) or {}
    try:
        return jsonify(workspace_manager.rename_entry(data.get("path", ""), data.get("newName", "")))
    except FileExistsError as e:
        return jsonify({"error": str(e)}), 409
    except (ValueError, FileNotFoundError) as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/files/upload", methods=["POST"])
def api_file_upload():
    parent_path = request.form.get("path", "")
    uploaded = request.files.get("file")
    if uploaded is None or not uploaded.filename:
        return jsonify({"error": "No file provided"}), 400
    try:
        res = workspace_manager.save_upload(parent_path, uploaded.filename, uploaded.read())
        return jsonify(res), 201
    except ValueError as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/files/move", methods=["POST"])
def api_file_move():
    data = request.get_json(silent=True) or {}
    try:
        return jsonify(workspace_manager.move_entry(data.get("src", ""), data.get("dst", "")))
    except FileExistsError as e:
        return jsonify({"error": str(e)}), 409
    except (ValueError, FileNotFoundError) as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/files/copy", methods=["POST"])
def api_file_copy():
    data = request.get_json(silent=True) or {}
    try:
        return jsonify(workspace_manager.copy_entry(data.get("src", ""), data.get("dst", ""))), 201
    except FileExistsError as e:
        return jsonify({"error": str(e)}), 409
    except (ValueError, FileNotFoundError) as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/files/download", methods=["GET"])
def api_file_download():
    rel_path = request.args.get("path", "")
    try:
        target = workspace_manager._safe_path(rel_path)
        if not os.path.isfile(target):
            return jsonify({"error": f"File not found: {rel_path}"}), 404
        return send_file(target, as_attachment=True, download_name=os.path.basename(target))
    except ValueError as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/checkpoints", methods=["GET", "POST"])
def api_checkpoints():
    if request.method == "POST":
        data = request.get_json(silent=True) or {}
        rec = workspace_manager.create_checkpoint(
            data.get("notebookKey", "Untitled.ipynb"),
            data.get("notebook") or {},
            label=data.get("label"),
        )
        return jsonify({"checkpoint": rec}), 201
    nb_key = request.args.get("notebookKey", "Untitled.ipynb")
    return jsonify({"checkpoints": workspace_manager.list_checkpoints(nb_key)})


@app.route("/api/checkpoints/restore", methods=["POST"])
def api_checkpoint_restore():
    data = request.get_json(silent=True) or {}
    try:
        rec = workspace_manager.get_checkpoint(
            data.get("notebookKey", "Untitled.ipynb"), data.get("id", "")
        )
        return jsonify({"checkpoint": rec})
    except FileNotFoundError as e:
        return jsonify({"error": str(e)}), 404


@app.route("/api/checkpoints/<cp_id>", methods=["DELETE"])
def api_checkpoint_delete(cp_id):
    nb_key = request.args.get("notebookKey", "Untitled.ipynb")
    try:
        return jsonify(workspace_manager.delete_checkpoint(nb_key, cp_id))
    except FileNotFoundError as e:
        return jsonify({"error": str(e)}), 404


@app.route("/api/export", methods=["POST"])
def api_export():
    data = request.get_json(silent=True) or {}
    fmt = data.get("format", "html")
    title = data.get("title", "Notebook")
    notebook = data.get("notebook") or {}
    result = export_notebook(notebook, fmt=fmt, title=title)
    return jsonify(result)


@app.route("/api/terminal/cwd", methods=["GET"])
def api_terminal_cwd():
    return jsonify({"cwd": terminal_session.cwd, "root": workspace_manager.root})


@app.route("/api/terminal/cd", methods=["POST"])
def api_terminal_cd():
    data = request.get_json(silent=True) or {}
    rel_path = data.get("path", "")
    try:
        target = workspace_manager._safe_path(rel_path) if rel_path else workspace_manager.root
        if not os.path.isdir(target):
            return jsonify({"error": f"Directory not found: {rel_path}"}), 404
        cwd = terminal_session.set_cwd(target, update_root=False)
        return jsonify({"cwd": cwd, "root": workspace_manager.root})
    except ValueError as e:
        return jsonify({"error": str(e)}), 400


@app.route("/api/terminal/complete", methods=["POST"])
def api_terminal_complete():
    data = request.get_json(silent=True) or {}
    return jsonify(terminal_session.complete(data.get("line", "")))


@app.route("/api/terminal/exec", methods=["POST"])
def api_terminal_exec():
    data = request.get_json(silent=True) or {}
    command = data.get("command", "")
    timeout = float(data.get("timeout", 30.0))
    return jsonify(terminal_session.execute(command, timeout=min(max(timeout, 1.0), 120.0)))


@app.route("/api/terminal/interrupt", methods=["POST"])
def api_terminal_interrupt():
    return jsonify({"interrupted": terminal_session.interrupt()})


@app.route("/api/workspace/root", methods=["GET", "POST"])
def api_workspace_root():
    if request.method == "POST":
        data = request.get_json(silent=True) or {}
        try:
            new_root = workspace_manager.set_root(data.get("path", ""))
            terminal_session.set_cwd(new_root)
            return jsonify({"root": new_root, "cwd": terminal_session.cwd})
        except ValueError as e:
            return jsonify({"error": str(e)}), 400
        except FileNotFoundError as e:
            return jsonify({"error": str(e)}), 404
    return jsonify({"root": workspace_manager.root, "cwd": terminal_session.cwd})


@app.route("/api/fs/browse", methods=["GET"])
def api_fs_browse():
    raw_path = request.args.get("path", "") or workspace_manager.root
    include_hidden = request.args.get("hidden", "false").lower() == "true"
    try:
        return jsonify(browse_host_directories(raw_path, include_hidden=include_hidden))
    except FileNotFoundError as e:
        return jsonify({"error": str(e)}), 404
    except PermissionError as e:
        return jsonify({"error": str(e)}), 403


# ── Patch Manager Proxy Endpoints ───────────────────────────────────────────


@app.route("/api/patch/baselines", methods=["GET", "POST"])
def api_patch_baselines():
    if request.method == "POST":
        return _proxy_comm("POST", "/patch/baselines", json_body=request.get_json(silent=True) or {})
    return _proxy_comm("GET", "/patch/baselines")


@app.route("/api/patch/baselines/<baseline_id>", methods=["DELETE"])
def api_patch_baseline_delete(baseline_id):
    import urllib.parse

    return _proxy_comm("DELETE", f"/patch/baselines/{urllib.parse.quote(baseline_id, safe='')}")


@app.route("/api/patch/compliance", methods=["GET"])
def api_patch_compliance():
    head_py = f"{sys.version_info.major}.{sys.version_info.minor}"
    return _proxy_comm("GET", "/patch/compliance", params={"headPythonMinor": head_py}, timeout=45)


@app.route("/api/patch/apply", methods=["POST"])
def api_patch_apply():
    body = request.get_json(silent=True) or {}
    return _proxy_comm("POST", "/patch/apply", json_body=body, timeout=240)


@app.route("/api/patch/runs", methods=["GET"])
def api_patch_runs():
    limit = request.args.get("limit", "25")
    return _proxy_comm("GET", "/patch/runs", params={"limit": limit})


@app.route("/api/patch/rollback/<run_id>", methods=["POST"])
def api_patch_rollback(run_id):
    import urllib.parse

    return _proxy_comm("POST", f"/patch/rollback/{urllib.parse.quote(run_id, safe='')}", timeout=240)


# ── Systems Manager Proxy Endpoints ─────────────────────────────────────────


@app.route("/api/ssm/inventory", methods=["GET"])
def api_ssm_inventory():
    return _proxy_comm("GET", "/ssm/inventory")


@app.route("/api/ssm/nodes/<node_id>/tags", methods=["POST"])
def api_ssm_node_tags(node_id):
    import urllib.parse

    return _proxy_comm(
        "POST",
        f"/ssm/nodes/{urllib.parse.quote(node_id, safe='')}/tags",
        json_body=request.get_json(silent=True) or {},
    )


@app.route("/api/ssm/nodes/<node_id>/drain", methods=["POST"])
def api_ssm_node_drain(node_id):
    import urllib.parse

    return _proxy_comm(
        "POST",
        f"/ssm/nodes/{urllib.parse.quote(node_id, safe='')}/drain",
        json_body=request.get_json(silent=True) or {},
    )


@app.route("/api/ssm/nodes/<node_id>/action", methods=["POST"])
def api_ssm_node_action(node_id):
    import urllib.parse

    return _proxy_comm(
        "POST",
        f"/ssm/nodes/{urllib.parse.quote(node_id, safe='')}/action",
        json_body=request.get_json(silent=True) or {},
        timeout=45,
    )


@app.route("/api/ssm/command", methods=["POST"])
def api_ssm_command():
    return _proxy_comm(
        "POST",
        "/ssm/command",
        json_body=request.get_json(silent=True) or {},
        timeout=135,
    )


@app.route("/api/ssm/commands", methods=["GET"])
def api_ssm_commands():
    limit = request.args.get("limit", "25")
    return _proxy_comm("GET", "/ssm/commands", params={"limit": limit})


@app.route("/api/ssm/params", methods=["GET", "POST", "DELETE"])
def api_ssm_params():
    if request.method == "POST":
        return _proxy_comm("POST", "/ssm/params", json_body=request.get_json(silent=True) or {})
    if request.method == "DELETE":
        import urllib.parse

        name = (request.args.get("name") or "").strip()
        if not name:
            return jsonify({"status": "error", "error": "name query parameter is required"}), 400
        return _proxy_comm("DELETE", f"/ssm/params/{urllib.parse.quote(name, safe='')}")
    return _proxy_comm("GET", "/ssm/params")


@app.route("/api/ssm/params/value", methods=["GET"])
def api_ssm_param_value_query():
    import urllib.parse

    name = (request.args.get("name") or "").strip()
    if not name:
        return jsonify({"status": "error", "error": "name query parameter is required"}), 400
    return _proxy_comm("GET", f"/ssm/params/{urllib.parse.quote(name, safe='')}/value")


@app.route("/api/ssm/params/<path:name>/value", methods=["GET"])
def api_ssm_param_value(name):
    import urllib.parse

    return _proxy_comm("GET", f"/ssm/params/{urllib.parse.quote(name, safe='')}/value")


@app.route("/api/ssm/params/<path:name>", methods=["DELETE"])
def api_ssm_param_delete(name):
    import urllib.parse

    return _proxy_comm("DELETE", f"/ssm/params/{urllib.parse.quote(name, safe='')}")


@app.route("/api/app/shutdown", methods=["POST"])
def api_app_shutdown():
    """Gracefully shut down local desktop app servers (CommServer + Notebook Engine)."""
    if app.config.get("TESTING"):
        return jsonify({"status": "shutting_down", "testing": True})

    runtime_file = os.getenv("CF_RUNTIME_FILE", "").strip()

    def _do_shutdown():
        time.sleep(0.35)
        _clear_globals_cache()
        if runtime_file and os.path.isfile(runtime_file):
            try:
                with open(runtime_file, "r", encoding="utf-8") as fh:
                    rt = json.load(fh)
                comm_pid = rt.get("commPid")
                if comm_pid and int(comm_pid) != os.getpid():
                    try:
                        import psutil

                        p = psutil.Process(int(comm_pid))
                        for child in p.children(recursive=True):
                            child.terminate()
                        p.terminate()
                    except Exception:
                        pass
                try:
                    os.remove(runtime_file)
                except OSError:
                    pass
            except Exception:
                pass
        os._exit(0)

    threading.Thread(target=_do_shutdown, daemon=True).start()
    return jsonify({"status": "shutting_down"})


@app.route("/api/poll_input", methods=["GET"])
def poll_input():
    with input_lock:
        return jsonify(
            {
                "is_blocked": input_state["is_blocked"],
                "prompt": input_state["prompt"],
            }
        )


@app.route("/api/provide_input", methods=["POST"])
def provide_input():
    global input_state
    data = request.get_json() or {}
    with input_lock:
        if input_state["is_blocked"]:
            input_state["response"] = data.get("response", "")
            input_state["is_blocked"] = False
            input_state["event"].set()
            return jsonify({"status": "ok"})
        return jsonify({"status": "not_blocked"}), 400


def _clear_globals_cache():
    try:
        requests.delete(
            f"{COMM_SERVER_URL}/vars/clear",
            headers=_comm_headers(),
            timeout=3,
        )
    except Exception:
        pass


atexit.register(_clear_globals_cache)


def _signal_handler(sig, frame):
    _clear_globals_cache()
    raise SystemExit(0)


signal.signal(signal.SIGINT, _signal_handler)
signal.signal(signal.SIGTERM, _signal_handler)

if __name__ == "__main__":
    port = int(os.getenv("PORT", 8000))
    if os.getenv("FLASK_DEBUG", "false").lower() == "true":
        app.run(host="0.0.0.0", port=port, debug=True)
    else:
        serve(app, host="0.0.0.0", port=port, threads=16)
