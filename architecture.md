# ComputeFabric Architecture

**ComputeFabric** is a distributed LAN and Cloud computing swarm with a full-featured Jupyter-style web notebook. The **Head Computer** can run either as a **standalone local desktop application** (zero Docker required, launched via a native Desktop Icon into Google Chrome on collision-free port `18780`) or as a **containerized Head stack** (`docker-compose.head.yml` on port `8000`). **Worker nodes** (`ComputeAgent` / `computefabric-cloud`) run either via a **single unified Docker image** (CPU, GPU, LAN, or Cloud) or as an **installable nonstop self-healing Python package** (`cf-cloud-worker`) on cloud VMs and GPU clusters.

---

## 1. High-Level Topology

```
    Native Desktop App (:18780)  OR  Docker Head (:8000)
                             │
                             ▼
┌──────────────────────────────────────────────────────────────┐
│ Head Computer (computefabric_app OR docker-compose.head.yml) │
│                                                              │
│  ┌────────────────────────────────────────────────────────┐  │
│  │ comm_server (Node + Express + ws + node:sqlite)        │  │
│  │  • Public Gateway (:18780 / :8000) -> HTTP & WS proxy  │  │
│  │  • /_cf/discover + UDP :5381 (SHA-256 tokenProof)      │  │
│  │  • Internal API (:18781 / :5380)                       │  │
│  │  • Outbound Cloud WS Client Manager + Auto-Reconnect   │  │
│  │  • SQLite Store (AppData or /app/data/computefabric.db)│  │
│  └───────────────▲────────────────────────┬───────────────┘  │
│                  │ HTTP/WS                │ Proxy            │
│  ┌───────────────┴────────────────────────▼───────────────┐  │
│  │ ComputeFabricNotebook (Python 3.11 + Flask + Waitress) │  │
│  │  • KernelManager (multi-session IPython, MIME, debug)  │  │
│  │  • WorkspaceManager (files, checkpoints, export, term) │  │
│  │  • Workbench UI (tabs, sidebar, split view, SVGs)      │  │
│  └────────────────────────────────────────────────────────┘  │
└──────────▲──────────────────────────────────────┬────────────┘
           │ Outbound WS (:18780 / :8000)         │ Outbound WS (:8765)
           │ (Token-Matched Auto-Discovery)       │ (Head -> Cloud Server Mode)
┌──────────┴──────────────────┐        ┌──────────▼────────────────────┐
│ LAN / Tunnel Worker         │        │ Cloud VM / GPU Cluster Node   │
│ • Unified Docker Image or   │        │ • pip install computefabric-  │
│   cf-cloud-worker (client)  │        │   cloud (or unified Docker)   │
│ • Multi-Head Token Matcher  │        │ • Watchdog Supervisor (:5000) │
│ • Watchdog + ProcessPool    │        │ • WS Listener (:8765) + GPUs  │
└─────────────────────────────┘        └───────────────────────────────┘
```

---

## 2. Core Components

### 2.1 Local Desktop Application & Chrome Launcher — `computefabric_app/`
- **Launcher**: [computefabric_app/launcher.py](computefabric_app/launcher.py) & [computefabric_app/__main__.py](computefabric_app/__main__.py), exposed via `computefabric` CLI in [pyproject.toml](pyproject.toml).
- **Collision-Free Dedicated Port Block**:
  - Defaults to **`18780`** (public UI & worker gateway), **`18781`** (internal CommServer), and **`18782`** (internal Notebook Engine), with automatic free-port selection (`pick_free_port()`) if any port is busy—avoiding conflicts with common dev ports (`3000`, `5000`, `5173`, `8000`, `8080`, `8888`) and Docker Head containers.
- **Single-Instance & Chrome Launch**:
  - Persists runtime metadata (`publicPort`, `commPort`, `notebookPort`, PIDs, `workspaceDir`) in `%LOCALAPPDATA%\ComputeFabric\runtime.json` (macOS/Linux XDG equivalents) alongside `computefabric.db`, checkpoints, and `logs/`.
  - Probes `/health` on launch: if already running, immediately opens Google Chrome to the active URL without spawning duplicate processes; otherwise starts `comm_server` + `ComputeFabricNotebook` silently (`CREATE_NO_WINDOW | DETACHED_PROCESS` on Windows) with `ENABLE_LAN_DISCOVERY=true`, waits for `/health`, and launches Google Chrome (normal tab by default, optional `--app-window` frameless mode).
