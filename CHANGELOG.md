# Changelog

All notable changes to **ComputeFabric** are documented in this file.

## [Unreleased]

- **Direct S3 Blob Transfers**: With `CF_S3_ENDPOINT`, `CF_S3_BUCKET`, `CF_S3_REGION`, `CF_S3_ACCESS_KEY_ID` and `CF_S3_SECRET_ACCESS_KEY` set, `cf.put_blob()` and `cf.get_blob()` transfer data directly between the notebook or worker and an S3-compatible bucket (AWS S3, MinIO, Cloudflare R2) through presigned URLs. Files are streamed instead of read into memory.
- **Cluster Token Kept From Redirect Targets**: Blob downloads no longer send `X-CF-Token` to the bucket behind a redirect.

## [0.2.0] - 2026-12-29

### Distributed ML & Data Workflows
- **Built-in Experiment Tracking (SQLite)**: Added `cf.start_run()`, `cf.log_param()`, `cf.log_params()`, `cf.log_metric()`, `cf.log_metrics()`, `cf.log_artifact()`, `cf.list_experiments()`, and `cf.list_runs()` on both Head and remote worker subprocesses (via authenticated loopback `/_internal/cf_rpc` bridge).
- **Experiments UI & Multi-Run Comparison**: Added the **Experiments** sidebar drawer with live `experiments_updated` WebSocket refresh, inline SVG sparklines, clickable split-pane run details & safe artifact downloads, multi-run overlay SVG comparison charts, and 1-click CSV + MLflow JSON export.
- **Fault-Tolerant Checkpointed `cf.map()`**: Added `checkpoint_id` and `resume=True` support backed by SQLite `batch_jobs`/`batch_shards` tables plus a **Distributed Batch Checkpoints** section in the Checkpoints sidebar.
- **Content-Addressed Blob Store & Sharded Parquet**: Added SHA-256 disk blob store (`CF_BLOB_DIR`, `CF_BLOB_MAX_GB`, optional S3/MinIO redirect via `CF_ARTIFACT_STORE_S3_URL`), `cf.put_blob()`, `cf.get_blob()`, and `cf.map_parquet()`.
- **Multi-Node PyTorch Coordination (`cf.torchrun()`)**: Added Head rendezvous coordinator (`POST /orchestrate/torchrun`) and worker `torchrun_exec` handler assigning `MASTER_ADDR`, `MASTER_PORT`, `WORLD_SIZE`, `NODE_RANK`, and `RANK`.

### Cloud GPU Burst & Cost Protection
- **`@cf.remote(...)` Decorator**: Zero-cold-start dispatch on warm LAN/Cloud workers with `.submit()`, `.map()`, GPU VRAM filtering, and optional `auto_burst` + `idle_stop_min`.
- **Cloud Idle Auto-Shutdown & Provider Hooks**: Added automatic idle VM shutdown monitor, manual **Stop VM** button, countdown badges, and AWS EC2 / RunPod / Vast.ai / custom stop actions.
- **Cloud Burst UI Tab & Verified Bootstrap Generator**: Added the **Cloud Burst** tab in Cluster Management to manage burst templates, trigger on-demand bursts, and generate SHA-256-verified cloud-init bootstrap scripts.

### Enterprise Security & Governance
- **Tamper-Evident Audit Log**: Added SHA-256 hash-chained `audit_events` SQLite ledger, `/api/audit/events`, `/api/audit/verify`, SIEM JSONL export (`/api/audit/export.jsonl`), and the live **Audit Log** tab in Cluster Management.
- **Scoped Parameter Store**: Enforced `global`, `head-only`, `tag:<tag>`, and `node:<nodeId>` secret scopes on every worker `cf.get_param()` call, with a scope selector in Systems Manager UI.
- **Opt-In Multi-User RBAC**: Added `admin`, `developer`, and `viewer` roles (`CF_DEVELOPER_TOKENS`, `CF_VIEWER_TOKENS`, `CF_RBAC_USERS`), `/api/auth/whoami`, role badge & read-only UI gating, and hardened route authorization.
- **Zero-Nginx Native TLS / mTLS**: Added native HTTPS/WSS + optional client-certificate mTLS (`CF_TLS_CERT`, `CF_TLS_KEY`, `CF_TLS_CA`, `CF_MTLS_REQUIRED`), worker CLI TLS flags (`--tls-ca`, `--tls-cert`, `--tls-key`, `--mtls`), and `cf-tls init` / `computefabric tls-init` PKI generator with IPv4/IPv6 SAN & `clientAuth` EKU support.
- **Security Hardening**: HMAC-SHA256 `serverSalt` discovery proof, default-off LAN discovery (`--lan` opt-in), `CF_ALLOW_UNSAFE_PICKLE=false` default with HMAC-signed pickle envelopes, `KaTeX trust:false` + `DOMPurify` on display LaTeX, `nosniff`/`attachment` blob downloads, internal secret stripping in SSM/torchrun subprocesses, and `WorkspaceManager` file-size truncation guards.

### Zero-Prerequisite Native Installers & CLI DX
- **Self-Contained Desktop Installers**: Published zero-prerequisite setups for **Windows** (`.exe`), **macOS Apple Silicon & Intel** (`.dmg`), and **Linux** (`.run` & `.deb`), bundling standalone Python 3.11 and Node.js 22 LTS.
- **One-Command Cloud Agent Packages**: Published Linux `.run`, `.deb`, Python wheel `.whl`, and npm `computefabric-agent` CLI with CUDA/PyTorch auto-detection.
- **Launcher CLI Subcommands**: Added `computefabric restart`, `computefabric logs`, `computefabric tls-init`, and default token redaction in `computefabric status` (`--show-token` to reveal).
- **CI/CD**: Automated full 64-test security/integration suite (including `tests/` and `ComputeFabricNotebook/tests/`), `npm audit`, and PyPI/npm publish workflow.
