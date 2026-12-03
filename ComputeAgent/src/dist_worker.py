import base64
import contextlib
import io
import traceback

import cloudpickle


def run_distributed_callable(mode, fn_b64, args_b64, kwargs_b64, items_b64, gpu_id=None):
    """Execute a cloudpickled callable or map chunk in an isolated worker process."""
    import os

    if gpu_id is not None:
        os.environ["CUDA_VISIBLE_DEVICES"] = str(gpu_id)

    stdout_buf = io.StringIO()
    stderr_buf = io.StringIO()
    result_b64 = None
    error_msg = None

    try:
        with contextlib.redirect_stdout(stdout_buf), contextlib.redirect_stderr(stderr_buf):
            fn = cloudpickle.loads(base64.b64decode(fn_b64.encode("ascii")))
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
