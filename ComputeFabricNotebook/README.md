# ComputeFabric Notebook

The containerized web notebook and cluster orchestration UI for ComputeFabric.

## Overview
A Flask-based web interface (served via Waitress on port `8000`) providing a Jupyter-style notebook with CodeMirror editors, live WebSocket output streaming, Matplotlib capture, `.ipynb` import/export, and the `cf` Python distributed runtime.

## Features
- **Per-Cell Execution Targets**: Run on `Local Kernel`, `Auto (Cluster)` (load-aware worker selection), or any specific connected worker container.
- **Parallel Execution**: Use `cf.map()`, `cf.submit()`, and `cf.gather()` in Python, or select multiple cells and click **Distribute Selected Cells in Parallel**.
- **Cluster State Sync**: Synchronizes imports and variables across the Head Notebook and all worker containers via `comm_server`'s embedded SQLite store.

## Running with Docker Desktop
Start the entire Head stack (`comm_server` + `notebook`) from the repository root:

```powershell
docker compose -f docker-compose.head.yml up --build -d
```

Open `http://localhost:8000` (or `http://<HEAD_LAN_IP>:8000` on your LAN).
