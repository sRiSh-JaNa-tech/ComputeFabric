# ComputeFabric

**The Distributed LAN & Cloud Computing Swarm** — run a Jupyter-style Notebook + Coordinator on a Head Computer and pool CPU, RAM, and GPU compute from laptops, workstations, and cloud VMs.

## Repository Layout

```text
ComputeFabric/
├── computefabric/          # Working ComputeFabric application (Head, Notebook, Workers, Tests)
│   ├── comm_server/        # Node.js coordinator, single-port gateway & SQLite store
│   ├── ComputeFabricNotebook/ # Flask/Waitress notebook backend, kernel & workbench UI
│   ├── ComputeAgent/       # Self-healing worker runtime, watchdog & cf-cloud-worker CLI
│   ├── computefabric_app/  # Native local Chrome desktop launcher & shortcut installer
│   ├── examples/           # Sample notebooks and distributed benchmarks
│   ├── scripts/            # Setup and helper scripts (e.g. setup_desktop_app.ps1)
│   ├── tests/              # Backend, launcher, hooks, discovery & browser E2E tests
│   └── docker-compose.*.yml
└── computefabric-website/  # Static showcase & documentation website (Cloudflare Pages)
```

## Quick Start

### Run ComputeFabric

- **Windows Setup (Zero Prerequisites):** Download and run [`ComputeFabric-Setup-win-x64.exe`](https://github.com/sRiSh-JaNa-tech/ComputeFabric/releases/latest/download/ComputeFabric-Setup-win-x64.exe) — bundles Python 3.11 & Node.js 22 LTS, creates Desktop/Start Menu shortcuts, and launches straight into your browser.
- **Build the Windows Setup `.exe` locally** (requires Inno Setup 6):

```powershell
.\computefabric\installer\windows\build_windows_installer.ps1
```

- **Docker Compose or From Source:** See [computefabric/README.md](computefabric/README.md) and [computefabric/architecture.md](computefabric/architecture.md):

```powershell
cd computefabric
docker compose -f docker-compose.head.yml up --build -d
```

Or launch as a standalone local desktop app (no Docker required):

```powershell
cd computefabric
python -m computefabric_app start
```

### Static Website (`computefabric-website/`)
Deployable directly to Cloudflare Pages (`*.pages.dev`):

```powershell
npx wrangler pages deploy computefabric-website --project-name computefabric
```

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
