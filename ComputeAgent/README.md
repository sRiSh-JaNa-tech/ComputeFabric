# ComputeAgent

The containerized distributed worker node for the ComputeFabric LAN swarm.

## Overview
ComputeAgent runs inside a CPU-first Python 3.11 Docker container on any laptop on your local network. It connects to the Head Computer's `comm_server` over WebSockets, streams hardware telemetry (CPU, RAM, disk, optional GPU), executes notebook cells, and runs parallel `cf.map()` / `cf.submit()` tasks in an isolated `ProcessPoolExecutor`.

## Running with Docker Desktop

```powershell
$env:COMM_SERVER_URL="ws://<HEAD_LAN_IP>:8000"
$env:CF_CLUSTER_TOKEN="computefabric-lan-secret"
$env:CF_NODE_NAME="laptop-worker-1"
docker compose -f docker-compose.worker.yml up --build -d
```

Zero inbound host ports are published by worker containers; all communication runs over the outbound WebSocket to the Head's single port `8000`.

## Health & Telemetry Endpoints
- `/health` — Container healthcheck
- `/status` — Connection state and worker concurrency
- `/specs` — Live CPU/RAM/Disk/OS/GPU snapshot
