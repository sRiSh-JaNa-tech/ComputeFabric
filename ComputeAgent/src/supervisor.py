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


def _terminate_proc(proc: subprocess.Popen):
    if proc.poll() is not None:
        return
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

    # Pin a stable CF_NODE_ID across hot-restarts (exit 43) and crash recoveries
    if not env.get("CF_NODE_ID"):
        node_name = env.get("CF_NODE_NAME") or socket.gethostname() or "worker"
        suffix = "".join(secrets.choice(string.ascii_lowercase + string.digits) for _ in range(6))
        env["CF_NODE_ID"] = f"{node_name}-{suffix}"

    health_port = int(env.get("PORT", "5000"))
    backoff_s = 1
    restarts = 0
    stop_requested = False
    active_proc: subprocess.Popen | None = None

    def _on_signal(signum, _frame):
        nonlocal stop_requested
        stop_requested = True
        _log(f"Received signal {signum}; shutting down worker...")
        if active_proc is not None:
            _terminate_proc(active_proc)

    signal.signal(signal.SIGINT, _on_signal)
    signal.signal(signal.SIGTERM, _on_signal)

    while not stop_requested:
        started_at = time.time()
        cmd = _build_worker_cmd()
        _log(
            f"Starting worker (mode={env.get('CF_AGENT_MODE', 'client')}, "
            f"health_port={health_port}, restarts={restarts})..."
        )
        active_proc = subprocess.Popen(cmd, env=env)

        missed_health = 0
        grace_until = started_at + 15.0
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

            health = _check_health(health_port)
            if health is not None:
                missed_health = 0
                if (time.time() - started_at) > 60.0 and backoff_s > 1:
                    backoff_s = 1
                if health.get("evicted"):
                    _log("Worker reported eviction by Head; waiting for exit...")
            else:
                missed_health += 1
                _log(f"Health check missed ({missed_health}/3) on :{health_port}")
                if missed_health >= 3:
                    _log("Worker unresponsive; self-healing by restarting process...")
                    killed_for_hang = True
                    _terminate_proc(active_proc)
                    break

        if stop_requested:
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
