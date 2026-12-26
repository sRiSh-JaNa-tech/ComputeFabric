import os
import platform
import re
import shutil
import subprocess
import threading
import time

import cpuinfo
import psutil

_STATIC_CACHE_LOCK = threading.Lock()
_STATIC_CPU_INFO = None
_SPECS_CACHE_LOCK = threading.Lock()
_SPECS_CACHE = {"ts": 0.0, "data": None}
_SPECS_TTL_SECONDS = 3.0


def _read_cgroup_memory():
    """Return (limit_bytes, used_bytes) from Linux cgroups v2/v1 if constrained."""
    try:
        # cgroups v2
        with open("/sys/fs/cgroup/memory.max", "r", encoding="utf-8") as f:
            raw_max = f.read().strip()
        if raw_max != "max":
            limit = int(raw_max)
            used = 0
            try:
                with open("/sys/fs/cgroup/memory.current", "r", encoding="utf-8") as f:
                    used = int(f.read().strip())
            except Exception:
                pass
            return limit, used
    except Exception:
        pass

    try:
        # cgroups v1
        with open("/sys/fs/cgroup/memory/memory.limit_in_bytes", "r", encoding="utf-8") as f:
            limit = int(f.read().strip())
        if limit < 1 << 60:
            used = 0
            try:
                with open("/sys/fs/cgroup/memory/memory.usage_in_bytes", "r", encoding="utf-8") as f:
                    used = int(f.read().strip())
            except Exception:
                pass
            return limit, used
    except Exception:
        pass
    return None, None


def _read_cgroup_cpus():
    """Return container CPU quota in logical vCPUs if constrained, else None."""
    try:
        with open("/sys/fs/cgroup/cpu.max", "r", encoding="utf-8") as f:
            parts = f.read().strip().split()
        if len(parts) == 2 and parts[0] != "max":
            quota = int(parts[0])
            period = int(parts[1])
            if period > 0:
                return round(quota / period, 2)
    except Exception:
        pass
    # cgroups v1 fallback
    try:
        with open("/sys/fs/cgroup/cpu/cpu.cfs_quota_us", "r", encoding="utf-8") as f:
            quota = int(f.read().strip())
        with open("/sys/fs/cgroup/cpu/cpu.cfs_period_us", "r", encoding="utf-8") as f:
            period = int(f.read().strip())
        if quota > 0 and period > 0:
            return round(quota / period, 2)
    except Exception:
        pass
    return None


def _find_nvidia_smi():
    """Locate nvidia-smi even under minimal systemd/cron PATH environments."""
    found = shutil.which("nvidia-smi")
    if found:
        return found
    for candidate in (
        "/usr/bin/nvidia-smi",
        "/usr/local/nvidia/bin/nvidia-smi",
        "/usr/local/cuda/bin/nvidia-smi",
        r"C:\Windows\System32\nvidia-smi.exe",
        r"C:\Program Files\NVIDIA Corporation\NVSMI\nvidia-smi.exe",
    ):
        if os.path.isfile(candidate):
            return candidate
    return None


def detect_cuda_version():
    """Return driver-supported CUDA version string (e.g. '12.4') via nvidia-smi, or None."""
    smi = _find_nvidia_smi()
    if not smi:
        return None
    try:
        out = subprocess.check_output(
            [smi],
            stderr=subprocess.DEVNULL,
            timeout=3,
        ).decode("utf-8", errors="ignore")
        m = re.search(r"CUDA Version:\s*([0-9]+\.[0-9]+)", out)
        if m:
            return m.group(1)
    except Exception:
        pass
    return None


def _parse_int_mb(raw_val: str) -> int:
    s = str(raw_val or "").strip()
    if not s or s.upper() in ("[N/A]", "N/A", "NONE"):
        return 0
    try:
        return int(float(s))
    except Exception:
        return 0


