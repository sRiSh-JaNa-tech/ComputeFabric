import json
import os
import secrets
import signal
import socket
import string
import subprocess
import sys
import time
import urllib.request

EVICT_EXIT_CODE = 42
UPDATE_EXIT_CODE = 43


def _log(msg: str):
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    print(f"[cf-supervisor {ts}] {msg}", flush=True)


def _check_health(port: int, timeout: float = 3.0) -> dict | None:
    url = f"http://127.0.0.1:{port}/health"
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            if resp.status == 200:
                return json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None
    return None


def _build_worker_cmd() -> list[str]:
    if __package__:
        return [sys.executable, "-m", f"{__package__}.agent"]
    agent_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "agent.py")
    return [sys.executable, agent_path]


def _load_or_create_persistent_node_id(node_name: str) -> str:
    safe_name = "".join(c if (c.isalnum() or c in "-_.") else "_" for c in (node_name or "worker"))[:48] or "worker"
    state_dir = os.path.join(os.path.expanduser("~"), ".computefabric")
    id_file = os.path.join(state_dir, f"node_id_{safe_name}")
    try:
        if os.path.isfile(id_file):
            with open(id_file, "r", encoding="utf-8") as fh:
                existing = fh.read().strip()
            if existing:
                return existing
    except OSError:
        pass
    suffix = "".join(secrets.choice(string.ascii_lowercase + string.digits) for _ in range(6))
    new_id = f"{safe_name}-{suffix}"
    try:
        os.makedirs(state_dir, exist_ok=True)
        with open(id_file, "w", encoding="utf-8") as fh:
            fh.write(new_id + "\n")
    except OSError:
        pass
    return new_id


def _terminate_proc(proc: subprocess.Popen):
    """Terminate the worker process AND all descendant subprocesses (e.g. ProcessPoolExecutor)."""
    if proc is None:
        return
    try:
        import psutil

        try:
            parent = psutil.Process(proc.pid)
            children = parent.children(recursive=True)
        except psutil.NoSuchProcess:
            children = []
            parent = None

        for child in children:
            try:
                child.terminate()
            except Exception:
                pass
        if parent is not None:
            try:
                parent.terminate()
            except Exception:
                pass
        targets = [p for p in ([parent] + children) if p is not None]
        if targets:
            _, alive = psutil.wait_procs(targets, timeout=5.0)
            for p in alive:
                try:
                    p.kill()
                except Exception:
                    pass
    except Exception:
        pass

    if proc.poll() is None:
        try:
            proc.terminate()
            proc.wait(timeout=5)
        except Exception:
            try:
                proc.kill()
                proc.wait(timeout=3)
            except Exception:
                pass


def run_supervisor(extra_env: dict | None = None) -> int:
    """Run ComputeAgent nonstop with crash & hang auto-recovery."""
    env = os.environ.copy()
    if extra_env:
        env.update({k: str(v) for k, v in extra_env.items() if v is not None})
    env["CF_SUPERVISED"] = "1"

    # Pin a stable persistent CF_NODE_ID across hot-restarts (exit 43), crashes, and reboots
    if not env.get("CF_NODE_ID"):
        node_name = env.get("CF_NODE_NAME") or socket.gethostname() or "worker"
        env["CF_NODE_ID"] = _load_or_create_persistent_node_id(node_name)

    health_port = int(env.get("PORT", "5000"))
    backoff_s = 1
    restarts = 0
    stop_requested = False
    received_signal = None
    active_proc: subprocess.Popen | None = None

    def _on_signal(signum, _frame):
        # Strictly reentrancy-safe: set flag only; perform logging & cleanup on the main loop
        nonlocal stop_requested, received_signal
        stop_requested = True
        received_signal = signum

    signal.signal(signal.SIGINT, _on_signal)
    signal.signal(signal.SIGTERM, _on_signal)

    while not stop_requested:
        started_at = time.time()
        cmd = _build_worker_cmd()
        _log(
            f"Starting worker (mode={env.get('CF_AGENT_MODE', 'client')}, "
            f"health_port={health_port}, restarts={restarts})..."
        )
        popen_kwargs = {}
        if os.name != "nt":
            popen_kwargs["start_new_session"] = True
        active_proc = subprocess.Popen(cmd, env=env, **popen_kwargs)

        missed_health = 0
        grace_until = started_at + 25.0
        killed_for_hang = False

        while not stop_requested:
            rc = active_proc.poll()
            if rc is not None:
                break

            try:
                active_proc.wait(timeout=5)
                break
            except subprocess.TimeoutExpired:
                pass
            if stop_requested or active_proc.poll() is not None:
                break

            if time.time() < grace_until:
                continue

            health = _check_health(health_port, timeout=5.0)
            if health is not None and (not health.get("node_id") or health.get("node_id") == env["CF_NODE_ID"]):
                missed_health = 0
                if (time.time() - started_at) > 60.0 and backoff_s > 1:
                    backoff_s = 1
                if health.get("evicted"):
                    _log("Worker reported eviction by Head; waiting for exit...")
            else:
                missed_health += 1
                _log(f"Health check missed ({missed_health}/6) on :{health_port}")
                if missed_health >= 6:
                    _log("Worker unresponsive; self-healing by restarting process tree...")
                    killed_for_hang = True
                    _terminate_proc(active_proc)
                    break

        if stop_requested:
            _log(f"Received signal {received_signal}; shutting down worker process tree...")
            _terminate_proc(active_proc)
            return 0

        rc = active_proc.returncode
        if rc == EVICT_EXIT_CODE:
            _log("Worker was removed/blocked by Head (exit 42). Stopping supervisor.")
            return EVICT_EXIT_CODE
        if rc == UPDATE_EXIT_CODE:
            _log("Worker requested hot-update/restart (exit 43). Respawning immediately...")
            backoff_s = 1
            time.sleep(0.3)
            continue
        if rc == 0 and not killed_for_hang:
            _log("Worker exited cleanly (exit 0).")
            return 0

        restarts += 1
        uptime = round(time.time() - started_at, 1)
        _log(
            f"Worker stopped (rc={rc}, uptime={uptime}s, hung={killed_for_hang}). "
            f"Self-healing restart #{restarts} in {backoff_s}s..."
        )
        time.sleep(backoff_s)
        backoff_s = min(30, backoff_s * 2)

    return 0


if __name__ == "__main__":
    sys.exit(run_supervisor())
