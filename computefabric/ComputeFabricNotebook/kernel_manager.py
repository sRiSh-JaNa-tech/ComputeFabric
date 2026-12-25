"""
Kernel Session Manager for ComputeFabric Notebook.

Provides:
- Multi-session / multi-kernelspec IPython InteractiveShell management
- Local execution interrupt via PyThreadState_SetAsyncExc(KeyboardInterrupt)
- IPython tab autocomplete (/api/complete) and object inspection (/api/inspect)
- Rich MIME bundle capture (text/html, text/latex, text/markdown, image/svg+xml,
  image/png, image/jpeg, application/json, text/plain) via display_pub & displayhook
- Live variable inspector
- Interactive line-breakpoint debugger (bdb.Bdb)
"""

import ast
import base64
import bdb
import contextlib
import ctypes
import inspect
import io
import json
import os
import queue
import shutil
import sys
import threading
import time
import traceback
import types
import uuid

import cloudpickle
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from IPython.core.interactiveshell import InteractiveShell
from traitlets.config import Config

_SKIP_TYPES = (
    types.ModuleType,
    types.FunctionType,
    types.BuiltinFunctionType,
    types.MethodType,
    type,
)
_SKIP_KEYS = {
    "input",
    "builtins",
    "__builtins__",
    "cf",
    "In",
    "Out",
    "get_ipython",
    "exit",
    "quit",
    "open",
    "display",
}


def discover_kernelspecs():
    """Return available Python kernelspecs in this environment."""
    py_ver = f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}"
    specs = [
        {
            "name": "python3",
            "display_name": f"Python {py_ver} (IPython)",
            "language": "python",
            "executable": sys.executable,
            "description": "In-process IPython kernel with ComputeFabric cluster runtime",
        },
        {
            "name": "python3-clean",
            "display_name": f"Python {py_ver} (Clean Isolated Namespace)",
            "language": "python",
            "executable": sys.executable,
            "description": "Isolated IPython namespace without cluster variable sync",
        },
    ]
    # Also surface any Jupyter kernelspecs installed on disk if present
    search_dirs = [
        os.path.expanduser("~/.local/share/jupyter/kernels"),
        "/usr/local/share/jupyter/kernels",
        "/usr/share/jupyter/kernels",
    ]
    seen = {s["name"] for s in specs}
    for d in search_dirs:
        if not os.path.isdir(d):
            continue
        for entry in sorted(os.listdir(d)):
            kjson = os.path.join(d, entry, "kernel.json")
            if entry not in seen and os.path.isfile(kjson):
                try:
                    with open(kjson, "r", encoding="utf-8") as fh:
                        meta = json.load(fh)
                    specs.append(
                        {
                            "name": entry,
                            "display_name": meta.get("display_name", entry),
                            "language": meta.get("language", "python"),
                            "executable": (meta.get("argv") or [sys.executable])[0],
                            "description": f"Discovered kernelspec ({entry})",
                        }
                    )
                    seen.add(entry)
                except Exception:
                    pass
    return specs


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


def _normalize_mime_bundle(data_dict):
    """Convert an IPython MIME bundle into JSON-serializable strings."""
    cleaned = {}
    if not isinstance(data_dict, dict):
        return cleaned
    for mime, val in data_dict.items():
        if val is None:
            continue
        if isinstance(val, bytes):
            cleaned[mime] = base64.b64encode(val).decode("ascii")
        elif mime == "application/json":
            try:
                json.dumps(val)
                cleaned[mime] = val
            except Exception:
                cleaned[mime] = str(val)
        elif isinstance(val, str):
            cleaned[mime] = val
        else:
            try:
                cleaned[mime] = str(val)
            except Exception:
                pass
    return cleaned


