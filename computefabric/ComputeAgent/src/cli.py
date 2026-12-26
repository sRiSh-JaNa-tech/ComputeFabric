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


def _detect_cuda_version():
    if __package__:
        from .cust_func.get_specs import detect_cuda_version
    else:
        from cust_func.get_specs import detect_cuda_version
    return detect_cuda_version()


def _augment_gpu_env(env: dict):
    """Ensure standard NVIDIA/CUDA binary and library dirs are visible on Linux."""
    if platform.system() != "Linux":
        return
    extra_bins = [d for d in ("/usr/local/nvidia/bin", "/usr/local/cuda/bin") if os.path.isdir(d)]
    if extra_bins:
        cur_path = env.get("PATH") or os.environ.get("PATH", "")
        parts = [p for p in cur_path.split(":") if p]
        for d in reversed(extra_bins):
            if d not in parts:
                parts.insert(0, d)
        env["PATH"] = ":".join(parts)

    extra_libs = [
        d
        for d in ("/usr/local/nvidia/lib64", "/usr/local/cuda/lib64", "/usr/local/cuda/targets/x86_64-linux/lib")
        if os.path.isdir(d)
    ]
    if extra_libs:
        cur_ld = env.get("LD_LIBRARY_PATH") or os.environ.get("LD_LIBRARY_PATH", "")
        parts = [p for p in cur_ld.split(":") if p]
        for d in reversed(extra_libs):
            if d not in parts:
                parts.insert(0, d)
        env["LD_LIBRARY_PATH"] = ":".join(parts)


