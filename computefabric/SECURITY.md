# Security Policy

## Trust Boundaries & Design Model

ComputeFabric is a self-hosted distributed Python compute environment. Please understand its trust model before exposing ports on untrusted networks:

1. **Head Notebook UI (`ComputeFabricNotebook`)**:
   - Exposes Python code execution, terminal commands, and workspace file access to authenticated sessions.
   - Binds to `127.0.0.1` by default and requires a session token (`CF_NOTEBOOK_TOKEN`, passed via `?token=` or `Authorization: Bearer`) plus same-origin `Origin`/`Host` and CSRF checks.
2. **Workers (`ComputeAgent`) Are Trusted Compute Peers**:
   - Only connect workers you own or control onto your cluster, and always generate a unique high-entropy `CF_CLUSTER_TOKEN` (`openssl rand -hex 32`).
   - CommServer refuses to start with empty or known default tokens (`computefabric-lan-secret`).
   - By default (`CF_ALLOW_UNSAFE_PICKLE=false`), Head/Notebook refuses `cloudpickle.loads` on untrusted worker return values and synced globals, accepting only JSON-safe typed envelopes (`list`, `dict`, `tuple`, `set`, `DataFrame`, `Series`, `ndarray`).
3. **Optional Opt-In Capabilities**:
   - `CF_ALLOW_LAN=true`: Binds gateway to `0.0.0.0` for LAN workers (use only on trusted private networks or WireGuard/Tailscale/ZeroTier).
   - `CF_ENABLE_CUSTOM_HOOKS=true`: Enables custom shell commands for cloud resolve/pre-connect hooks (disabled by default; built-in `aws-ec2` hook uses strict ID regexes and `execFile`).
   - Use TLS/WSS termination (reverse proxy, Caddy, or WireGuard/Tailscale) whenever connecting to remote cloud workers over public networks.

## Reporting a Vulnerability

If you discover a security vulnerability, please **do not** open a public GitHub issue with exploit details.

1. Open a private GitHub Security Advisory via **Security → Advisories → New draft security advisory** on `sRiSh-JaNa-tech/ComputeFabric`.
2. Include steps to reproduce, affected files/versions, and potential impact.
3. We aim to acknowledge reports within 48 hours and release a fix as quickly as possible.
