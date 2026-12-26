<div align="center">
  <img src="computefabric/ComputeFabricNotebook/static/images/computefabric.png" width="96" height="96" alt="ComputeFabric Logo" />
  <h1>ComputeFabric</h1>
  <p><strong>Pool idle laptops, GPU desktops, and cloud VMs into one distributed Python notebook cluster — without Kubernetes, SSH tunnels, or firewall config.</strong></p>

  <p>
    <a href="https://github.com/sRiSh-JaNa-tech/ComputeFabric/releases/latest/download/ComputeFabric-Setup-win-x64.exe"><strong>Download Windows Setup (.exe)</strong></a>
    &nbsp;&nbsp;·&nbsp;&nbsp;
    <a href="https://computefabric.pages.dev/">Website</a>
    &nbsp;&nbsp;·&nbsp;&nbsp;
    <a href="https://computefabric.pages.dev/docs">Docs</a>
    &nbsp;&nbsp;·&nbsp;&nbsp;
    <a href="#how-it-works">How It Works</a>
    &nbsp;&nbsp;·&nbsp;&nbsp;
    <a href="#quick-start">Quick Start</a>
    &nbsp;&nbsp;·&nbsp;&nbsp;
    <a href="computefabric/architecture.md">Architecture</a>
    &nbsp;&nbsp;·&nbsp;&nbsp;
    <a href="https://github.com/sponsors/sRiSh-JaNa-tech">Sponsor</a>
  </p>

  <p>
    <a href="https://computefabric.pages.dev/"><img src="https://img.shields.io/badge/Website-computefabric.pages.dev-0284c7?style=flat-square&logo=cloudflarepages&logoColor=white" alt="ComputeFabric Website" /></a>
    <a href="https://github.com/sRiSh-JaNa-tech/ComputeFabric/releases/latest"><img src="https://img.shields.io/badge/Release-v0.2.0-34d399?style=flat-square" alt="Release v0.2.0" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-0284c7?style=flat-square" alt="Apache 2.0 License" /></a>
    <img src="https://img.shields.io/badge/Python-3.10+-3776AB?style=flat-square&logo=python&logoColor=white" alt="Python 3.10+" />
    <img src="https://img.shields.io/badge/Node.js-22-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22" />
    <img src="https://img.shields.io/badge/Docker-Unified_Worker-2496ED?style=flat-square&logo=docker&logoColor=white" alt="Docker" />
    <a href="https://github.com/sponsors/sRiSh-JaNa-tech"><img src="https://img.shields.io/badge/Sponsor-ComputeFabric-ea4aaa?style=flat-square&logo=githubsponsors&logoColor=white" alt="Sponsor ComputeFabric" /></a>
  </p>

  <br />

  <a href="https://github.com/sRiSh-JaNa-tech/ComputeFabric/releases/download/v0.2.0/01_computefabric_pitch.mp4">
    <img src="./docs/assets/demo-preview.gif" alt="ComputeFabric Live AWS Cluster Demo Preview" width="100%" />
  </a>

  <p>
    <a href="https://github.com/sRiSh-JaNa-tech/ComputeFabric/releases/download/v0.2.0/01_computefabric_pitch.mp4"><strong>▶ Watch Full Narrated Pitch (2 min, HD MP4)</strong></a>
  </p>
</div>

---

## The Problem

Most teams, students, and researchers already sit next to dozens of unused CPU cores, gigabytes of RAM, and spare NVIDIA GPUs across office laptops, lab desktops, and on-demand cloud VMs. Yet the moment a notebook outgrows a single machine, you are forced to choose between waiting hours on one laptop or burning a week configuring Kubernetes, Ray, firewall rules, and SSH port forwarding.

## The Solution

**ComputeFabric** turns any mix of machines on your LAN and in the cloud into a single Jupyter-style compute fabric in under a minute:

- **One Head, zero inbound worker ports:** Start the Head on your laptop (with our one-click self-contained Windows Setup `.exe`, native Desktop App, or Docker Compose). LAN workers connect outbound over WebSockets—no router port forwarding or firewall exceptions needed.
- **Run normal Python, scale across machines:** Keep writing standard notebook cells. Target `Auto (Cluster)`, fire multiple cells concurrently from the gutter, or distribute Python functions with `cf.map()` and `cf.submit()`.
- **Hybrid LAN + Cloud GPU pooling:** Combine nearby laptops with remote NVIDIA GPU VMs under one scheduler that routes jobs by live free RAM, CPU headroom, and GPU VRAM.

