"""
Worker-side Patch Manager & Systems Manager Handlers for ComputeAgent.
"""

import gc
import hashlib
import importlib.metadata
import io
import os
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

AGENT_VERSION = "0.2.0"
UPDATE_EXIT_CODE = 43

_VALID_PKG_SPEC_RE = re.compile(
    r"^[A-Za-z0-9][A-Za-z0-9._-]*"
    r"(?:\[[A-Za-z0-9.,_-]+\])?"
    r"(?:\s*(?:==|>=|<=|~=|!=|>|<)\s*[A-Za-z0-9.*_+!-]+"
    r"(?:\s*,\s*(?:==|>=|<=|~=|!=|>|<)\s*[A-Za-z0-9.*_+!-]+)*)?$"
)


def is_valid_package_spec(spec: str) -> bool:
    s = (spec or "").strip()
    if not s or len(s) > 160 or s.startswith("-"):
        return False
    if any(tok in s for tok in ("@", "://", ";", "`", "$", "\n", "\r")):
        return False
    return bool(_VALID_PKG_SPEC_RE.fullmatch(s))


def _src_dir() -> str:
    return os.path.dirname(os.path.abspath(__file__))


def compute_agent_build_hash(src_dir: str = None) -> str:
    """Compute a deterministic cross-platform SHA-256 build hash of ComputeAgent/src/*.py."""
    base = os.path.realpath(src_dir or _src_dir())
    hasher = hashlib.sha256()
    rel_files = []
    for root, dirs, files in os.walk(base):
        dirs[:] = sorted(d for d in dirs if d != "__pycache__" and not d.startswith("."))
        for fn in sorted(files):
            if fn.endswith(".py") and not fn.startswith("."):
                full = os.path.join(root, fn)
                rel = os.path.relpath(full, base).replace("\\", "/")
                rel_files.append((rel, full))
    rel_files.sort(key=lambda x: x[0])
    for rel, full in rel_files:
        try:
            with open(full, "rb") as fh:
                raw = fh.read().replace(b"\r\n", b"\n")
            hasher.update(rel.encode("utf-8") + b"\0" + raw + b"\0")
        except OSError:
            continue
    return hasher.hexdigest()[:16]


def detect_runtime_type() -> str:
    if os.path.exists("/.dockerenv"):
        return "docker"
    if (os.getenv("CF_NODE_ORIGIN") or "").strip().lower() == "cloud" or (
        os.getenv("CF_AGENT_MODE") or ""
    ).strip().lower() == "server":
        return "cloud-vm"
    return "host"


def _canonical_pkg_name(name: str) -> str:
    return re.sub(r"[-_.]+", "-", (name or "").strip()).lower()


def get_installed_packages() -> dict:
    """Return PEP-503 canonical lowercase package name -> installed version dict."""
    pkgs = {}
    try:
        for dist in importlib.metadata.distributions():
            raw_name = (dist.metadata.get("Name") or "").strip()
            ver = (dist.version or "").strip()
            if raw_name:
                pkgs[_canonical_pkg_name(raw_name)] = ver
    except Exception:
        pass
    return pkgs


def get_runtime_summary(started_at: float = None) -> dict:
    py_full = platform.python_version()
    py_minor = f"{sys.version_info.major}.{sys.version_info.minor}"
    return {
        "pythonVersion": py_full,
        "pythonMinor": py_minor,
        "agentVersion": AGENT_VERSION,
        "agentBuildHash": compute_agent_build_hash(),
        "runtimeType": detect_runtime_type(),
        "executable": sys.executable,
        "uptimeSec": int(max(0, time.time() - started_at)) if started_at else 0,
    }


def _get_free_disk_gb() -> float:
    try:
        import psutil

        target = "/workspace" if (platform.system() != "Windows" and os.path.exists("/workspace")) else os.getcwd()
        return round(psutil.disk_usage(target).free / (1024 ** 3), 2)
    except Exception:
        return 0.0


def handle_patch_scan(started_at: float = None) -> dict:
    summary = get_runtime_summary(started_at)
    summary["packages"] = get_installed_packages()
    summary["freeDiskGB"] = _get_free_disk_gb()
    return {"ok": True, **summary}


def _extract_pkg_name(spec: str) -> str:
    for sep in ("==", ">=", "<=", "~=", "!=", ">", "<", "[", ";"):
        if sep in spec:
            spec = spec.split(sep, 1)[0]
    return _canonical_pkg_name(spec)