def _format_object_rich(obj):
    """Build a MIME bundle for any Python expression result."""
    if obj is None:
        return {}
    bundle = {}
    # Check standard IPython rich representation methods
    repr_methods = [
        ("_repr_html_", "text/html"),
        ("_repr_latex_", "text/latex"),
        ("_repr_markdown_", "text/markdown"),
        ("_repr_svg_", "image/svg+xml"),
        ("_repr_png_", "image/png"),
        ("_repr_jpeg_", "image/jpeg"),
        ("_repr_json_", "application/json"),
    ]
    for method_name, mime in repr_methods:
        fn = getattr(obj, method_name, None)
        if callable(fn):
            try:
                res = fn()
                if isinstance(res, tuple):
                    res = res[0]
                if res is not None:
                    if isinstance(res, bytes):
                        bundle[mime] = base64.b64encode(res).decode("ascii")
                    elif mime == "application/json":
                        bundle[mime] = res
                    else:
                        bundle[mime] = str(res)
            except Exception:
                pass

    # Fallback: IPython.display objects that implement _repr_mimebundle_
    mb_fn = getattr(obj, "_repr_mimebundle_", None)
    if callable(mb_fn):
        try:
            mb = mb_fn()
            if isinstance(mb, tuple):
                mb = mb[0]
            if isinstance(mb, dict):
                bundle.update(_normalize_mime_bundle(mb))
        except Exception:
            pass

    if not bundle:
        try:
            bundle["text/plain"] = repr(obj)
        except Exception:
            bundle["text/plain"] = str(obj)
    elif "text/plain" not in bundle:
        try:
            bundle["text/plain"] = repr(obj)
        except Exception:
            pass
    return bundle


def _format_var_preview(val):
    """Return concise metadata and preview string for the variable inspector."""
    type_name = type(val).__name__
    shape_or_len = ""
    size_bytes = None
    try:
        size_bytes = sys.getsizeof(val)
    except Exception:
        size_bytes = None

    try:
        import numpy as np
        if isinstance(val, np.ndarray):
            shape_or_len = f"{tuple(val.shape)} ({val.dtype})"
            size_bytes = int(val.nbytes)
    except Exception:
        pass

    try:
        import pandas as pd
        if isinstance(val, pd.DataFrame):
            shape_or_len = f"{val.shape[0]} rows × {val.shape[1]} cols"
            size_bytes = int(val.memory_usage(deep=True).sum())
        elif isinstance(val, pd.Series):
            shape_or_len = f"len={len(val)} ({val.dtype})"
            size_bytes = int(val.memory_usage(deep=True))
    except Exception:
        pass

    if not shape_or_len:
        if isinstance(val, (list, tuple, set, dict, str, bytes)):
            shape_or_len = f"len={len(val)}"

    try:
        preview = repr(val)
        if len(preview) > 160:
            preview = preview[:157] + "..."
    except Exception:
        preview = f"<{type_name}>"

    return {
        "type": type_name,
        "shape": shape_or_len,
        "sizeBytes": size_bytes,
        "preview": preview,
    }


def _raise_keyboard_interrupt_in_thread(tid: int) -> bool:
    """Asynchronously raise KeyboardInterrupt in a running Python thread."""
    if not tid:
        return False
    res = ctypes.pythonapi.PyThreadState_SetAsyncExc(
        ctypes.c_ulong(tid), ctypes.py_object(KeyboardInterrupt)
    )
    if res == 0:
        return False
    if res > 1:
        ctypes.pythonapi.PyThreadState_SetAsyncExc(ctypes.c_ulong(tid), None)
        return False
    return True


class CellDebugger(bdb.Bdb):
    """Interactive single-cell step/breakpoint debugger backed by Python bdb."""

    def __init__(self, target_filename: str, breakpoints: list):
        super().__init__()
        self.target_filename = target_filename
        self.requested_breakpoints = sorted({int(b) for b in (breakpoints or []) if int(b) > 0})
        self.command_queue = queue.Queue()
        self.paused = False
        self.finished = False
        self.error = None
        self.output = ""
        self.current_line = None
        self.stack = []
        self.locals_snapshot = []
        self.state_event = threading.Event()
        self._stop_requested = False
        self._has_paused_once = False

    def user_line(self, frame):
        if frame.f_code.co_filename != self.target_filename:
            return
        if self._stop_requested:
            self.set_quit()
            return
        if (
            not self._has_paused_once
            and self.requested_breakpoints
            and frame.f_lineno not in self.requested_breakpoints
        ):
            self.set_continue()
            return
        self._has_paused_once = True
        self._pause_at_frame(frame)

    def _pause_at_frame(self, frame):
        self.current_line = frame.f_lineno
        frames = []
        f = frame
        while f is not None:
            if f.f_code.co_filename == self.target_filename or len(frames) < 6:
                frames.append(
                    {
                        "function": f.f_code.co_name,
                        "filename": f.f_code.co_filename,
                        "line": f.f_lineno,
                        "isCell": f.f_code.co_filename == self.target_filename,
                    }
                )
            f = f.f_back
        self.stack = frames

        locs = []
        for k, v in list(frame.f_locals.items()):
            if k.startswith("__") or k in _SKIP_KEYS or isinstance(v, _SKIP_TYPES):
                continue
            info = _format_var_preview(v)
            locs.append({"name": k, **info})
        self.locals_snapshot = locs
        self.paused = True
        self.state_event.set()

        cmd = self.command_queue.get()
        self.paused = False

        if cmd == "step_into":
            self.set_step()
        elif cmd == "step_over":
            self.set_next(frame)
        elif cmd == "step_out":
            self.set_return(frame)
        elif cmd == "continue":
            self.set_continue()
        else:
            self._stop_requested = True
            self.set_quit()

    def get_state(self):
        return {
            "paused": self.paused,
            "finished": self.finished,
            "line": self.current_line,
            "breakpoints": self.requested_breakpoints,
            "stack": self.stack,
            "locals": self.locals_snapshot,
            "output": self.output,
            "error": self.error,
        }