- **Desktop & Start Menu Icons**:
  - [computefabric_app/install_shortcut.py](computefabric_app/install_shortcut.py) and [setup_desktop_app.ps1](setup_desktop_app.ps1) create `ComputeFabric Notebook.lnk` on the Windows Desktop and Start Menu (running `pythonw.exe -m computefabric_app start` with [favicon.ico](ComputeFabricNotebook/static/images/favicon.ico)), plus `.desktop` (Linux) and `.command` (macOS) support.
  - Graceful server shutdown is available via `python -m computefabric_app stop` or **File → Shut Down Server** (`POST /api/app/shutdown`).

---

### 2.2 Head Coordinator — `comm_server/`
- **Entrypoint**: [comm_server/src/index.ts](comm_server/src/index.ts) (compiled to `comm_server/dist/index.js`).
- **Deployment Modes**:
  - Native host process supervised by `computefabric_app` (`PUBLIC_PORT=18780`, `PORT=18781`, `NOTEBOOK_UPSTREAM_URL=http://127.0.0.1:18782`).
  - Optional containerized Head `cf-comm-server` (`node:22-alpine`) in [docker-compose.head.yml](docker-compose.head.yml) (`PUBLIC_PORT=8000`, `PORT=5380`, `NOTEBOOK_UPSTREAM_URL=http://notebook:8000`).
- **Networking & Multi-Head Token-Matched Discovery**:
  - `startSinglePortGateway()` routes browser WebSockets and inbound worker WebSockets to `comm_server`, answers `/_cf/discover` directly, and proxies Notebook HTTP requests to `NOTEBOOK_UPSTREAM_URL`.
  - **Challenge-Response Discovery (`computeDiscoveryTokenProof` / `buildDiscoveryPayload`)**:
    - UDP beacon (`startLanDiscoveryBeacon()`, UDP `5381`) responds to `COMPUTEFABRIC_DISCOVER:<nonce>` (backwards-compatible with plain `COMPUTEFABRIC_DISCOVER`).
    - HTTP endpoint `GET /_cf/discover?nonce=<nonce>` exposed on both internal and public gateway ports.
    - Both return `{ service: "computefabric-head", clusterName, wsPort: PUBLIC_PORT || PORT, requiresToken, nonce, tokenProof }` where `tokenProof = SHA-256("cf-discover:" + CLUSTER_TOKEN + ":" + nonce)`—never exposing plaintext cluster tokens over the network.
  - **Shared WS Lifecycle (`attachSocketHandlers`)**: Used identically for inbound LAN/tunnel workers (`wss.on('connection')`) and Head-initiated outbound cloud worker connections (`connectCloudNode`), with offline grace tracking (`offlineNodes`), automatic exponential-backoff reconnect for cloud nodes, and manual `POST /nodes/:nodeId/reconnect`.
- **Persistence ([comm_server/src/store/sqliteStore.ts](comm_server/src/store/sqliteStore.ts))**:
  - Embedded `node:sqlite` (`WAL` mode) with 5 tables: `globals`, `global_imports`, `task_history`, `cloud_nodes`, and `blocked_nodes`.
- **Scheduling, Cloud Management & Device Removal**:
  - `scoreWorker(node, requireGpu)` ranks connected workers by active slot headroom, free RAM, CPU cores, and GPU count/VRAM.
  - Endpoints: `POST /execute`, `POST /distribute/batch` (concurrent task pools + `task_progress` streaming + automatic failover retries), `GET/POST /cloud-nodes`, `POST /cloud-nodes/batch`, `DELETE /cloud-nodes/:id`, `POST /nodes/:nodeId/remove`, `POST /nodes/:nodeId/reconnect`, `GET /nodes/blocked`, `POST /nodes/:nodeId/unblock`, `POST /interrupt`, `POST /kernel/reset`.

---

### 2.3 Notebook Backend & Multi-Session Kernel — `ComputeFabricNotebook/`
- **Entrypoint**: [ComputeFabricNotebook/main.py](ComputeFabricNotebook/main.py) (Flask + Waitress, `Cache-Control: no-store` on `/` and `/static/*`).
  - **Windows/POSIX Execution Streaming (`StreamingCapture`)**: Uses a thread-safe `_StreamTee` proxy over `sys.stdout`/`sys.stderr` on Windows (`os.name == "nt"`) and OS FD pipe redirection on POSIX, streaming live output chunks to browsers over WebSocket.
  - **Typed Variable Sync**: Synchronizes imports and variables with `comm_server` using typed JSON envelopes (`DataFrame`, `Series`, `ndarray`, primitives, `cloudpickle` fallback).