---

## How It Works

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/architecture-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/architecture-light.svg" />
    <img alt="ComputeFabric Architecture — Execution and Discovery Flow" src="./docs/assets/architecture-dark.svg" width="100%" />
  </picture>
</div>

<br />

### Step 1 — Start One Head Node
The Head runs two components behind a single port (`:18780` in native Desktop App mode, or `:8000` in Docker):
- **`comm_server` (Node.js + Express + `ws` + SQLite WAL):** Acts as the unified gateway, reverse-proxies the notebook UI, manages worker connections, persists task history/globals/secrets, and scores nodes in real time.
- **`ComputeFabricNotebook` (Python + Flask + Waitress):** Hosts multi-session IPython kernels, live stdout/`tqdm` streaming, rich MIME outputs, step debugging, workspace checkpoints, and the web workbench.

### Step 2 — Workers Auto-Discover Safely (Zero Plaintext Tokens)
When a worker starts with `COMM_SERVER_URL=auto`, it broadcasts a random `nonce` over UDP (`:5381`) and probes unicast HTTP (`/_cf/discover`) across the subnet. Each Head responds with:

```text
tokenProof = SHA-256("cf-discover:" + CF_CLUSTER_TOKEN + ":" + nonce)
```

Workers verify the proof in constant time (`hmac.compare_digest`) and connect strictly to the lowest-latency Head that matches their cluster token. Multiple ComputeFabric clusters can run side-by-side on the same campus or office Wi-Fi without ever leaking credentials.

### Step 3 — Load-Aware Execution & Automatic Failover
Every cell or `cf.map()` chunk is routed by `scoreWorker(node, requireGpu)` based on active concurrency slots, free RAM, CPU cores, and NVIDIA GPU count/VRAM:
- **Zero-copy feel for Python callables:** Functions are shipped with `cloudpickle` + source fallback for cross-version resilience and run inside an isolated `ProcessPoolExecutor` on each worker.
- **Resilient by default:** Batched jobs stream live progress (`task_progress`), retry automatically on failure (`maxRetries`), and fall back gracefully to local execution if no workers are attached.
- **Self-healing workers:** Each worker runs behind a watchdog supervisor (`supervisor.py`) that polls `/health` every 5 seconds, restarts hung/crashed workers with exponential backoff (`1s → 30s`), recovers from `BrokenProcessPool`, and recycles stale WebSockets.

---

## Why ComputeFabric

| Capability | What You Get Out of the Box |
| :--- | :--- |
| **One-Click Windows Setup** | Single-file self-contained `ComputeFabric-Setup-win-x64.exe` bundling Python 3.11 & Node.js 22 LTS — zero prerequisites, no admin prompt required. |
| **Zero-Port LAN Networking** | LAN workers initiate outbound WebSockets only—works behind NAT and laptop firewalls without opening inbound ports. |
| **Hybrid LAN + Cloud GPUs** | Mix local laptops with remote cloud VMs (`cf-cloud-worker` or unified Docker image) and isolate GPUs per worker (`CUDA_VISIBLE_DEVICES`). |
| **3 Ways to Parallelize** | `Auto (Cluster)` cell dropdown, `Shift+Click` parallel multi-cell execution, or `cf.map()` / `cf.submit()` / `cf.gather()` in Python. |
| **Full Jupyter-Class Workbench** | Command/Edit modes, `Tab` autocomplete, breakpoint step debugger, KaTeX, Pandas/HTML/SVG/iframe outputs, split view, integrated terminal, and `.ipynb`/`.py` persistence. |
| **Native Desktop App or Docker** | Run locally with zero Docker on collision-free ports (`18780`–`18782`) via desktop shortcut, or deploy via Docker Compose. |
| **Built-in Cluster Operations** | Live hardware telemetry (cgroup CPU/RAM + `nvidia-smi`), node reconnect/remove/block controls, and encrypted Systems Manager parameters (`cf.get_param()`). |

---

## Quick Start

### 1. Start the Head Computer