class KernelSession:
    """Isolated IPython kernel session supporting rich display, interrupt, completion, and debug."""

    def __init__(self, session_id: str, name: str, kernel_name: str, cf_runtime, input_fn):
        self.session_id = session_id
        self.name = name or "Untitled.ipynb"
        self.kernel_name = kernel_name or "python3"
        self.cf_runtime = cf_runtime
        self.input_fn = input_fn
        self.created_at = time.time()
        self.last_activity = self.created_at
        self.execution_count = 0
        self.status = "idle"
        self.exec_lock = threading.Lock()
        self.active_thread_id = None
        self.active_task_id = None
        self.user_ns = {}
        self.shell = None
        self.active_debugger = None
        self.debug_thread = None
        self._init_shell()

    def _init_shell(self):
        self.user_ns.clear()
        cfg = Config()
        cfg.InteractiveShell.colors = "linux"
        cfg.HistoryManager.enabled = False
        shell = InteractiveShell(config=cfg, user_ns=self.user_ns)
        shell.showtraceback = lambda *a, **kw: None
        shell.showsyntaxerror = lambda *a, **kw: None
        shell.displayhook.write_output_prompt = lambda: None
        self.shell = shell
        self.user_ns["input"] = self.input_fn
        self.user_ns["cf"] = self.cf_runtime

    def reset(self):
        self.stop_debug()
        self._init_shell()
        self.execution_count = 0
        self.status = "idle"
        self.last_activity = time.time()

    def interrupt(self) -> bool:
        if self.active_debugger and not self.active_debugger.finished:
            self.stop_debug()
            return True
        tid = self.active_thread_id
        if tid:
            return _raise_keyboard_interrupt_in_thread(tid)
        return False

    def execute(self, code: str, task_id: str, streaming_capture_cls=None, ws_client=None, sync_cb=None):
        """Execute code in this session capturing ANSI stdout/stderr, rich MIME outputs, and plots."""
        stdout_capture = io.StringIO()
        stderr_capture = io.StringIO()
        error_msg = None
        captured_images = []
        rich_outputs = []
        original_show = _patch_plt_show(captured_images)

        # Capture IPython.display.display() calls via display_pub.publish
        orig_publish = self.shell.display_pub.publish

        def _capture_publish(data, metadata=None, source=None, **kwargs):
            bundle = _normalize_mime_bundle(data)
            if bundle:
                rich_outputs.append(
                    {
                        "output_type": "display_data",
                        "data": bundle,
                        "metadata": metadata or {},
                    }
                )

        self.shell.display_pub.publish = _capture_publish

        # Also suppress plain-text echo of displayhook when we capture rich_outputs directly
        orig_displayhook = self.shell.displayhook.write_format_data

        def _capture_exec_result(format_dict, md_dict=None):
            bundle = _normalize_mime_bundle(format_dict)
            if bundle:
                rich_outputs.append(
                    {
                        "output_type": "execute_result",
                        "data": bundle,
                        "metadata": md_dict or {},
                    }
                )

        self.shell.displayhook.write_format_data = _capture_exec_result

        cap = (
            streaming_capture_cls(ws_client, "notebook-engine", task_id)
            if streaming_capture_cls is not None
            else contextlib.nullcontext()
        )

        with self.exec_lock:
            self.status = "busy"
            self.active_thread_id = threading.get_ident()
            self.active_task_id = task_id
            self.last_activity = time.time()
            self.execution_count += 1
            prev_singleton = InteractiveShell._instance
            InteractiveShell._instance = self.shell
            try:
                with contextlib.redirect_stdout(stdout_capture), contextlib.redirect_stderr(
                    stderr_capture
                ), cap:
                    res = self.shell.run_cell(code, store_history=False)
                    self.user_ns["input"] = self.input_fn
                    self.user_ns["cf"] = self.cf_runtime

                    err = res.error_before_exec or res.error_in_exec
                    if err is not None:
                        error_msg = "".join(
                            traceback.format_exception(type(err), err, err.__traceback__)
                        )
                    else:
                        # Ensure final expression rich repr is captured even if displayhook skipped
                        if res.result is not None and not any(
                            o.get("output_type") == "execute_result" for o in rich_outputs
                        ):
                            bundle = _format_object_rich(res.result)
                            if bundle:
                                rich_outputs.append(
                                    {
                                        "output_type": "execute_result",
                                        "data": bundle,
                                        "metadata": {},
                                    }
                                )
                        if ws_client is not None:
                            try:
                                transformed = self.shell.transform_cell(code)
                                tree = ast.parse(transformed)
                                import_statements = [
                                    ast.unparse(node)
                                    for node in tree.body
                                    if isinstance(node, (ast.Import, ast.ImportFrom))
                                ]
                                if import_statements:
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
            except KeyboardInterrupt:
                error_msg = "KeyboardInterrupt: Execution interrupted by user."
            except Exception:
                error_msg = traceback.format_exc()
            finally:
                InteractiveShell._instance = prev_singleton
                self.shell.display_pub.publish = orig_publish
                self.shell.displayhook.write_format_data = orig_displayhook
                captured_images.extend(_capture_matplotlib_figures())
                if original_show is not None:
                    try:
                        plt.show = original_show
                    except Exception:
                        pass
                self.active_thread_id = None
                self.active_task_id = None
                self.status = "idle"
                self.last_activity = time.time()

        if sync_cb is not None and self.kernel_name != "python3-clean":
            threading.Thread(target=sync_cb, daemon=True).start()

        stream_stdout = "".join(getattr(cap, "captured_stdout", []))
        stream_stderr = "".join(getattr(cap, "captured_stderr", []))
        full_output = stdout_capture.getvalue() + stream_stdout
        full_stderr = stderr_capture.getvalue() + stream_stderr
        if full_stderr and not error_msg:
            full_output = f"{full_output}{full_stderr}"

        # If a plain-text execute_result exists without richer MIME types and stdout is empty,
        # also include it in output for backwards compatibility while preserving rich_outputs.
        has_rich_non_plain = any(
            any(k != "text/plain" for k in (o.get("data") or {}).keys())
            for o in rich_outputs
        )
        if not full_output and rich_outputs and not has_rich_non_plain:
            plain_parts = [
                o["data"]["text/plain"]
                for o in rich_outputs
                if isinstance(o.get("data"), dict) and "text/plain" in o["data"]
            ]
            if plain_parts:
                full_output = "\n".join(plain_parts)
                # Keep execute_result plain text only once to avoid double rendering
                rich_outputs = [
                    o
                    for o in rich_outputs
                    if any(k != "text/plain" for k in (o.get("data") or {}).keys())
                ]

        return {
            "output": full_output,
            "error": error_msg,
            "images": captured_images,
            "richOutputs": rich_outputs,
            "executionCount": self.execution_count,
            "sessionId": self.session_id,
            "executedOn": "current",
            "nodeName": f"Head ({self.kernel_name})",
        }

    def complete(self, code: str, cursor_pos: int):
        """Return IPython-backed code completions at cursor_pos."""
        cursor_pos = max(0, min(len(code), int(cursor_pos)))
        before = code[:cursor_pos]
        line = before.split("\n")[-1]
        # Extract token under cursor (including dotted attributes)
        token_chars = []
        for ch in reversed(line):
            if ch.isalnum() or ch in ("_", "."):
                token_chars.append(ch)
            else:
                break
        token = "".join(reversed(token_chars))
        cursor_start = cursor_pos - len(token)

        matches = []
        try:
            # Prefer modern IPython completer API inside provisionalcompleter context
            if hasattr(self.shell, "Completer") and hasattr(self.shell.Completer, "completions"):
                from IPython.core.completer import provisionalcompleter

                with provisionalcompleter():
                    for comp in self.shell.Completer.completions(line, len(line)):
                        txt = getattr(comp, "text", None)
                        if txt:
                            if "." in token and not txt.startswith(token.rsplit(".", 1)[0] + "."):
                                txt = token.rsplit(".", 1)[0] + "." + txt
                            matches.append(txt)
        except Exception:
            pass

        # Complement with direct namespace / attribute / builtin / keyword lookup
        if token:
            import builtins
            import keyword

            if "." in token:
                parts = token.split(".")
                obj = self.user_ns.get(parts[0], getattr(builtins, parts[0], None))
                for p in parts[1:-1]:
                    obj = getattr(obj, p, None) if obj is not None else None
                prefix = parts[-1]
                base = ".".join(parts[:-1]) + "."
                if obj is not None:
                    for attr in dir(obj):
                        if attr.startswith(prefix) and (prefix.startswith("_") or not attr.startswith("_")):
                            matches.append(base + attr)
            else:
                candidates = set(self.user_ns.keys()) | set(dir(builtins)) | set(keyword.kwlist)
                for c in sorted(candidates):
                    if c.startswith(token) and (token.startswith("_") or not c.startswith("_")):
                        matches.append(c)

        # Deduplicate while preserving order & cap to 60 items
        seen = set()
        typed_matches = []
        for m in matches:
            if m in seen:
                continue
            seen.add(m)
            kind = self._infer_symbol_kind(m)
            typed_matches.append({"text": m, "type": kind})
            if len(typed_matches) >= 60:
                break

        return {
            "matches": [m["text"] for m in typed_matches],
            "items": typed_matches,
            "cursorStart": cursor_start,
            "cursorEnd": cursor_pos,
            "token": token,
        }

    def _infer_symbol_kind(self, symbol: str) -> str:
        import builtins
        import keyword

        if keyword.iskeyword(symbol):
            return "keyword"
        obj = None
        if "." in symbol:
            parts = symbol.split(".")
            obj = self.user_ns.get(parts[0])
            for p in parts[1:]:
                obj = getattr(obj, p, None) if obj is not None else None
        else:
            obj = self.user_ns.get(symbol, getattr(builtins, symbol, None))

        if isinstance(obj, types.ModuleType):
            return "module"
        if isinstance(obj, type):
            return "class"
        if callable(obj):
            return "function"
        if obj is not None:
            return "variable"
        return "symbol"

    def inspect_symbol(self, code: str, cursor_pos: int):
        """Return signature, type, and docstring for the symbol at cursor_pos (Shift+Tab)."""
        cursor_pos = max(0, min(len(code), int(cursor_pos)))
        left = code[:cursor_pos]
        right = code[cursor_pos:]

        # Walk back past opening paren if user hit Shift+Tab inside `func(|`
        trimmed_left = left.rstrip()
        if trimmed_left.endswith("("):
            trimmed_left = trimmed_left[:-1].rstrip()

        l_chars = []
        for ch in reversed(trimmed_left):
            if ch.isalnum() or ch in ("_", "."):
                l_chars.append(ch)
            else:
                break
        r_chars = []
        if trimmed_left == left:
            for ch in right:
                if ch.isalnum() or ch == "_":
                    r_chars.append(ch)
                else:
                    break
        oname = "".join(reversed(l_chars)) + "".join(r_chars)
        if not oname:
            return {"found": False, "name": ""}

        # Resolve object directly for reliable docstring & signature extraction
        import builtins

        direct_obj = None
        if "." in oname:
            parts = oname.split(".")
            direct_obj = self.user_ns.get(parts[0], getattr(builtins, parts[0], None))
            for p in parts[1:]:
                direct_obj = getattr(direct_obj, p, None) if direct_obj is not None else None
        else:
            direct_obj = self.user_ns.get(oname, getattr(builtins, oname, None))

        try:
            info = self.shell.object_inspect(oname, detail_level=1)
            if info and info.get("found"):
                sig = info.get("call_def") or info.get("init_definition") or info.get("definition") or ""
                doc = info.get("docstring") or info.get("init_docstring") or ""
                if (not doc or doc.strip() == "<no docstring>") and direct_obj is not None:
                    doc = inspect.getdoc(direct_obj) or ""
                if not sig and direct_obj is not None and callable(direct_obj):
                    try:
                        sig = f"{oname}{inspect.signature(direct_obj)}"
                    except Exception:
                        sig = ""
                return {
                    "found": True,
                    "name": oname,
                    "typeName": info.get("type_name") or (type(direct_obj).__name__ if direct_obj is not None else ""),
                    "signature": str(sig).strip(),
                    "docstring": str(doc).strip()[:2400],
                    "file": info.get("file") or "",
                }
        except Exception:
            pass

        if direct_obj is not None:
            try:
                sig = str(inspect.signature(direct_obj)) if callable(direct_obj) else ""
            except Exception:
                sig = ""
            return {
                "found": True,
                "name": oname,
                "typeName": type(direct_obj).__name__,
                "signature": f"{oname}{sig}" if sig else "",
                "docstring": (inspect.getdoc(direct_obj) or "")[:2400],
                "file": "",
            }
        return {"found": False, "name": oname}

    def list_variables(self):
        """Return serializable summary of live variables in this session's namespace."""
        items = []
        for k, v in sorted(self.user_ns.items()):
            if k.startswith("_") or k in _SKIP_KEYS or isinstance(v, _SKIP_TYPES):
                continue
            if v is self.cf_runtime:
                continue
            items.append({"name": k, **_format_var_preview(v)})
        return items

    def delete_variable(self, name: str) -> bool:
        if name in self.user_ns and name not in _SKIP_KEYS:
            del self.user_ns[name]
            return True
        return False

    def preview_variable(self, name: str, max_rows: int = 100):
        """Return a rich preview payload (HTML table, JSON tree, or text) for Split Pane inspection."""
        if name not in self.user_ns or name in _SKIP_KEYS:
            return None
        val = self.user_ns[name]
        meta = _format_var_preview(val)

        try:
            import pandas as pd

            if isinstance(val, pd.DataFrame):
                table_html = val.head(max_rows).to_html(classes="csv-table", border=0, max_cols=40)
                return {
                    "name": name,
                    **meta,
                    "kind": "html",
                    "html": table_html,
                    "truncated": len(val) > max_rows,
                    "totalRows": int(len(val)),
                    "shownRows": int(min(len(val), max_rows)),
                }
            if isinstance(val, pd.Series):
                table_html = val.head(max_rows).to_frame().to_html(classes="csv-table", border=0)
                return {
                    "name": name,
                    **meta,
                    "kind": "html",
                    "html": table_html,
                    "truncated": len(val) > max_rows,
                    "totalRows": int(len(val)),
                    "shownRows": int(min(len(val), max_rows)),
                }
        except Exception:
            pass

        def _json_safe(obj, depth=0):
            if depth > 4:
                return repr(obj)[:120]
            if isinstance(obj, (int, float, str, bool, type(None))):
                return obj
            if isinstance(obj, dict):
                out = {}
                for idx, (k, v) in enumerate(obj.items()):
                    if idx >= 100:
                        out["…"] = f"({len(obj) - 100} more keys)"
                        break
                    out[str(k)] = _json_safe(v, depth + 1)
                return out
            if isinstance(obj, (list, tuple, set)):
                seq = list(obj)
                sliced = [_json_safe(x, depth + 1) for x in seq[:100]]
                if len(seq) > 100:
                    sliced.append(f"… ({len(seq) - 100} more items)")
                return sliced
            try:
                import numpy as np

                if isinstance(obj, np.ndarray):
                    flat_slice = obj[:50] if obj.ndim >= 1 else obj
                    return _json_safe(flat_slice.tolist(), depth + 1)
                if isinstance(obj, (np.integer, np.floating, np.bool_)):
                    return obj.item()
            except Exception:
                pass
            return repr(obj)[:200]

        if isinstance(val, (dict, list, tuple, set)) or type(val).__name__ == "ndarray":
            return {
                "name": name,
                **meta,
                "kind": "json",
                "data": _json_safe(val),
            }

        return {
            "name": name,
            **meta,
            "kind": "text",
            "text": repr(val)[:20000],
        }

    def start_debug(self, code: str, breakpoints: list):
        """Start an interactive breakpoint debug session on a single cell's code."""
        self.stop_debug()
        filename = f"<cell-debug-{uuid.uuid4().hex[:6]}>"
        dbg = CellDebugger(filename, breakpoints)
        self.active_debugger = dbg

        def _runner():
            import linecache

            buf = io.StringIO()
            lines = code.splitlines(keepends=True) or ["\n"]
            linecache.cache[filename] = (len(code), None, lines, filename)
            try:
                compiled = compile(code, filename, "exec")
                dbg.reset()
                for ln in dbg.requested_breakpoints:
                    dbg.set_break(filename, ln)
                with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
                    dbg.set_step()
                    sys.settrace(dbg.trace_dispatch)
                    try:
                        exec(compiled, self.user_ns, self.user_ns)
                    finally:
                        sys.settrace(None)
            except bdb.BdbQuit:
                pass
            except Exception:
                dbg.error = traceback.format_exc()
            finally:
                linecache.cache.pop(filename, None)
                dbg.output = buf.getvalue()
                dbg.paused = False
                dbg.finished = True
                dbg.state_event.set()

        t = threading.Thread(target=_runner, daemon=True)
        self.debug_thread = t
        t.start()
        dbg.state_event.wait(timeout=3.0)
        return dbg.get_state()

    def debug_command(self, cmd: str):
        dbg = self.active_debugger
        if not dbg:
            return {"error": "No active debug session", "finished": True, "paused": False}
        if dbg.finished:
            return dbg.get_state()
        dbg.state_event.clear()
        dbg.command_queue.put(cmd)
        dbg.state_event.wait(timeout=3.0)
        return dbg.get_state()

    def stop_debug(self):
        dbg = self.active_debugger
        if dbg and not dbg.finished:
            dbg._stop_requested = True
            dbg.command_queue.put("quit")
            if self.debug_thread:
                self.debug_thread.join(timeout=1.0)
        self.active_debugger = None
        self.debug_thread = None

    def to_dict(self):
        return {
            "sessionId": self.session_id,
            "name": self.name,
            "kernelName": self.kernel_name,
            "status": self.status,
            "executionCount": self.execution_count,
            "variableCount": len(self.list_variables()),
            "createdAt": self.created_at,
            "lastActivity": self.last_activity,
            "debugging": bool(self.active_debugger and not self.active_debugger.finished),
        }