def handle_patch_apply(payload: dict, trigger_update_exit_cb=None) -> dict:
    mode = (payload.get("mode") or "pip_sync").strip().lower()
    timeout_sec = min(max(int(payload.get("timeoutSec") or 180), 10), 600)
    t0 = time.perf_counter()

    if mode in ("pip_sync", "rollback"):
        packages = [str(p).strip() for p in (payload.get("packages") or []) if str(p).strip()]
        dry_run = bool(payload.get("dryRun", False))
        if not packages:
            return {"ok": False, "mode": mode, "error": "No packages specified."}

        bad_specs = [p for p in packages if not is_valid_package_spec(p)]
        if bad_specs:
            return {
                "ok": False,
                "mode": mode,
                "error": f"Rejected invalid or unsafe package spec: {bad_specs[0]}",
            }

        before_all = get_installed_packages()
        before_subset = {}
        for spec in packages:
            norm = _extract_pkg_name(spec)
            before_subset[norm] = before_all.get(norm)

        cmd = [sys.executable, "-m", "pip", "install", "--no-cache-dir"]
        if dry_run:
            cmd.append("--dry-run")
        if mode == "pip_sync":
            cmd.append("--upgrade")
        else:
            cmd.append("--force-reinstall")
        cmd.append("--")
        cmd.extend(packages)

        popen_kwargs = {
            "capture_output": True,
            "text": True,
            "timeout": timeout_sec,
        }
        if os.name == "nt":
            popen_kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)

        try:
            proc = subprocess.run(cmd, **popen_kwargs)
            after_all = get_installed_packages()
            after_subset = {}
            for spec in packages:
                norm = _extract_pkg_name(spec)
                after_subset[norm] = after_all.get(norm)

            rollback_specs = [] if dry_run else [f"{k}=={v}" for k, v in before_subset.items() if v]
            return {
                "ok": proc.returncode == 0,
                "mode": mode,
                "dryRun": dry_run,
                "exitCode": proc.returncode,
                "stdout": (proc.stdout or "")[-4000:],
                "stderr": (proc.stderr or "")[-2000:],
                "beforeVersions": before_subset,
                "afterVersions": after_subset,
                "rollbackPackages": rollback_specs,
                "durationMs": int((time.perf_counter() - t0) * 1000),
            }
        except subprocess.TimeoutExpired:
            return {"ok": False, "mode": mode, "error": f"pip install timed out after {timeout_sec}s"}
        except Exception as e:
            return {"ok": False, "mode": mode, "error": str(e)}

    if mode == "agent_update":
        bundle_url = (payload.get("bundleUrl") or "").strip()
        bundle_b64 = (payload.get("bundleBase64") or "").strip()
        expected_sha = (payload.get("expectedSha256") or "").strip().lower()
        allowed_base_url = (payload.get("allowedBaseUrl") or "").strip().rstrip("/")
        cluster_token = (payload.get("token") or os.getenv("CF_CLUSTER_TOKEN", "")).strip()
        if not bundle_url and not bundle_b64:
            return {"ok": False, "mode": mode, "error": "bundleUrl or bundleBase64 is required for agent_update."}

        if not re.fullmatch(r"[0-9a-f]{64}", expected_sha):
            return {
                "ok": False,
                "mode": mode,
                "error": "expectedSha256 (64-char hex SHA-256) is required for agent_update.",
            }

        if bundle_b64:
            try:
                import base64
                raw_bytes = base64.b64decode(bundle_b64)
            except Exception as e:
                return {"ok": False, "mode": mode, "error": f"Failed to decode bundleBase64: {e}"}
        else:
            parsed_url = urllib.parse.urlparse(bundle_url)
            if parsed_url.scheme not in ("http", "https") or not parsed_url.netloc:
                return {"ok": False, "mode": mode, "error": "Invalid bundleUrl scheme or host."}
            if allowed_base_url:
                parsed_base = urllib.parse.urlparse(allowed_base_url)
                if (parsed_url.scheme, parsed_url.netloc.lower()) != (
                    parsed_base.scheme,
                    parsed_base.netloc.lower(),
                ):
                    return {
                        "ok": False,
                        "mode": mode,
                        "error": f"bundleUrl origin mismatch (expected {parsed_base.netloc}).",
                    }

            class _NoCrossOriginRedirect(urllib.request.HTTPRedirectHandler):
                def redirect_request(self, req, fp, code, msg, headers, newurl):
                    target = urllib.parse.urlparse(newurl)
                    if (target.scheme, target.netloc.lower()) != (
                        parsed_url.scheme,
                        parsed_url.netloc.lower(),
                    ):
                        raise urllib.error.HTTPError(
                            newurl, code, "Cross-origin redirect blocked for bundleUrl", headers, fp
                        )
                    return super().redirect_request(req, fp, code, msg, headers, newurl)

            try:
                headers = {"X-CF-Token": cluster_token} if cluster_token else {}
                req = urllib.request.Request(bundle_url, headers=headers, method="GET")
                opener = urllib.request.build_opener(_NoCrossOriginRedirect())
                with opener.open(req, timeout=30) as resp:
                    raw_bytes = resp.read()
            except Exception as e:
                return {"ok": False, "mode": mode, "error": f"Failed to download agent bundle: {e}"}

        actual_sha = hashlib.sha256(raw_bytes).hexdigest().lower()
        if actual_sha != expected_sha:
            return {
                "ok": False,
                "mode": mode,
                "error": f"Bundle SHA-256 mismatch (expected {expected_sha[:12]}, got {actual_sha[:12]}).",
            }

        target_dir = os.path.realpath(_src_dir())
        dry_run = bool(payload.get("dryRun", False))
        staged_files = []
        try:
            with tarfile.open(fileobj=io.BytesIO(raw_bytes), mode="r:gz") as tf:
                for member in tf.getmembers():
                    if member.issym() or member.islnk() or not member.isreg():
                        continue
                    rel_name = member.name.replace("\\", "/").lstrip("/")
                    if ".." in rel_name.split("/") or not rel_name.endswith(".py"):
                        continue
                    dest = os.path.realpath(os.path.join(target_dir, rel_name))
                    if dest != target_dir and not dest.startswith(target_dir + os.sep):
                        continue
                    extracted = tf.extractfile(member)
                    if extracted is not None:
                        staged_files.append((rel_name, dest, extracted.read()))
        except Exception as e:
            return {"ok": False, "mode": mode, "error": f"Failed to read agent bundle: {e}"}

        if not staged_files:
            return {"ok": False, "mode": mode, "error": "Agent bundle contained no valid .py files."}

        updated_files = [rel_name for rel_name, _, _ in staged_files]
        if dry_run:
            return {
                "ok": True,
                "mode": mode,
                "dryRun": True,
                "updatedFiles": updated_files,
                "restartScheduled": False,
                "durationMs": int((time.perf_counter() - t0) * 1000),
            }

        try:
            for _, dest, content in staged_files:
                os.makedirs(os.path.dirname(dest), exist_ok=True)
                tmp_dest = f"{dest}.cf_tmp"
                with open(tmp_dest, "wb") as out_fh:
                    out_fh.write(content)
                os.replace(tmp_dest, dest)
        except Exception as e:
            return {"ok": False, "mode": mode, "error": f"Failed to write agent bundle: {e}"}

        new_hash = compute_agent_build_hash(target_dir)
        if callable(trigger_update_exit_cb):
            threading.Timer(0.6, trigger_update_exit_cb).start()

        return {
            "ok": True,
            "mode": mode,
            "updatedFiles": updated_files,
            "newBuildHash": new_hash,
            "restartScheduled": callable(trigger_update_exit_cb),
            "durationMs": int((time.perf_counter() - t0) * 1000),
        }

    if mode == "os_patch":
        runtime_type = detect_runtime_type()
        if runtime_type == "docker":
            return {
                "ok": True,
                "mode": mode,
                "skipped": True,
                "stdout": "Skipped OS patching inside Docker container (rebuild base image for OS updates).",
                "durationMs": int((time.perf_counter() - t0) * 1000),
            }
        if platform.system() != "Linux" or not shutil.which("apt-get"):
            return {
                "ok": True,
                "mode": mode,
                "skipped": True,
                "stdout": f"OS apt patching not applicable on {platform.system()}.",
                "durationMs": int((time.perf_counter() - t0) * 1000),
            }
        dry_run = bool(payload.get("dryRun", True))
        cmd = "sudo -n apt-get update && sudo -n apt-get -s upgrade" if dry_run else "sudo -n apt-get update && sudo -n DEBIAN_FRONTEND=noninteractive apt-get upgrade -y"
        try:
            proc = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=timeout_sec)
            return {
                "ok": proc.returncode == 0,
                "mode": mode,
                "dryRun": dry_run,
                "exitCode": proc.returncode,
                "stdout": (proc.stdout or "")[-4000:],
                "stderr": (proc.stderr or "")[-2000:],
                "durationMs": int((time.perf_counter() - t0) * 1000),
            }
        except Exception as e:
            return {"ok": False, "mode": mode, "error": str(e)}

    return {"ok": False, "mode": mode, "error": f"Unknown patch mode: {mode}"}