def _filter_gpus_by_cuda_visible_devices(gpus: list) -> list:
    """Respect CUDA_VISIBLE_DEVICES so per-GPU cluster-up workers don't over-report all physical GPUs."""
    cvd = os.getenv("CUDA_VISIBLE_DEVICES")
    if cvd is None:
        return gpus
    raw = cvd.strip()
    if raw == "" or raw in ("-1", "NoDevFiles"):
        return []
    selected = []
    for token in (t.strip() for t in raw.split(",") if t.strip()):
        if token.isdigit():
            idx = int(token)
            if 0 <= idx < len(gpus):
                selected.append(gpus[idx])
        else:
            # UUID/MIG token match if nvidia-smi returned uuid
            for g in gpus:
                if g.get("uuid") and token in g["uuid"]:
                    selected.append(g)
                    break
    return selected


def _detect_gpus():
    """Detect NVIDIA GPUs via nvidia-smi (with pynvml fallback), respecting CUDA_VISIBLE_DEVICES."""
    smi = _find_nvidia_smi()
    if smi:
        try:
            output = subprocess.check_output(
                [
                    smi,
                    "--query-gpu=name,memory.total,memory.free,uuid",
                    "--format=csv,noheader,nounits",
                ],
                stderr=subprocess.DEVNULL,
                timeout=3,
            ).decode("utf-8", errors="ignore")
            gpus = []
            for line in output.strip().splitlines():
                parts = [p.strip() for p in line.split(",")]
                if len(parts) >= 3:
                    gpus.append(
                        {
                            "name": parts[0],
                            "memoryTotalMB": _parse_int_mb(parts[1]),
                            "memoryFreeMB": _parse_int_mb(parts[2]),
                            **({"uuid": parts[3]} if len(parts) >= 4 else {}),
                        }
                    )
            if gpus:
                return _filter_gpus_by_cuda_visible_devices(gpus)
        except Exception:
            pass

    # Fallback to nvidia-ml-py (pynvml) if installed
    try:
        import pynvml  # type: ignore

        pynvml.nvmlInit()
        try:
            count = pynvml.nvmlDeviceGetCount()
            gpus = []
            for idx in range(count):
                handle = pynvml.nvmlDeviceGetHandleByIndex(idx)
                name = pynvml.nvmlDeviceGetName(handle)
                if isinstance(name, bytes):
                    name = name.decode("utf-8", errors="ignore")
                mem = pynvml.nvmlDeviceGetMemoryInfo(handle)
                gpus.append(
                    {
                        "name": name,
                        "memoryTotalMB": int(mem.total // (1024 * 1024)),
                        "memoryFreeMB": int(mem.free // (1024 * 1024)),
                    }
                )
            return _filter_gpus_by_cuda_visible_devices(gpus)
        finally:
            pynvml.nvmlShutdown()
    except Exception:
        return []


def _get_storage_info():
    """Return primary workspace/root storage usage without duplicate container bind mounts."""
    if os.path.exists("/.dockerenv"):
        target = "/workspace" if os.path.exists("/workspace") else "/"
        try:
            usage = psutil.disk_usage(target)
            return [
                {
                    "device": "container-fs",
                    "mount": target,
                    "total": usage.total,
                    "size": usage.total,
                    "used": usage.used,
                    "available": usage.free,
                    "type": "Container FS",
                }
            ]
        except Exception:
            pass

    disk_data = []
    seen_devices = set()
    for part in psutil.disk_partitions():
        if part.device in seen_devices:
            continue
        try:
            usage = psutil.disk_usage(part.mountpoint)
            seen_devices.add(part.device)
            disk_data.append(
                {
                    "device": part.device,
                    "mount": part.mountpoint,
                    "total": usage.total,
                    "size": usage.total,
                    "used": usage.used,
                    "available": usage.free,
                    "type": part.fstype or "Disk",
                }
            )
        except Exception:
            continue
    return disk_data


def _get_cached_cpu_info():
    global _STATIC_CPU_INFO
    with _STATIC_CACHE_LOCK:
        if _STATIC_CPU_INFO is None:
            try:
                _STATIC_CPU_INFO = cpuinfo.get_cpu_info() or {}
            except Exception:
                _STATIC_CPU_INFO = {}
        return _STATIC_CPU_INFO


def get_system_info(force_refresh: bool = False):
    """Gather CPU, RAM, Storage, OS, and GPU telemetry (cached with a short TTL)."""
    now = time.monotonic()
    if not force_refresh:
        with _SPECS_CACHE_LOCK:
            if _SPECS_CACHE["data"] is not None and (now - _SPECS_CACHE["ts"]) < _SPECS_TTL_SECONDS:
                return _SPECS_CACHE["data"]

    try:
        cpu_info = _get_cached_cpu_info()
        cpu_percent = psutil.cpu_percent(interval=None)
        logical_cores = psutil.cpu_count(logical=True) or 1
        physical_cores = psutil.cpu_count(logical=False) or 1
        cgroup_cpus = _read_cgroup_cpus()
        effective_cores = min(float(logical_cores), cgroup_cpus) if cgroup_cpus else logical_cores

        cpu_data = {
            "manufacturer": cpu_info.get("vendor_id_raw", "Unknown"),
            "brand": cpu_info.get("brand_raw", platform.processor() or "Unknown CPU"),
            "speed": cpu_info.get("hz_actual_friendly", "Unknown"),
            "cores": physical_cores,
            "physicalCores": effective_cores,
            "hostThreads": logical_cores,
            "loadPercent": cpu_percent,
            "processors": 1,
        }

        mem = psutil.virtual_memory()
        cg_limit, cg_used = _read_cgroup_memory()
        if cg_limit and cg_limit < mem.total:
            total_ram = cg_limit
            used_ram = min(cg_used or 0, total_ram)
            free_ram = max(0, total_ram - used_ram)
            ram_pct = round((used_ram / total_ram) * 100, 1) if total_ram > 0 else 0.0
        else:
            total_ram = mem.total
            used_ram = mem.used
            free_ram = mem.available
            ram_pct = mem.percent

        mem_data = {
            "total": total_ram,
            "free": free_ram,
            "used": used_ram,
            "percent": ram_pct,
            "active": getattr(mem, "active", None),
            "available": free_ram,
        }

        disk_data = _get_storage_info()

        os_data = {
            "platform": platform.system(),
            "distro": platform.release(),
            "release": platform.version(),
            "arch": platform.machine(),
            "hostname": os.getenv("CF_NODE_NAME") or platform.node(),
        }

        gpu_data = _detect_gpus()

        wifi_data = {
            "ssid": "Container/LAN",
            "signal": "N/A",
            "type": "Ethernet/LAN",
        }
        if platform.system() == "Windows":
            try:
                cflags = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
                output = subprocess.check_output(
                    ["netsh", "wlan", "show", "interfaces"],
                    timeout=2,
                    creationflags=cflags,
                ).decode("utf-8", errors="ignore")
                ssid_match = re.search(r"^\s+SSID\s+:\s+(.*)$", output, re.MULTILINE)
                signal_match = re.search(r"^\s+Signal\s+:\s+(.*)$", output, re.MULTILINE)
                if ssid_match:
                    wifi_data["ssid"] = ssid_match.group(1).strip()
                    wifi_data["type"] = "WiFi"
                if signal_match:
                    wifi_data["signal"] = signal_match.group(1).strip()
            except Exception:
                pass

        runtime_data = {
            "pythonVersion": platform.python_version(),
            "pythonMinor": f"{os.sys.version_info.major}.{os.sys.version_info.minor}" if hasattr(os, "sys") else ".".join(platform.python_version().split(".")[:2]),
            "runtimeType": "docker" if os.path.exists("/.dockerenv") else ("cloud-vm" if os.getenv("CF_NODE_ORIGIN") == "cloud" else "host"),
        }
        try:
            try:
                from ..ops_handlers import compute_agent_build_hash, AGENT_VERSION
            except ImportError:
                from ops_handlers import compute_agent_build_hash, AGENT_VERSION
            runtime_data["agentVersion"] = AGENT_VERSION
            runtime_data["agentBuildHash"] = compute_agent_build_hash()
        except Exception:
            pass

        result = {
            "CPU": cpu_data,
            "RAM": mem_data,
            "Disk": disk_data,
            "OS": os_data,
            "GPU": gpu_data,
            "WiFi": wifi_data,
            "Runtime": runtime_data,
        }
        with _SPECS_CACHE_LOCK:
            _SPECS_CACHE["ts"] = time.monotonic()
            _SPECS_CACHE["data"] = result
        return result
    except Exception as e:
        return {"error": str(e)}


if __name__ == "__main__":
    import json

    print(json.dumps(get_system_info(), indent=4))
