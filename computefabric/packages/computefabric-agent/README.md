# computefabric-agent

One-command CLI to turn any **Cloud VM, NVIDIA GPU server, or laptop** into a self-healing [ComputeFabric](https://computefabric.pages.dev/) compute worker.

## Quick Start

### Option 1: Run Directly from GitHub Releases (Zero npm Registry Wait)

```bash
npx https://github.com/sRiSh-JaNa-tech/ComputeFabric/releases/latest/download/computefabric-agent-npm.tgz \
  run --mode server --token "<YOUR_CLUSTER_TOKEN>" --name "aws-gpu-01"
```

### Option 2: Install Globally (or from npm)

```bash
npm install -g https://github.com/sRiSh-JaNa-tech/ComputeFabric/releases/latest/download/computefabric-agent-npm.tgz

# Check CPU, RAM, NVIDIA GPUs, CUDA driver, and PyTorch readiness
computefabric-agent doctor

# Start nonstop supervised cloud worker
computefabric-agent run --mode server --listen-port 8765 --token "<YOUR_CLUSTER_TOKEN>" --name "aws-gpu-01"
```

## Effortless NVIDIA GPU Support

`computefabric-agent` is designed for cloud GPU VMs (AWS Deep Learning AMI, RunPod, Lambda Labs, Vast.ai, GCP, Azure):

1. **Pre-installed PyTorch / Conda CUDA environments:** Automatically detects active Conda/venv or `/opt/pytorch` Python environments where `torch.cuda.is_available()` is `True`, installs the lightweight ComputeFabric worker into that environment, and enables `--gpu-per-task` automatically.
2. **Fresh bare Ubuntu GPU VM (no PyTorch yet):** Run one command to auto-detect your NVIDIA CUDA driver version and install the matching CUDA PyTorch build:
   ```bash
   computefabric-agent install-gpu
   ```
3. **Multi-GPU Servers:** Launch one isolated supervised worker per GPU automatically:
   ```bash
   computefabric-agent cluster-up --gpus all --mode server --token "<YOUR_CLUSTER_TOKEN>" --name "dgx-01"
   ```
4. **Custom Python Environment:** Pass `--python /path/to/conda/envs/my-gpu/bin/python` (or set `CF_USE_PYTHON`).

## Persistent Background Service (Linux `systemd`)

```bash
sudo computefabric-agent systemd --mode server --listen-port 8765 --token "<YOUR_CLUSTER_TOKEN>" --name "aws-gpu-01" --install
sudo systemctl daemon-reload
sudo systemctl enable --now computefabric-worker
```

## License

Apache License 2.0
