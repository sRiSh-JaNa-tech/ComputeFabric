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
from IPython.core.interactiveshell import InteractiveShell
from traitlets.config import Config

from cf_runtime import ComputeFabricRuntime
from imports import *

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


jupyter_shell = None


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
    kernel_globals["input"] = _custom_input
    kernel_globals["cf"] = cf_runtime


_init_kernel_globals()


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


ws_client = None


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


def _execute_local_code(code: str, task_id: str):
    stdout_capture = io.StringIO()
    stderr_capture = io.StringIO()
    error_msg = None
    captured_images = []
    original_show = _patch_plt_show(captured_images)
    cap = StreamingCapture(ws_client, "notebook-engine", task_id)

    try:
        with contextlib.redirect_stdout(stdout_capture), contextlib.redirect_stderr(
            stderr_capture
        ), cap:
            res = jupyter_shell.run_cell(code, store_history=False)
            kernel_globals["input"] = _custom_input
            kernel_globals["cf"] = cf_runtime

            err = res.error_before_exec or res.error_in_exec
            if err is not None:
                error_msg = "".join(traceback.format_exception(type(err), err, err.__traceback__))
            else:
                try:
                    transformed = jupyter_shell.transform_cell(code)
                    tree = ast.parse(transformed)
                    import_statements = [
                        ast.unparse(node)
                        for node in tree.body
                        if isinstance(node, (ast.Import, ast.ImportFrom))
                    ]
                    if import_statements and ws_client is not None:
                        try:
                            ws_client.send(
                                json.dumps(
                                    {
                                        "type": "broadcast_imports",
                                        "nodeId": "notebook-engine",
                                        "imports": "\n".join(import_statements),
                                    }
                                )
                            )
                        except Exception:
                            pass
                except Exception:
                    pass
    except Exception:
        error_msg = traceback.format_exc()

    captured_images.extend(_capture_matplotlib_figures())

    if original_show is not None:
        try:
            plt.show = original_show
        except Exception:
            pass

    threading.Thread(target=_sync_globals_to_cache, daemon=True).start()

    full_output = stdout_capture.getvalue() + "".join(cap.captured_stdout)
    full_stderr = stderr_capture.getvalue() + "".join(cap.captured_stderr)
    if full_stderr and not error_msg:
        full_output = f"{full_output}{full_stderr}"

    return {
        "output": full_output,
        "error": error_msg,
        "images": captured_images,
        "executedOn": "current",
        "nodeName": "Head (Local Kernel)",
    }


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


def _proxy_comm(method: str, path: str, payload=None, timeout: float = 10):
    try:
        resp = requests.request(
            method,
            f"{COMM_SERVER_URL}{path}",
            headers=_comm_headers(),
            json=payload,
            timeout=timeout,
        )
        try:
            body = resp.json()
        except Exception:
            body = {"error": resp.text}
        return jsonify(body), resp.status_code
    except Exception as e:
        return jsonify({"status": "error", "error": str(e)}), 502


@app.route("/api/cloud-nodes", methods=["GET", "POST"])
def api_cloud_nodes():
    if request.method == "POST":
        return _proxy_comm("POST", "/cloud-nodes", request.get_json(silent=True) or {}, timeout=10)
    return _proxy_comm("GET", "/cloud-nodes")


@app.route("/api/cloud-nodes/batch", methods=["POST"])
def api_cloud_nodes_batch():
    return _proxy_comm("POST", "/cloud-nodes/batch", request.get_json(silent=True) or {}, timeout=15)


@app.route("/api/cloud-nodes/<cloud_id>", methods=["DELETE"])
def api_delete_cloud_node(cloud_id):
    return _proxy_comm("DELETE", f"/cloud-nodes/{cloud_id}")


@app.route("/api/nodes/<node_id>/remove", methods=["POST"])
def api_remove_node(node_id):
    return _proxy_comm("POST", f"/nodes/{node_id}/remove", request.get_json(silent=True) or {})


@app.route("/api/nodes/<node_id>/reconnect", methods=["POST"])
def api_reconnect_node(node_id):
    return _proxy_comm("POST", f"/nodes/{node_id}/reconnect", request.get_json(silent=True) or {})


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
                for k, v in updated_vars.items():
                    try:
                        kernel_globals[k] = _deserialize(v)
                    except Exception:
                        pass
            return jsonify(result)
        except Exception as e:
            return jsonify({"error": f"CommServer Error: {str(e)}"}), 500

    return jsonify(_execute_local_code(code, task_id))


@app.route("/api/execute_parallel", methods=["POST"])
def execute_parallel():
    """Run multiple cells concurrently across the cluster (and/or locally)."""
    data = request.get_json() or {}
    cell_specs = data.get("cells") or []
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
            results[idx] = {**_execute_local_code(code, task_id), "cellId": spec.get("cellId")}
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
    return jsonify({"error": "Cannot interrupt local execution via edge."}), 400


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
    _init_kernel_globals()
    try:
        requests.post(
            f"{COMM_SERVER_URL}/kernel/reset",
            headers=_comm_headers(),
            timeout=5,
        )
    except Exception:
        pass
    return jsonify({"status": "success", "message": "Local and cluster kernel state reset."})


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
