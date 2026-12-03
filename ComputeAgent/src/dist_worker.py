import base64
import contextlib
import io
import os
import sys
import traceback

import cloudpickle


def _load_callable(fn_b64, fn_source=None, fn_name=None, py_version=None):
    """Load callable safely across Python minor versions without CodeType segfaults."""
    local_py = f"{sys.version_info.major}.{sys.version_info.minor}"
    if fn_source and fn_name and py_version and py_version != local_py:
        ns = {}
        exec(compile(fn_source, "<cf_remote>", "exec"), ns)
        if fn_name in ns:
            return ns[fn_name]
    return cloudpickle.loads(base64.b64decode(fn_b64.encode("ascii")))


def run_distributed_callable(
    mode,
    fn_b64,
    args_b64,
    kwargs_b64,
    items_b64,
    gpu_id=None,
    fn_source=None,
    fn_name=None,
    py_version=None,
):
    """Execute a cloudpickled or source-compiled callable in an isolated worker process."""
    if gpu_id is not None:
        os.environ["CUDA_VISIBLE_DEVICES"] = str(gpu_id)

    stdout_buf = io.StringIO()
    stderr_buf = io.StringIO()
    result_b64 = None
    error_msg = None

    try:
        with contextlib.redirect_stdout(stdout_buf), contextlib.redirect_stderr(stderr_buf):
            fn = _load_callable(fn_b64, fn_source=fn_source, fn_name=fn_name, py_version=py_version)
            if mode == "map_chunk":
                items = cloudpickle.loads(base64.b64decode(items_b64.encode("ascii")))
                res = [fn(item) for item in items]
            else:
                args = cloudpickle.loads(base64.b64decode(args_b64.encode("ascii"))) if args_b64 else ()
                kwargs = (
                    cloudpickle.loads(base64.b64decode(kwargs_b64.encode("ascii")))
                    if kwargs_b64
                    else {}
                )
                res = fn(*args, **kwargs)
            result_b64 = base64.b64encode(cloudpickle.dumps(res)).decode("ascii")
    except Exception:
        error_msg = traceback.format_exc()

    return {
        "output": stdout_buf.getvalue(),
        "error": stderr_buf.getvalue() or error_msg,
        "result_b64": result_b64,
    }
