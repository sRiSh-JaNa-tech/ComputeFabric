import secrets
import ast
import queue

from imports import *

load_dotenv()

agent_log_fd = os.dup(1)
def agent_log(*args, **kwargs):
    msg = " ".join(map(str, args))
    try:
        os.write(agent_log_fd, (msg + '\n').encode('utf-8'))
    except:
        pass

app = Flask(__name__)

# In-memory state mimicking a Jupyter kernel
kernel_globals = {}

def _disabled_input(prompt=""):
    raise RuntimeError("Interactive input() is disabled in remote notebook execution to prevent thread blocking.")

kernel_globals['input'] = _disabled_input

def _deserialize(val):
    """
    Reconstruct a Python object from a typed envelope sent by the notebook.
    Envelope format: { "__cf_type__": "<type>", "__cf_data__": <data>, ... }
    Plain primitives / lists / dicts are returned as-is.
    """
    if not isinstance(val, dict) or "__cf_type__" not in val:
        return val  # plain JSON value, no reconstruction needed

    cf_type = val["__cf_type__"]
    cf_data = val.get("__cf_data__")

    # ── pandas DataFrame ─────────────────────────────────────────────────────
    if cf_type == "dataframe":
        try:
            import pandas as pd
            return pd.read_json(cf_data, orient="split")
        except Exception as e:
            agent_log(f"[deserialize] DataFrame failed: {e}")
            return cf_data

    # ── pandas Series ─────────────────────────────────────────────────────────
    if cf_type == "series":
        try:
            import pandas as pd
            s = pd.read_json(cf_data, orient="split", typ="series")
            s.name = val.get("__cf_name__")
            return s
        except Exception as e:
            agent_log(f"[deserialize] Series failed: {e}")
            return cf_data

    # ── numpy ndarray ────────────────────────────────────────────────────────
    if cf_type == "ndarray":
        try:
            import numpy as np
            return np.array(cf_data, dtype=val.get("__cf_dtype__"))
        except Exception as e:
            agent_log(f"[deserialize] ndarray failed: {e}")
            return cf_data

    # ── Recursive structures ──────────────────────────────────────────────────
    if cf_type == "list":
        return [_deserialize(item) for item in cf_data]

    if cf_type == "dict":
        return {k: _deserialize(v) for k, v in cf_data.items()}

    # ── repr fallback: return the string as-is ───────────────────────────────
    if cf_type == "repr":
        return cf_data

    return val  # unknown type, pass through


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
                os.close(pipe_write) # the FD 'fd' now holds the write end
                
                t = threading.Thread(target=self._read_pipe, args=(pipe_read, fd_name), daemon=True)
                t.start()
                self.threads.append(t)
            except Exception as e:
                agent_log(f"Error redirecting FD {fd}: {e}")
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        # Flush buffers
        try:
            sys.stdout.flush()
            sys.stderr.flush()
            import ctypes
            if os.name == 'nt':
                msvcrt = ctypes.cdll.msvcrt
                msvcrt.fflush(None)
        except:
            pass
            
        time.sleep(0.1) # Give reader threads a tiny bit to read flushed data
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

NODE_ID = ''.join(secrets.choice(string.ascii_letters + string.digits) for _ in range(8))
REGISTRY_URL = "https://computefabric.onrender.com/getConn/Capybara_34"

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


class AgentState:
    def __init__(self):
        self.is_connected = False
        self.server_url = None
        self.retry_count = 0
        self.last_heartbeat = None
        self.active_ws = None

state = AgentState()
task_queue = queue.Queue()
TASK_THREAD_ID = None

def connect_host():
    """Fetch server URL from registry."""
    agent_log(f"Fetching server info from {REGISTRY_URL}...")
    response = requests.get(REGISTRY_URL)
    response.raise_for_status()
    data = response.json()
    
    if data.get("status") != "found" or not data.get("data"):
        raise Exception("Server not found in registry")
    
    link = data["data"]["link"]
    # Convert http/https to ws/wss
    if link.startswith("http"):
        server_url = link.replace("http", "ws", 1)
    else:
        server_url = link
        
    return server_url