def handle_ssm_run(payload: dict) -> dict:
    command = (payload.get("command") or "").strip()
    mode = (payload.get("mode") or "shell").strip().lower()
    timeout_sec = min(max(int(payload.get("timeoutSec") or 30), 2), 120)
    if not command:
        return {"ok": False, "exitCode": 1, "stdout": "", "stderr": "Command is required.", "durationMs": 0}

    t0 = time.perf_counter()
    popen_kwargs = {
        "capture_output": True,
        "text": True,
        "timeout": timeout_sec,
        "env": {**os.environ, "PYTHONUNBUFFERED": "1"},
    }
    # Strip sensitive Head cluster token from child shell environment
    child_env = os.environ.copy()
    child_env.pop("CF_CLUSTER_TOKEN", None)
    popen_kwargs["env"] = child_env
    if os.name == "nt":
        popen_kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)

    try:
        if mode == "python":
            proc = subprocess.run([sys.executable, "-c", command], **popen_kwargs)
        elif os.name == "nt":
            proc = subprocess.run(
                ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
                **popen_kwargs,
            )
        else:
            proc = subprocess.run(command, shell=True, **popen_kwargs)
        return {
            "ok": proc.returncode == 0,
            "exitCode": proc.returncode,
            "stdout": (proc.stdout or "")[-6000:],
            "stderr": (proc.stderr or "")[-3000:],
            "durationMs": int((time.perf_counter() - t0) * 1000),
        }
    except subprocess.TimeoutExpired:
        return {
            "ok": False,
            "exitCode": 124,
            "stdout": "",
            "stderr": f"Command timed out after {timeout_sec}s.",
            "durationMs": int((time.perf_counter() - t0) * 1000),
        }
    except Exception as e:
        return {
            "ok": False,
            "exitCode": 1,
            "stdout": "",
            "stderr": str(e),
            "durationMs": int((time.perf_counter() - t0) * 1000),
        }