- **Kernel & Debugger Engine ([ComputeFabricNotebook/kernel_manager.py](ComputeFabricNotebook/kernel_manager.py))**:
  - `KernelManager` & `KernelSession`: Isolated per-tab IPython `InteractiveShell` sessions (`GET/POST /api/sessions`, `DELETE /api/sessions/<id>`) and kernelspec discovery/switching (`GET /api/kernelspecs`, `POST /api/sessions/<id>/kernel`).
  - **Local Kernel Interrupt**: `POST /api/interrupt/current` asynchronously raises `KeyboardInterrupt` in the running execution thread via `PyThreadState_SetAsyncExc`.
  - **Autocomplete & Object Inspection**: `POST /api/complete` (IPython provisional completer + attribute/builtin/keyword merge) and `POST /api/inspect` (signature, type, and docstring inspection for `Shift+Tab`).
  - **Rich MIME Bundle Capture**: Hooks `shell.display_pub.publish` and `displayhook.write_format_data` (binding `InteractiveShell._instance`) to capture `text/html` (Pandas DataFrames, interactive widgets), `text/latex`, `text/markdown`, `image/svg+xml`, `image/png`, `image/jpeg`, `application/json`, and `text/plain` alongside Matplotlib PNG plots.
  - **Live Variable Inspector & Breakpoint Step Debugger**: `GET /api/variables`, `DELETE /api/variables/<name>`, and `bdb.Bdb`-backed `CellDebugger` (`POST /api/debug/start`, `/api/debug/command`, `GET /api/debug/state`, `POST /api/debug/stop`) with synthetic `linecache` registration for breakpoint stepping (`step_over`, `step_into`, `step_out`, `continue`, `quit`).
- **Workspace, Checkpoints, Export & Terminal ([ComputeFabricNotebook/workspace_manager.py](ComputeFabricNotebook/workspace_manager.py))**:
  - `WorkspaceManager`: Path-traversal-guarded server-side file browser (`GET/DELETE /api/files`, `GET/PUT /api/files/content`, `POST /api/files/create`, `/api/files/rename`, `/api/files/upload`), defaulting to `~/ComputeFabric` on native hosts or `/workspace` in Docker (`notebook_workspace:/workspace`), plus runtime folder switching (`GET/POST /api/workspace/root`).
  - **Checkpoints**: Timestamped revision snapshots (`GET/POST /api/checkpoints`, `POST /api/checkpoints/restore`, `DELETE /api/checkpoints/<id>`).
  - **Multi-Format Export (`POST /api/export`)**: Exports notebooks to standalone **HTML** (`.html`), **Markdown** (`.md`), **LaTeX** (`.tex`), keyboard-driven **Reveal Slides** (`.slides.html`), and print-ready **PDF** view.
  - **Integrated Stateful Terminal (`TerminalSession`)**: Persistent `cwd` (`cd`/`pwd`), PowerShell with `CREATE_NO_WINDOW` on Windows and `/bin/sh` on Unix (`GET /api/terminal/cwd`, `POST /api/terminal/exec`, `POST /api/terminal/interrupt`).
- **Distributed Client Runtime ([ComputeFabricNotebook/cf_runtime.py](ComputeFabricNotebook/cf_runtime.py))**:
  - Pre-injected as `cf` (`cf.cluster_info()`, `cf.submit(...)`, `cf.gather(...)`, `cf.map(...)`), extracting callable source (`_extract_callable_source`) alongside Python version metadata so cross-version Head/Worker clusters (e.g., Python 3.11 ↔ 3.12) compile functions safely without bytecode `CodeType` segfaults.

---

