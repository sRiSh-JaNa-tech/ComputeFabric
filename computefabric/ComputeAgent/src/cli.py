import argparse
import os
import platform
import shutil
import socket
import subprocess
import sys
import time

if __package__:
    from .supervisor import run_supervisor
else:
    from supervisor import run_supervisor


def _get_system_info():
    if __package__:
        from .cust_func.get_specs import get_system_info
    else:
        from cust_func.get_specs import get_system_info
    return get_system_info()


def _require_token(args):
    tok = (getattr(args, "token", "") or "").strip()
    if not tok or tok == "computefabric-lan-secret":
        print(
            "[Security] A non-default --token (or CF_CLUSTER_TOKEN env var) is required.",
            file=sys.stderr,
        )
        return None
    return tok


def _cmd_run(args):
    tok = _require_token(args)
    if not tok:
        return 2
    env = {
        "CF_AGENT_MODE": args.mode,
        "CF_LISTEN_HOST": args.listen_host,
        "CF_LISTEN_PORT": str(args.listen_port),
        "PORT": str(args.port),
        "CF_CLUSTER_TOKEN": tok,
        "CF_NODE_ORIGIN": args.origin or ("cloud" if args.mode == "server" else "lan"),
        "CF_GPU_PER_TASK": "1" if args.gpu_per_task else "0",
    }
    if args.head_url:
        env["COMM_SERVER_URL"] = args.head_url
    if args.name:
        env["CF_NODE_NAME"] = args.name
    if args.max_concurrent is not None:
        env["CF_MAX_CONCURRENT_TASKS"] = str(args.max_concurrent)
    if getattr(args, "on_start", ""):
        env["CF_ON_START_HOOK"] = args.on_start
    if getattr(args, "on_disconnect", ""):
        env["CF_ON_DISCONNECT_HOOK"] = args.on_disconnect

    if args.no_supervisor:
        os.environ.update(env)
        try:
            from .agent import main as agent_main
        except ImportError:
            from agent import main as agent_main
        agent_main()
        return 0

    return run_supervisor(env)


def _cmd_cluster_up(args):
    if not _require_token(args):
        return 2
    specs = _get_system_info()
    gpus = specs.get("GPU") or []
    if not gpus:
        print("[cf-cloud-worker] No NVIDIA GPUs detected; starting single CPU worker.")
        return _cmd_run(args)

    count = len(gpus) if args.gpus == "all" else max(1, min(len(gpus), int(args.gpus)))
    base_name = args.name or socket.gethostname()
    procs = []
    print(f"[cf-cloud-worker] Launching {count} supervised GPU worker(s)...")

    for idx in range(count):
        gpu_info = gpus[idx]
        gpu_name = gpu_info.get("name", f"GPU-{idx}")
        worker_name = f"{base_name}-gpu{idx}"
        listen_port = args.listen_port + idx
        health_port = args.port + idx
        cmd = [
            sys.executable,
            "-m",
            "computefabric_cloud.cli",
            "run",
            "--mode",
            args.mode,
            "--listen-host",
            args.listen_host,
            "--listen-port",
            str(listen_port),
            "--port",
            str(health_port),
            "--token",
            args.token,
            "--name",
            worker_name,
            "--max-concurrent",
            str(args.max_concurrent or 1),
        ]
        if args.head_url:
            cmd.extend(["--head-url", args.head_url])
        env = os.environ.copy()
        env["CUDA_VISIBLE_DEVICES"] = str(idx)
        env["CF_NODE_ORIGIN"] = args.origin or "cloud"
        print(f"  -> {worker_name} | GPU {idx}: {gpu_name} | ws://0.0.0.0:{listen_port} (health :{health_port})")
        procs.append(subprocess.Popen(cmd, env=env))

    try:
        while True:
            alive = [p for p in procs if p.poll() is None]
            if not alive:
                return 0
            time.sleep(2)
    except KeyboardInterrupt:
        for p in procs:
            p.terminate()
        return 0


def _cmd_doctor(_args):
    specs = _get_system_info()
    cpu = specs.get("CPU") or {}
    ram = specs.get("RAM") or {}
    gpus = specs.get("GPU") or []
    print("=== ComputeFabric Cloud Worker Doctor ===")
    print(f"Python:   {platform.python_version()} ({sys.executable})")
    print(f"OS:       {platform.system()} {platform.release()} ({platform.machine()})")
    print(f"CPU:      {cpu.get('brand', 'Unknown')} ({cpu.get('physicalCores', '?')} cores)")
    total_gb = round((ram.get("total") or 0) / (1024 ** 3), 2)
    free_gb = round((ram.get("free") or 0) / (1024 ** 3), 2)
    print(f"RAM:      {free_gb} / {total_gb} GB free")
    if gpus:
        for idx, g in enumerate(gpus):
            print(f"GPU {idx}:    {g.get('name')} ({g.get('memoryFreeMB')}/{g.get('memoryTotalMB')} MB free)")
    else:
        print("GPU:      None detected (CPU mode)")

    for mod in ("flask", "waitress", "websockets", "websocket", "cloudpickle", "psutil", "torch"):
        try:
            m = __import__(mod)
            extra = ""
            if mod == "torch":
                extra = f" (cuda={m.cuda.is_available()}, devices={m.cuda.device_count()})"
            print(f"Module {mod:12s}: OK{extra}")
        except ImportError:
            status = "optional (not installed)" if mod == "torch" else "MISSING"
            print(f"Module {mod:12s}: {status}")
    return 0