def handle_ssm_action(payload: dict, trigger_restart_cb=None, started_at: float = None) -> dict:
    action = (payload.get("action") or "").strip().lower()
    t0 = time.perf_counter()

    if action == "prune_storage":
        freed_bytes = 0
        removed = 0
        now = time.time()
        tmp_dir = tempfile.gettempdir()
        try:
            for entry in os.scandir(tmp_dir):
                name = entry.name
                # Only prune ComputeFabric-owned temp entries (never arbitrary host tmp* files)
                if not (name.startswith("cf_") or name.startswith("computefabric_")):
                    continue
                try:
                    st = entry.stat(follow_symlinks=False)
                    if (now - st.st_mtime) < 3600:
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        size = sum(
                            os.path.getsize(os.path.join(dp, f))
                            for dp, _, fns in os.walk(entry.path)
                            for f in fns
                            if os.path.exists(os.path.join(dp, f))
                        )
                        shutil.rmtree(entry.path, ignore_errors=True)
                        freed_bytes += size
                        removed += 1
                    else:
                        sz = st.st_size
                        os.remove(entry.path)
                        freed_bytes += sz
                        removed += 1
                except Exception:
                    continue
        except Exception:
            pass

        # Also clean pip cache directory if present
        pip_cache = os.path.expanduser("~/.cache/pip")
        if os.path.isdir(pip_cache):
            try:
                for dp, _, fns in os.walk(pip_cache):
                    for f in fns:
                        fp = os.path.join(dp, f)
                        try:
                            freed_bytes += os.path.getsize(fp)
                        except OSError:
                            pass
                shutil.rmtree(pip_cache, ignore_errors=True)
                removed += 1
            except Exception:
                pass

        gc.collect()
        return {
            "ok": True,
            "action": action,
            "freedMB": round(freed_bytes / (1024 * 1024), 2),
            "itemsRemoved": removed,
            "freeDiskGB": _get_free_disk_gb(),
            "durationMs": int((time.perf_counter() - t0) * 1000),
        }

    if action == "restart":
        if callable(trigger_restart_cb):
            threading.Timer(0.5, trigger_restart_cb).start()
            return {"ok": True, "action": action, "restarting": True}
        return {"ok": False, "action": action, "error": "Restart callback unavailable."}

    if action == "doctor":
        summary = get_runtime_summary(started_at)
        pkgs = get_installed_packages()
        key_mods = {}
        for mod in ("numpy", "pandas", "scikit-learn", "xgboost-cpu", "xgboost", "torch", "cloudpickle", "psutil", "ipython"):
            if mod in pkgs:
                key_mods[mod] = pkgs[mod]
        mem_pct = None
        try:
            import psutil

            mem_pct = round(psutil.virtual_memory().percent, 1)
        except Exception:
            pass
        return {
            "ok": True,
            "action": action,
            "runtime": summary,
            "memoryUsedPercent": mem_pct,
            "uptimeSeconds": summary.get("uptimeSec", 0),
            "freeDiskGB": _get_free_disk_gb(),
            "keyPackages": key_mods,
            "totalPackages": len(pkgs),
            "durationMs": int((time.perf_counter() - t0) * 1000),
        }

    return {"ok": False, "action": action, "error": f"Unknown SSM action: {action}"}