### 2.4 JupyterLab-Style Workbench UI — `ComputeFabricNotebook/templates/` & `static/`
- **Modular Frontend**:
  - [index.html](ComputeFabricNotebook/templates/index.html) & [style.css](ComputeFabricNotebook/static/css/style.css): Precision dark/light theme workbench with **100% custom inline 24×24 SVG icons** (zero emojis) and proportional layout ratios (`42px` activity rail, `clamp(220px, 21vw, 288px)` sidebar, centered `960px` notebook canvas, `58% / 42%` split view, resizable `clamp(160px, 26vh, 270px)` terminal drawer).
  - [static/js/rich_output.js](ComputeFabricNotebook/static/js/rich_output.js): ANSI SGR color-to-HTML renderer, `\r` carriage-return line overwrite emulator (`tqdm`), KaTeX math rendering (`$...$`, `$$...$$`), collapsible JSON trees, sandboxed `<iframe>` execution for script-based HTML/interactive widgets, SVG, and styled Pandas HTML tables.
  - [static/js/jupyter_ux.js](ComputeFabricNotebook/static/js/jupyter_ux.js): Modal **Command / Edit Mode** indicator & full Jupyter shortcuts (`A`/`B`, `DD`, `Z`/`Shift+Z` cell Undo/Redo, `M`/`Y`/`R`, `X`/`C`/`V`, `J`/`K`/Arrows, `Shift+M` Merge, `Ctrl+Shift+-` Split, `O` Collapse Output, `L` Line Numbers, `II` Interrupt, `00` Restart), CodeMirror `Tab` autocomplete & `Shift+Tab` inspect popover, Clear Output(s) without kernel restart, Stop-on-Error in **Run All**, collapsible inputs/outputs/Markdown heading sections, drag-and-drop cell reordering, Cell Metadata/Tags/Slideshow modal, notebook-wide Find & Replace (`Ctrl+F`/`Ctrl+H`), **Command Palette** (`Ctrl+Shift+P`), and CodeMirror breakpoint gutter + debugger bar.
  - [static/js/workbench.js](ComputeFabricNotebook/static/js/workbench.js): 5-panel collapsible sidebar (**Workspace Files**, **Table of Contents**, **Variables & Debugger**, **Kernels & Sessions**, **Checkpoints**), multi-tab bar (notebooks + CSV/JSON/image/text viewers), side-by-side **Split View**, multi-format export actions, folder switcher, server shutdown button, and resizable **Integrated Terminal** drawer (`Ctrl+\``).
  - [static/js/main.js](ComputeFabricNotebook/static/js/main.js): Core cell lifecycle, **Run** (`runAllCells()` with queued cell indicators & live `#toolbar-run-timer` beside **Distribute Parallel**), **Distribute Parallel**, scrollable **Cluster Workers** modal (Add Cloud Server, Reconnect, Remove, Block/Unblock), and `.ipynb`/`.py` persistence preserving `computefabric_config`, tags, slideshow metadata, and rich outputs.

---

### 2.5 Unified Worker & Cloud Package — `ComputeAgent/` + `pyproject.toml`
- **Unified Docker Image ([ComputeAgent/Dockerfile](ComputeAgent/Dockerfile))**:
  - Single `python:3.11-slim` image (`computefabric-worker:latest`) for LAN CPU laptops, GPU hosts, and Cloud VMs, running `supervisor.py` by default (`:5000` health/specs, `:8765` server-mode WS).
  - Compose files: [docker-compose.worker.yml](docker-compose.worker.yml) (`COMM_SERVER_URL=auto` default + optional `CF_DISCOVERY_SUBNET`, `CF_HEAD_CANDIDATES`, `CF_DISCOVERY_PORTS`), [docker-compose.cloud.yml](docker-compose.cloud.yml) (`CF_AGENT_MODE=server`), [docker-compose.gpu.yml](docker-compose.gpu.yml) (`CF_GPU_PER_TASK=1`).
- **Installable Cloud Package ([pyproject.toml](pyproject.toml))**:
  - `computefabric-cloud` (`cf-cloud-worker run | cluster-up | systemd | doctor`) + `computefabric` desktop app CLI.
- **Multi-Head Token-Matched Discovery ([ComputeAgent/src/agent.py](ComputeAgent/src/agent.py))**:
  - `discover_all_heads()` generates a fresh random `nonce` and discovers all responding Heads across:
    1. **UDP LAN Broadcast (`_discover_lan_heads_udp`)**: Collects every Head responding on UDP `5381` across the full discovery window rather than stopping at the first reply.
    2. **Parallel Unicast HTTP `/_cf/discover` (`_discover_heads_http`)**: Probes `CF_HEAD_CANDIDATES`, `CF_DISCOVERY_SUBNET` (up to `/22`), and `host.docker.internal` / `127.0.0.1` on `CF_DISCOVERY_PORTS` (`18780,8000,5380`) so Docker Desktop containers on Windows/macOS and broadcast-restricted Wi-Fi networks still auto-discover Heads.
  - Verifies each Head's `tokenProof` via constant-time `hmac.compare_digest` and connects strictly to the lowest-latency Head matching `CF_CLUSTER_TOKEN`.