def _cmd_systemd(args):
    if not _require_token(args):
        return 2
    exec_bin = shutil.which("cf-cloud-worker") or f"{sys.executable} -m computefabric_cloud.cli"
    mode_flag = f"--mode {args.mode}"
    port_flag = (
        f"--listen-host {args.listen_host} --listen-port {args.listen_port}"
        if args.mode == "server"
        else f"--head-url {args.head_url}"
    )
    extra_env = ""
    if getattr(args, "on_start", ""):
        extra_env += f'\nEnvironment="CF_ON_START_HOOK={args.on_start}"'
    if getattr(args, "on_disconnect", ""):
        extra_env += f'\nEnvironment="CF_ON_DISCONNECT_HOOK={args.on_disconnect}"'
    unit = f"""[Unit]
Description=ComputeFabric Nonstop Self-Healing Worker
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory={os.getcwd()}
ExecStart={exec_bin} run {mode_flag} {port_flag} --port {args.port} --token {args.token} --name {args.name or socket.gethostname()}
Restart=always
RestartSec=3
StartLimitIntervalSec=0
Environment=PYTHONUNBUFFERED=1{extra_env}

[Install]
WantedBy=multi-user.target
"""
    if args.install:
        target = "/etc/systemd/system/computefabric-worker.service"
        with open(target, "w", encoding="utf-8") as f:
            f.write(unit)
        print(f"Wrote {target}")
        print("Enable & start with:")
        print("  sudo systemctl daemon-reload && sudo systemctl enable --now computefabric-worker")
    else:
        print(unit)
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="cf-cloud-worker",
        description="ComputeFabric Nonstop Self-Healing Cloud & GPU Worker CLI",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    def add_common_flags(p):
        p.add_argument("--mode", choices=["server", "client"], default="server", help="server (Head->Cloud) or client (Cloud->Head)")
        p.add_argument("--listen-host", default="0.0.0.0", help="Bind host in server mode")
        p.add_argument("--listen-port", type=int, default=8765, help="WebSocket listen port in server mode")
        p.add_argument("--port", type=int, default=5000, help="Local HTTP health/specs port")
        p.add_argument("--head-url", default="", help="Head WebSocket URL (ws:// or wss://) in client mode")
        p.add_argument("--token", default=os.getenv("CF_CLUSTER_TOKEN", ""), help="Shared cluster token (required)")
        p.add_argument("--name", default=os.getenv("CF_NODE_NAME", ""), help="Worker node name")
        p.add_argument("--origin", default="", help="Origin tag (cloud or lan)")
        p.add_argument("--max-concurrent", type=int, default=None, help="Max concurrent tasks")
        p.add_argument("--gpu-per-task", action="store_true", help="Pin CUDA_VISIBLE_DEVICES round-robin per parallel task")
        p.add_argument("--on-start", default=os.getenv("CF_ON_START_HOOK", ""), help="Optional shell hook command to run on worker startup/boot")
        p.add_argument("--on-disconnect", default=os.getenv("CF_ON_DISCONNECT_HOOK", ""), help="Optional shell hook command to run when Head disconnects")

    p_run = sub.add_parser("run", help="Run a nonstop supervised ComputeFabric worker")
    add_common_flags(p_run)
    p_run.add_argument("--no-supervisor", action="store_true", help="Run worker directly without watchdog restarts")
    p_run.set_defaults(func=_cmd_run)

    p_cup = sub.add_parser("cluster-up", help="Launch one supervised worker per GPU on multi-GPU nodes")
    add_common_flags(p_cup)
    p_cup.add_argument("--gpus", default="all", help="'all' or number of GPUs to expose as workers")
    p_cup.set_defaults(func=_cmd_cluster_up)

    p_doc = sub.add_parser("doctor", help="Inspect CPU, RAM, NVIDIA GPUs, and Python packages")
    p_doc.set_defaults(func=_cmd_doctor)

    p_sys = sub.add_parser("systemd", help="Print or install a systemd unit for nonstop uptime")
    add_common_flags(p_sys)
    p_sys.add_argument("--install", action="store_true", help="Write unit to /etc/systemd/system/computefabric-worker.service")
    p_sys.set_defaults(func=_cmd_systemd)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
