from imports import *
import ast

import threading
import websocket
import json
import time
import queue
import os

app = Flask(__name__)
CORS(app)

import logging
log = logging.getLogger('werkzeug')
log.setLevel(logging.ERROR)

# In-memory state mimicking a Jupyter kernel
kernel_globals = {}

input_lock = threading.Lock()
input_state = {
    "is_blocked": False,
    "prompt": "",
    "response": None,
    "event": threading.Event()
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

kernel_globals['input'] = _custom_input

class StreamingCapture:
    def __init__(self, ws, node_id, task_id, target_fds=[1, 2]):
        self.ws = ws
        self.node_id = node_id
        self.task_id = task_id
        self.target_fds = target_fds
        self.pipes = {}
        self.original_fds = {}
        self.threads = []
        self.stop_event = threading.Event()
        self.output_queue = queue.Queue()
        
    def _read_pipe(self, pipe_read, fd_name):
        while not self.stop_event.is_set():
            try:
                data = os.read(pipe_read, 4096)
                if not data:
                    break
                
                text = data.decode('utf-8', errors='replace')
                if text:
                    self.output_queue.put({"text": text, "stream": fd_name})
            except Exception:
                break
                
    def _send_queue(self):
        while not self.stop_event.is_set() or not self.output_queue.empty():
            try:
                item = self.output_queue.get(timeout=0.1)
                text_buffer = [item["text"]]
                stream_type = item["stream"]
                
                # Batch available queue items of the same stream type
                while not self.output_queue.empty():
                    next_item = self.output_queue.queue[0]
                    if next_item["stream"] == stream_type:
                        text_buffer.append(self.output_queue.get()["text"])
                    else:
                        break
                        
                combined_text = "".join(text_buffer)
                
                if self.ws:
                    try:
                        self.ws.send(json.dumps({
                            "type": "execute_output",
                            "nodeId": self.node_id,
                            "taskId": self.task_id,
                            "data": combined_text,
                            "stream": stream_type
                        }))
                    except:
                        pass
                
                time.sleep(0.05) # "slowly deque" as requested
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
            import ctypes
            if os.name == 'nt':
                msvcrt = ctypes.cdll.msvcrt
                msvcrt.fflush(None)
        except:
            pass
            
        time.sleep(0.1) # Give reader threads time to catch flushed output
        self.stop_event.set()
        
        for fd, original in self.original_fds.items():
            try:
                os.dup2(original, fd)
                os.close(original)
            except:
                pass
        for fd in self.target_fds:
            if fd in self.pipes:
                try:
                    os.close(self.pipes[fd][0])
                except:
                    pass
        
        if hasattr(self, 'sender_thread'):
            self.sender_thread.join(timeout=1.0)

ws_client = None

def start_ws_client():
    global ws_client
    print("[NOTEBOOK DEBUG] start_ws_client thread has started!", flush=True)
    while True:
        try:
            def on_message(ws, message):
                try:
                    data = json.loads(message)
                    if data.get("type") == "import_sync":
                        imports_code = data.get("payload", {}).get("imports", "")
                        if imports_code:
                            exec(imports_code, kernel_globals)
                            print(f"Notebook synced imports:\n{imports_code}", flush=True)
                except Exception as e:
                    pass

            def on_open(ws):
                ws.send(json.dumps({"type": "register", "nodeId": "notebook-engine"}))
                print("Notebook connected to CommServer for import syncs", flush=True)

            ws = websocket.WebSocketApp(
                "ws://localhost:5380",
                on_open=on_open,
                on_message=on_message
            )
            ws_client = ws
            ws.run_forever()
        except Exception as e:
            print(f"[WS CLIENT ERROR] {e}", flush=True)
        time.sleep(3)

# Start WS client in the background automatically
threading.Thread(target=start_ws_client, daemon=True).start()

def _style_fig_for_dark_bg(fig):
    """Apply dark-theme styling so text is visible on dark backgrounds."""
    fig.patch.set_facecolor('#0f172a')
    for ax in fig.get_axes():
        ax.set_facecolor('#1e293b')
        ax.tick_params(colors='#e2e8f0', which='both')
        ax.xaxis.label.set_color('#e2e8f0')
        ax.yaxis.label.set_color('#e2e8f0')
        ax.title.set_color('#e2e8f0')
        for spine in ax.spines.values():
            spine.set_edgecolor('#475569')


def _capture_matplotlib_figures():
    """Capture all open matplotlib figures as base64 PNG strings and close them."""
    images = []
    try:

        for fig_num in plt.get_fignums():
            fig = plt.figure(fig_num)
            _style_fig_for_dark_bg(fig)
            buf = io.BytesIO()
            fig.savefig(buf, format='png', dpi=100, bbox_inches='tight',
                        facecolor='#0f172a', edgecolor='none')
            buf.seek(0)
            images.append(base64.b64encode(buf.getvalue()).decode('utf-8'))
            buf.close()
        plt.close('all')
    except ImportError:
        pass  # matplotlib not installed, skip
    return images


def _patch_plt_show(image_list):
    """
    Replace plt.show() so it captures figures into image_list
    instead of trying to open a GUI window.
    """
    try:
        original_show = plt.show

        def patched_show(*args, **kwargs):
            for fig_num in plt.get_fignums():
                fig = plt.figure(fig_num)
                _style_fig_for_dark_bg(fig)
                buf = io.BytesIO()
                fig.savefig(buf, format='png', dpi=100, bbox_inches='tight',
                            facecolor='#0f172a', edgecolor='none')
                buf.seek(0)
                image_list.append(base64.b64encode(buf.getvalue()).decode('utf-8'))
                buf.close()
            plt.close('all')

        plt.show = patched_show
        return original_show
    except ImportError:
        return None


@app.route("/")
def read_root():
    return render_template("index.html")

@app.route("/get_version")
def getVersion():
    version = platform.python_version()
    return jsonify({"version" : version})


@app.route("/api/execute", methods=["POST"])
@app.route("/api/execute/<node_id>", methods=["POST"])
def execute_code(node_id="current"):
    global kernel_globals, ws_client
    data = request.get_json()
    code = data.get("code", "")
    taskId = data.get("taskId", str(uuid.uuid4()))
    
    if node_id != 'current':
        payload = {
            "type": "execute",
            "nodeId": node_id,
            "taskId": taskId,
            "payload": {
                "codeId": str(uuid.uuid4()),
                "code": code
            }
        }
        try:
            resp = requests.post("http://localhost:5380/execute", json=payload)
            resp.raise_for_status()
            return jsonify(resp.json())
        except Exception as e:
            return jsonify({"error": f"CommServer Error: {str(e)}"}), 500

    stdout_capture = io.StringIO()
    stderr_capture = io.StringIO()
    error_msg = None
    captured_images = []

    # Patch plt.show() before execution
    original_show = _patch_plt_show(captured_images)

    try:
        # Use StreamingCapture for local execution as well
        with contextlib.redirect_stdout(stdout_capture), \
             contextlib.redirect_stderr(stderr_capture), \
             StreamingCapture(ws_client, "notebook-engine", taskId):
            
            tree = ast.parse(code)
            if tree.body:
                last_node = tree.body[-1]
                if isinstance(last_node, ast.Expr):
                    if len(tree.body) > 1:
                        exec_tree = ast.Module(body=tree.body[:-1], type_ignores=[])
                        exec(compile(exec_tree, "<string>", "exec"), kernel_globals)
                    eval_tree = ast.Expression(body=last_node.value)
                    val = eval(compile(eval_tree, "<string>", "eval"), kernel_globals)
                    if val is not None:
                        print(repr(val))
                else:
                    compiled_code = compile(code, "<string>", "exec")
                    exec(compiled_code, kernel_globals)
            
            # Check for imports and broadcast them
            import_statements = []
            for node in tree.body:
                if isinstance(node, (ast.Import, ast.ImportFrom)):
                    import_statements.append(ast.unparse(node))
            
            if import_statements:
                if ws_client is not None:
                    try:
                        ws_client.send(json.dumps({
                            "type": "broadcast_imports",
                            "nodeId": "notebook-engine",
                            "imports": "\n".join(import_statements)
                        }))
                    except Exception as e:
                        pass
    except Exception as e:
        error_msg = traceback.format_exc()

    # Auto-capture any remaining open figures not captured by plt.show()
    remaining = _capture_matplotlib_figures()
    captured_images.extend(remaining)

    # Restore original plt.show()
    if original_show is not None:
        try:
            plt.show = original_show
        except ImportError:
            pass

    return jsonify({
        "output": stdout_capture.getvalue(),
        "error": stderr_capture.getvalue() or error_msg,
        "images": captured_images
    })

@app.route("/api/interrupt/<node_id>", methods=["POST"])
def interrupt_code(node_id):
    if node_id != 'current':
        try:
            resp = requests.post("http://localhost:5380/interrupt", json={"nodeId": node_id})
            resp.raise_for_status()
            return jsonify({"status": "sent"})
        except Exception as e:
            return jsonify({"error": f"CommServer Error: {str(e)}"}), 500
    return jsonify({"error": "Cannot interrupt local execution via edge."}), 400

@app.route("/api/poll_input", methods=["GET"])
def poll_input():
    with input_lock:
        return jsonify({
            "is_blocked": input_state["is_blocked"],
            "prompt": input_state["prompt"]
        })

@app.route("/api/provide_input", methods=["POST"])
def provide_input():
    global input_state
    data = request.get_json()
    with input_lock:
        if input_state["is_blocked"]:
            input_state["response"] = data.get("response", "")
            input_state["is_blocked"] = False
            input_state["event"].set()
            return jsonify({"status": "ok"})
        return jsonify({"status": "not_blocked"}), 400

if __name__ == "__main__":
    app.run(host="0.0.0.0", port=8000, debug=True)
