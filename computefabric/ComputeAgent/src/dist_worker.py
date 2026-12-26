import base64
import contextlib
import hashlib
import hmac
import io
import math
import os
import sys
import traceback

import cloudpickle


def _encode_json_safe(val):
    """Encode common Python return values into strict RFC-8259 JSON-safe structures without pickle."""
    if val is None or isinstance(val, (bool, int, str)):
        return val
    if isinstance(val, float):
        if math.isnan(val):
            return {"__cf_type__": "float", "value": "nan"}
        if math.isinf(val):
            return {"__cf_type__": "float", "value": "inf" if val > 0 else "-inf"}
        return val
    if isinstance(val, tuple):
        return {"__cf_type__": "tuple", "items": [_encode_json_safe(x) for x in val]}
    if isinstance(val, set):
        return {"__cf_type__": "set", "items": [_encode_json_safe(x) for x in val]}
    if isinstance(val, list):
        return [_encode_json_safe(x) for x in val]
    if isinstance(val, dict):
        out = {}
        for k, v in val.items():
            if not isinstance(k, str):
                raise TypeError("Non-string dict key")
            out[k] = _encode_json_safe(v)
        return out
    try:
        import numpy as np

        if isinstance(val, np.ndarray) and val.dtype != object and val.nbytes <= 16 * 1024 * 1024:
            return {
                "__cf_type__": "ndarray_bytes",
                "dtype": str(val.dtype),
                "shape": list(val.shape),
                "b64": base64.b64encode(np.ascontiguousarray(val).tobytes()).decode("ascii"),
            }
        if isinstance(val, np.generic):
            return _encode_json_safe(val.item())
    except Exception:
        pass
    raise TypeError(f"Unsupported JSON-safe type: {type(val).__name__}")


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
    result_json = None
    result_sig = None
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

            try:
                result_json = _encode_json_safe(res)
            except TypeError:
                result_b64 = base64.b64encode(cloudpickle.dumps(res)).decode("ascii")
                tok = (os.getenv("CF_CLUSTER_TOKEN") or "").strip()
                if tok:
                    result_sig = hmac.new(
                        tok.encode("utf-8"), result_b64.encode("ascii"), hashlib.sha256
                    ).hexdigest()
    except Exception:
        error_msg = traceback.format_exc()

    stderr_text = stderr_buf.getvalue()
    output_text = stdout_buf.getvalue()
    if stderr_text and not error_msg:
        output_text = f"{output_text}{stderr_text}" if output_text else stderr_text

    return {
        "output": output_text,
        "stderr": stderr_text,
        "error": error_msg,
        "result_json": result_json,
        "result_b64": result_b64,
        "result_sig": result_sig,
    }