**Option A — Windows Single-File Setup (Fastest — Zero Prerequisites):**
Download and run [**`ComputeFabric-Setup-win-x64.exe`**](https://github.com/sRiSh-JaNa-tech/ComputeFabric/releases/latest/download/ComputeFabric-Setup-win-x64.exe).
It bundles Python 3.11 and Node.js 22 LTS, creates Desktop & Start Menu icons, and launches straight into your browser on collision-free port `18780`.

*(To build the Windows Setup `.exe` locally from source with Inno Setup 6 installed: `.\computefabric\installer\windows\build_windows_installer.ps1`.)*

**Option B — Docker Compose (Recommended for quick LAN setup):**
Copy `.env.example` to `.env`, set a strong shared `CF_CLUSTER_TOKEN`, and start:

```powershell
cd computefabric
cp .env.example .env
docker compose -f docker-compose.head.yml up --build -d
```

Open **`http://localhost:8000`** (or `http://<HEAD_LAN_IP>:8000` from any machine on the network).

**Option C — Native Desktop App From Source (Windows / macOS / Linux):**
```powershell
cd computefabric
pip install -e .
.\scripts\setup_desktop_app.ps1
python -m computefabric_app start
```

---

### 2. Connect Worker Machines

**LAN Laptop / Desktop (Unified Docker Image — Zero Inbound Ports):**
```powershell
cd computefabric
$env:COMM_SERVER_URL="auto"                       # or "ws://<HEAD_LAN_IP>:8000"
$env:CF_CLUSTER_TOKEN="<YOUR_CLUSTER_TOKEN>"
$env:CF_NODE_NAME="alice-laptop"
docker compose -f docker-compose.worker.yml up --build -d
```

> **Testing on a single machine?** Leave `COMM_SERVER_URL=ws://host.docker.internal:8000` and spin up multiple containers with `--scale worker=2`.

**LAN or Cloud NVIDIA GPU Host (Same Unified Image):**
```bash
# LAN GPU workstation
docker compose -f docker-compose.worker.yml -f docker-compose.gpu.yml up -d

# Cloud GPU VM (exposes server-mode WS on :8765 for Head to attach)
docker compose -f docker-compose.worker.yml -f docker-compose.cloud.yml -f docker-compose.gpu.yml up -d
```

**Cloud & GPU VM — One-Step Download Packages (No Git Clone Required):**

```bash
# Option 1: Single-file Linux x86_64 bundle (any distro, zero Python/root needed; add --install-gpu for CUDA PyTorch)
curl -fLO https://github.com/sRiSh-JaNa-tech/ComputeFabric/releases/latest/download/computefabric-agent-linux-x86_64.run
chmod +x computefabric-agent-linux-x86_64.run
./computefabric-agent-linux-x86_64.run --token "<CF_CLUSTER_TOKEN>" --name "aws-gpu-01"

# Option 2: Ubuntu / Debian .deb package (self-contained + systemd unit)
curl -fLO https://github.com/sRiSh-JaNa-tech/ComputeFabric/releases/latest/download/computefabric-agent-linux-amd64.deb
sudo dpkg -i computefabric-agent-linux-amd64.deb

# Option 3: Python package directly into an existing Conda / PyTorch CUDA GPU environment
pip install https://github.com/sRiSh-JaNa-tech/ComputeFabric/releases/latest/download/computefabric-cloud-latest.tar.gz nvidia-ml-py
cf-cloud-worker cluster-up --mode server --token "<CF_CLUSTER_TOKEN>" --gpus all

# Option 4: npm / npx CLI (auto-detects CUDA PyTorch environments)
npx https://github.com/sRiSh-JaNa-tech/ComputeFabric/releases/latest/download/computefabric-agent-npm.tgz run --token "<CF_CLUSTER_TOKEN>" --name "aws-gpu-01"
```
Then add the Cloud VM from the **Cluster Workers** modal in the notebook UI.

---

## Distributing Python with `cf`

Every notebook kernel comes preloaded with the `cf` distributed runtime:

```python
# 1. Inspect live CPU, RAM, and GPU capacity across all connected nodes
cf.cluster_info()

# 2. Fan out a function across the swarm with automatic chunking & failover retries
def benchmark_shard(x):
    import socket, time
    time.sleep(0.5)
    return (socket.gethostname(), x * x)

results = cf.map(benchmark_shard, range(12))

# 3. Route GPU-required tasks strictly to NVIDIA worker nodes
gpu_results = cf.map(train_fold, folds, require_gpu=True)

# 4. Submit independent async tasks and gather results in order
futures = [cf.submit(benchmark_shard, i) for i in range(6)]
cf.gather(futures)

# 5. Pull encrypted secrets stored in ComputeFabric Systems Manager
api_key = cf.get_param("OPENAI_API_KEY")
```

You can also run cells in parallel without changing code:
- **Single cell on cluster:** Set the cell target dropdown to **`Auto (Cluster)`** and press `Shift + Enter`.
- **Parallel multi-cell burst:** `Shift + Click` multiple cells in the left gutter and click **Distribute Selected Cells in Parallel**.

---

## Benchmarks & Test Coverage

- **AWS `c7i-flex.large` Parallel ML Training ([`computefabric/examples/aws_parallel_ml_training.ipynb`](computefabric/examples/aws_parallel_ml_training.ipynb)):** Live 2-node AWS EC2 benchmark demonstrating **100% peak CPU saturation** across both workers (`cf.submit` + `cf.gather` dual-model training in `6.47s` vs `10.04s` sequential) and a **`2.81×` speedup** (`5.42s` vs `15.25s`) on a 6-model `cf.map()` sweep.
- **Multi-Node Benchmark Notebook ([`computefabric/examples/heavy_cluster_benchmark.ipynb`](computefabric/examples/heavy_cluster_benchmark.ipynb)):** 5-stage LAN + Cloud workload covering 16-shard SVD/Gram profiling, 24-trial × 5-fold cross-validation (120 fits), 4-node concurrent RF/ExtraTrees/XGBoost/MLP ensembles, dense BLAS/QR bursts, and Monte Carlo simulations.
- **Automated Test Suites ([`computefabric/tests/`](computefabric/tests/)):**
  - `test_jupyter_features.py` — Kernel execution, MIME rendering, step debugger, checkpoints, exports, and integrated terminal.
  - `test_multihead_discovery.py` — Multi-Head UDP/HTTP discovery and zero-leakage SHA-256 token verification.
  - `test_app_launcher.py` — Collision-free port fallback, bundled runtime resolution, single-instance reuse, and clean shutdown.
  - `browser_e2e_suite.js` — Live Chrome end-to-end UI suite covering the full workbench.

---

## Repository Structure

```text
ComputeFabric/
├── computefabric/
│   ├── comm_server/            # Node.js coordinator, single-port gateway, scheduler & SQLite store
│   ├── ComputeFabricNotebook/  # Flask/Waitress notebook backend, IPython kernel & workbench UI
│   ├── ComputeAgent/           # Worker runtime, ProcessPoolExecutor, watchdog & cf-cloud-worker CLI
│   ├── computefabric_app/      # Native local Chrome desktop launcher & shortcut installer
│   ├── installer/windows/      # Self-contained Windows Setup (.exe) builder & Inno Setup script
│   ├── examples/               # Multi-node benchmark and ML training notebooks
│   ├── scripts/                # Setup helpers (e.g., setup_desktop_app.ps1)
│   ├── tests/                  # Kernel, launcher, multi-Head discovery & Chrome E2E suites
│   ├── architecture.md         # Deep-dive system architecture & protocol reference
│   └── docker-compose.*.yml    # Head, worker, cloud, and NVIDIA GPU Compose definitions
├── computefabric-website/      # Mirror of static showcase & documentation site (ComputeFabric-Website)
└── docs/assets/                # Architecture diagrams and demo preview assets
```

---

## Support ComputeFabric

If ComputeFabric saves you setup time or helps you squeeze real compute out of hardware you already own, consider sponsoring its ongoing development on [**GitHub Sponsors**](https://github.com/sponsors/sRiSh-JaNa-tech):

- **$5 / month — ComputeFabric Supporter:** Helps fund ongoing maintenance, bug fixes, and releases.
- **$15 / month — ComputeFabric Backer:** Priority issue triage, feature feedback, and early release previews.
- **$50 / month — ComputeFabric Core Sponsor:** Name/logo in this README + direct cluster architecture and deployment Q&A.
- **$10 / $50 one-time:** One-time boost to support testing and new scheduling/GPU features.

---

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