def _select_pytorch_cuda_tag(driver_cuda: str | None) -> str:
    """Map detected NVIDIA driver CUDA version to an official PyTorch wheel tag."""
    if not driver_cuda:
        return "cpu"
    try:
        major, minor = (int(x) for x in driver_cuda.split(".")[:2])
    except Exception:
        return "cu124"
    if (major, minor) >= (12, 6):
        return "cu126"
    if (major, minor) >= (12, 4):
        return "cu124"
    if (major, minor) >= (12, 1):
        return "cu121"
    if (major, minor) >= (11, 8):
        return "cu118"
    return "cu118"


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
    gpu_per_task_enabled = bool(
        args.gpu_per_task
        or os.getenv("CF_GPU_PER_TASK", "").strip().lower() in ("1", "true", "yes")
    )
    env = {
        "CF_AGENT_MODE": args.mode,
        "CF_LISTEN_HOST": args.listen_host,
        "CF_LISTEN_PORT": str(args.listen_port),
        "PORT": str(args.port),
        "CF_CLUSTER_TOKEN": tok,
        "CF_NODE_ORIGIN": args.origin or ("cloud" if args.mode == "server" else "lan"),
        "CF_GPU_PER_TASK": "1" if gpu_per_task_enabled else "0",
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
    _augment_gpu_env(env)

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
        cuda_ver = _detect_cuda_version()
        if cuda_ver:
            print(f"CUDA Drv: {cuda_ver} (recommended PyTorch tag: {_select_pytorch_cuda_tag(cuda_ver)})")
        for idx, g in enumerate(gpus):
            print(f"GPU {idx}:    {g.get('name')} ({g.get('memoryFreeMB')}/{g.get('memoryTotalMB')} MB free)")
    else:
        print("GPU:      None detected (CPU mode)")

    torch_cuda_ok = False
    for mod in ("flask", "waitress", "websockets", "websocket", "cloudpickle", "psutil", "pynvml", "torch"):
        try:
            m = __import__(mod)
            extra = ""
            if mod == "torch":
                cuda_avail = bool(m.cuda.is_available())
                torch_cuda_ok = cuda_avail
                extra = f" (cuda={cuda_avail}, devices={m.cuda.device_count()})"
            print(f"Module {mod:12s}: OK{extra}")
        except ImportError:
            status = "optional (not installed)" if mod in ("torch", "pynvml") else "MISSING"
            print(f"Module {mod:12s}: {status}")
    if gpus and not torch_cuda_ok:
        print(
            "\nTip: NVIDIA GPU detected without CUDA-enabled PyTorch. "
            "Run `cf-cloud-worker install-gpu` to install matching CUDA PyTorch automatically."
        )
    return 0


def _cmd_install_gpu(args):
    """Auto-detect NVIDIA CUDA driver and install CUDA-enabled PyTorch + GPU telemetry."""
    specs = _get_system_info()
    gpus = specs.get("GPU") or []
    driver_cuda = _detect_cuda_version()

    if args.cuda:
        cuda_tag = args.cuda.strip()
    elif gpus:
        cuda_tag = _select_pytorch_cuda_tag(driver_cuda)
    else:
        print("[cf-cloud-worker] No NVIDIA GPU detected via nvidia-smi.")
        if not args.force:
            print("Pass --cuda cu124 (or --force) to install anyway.")
            return 1
        cuda_tag = "cpu"

    index_url = f"https://download.pytorch.org/whl/{cuda_tag}"
    print(f"[cf-cloud-worker] Detected GPUs: {len(gpus)}, CUDA driver: {driver_cuda or 'unknown'}")
    print(f"[cf-cloud-worker] Installing PyTorch ({cuda_tag}) into {sys.executable}...")
    cmd = [sys.executable, "-m", "pip", "install", "--upgrade", "torch", "--index-url", index_url]
    if args.torchvision:
        cmd.extend(["torchvision", "torchaudio"])
    subprocess.run(cmd, check=True)

    extras = ["nvidia-ml-py>=12.0"]
    if args.ml:
        extras.extend(["pandas>=2.0", "numpy>=1.24", "scikit-learn>=1.3", "seaborn>=0.12", "xgboost>=2.0", "optuna>=3.3"])
    subprocess.run([sys.executable, "-m", "pip", "install", "--upgrade", *extras], check=True)

    print("[cf-cloud-worker] Verifying GPU readiness...")
    subprocess.run(
        [
            sys.executable,
            "-c",
            (
                "import torch; "
                "print('PyTorch:', torch.__version__, '| CUDA available:', torch.cuda.is_available(), "
                "'| Devices:', [torch.cuda.get_device_name(i) for i in range(torch.cuda.device_count())])"
            ),
        ],
        check=True,
    )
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
    extra_env = (
        '\nEnvironment="PATH=/usr/local/nvidia/bin:/usr/local/cuda/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"'
    )
    if os.path.isdir("/usr/local/cuda/lib64") or os.path.isdir("/usr/local/nvidia/lib64"):
        extra_env += '\nEnvironment="LD_LIBRARY_PATH=/usr/local/nvidia/lib64:/usr/local/cuda/lib64"'
    if getattr(args, "on_start", ""):
        extra_env += f'\nEnvironment="CF_ON_START_HOOK={args.on_start}"'
    if getattr(args, "on_disconnect", ""):
        extra_env += f'\nEnvironment="CF_ON_DISCONNECT_HOOK={args.on_disconnect}"'
    gpu_flag = " --gpu-per-task" if getattr(args, "gpu_per_task", False) else ""
    unit = f"""[Unit]
Description=ComputeFabric Nonstop Self-Healing Worker
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory={os.getcwd()}
ExecStart={exec_bin} run {mode_flag} {port_flag} --port {args.port} --token {args.token} --name {args.name or socket.gethostname()}{gpu_flag}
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
        p.add_argument("--mode", choices=["server", "client"], default=os.getenv("CF_AGENT_MODE", "server"), help="server (Head->Cloud) or client (Cloud->Head)")
        p.add_argument("--listen-host", default=os.getenv("CF_LISTEN_HOST", "0.0.0.0"), help="Bind host in server mode")
        p.add_argument("--listen-port", type=int, default=int(os.getenv("CF_LISTEN_PORT", "8765")), help="WebSocket listen port in server mode")
        p.add_argument("--port", type=int, default=int(os.getenv("PORT", "5000")), help="Local HTTP health/specs port")
        p.add_argument("--head-url", default=os.getenv("COMM_SERVER_URL", ""), help="Head WebSocket URL (ws:// or wss://) in client mode")
        p.add_argument("--token", default=os.getenv("CF_CLUSTER_TOKEN", ""), help="Shared cluster token (required)")
        p.add_argument("--name", default=os.getenv("CF_NODE_NAME", ""), help="Worker node name")
        p.add_argument("--origin", default=os.getenv("CF_NODE_ORIGIN", ""), help="Origin tag (cloud or lan)")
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

    p_gpu = sub.add_parser("install-gpu", help="Auto-detect NVIDIA CUDA driver and install CUDA-enabled PyTorch")
    p_gpu.add_argument("--cuda", default="", help="Override PyTorch wheel tag (e.g. cu126, cu124, cu121, cu118, cpu)")
    p_gpu.add_argument("--torchvision", action="store_true", help="Also install torchvision and torchaudio")
    p_gpu.add_argument("--ml", action="store_true", help="Also install ML extras (pandas, scikit-learn, seaborn, xgboost, optuna)")
    p_gpu.add_argument("--force", action="store_true", help="Proceed even if no NVIDIA GPU is detected")
    p_gpu.set_defaults(func=_cmd_install_gpu)

    p_sys = sub.add_parser("systemd", help="Print or install a systemd unit for nonstop uptime")
    add_common_flags(p_sys)
    p_sys.add_argument("--install", action="store_true", help="Write unit to /etc/systemd/system/computefabric-worker.service")
    p_sys.set_defaults(func=_cmd_systemd)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