class KernelManager:
    """Manages multiple concurrent KernelSessions (one per open tab/notebook)."""

    def __init__(self, cf_runtime, input_fn):
        self.cf_runtime = cf_runtime
        self.input_fn = input_fn
        self._lock = threading.Lock()
        self.sessions = {}
        self.default_session_id = "default"
        self.get_or_create(self.default_session_id, name="Untitled.ipynb", kernel_name="python3")

    def get_or_create(self, session_id: str = None, name: str = None, kernel_name: str = "python3") -> KernelSession:
        sid = (session_id or self.default_session_id).strip() or self.default_session_id
        with self._lock:
            sess = self.sessions.get(sid)
            if sess is None:
                sess = KernelSession(
                    session_id=sid,
                    name=name or f"{sid}.ipynb",
                    kernel_name=kernel_name or "python3",
                    cf_runtime=self.cf_runtime,
                    input_fn=self.input_fn,
                )
                self.sessions[sid] = sess
            elif name:
                sess.name = name
            return sess

    def create_session(self, name: str = "Untitled.ipynb", kernel_name: str = "python3") -> KernelSession:
        sid = f"sess-{uuid.uuid4().hex[:8]}"
        return self.get_or_create(sid, name=name, kernel_name=kernel_name)

    def delete_session(self, session_id: str) -> bool:
        if session_id == self.default_session_id:
            self.get_or_create(self.default_session_id).reset()
            return True
        with self._lock:
            sess = self.sessions.pop(session_id, None)
            if sess:
                sess.stop_debug()
                return True
            return False

    def switch_kernel(self, session_id: str, kernel_name: str) -> KernelSession:
        sess = self.get_or_create(session_id)
        sess.kernel_name = kernel_name
        sess.reset()
        return sess

    def list_sessions(self):
        with self._lock:
            return [s.to_dict() for s in self.sessions.values()]