def process_queue_tasks():
    global kernel_globals, TASK_THREAD_ID
    TASK_THREAD_ID = threading.get_ident()
    while True:
        data = task_queue.get()
        if data is None:
            continue
        try:
            ws = state.active_ws
            if not ws or not state.is_connected:
                agent_log(f"Skipping task, ws closed: {data.get('type')}")
                continue
            
            agent_log(f"Executing: {data.get('type')}")

            if data.get("type") == "task":
                # Original logic: result = value * 2
                payload = data.get("payload") or {}
                value = payload.get("value", 0)
                result = value * 2
                
                ws.send(json.dumps({
                    "type": "result",
                    "nodeId": NODE_ID,
                    "taskId": data.get("taskId"),
                    "result": result
                }))
                
            elif data.get("type") == "specs":
                from cust_func.get_specs import get_system_info
                specs = get_system_info()
                ws.send(json.dumps({
                    "type": "specs_result",
                    "nodeId": NODE_ID,
                    "taskId": data.get("taskId"),
                    "specs": specs
                }))

            elif data.get("type") == "execute":
                stdout_capture = io.StringIO()
                stderr_capture = io.StringIO()
                error_msg = None
                captured_images = []
                
                taskId = data.get("taskId")
                payload = data.get("payload") or {}
                code = payload.get("code", "")

                # Patch plt.show() before execution
                original_show = _patch_plt_show(captured_images)

                try:
                    # Use both sys.stdout redirection and FD redirection
                    with contextlib.redirect_stdout(stdout_capture), \
                         contextlib.redirect_stderr(stderr_capture), \
                         StreamingCapture(ws, NODE_ID, taskId):
                        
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
                        ws.send(json.dumps({
                            "type": "broadcast_imports",
                            "nodeId": NODE_ID,
                            "imports": "\n".join(import_statements)
                        }))
                except KeyboardInterrupt:
                    error_msg = "Execution interrupted by user (KeyboardInterrupt)"
                    agent_log("Execution interrupted.")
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

                ws.send(json.dumps({
                    "type": "execute_result",
                    "nodeId": NODE_ID,
                    "taskId": data.get("taskId"),
                    "output": stdout_capture.getvalue(),
                    "error": stderr_capture.getvalue() or error_msg,
                    "images": captured_images
                }))

            elif data.get("type") == "import_sync":
                imports_code = data.get("payload", {}).get("imports", "")
                if imports_code:
                    try:
                        exec(imports_code, kernel_globals)
                        agent_log(f"Synced imports:\n{imports_code}")
                    except Exception as e:
                        agent_log(f"Error syncing imports: {e}")

            elif data.get("type") == "var_sync":
                vars_data = data.get("payload", {}).get("vars", {})
                if vars_data:
                    updated = []
                    for k, v in vars_data.items():
                        try:
                            kernel_globals[k] = _deserialize(v)
                            updated.append(k)
                        except Exception as e:
                            agent_log(f"var_sync: failed to set '{k}': {e}")
                    agent_log(f"var_sync: updated {len(updated)} variable(s) from notebook: {updated}")

        except BaseException as e:
            agent_log(f"Error processing task: {e}")