- **Nonstop Supervisor, Self-Healing & Disk Hygiene**:
  - **Watchdog ([ComputeAgent/src/supervisor.py](ComputeAgent/src/supervisor.py))**: Polls `/health` every 5s; restarts crashed/hung workers with exponential backoff (`1s` → `30s`); stops cleanly on exit code `42` (intentional eviction).
  - **In-Process Self-Healing ([ComputeAgent/src/agent.py](ComputeAgent/src/agent.py))**: Recovers from `BrokenProcessPool`, prunes `/tmp` caches and runs `gc.collect()` under memory pressure, recycles stale WebSockets (>35s heartbeat lag), and routes cross-version callables via source compilation in [ComputeAgent/src/dist_worker.py](ComputeAgent/src/dist_worker.py).
  - **Resource Telemetry ([ComputeAgent/src/cust_func/get_specs.py](ComputeAgent/src/cust_func/get_specs.py))**: Cgroup v2/v1 CPU & RAM limits + `nvidia-smi` GPU telemetry.

---

## 3. Sample Benchmarks & Automated Test Suites

- **Benchmark & Sample Notebooks**:
  - [heavy_cluster_benchmark.ipynb](heavy_cluster_benchmark.ipynb): 5-stage LAN + Cloud multi-node benchmark (16-shard SVD/Gram profiling, 24-trial × 5-fold CV grid = 120 fits, 4-node concurrent RF/ExtraTrees/XGBoost/MLP ensemble + 3-panel plot, 24-task dense BLAS/QR burst, and standalone `Auto` Monte Carlo + spectral gap).
  - [train_penguins_sns.py](train_penguins_sns.py) & [train_penguins_sns.ipynb](train_penguins_sns.ipynb): Multi-target ML workflow on `seaborn`'s `penguins` dataset.
- **Automated Test Suites (`ComputeFabricNotebook/tests/`)**:
  - [test_jupyter_features.py](ComputeFabricNotebook/tests/test_jupyter_features.py): 11 backend API & kernel tests (execution/ANSI/CR, local `KeyboardInterrupt`, autocomplete & inspection, Pandas/HTML/LaTeX/Markdown/SVG/JSON/plot MIME capture, multi-session isolation/kernelspecs/variables, breakpoint step debugger, workspace CRUD/upload/path-traversal guard, checkpoints, 5-format export, stateful terminal, workspace root switch & shutdown).
  - [test_app_launcher.py](ComputeFabricNotebook/tests/test_app_launcher.py): 3 desktop launcher lifecycle tests (collision-free port fallback, cold start/single-instance reuse/clean stop, Chrome binary detection).
  - [test_multihead_discovery.py](ComputeFabricNotebook/tests/test_multihead_discovery.py): 3 multi-Head token-matched discovery tests (3 competing HTTP Heads + zero plaintext secret leakage, 2 competing UDP Heads where wrong-token replies first, live `comm_server` `/_cf/discover` match vs mismatch).
  - [browser_e2e_suite.js](ComputeFabricNotebook/tests/browser_e2e_suite.js): 10-suite live Chrome DOM end-to-end test covering all frontend workbench features.

---

## 4. Multi-Head & Campus / LAN Networking Notes
- Multiple Heads on the same LAN or college Wi-Fi can safely coexist with distinct `CF_CLUSTER_TOKEN` values: workers with `COMM_SERVER_URL=auto` collect all responding Heads and verify `tokenProof` before connecting.
- On Docker Desktop (Windows/macOS) or Wi-Fi networks that drop UDP `255.255.255.255` broadcasts, pass `-e CF_DISCOVERY_SUBNET=<subnet>/24` (or explicit `-e COMM_SERVER_URL=ws://<HEAD_IP>:18780`) so workers probe via unicast HTTP `/_cf/discover`.
- On campus Wi-Fi enforcing strict **AP/Client Isolation** (blocking all laptop-to-laptop TCP/UDP), use a local Mobile Hotspot, Tailscale/ZeroTier mesh VPN, or an HTTPS tunnel (`wss://...`).