def start_agent():
    """Main background loop for the WebSocket agent."""
    global kernel_globals
    while True:
        try:
            if not state.server_url or state.retry_count >= 10:
                state.server_url = connect_host()
                state.retry_count = 0
            
            agent_log(f"[Attempt {state.retry_count + 1}/10] Connecting to {state.server_url}...")
            
            def on_message(ws, message):
                try:
                    data = json.loads(message)
                    if data.get('type') == 'interrupt':
                        agent_log("Interrupt received!")
                        import ctypes
                        res = ctypes.pythonapi.PyThreadState_SetAsyncExc(ctypes.c_long(TASK_THREAD_ID), ctypes.py_object(KeyboardInterrupt))
                        if res == 0:
                            agent_log("Invalid thread id for interrupt")
                        elif res != 1:
                            ctypes.pythonapi.PyThreadState_SetAsyncExc(ctypes.c_long(TASK_THREAD_ID), 0)
                            agent_log("Interrupt failed")
                        return
                    agent_log(f"Queued: {data.get('type')}")
                    task_queue.put(data)
                except Exception as e:
                    agent_log(f"Error queueing message: {e}")

            def on_error(ws, error):
                agent_log(f"WebSocket error: {error}")

            def on_close(ws, close_status_code, close_msg):
                state.is_connected = False
                state.active_ws = None
                agent_log("Disconnected from server.")

            def on_open(ws):
                state.is_connected = True
                state.active_ws = ws
                state.retry_count = 0
                agent_log("Connected to server.")
                
                # Register node
                ws.send(json.dumps({
                    "type": "register",
                    "nodeId": NODE_ID
                }))
                
                # Heartbeat thread
                def send_heartbeat():
                    while state.is_connected:
                        try:
                            ws.send(json.dumps({
                                "type": "heartbeat",
                                "nodeId": NODE_ID
                            }))
                            state.last_heartbeat = time.time()
                        except Exception:
                            break
                        time.sleep(5)
                
                hb_thread = threading.Thread(target=send_heartbeat, daemon=True)
                hb_thread.start()

            ws = websocket.WebSocketApp(
                state.server_url,
                on_open=on_open,
                on_message=on_message,
                on_error=on_error,
                on_close=on_close
            )
            
            ws.run_forever()
            
        except Exception as e:
            print(f"Agent error: {e}", flush=True)
            
        state.retry_count += 1
        print("Reconnecting in 3 seconds...", flush=True)
        time.sleep(3)

@app.route('/')
def dashboard():
    return render_template_string("""
    <!DOCTYPE html>
    <html>
    <head>
        <title>Compute Agent Dashboard</title>
        <style>
            body {
                background-color: #0f172a;
                color: #e2e8f0;
                font-family: Arial, sans-serif;
                text-align: center;
                padding: 40px;
            }
            .card {
                background: #1e293b;
                padding: 20px;
                margin: 20px auto;
                width: 400px;
                border-radius: 10px;
                box-shadow: 0 0 10px rgba(0,0,0,0.5);
            }
            .status {
                font-size: 20px;
                font-weight: bold;
            }
            .online { color: #22c55e; }
            .offline { color: #ef4444; }
        </style>
    </head>
    <body>

        <h1>⚡ Compute Agent Dashboard</h1>

        <div class="card">
            <p><strong>Node ID:</strong> {{ node_id }}</p>
            <p class="status">
                Status:
                {% if is_connected %}
                    <span class="online">🟢 Connected</span>
                {% else %}
                    <span class="offline">🔴 Disconnected</span>
                {% endif %}
            </p>
            <p><strong>Server URL:</strong> {{ server_url }}</p>
            <p><strong>Last Heartbeat:</strong> {{ last_heartbeat }}</p>
        </div>

        <div class="card">
            <h3>Endpoints</h3>
            <p>/status</p>
            <p>/specs</p>
        </div>

    </body>
    </html>
    """, 
    node_id=NODE_ID,
    is_connected=state.is_connected,
    server_url=state.server_url,
    last_heartbeat=state.last_heartbeat
    )

@app.route('/status')
def get_status():
    return jsonify({
        "node_id": NODE_ID,
        "is_connected": state.is_connected,
        "server_url": state.server_url,
        "last_heartbeat": state.last_heartbeat
    })

@app.route('/specs')
def get_specs():
    return jsonify(get_system_info())

if __name__ == "__main__":
    # Start the task processing queue loop in background thread
    task_thread = threading.Thread(target=process_queue_tasks, daemon=True)
    task_thread.start()

    # Start agent in background thread
    agent_thread = threading.Thread(target=start_agent, daemon=True)
    agent_thread.start()
    

    
    # Run Flask server
    port = int(os.getenv("PORT", 5000))
    serve(app, host='0.0.0.0', port=port)
