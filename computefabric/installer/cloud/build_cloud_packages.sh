#!/usr/bin/env bash
# Build self-contained Linux x86_64 cloud worker packages for ComputeFabric:
#   1. Python Wheel (.whl) + stable source archive (for existing Conda/PyTorch/CUDA envs)
#   2. Single-file self-contained Linux .run installer/runner (zero Python/root required)
#   3. Debian / Ubuntu .deb package (/opt/computefabric-agent + systemd unit)
#
# Usage:
#   ./computefabric/installer/cloud/build_cloud_packages.sh [--version 0.2.0] [--skip-smoke-test]

set -euo pipefail

VERSION=""
SKIP_SMOKE_TEST=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)
      VERSION="${2:-}"
      shift 2
      ;;
    --skip-smoke-test)
      SKIP_SMOKE_TEST=1
      shift
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
BUILD_ROOT="$APP_ROOT/build/cloud-linux-x86_64"
CACHE_DIR="$APP_ROOT/build/installer-cache"
STAGE_DIR="$BUILD_ROOT/stage"
DIST_DIR="$APP_ROOT/dist/cloud"

# Pinned official Astral python-build-standalone Linux x86_64 runtime (verified SHA-256)
PY_ARCHIVE_NAME="cpython-3.11.18+20261215-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz"
PY_URL="https://github.com/astral-sh/python-build-standalone/releases/download/20261215/cpython-3.11.18%2B20261215-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz"
PY_SHA256="5f30d27b1b62ad31d6a229d8da25a8d331fecde5ee64f8aef0ed53be0dadd0a3"

if [[ -z "$VERSION" ]]; then
  VERSION="$(grep -E '^version\s*=' "$APP_ROOT/pyproject.toml" | head -n1 | sed -E 's/.*"([^"]+)".*/\1/')"
fi
VERSION="${VERSION:-0.2.0}"

step() {
  echo ""
  echo "==> $1"
}

mkdir -p "$CACHE_DIR" "$DIST_DIR"

step "Building ComputeFabric Cloud Agent v${VERSION} packages (Linux x86_64)"

# 1. Download and SHA-256 verify standalone Linux Python 3.11
PY_ARCHIVE="$CACHE_DIR/$PY_ARCHIVE_NAME"
if [[ -f "$PY_ARCHIVE" ]]; then
  ACTUAL_SHA="$(sha256sum "$PY_ARCHIVE" | awk '{print $1}')"
  if [[ "$ACTUAL_SHA" != "$PY_SHA256" ]]; then
    echo "    Cached Python archive hash mismatch; re-downloading..."
    rm -f "$PY_ARCHIVE"
  else
    echo "    Using cached $PY_ARCHIVE_NAME"
  fi
fi

if [[ ! -f "$PY_ARCHIVE" ]]; then
  step "Downloading verified standalone Python 3.11 (Linux x86_64)"
  curl -fSL --retry 3 -o "$PY_ARCHIVE.tmp" "$PY_URL"
  ACTUAL_SHA="$(sha256sum "$PY_ARCHIVE.tmp" | awk '{print $1}')"
  if [[ "$ACTUAL_SHA" != "$PY_SHA256" ]]; then
    rm -f "$PY_ARCHIVE.tmp"
    echo "SHA-256 mismatch for $PY_URL" >&2
    echo "Expected: $PY_SHA256" >&2
    echo "Actual:   $ACTUAL_SHA" >&2
    exit 1
  fi
  mv "$PY_ARCHIVE.tmp" "$PY_ARCHIVE"
fi

# 2. Prepare clean staging tree
step "Preparing staging directory ($STAGE_DIR)"
rm -rf "$BUILD_ROOT"
mkdir -p "$STAGE_DIR/runtime" "$STAGE_DIR/bin" "$STAGE_DIR/wheel"

step "Extracting standalone Python 3.11"
tar -xzf "$PY_ARCHIVE" -C "$STAGE_DIR/runtime"
BUNDLED_PY="$STAGE_DIR/runtime/python/bin/python3"
if [[ ! -x "$BUNDLED_PY" ]]; then
  echo "Bundled python3 not found at $BUNDLED_PY" >&2
  exit 1
fi

# 3. Build Python Wheel (.whl) and sdist (.tar.gz) for existing GPU/PyTorch/Conda environments
step "Building Python wheel (.whl) and source archive (.tar.gz)"
WHEEL_BUILD_DIR="$BUILD_ROOT/wheel-out"
mkdir -p "$WHEEL_BUILD_DIR"
"$BUNDLED_PY" -m pip install --no-cache-dir --quiet build wheel
"$BUNDLED_PY" -m build --wheel --sdist --outdir "$WHEEL_BUILD_DIR" "$APP_ROOT"

WHL_FILE="$(find "$WHEEL_BUILD_DIR" -maxdepth 1 -name 'computefabric_cloud-*.whl' | head -n1)"
SDIST_FILE="$(find "$WHEEL_BUILD_DIR" -maxdepth 1 -name 'computefabric_cloud-*.tar.gz' | head -n1)"
cp -f "$WHL_FILE" "$DIST_DIR/$(basename "$WHL_FILE")"
cp -f "$WHL_FILE" "$STAGE_DIR/wheel/$(basename "$WHL_FILE")"
cp -f "$SDIST_FILE" "$DIST_DIR/$(basename "$SDIST_FILE")"
cp -f "$SDIST_FILE" "$DIST_DIR/computefabric-cloud-latest.tar.gz"
echo "    Wheel: $(basename "$WHL_FILE")"
echo "    Sdist: computefabric-cloud-latest.tar.gz"

# 4. Install computefabric-cloud + GPU telemetry (nvidia-ml-py) into bundled Python
step "Installing ComputeAgent + GPU telemetry into bundled Python"
"$BUNDLED_PY" -m pip install --no-cache-dir "$WHL_FILE[gpu]"

# Remove build-machine pip script shebangs and provide a clean relocatable pip wrapper
rm -f "$STAGE_DIR/runtime/python/bin/cf-cloud-worker" "$STAGE_DIR/runtime/python/bin/computefabric"
cat > "$STAGE_DIR/bin/cf-pip" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
SELF_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
exec "$SELF_DIR/../runtime/python/bin/python3" -m pip "$@"
EOF
chmod +x "$STAGE_DIR/bin/cf-pip"

# 5. Create relocatable CUDA/GPU-aware cf-cloud-worker launcher wrapper
cat > "$STAGE_DIR/bin/cf-cloud-worker" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

SELF_PATH="$(readlink -f "${BASH_SOURCE[0]}")"
INSTALL_ROOT="$(cd "$(dirname "$SELF_PATH")/.." && pwd)"
BUNDLED_PY="$INSTALL_ROOT/runtime/python/bin/python3"

# Ensure NVIDIA / CUDA tools and shared libraries are visible even under systemd
for d in /usr/local/nvidia/bin /usr/local/cuda/bin; do
  if [[ -d "$d" ]] && [[ ":${PATH:-}:" != *":$d:"* ]]; then
    export PATH="$d:${PATH:-/usr/local/bin:/usr/bin:/bin}"
  fi
done
for d in /usr/local/nvidia/lib64 /usr/local/cuda/lib64 /usr/local/cuda/targets/x86_64-linux/lib; do
  if [[ -d "$d" ]] && [[ ":${LD_LIBRARY_PATH:-}:" != *":$d:"* ]]; then
    export LD_LIBRARY_PATH="$d${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
  fi
done

# Allow opting into an existing Conda / PyTorch / CUDA Python via CF_USE_PYTHON or --use-env-python
USE_PY="${CF_USE_PYTHON:-}"
FILTERED_ARGS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --use-env-python)
      if [[ $# -ge 2 ]] && [[ "${2:-}" != -* ]] && [[ -x "${2:-}" ]]; then
        USE_PY="$2"
        shift 2
      else
        USE_PY="$(command -v python3 || command -v python || true)"
        shift
      fi
      ;;
    --use-env-python=*)
      USE_PY="${1#*=}"
      shift
      ;;
    *)
      FILTERED_ARGS+=("$1")
      shift
      ;;
  esac
done

if [[ -n "$USE_PY" ]]; then
  if [[ ! -x "$USE_PY" ]]; then
    echo "[cf-cloud-worker] Specified Python not found or not executable: $USE_PY" >&2
    exit 1
  fi
  if ! "$USE_PY" -c "import computefabric_cloud" >/dev/null 2>&1; then
    WHL="$(find "$INSTALL_ROOT/wheel" -maxdepth 1 -name 'computefabric_cloud-*.whl' | head -n1 || true)"
    if [[ -n "$WHL" ]]; then
      echo "[cf-cloud-worker] Installing ComputeFabric agent into GPU/env Python ($USE_PY)..."
      "$USE_PY" -m pip install --quiet "$WHL"
    fi
  fi
  exec "$USE_PY" -m computefabric_cloud.cli "${FILTERED_ARGS[@]}"
fi

export PATH="$INSTALL_ROOT/bin:$INSTALL_ROOT/runtime/python/bin:${PATH:-/usr/local/bin:/usr/bin:/bin}"
exec "$BUNDLED_PY" -m computefabric_cloud.cli "${FILTERED_ARGS[@]}"
EOF
chmod +x "$STAGE_DIR/bin/cf-cloud-worker"

cp -f "$APP_ROOT/LICENSE" "$STAGE_DIR/LICENSE"
echo "$VERSION" > "$STAGE_DIR/VERSION"

STAGE_MB="$(du -sm "$STAGE_DIR" | awk '{print $1}')"
echo "    Staged uncompressed cloud agent size: ${STAGE_MB} MB"

# 6. Build single-file self-extracting Linux .run bundle
step "Building single-file Linux .run installer/runner"
PAYLOAD_TGZ="$BUILD_ROOT/payload.tar.gz"
tar -czf "$PAYLOAD_TGZ" -C "$STAGE_DIR" .

RUN_HEADER="$BUILD_ROOT/run_header.sh"
cat > "$RUN_HEADER" <<'HEADER_EOF'
#!/usr/bin/env bash
# ComputeFabric Self-Contained Cloud & GPU Worker Installer / Runner (Linux x86_64)
# Bundles Python 3.11 + ComputeAgent + GPU telemetry (nvidia-ml-py). Zero prerequisites required.
set -euo pipefail

INSTALL_DIR=""
INSTALL_ONLY=0
INSTALL_SERVICE=0
INSTALL_GPU=0
RUN_DOCTOR=0
USE_ENV_PYTHON=""
MODE="server"
LISTEN_HOST="0.0.0.0"
LISTEN_PORT="8765"
HEALTH_PORT="5000"
HEAD_URL=""
TOKEN="${CF_CLUSTER_TOKEN:-}"
NODE_NAME="${CF_NODE_NAME:-}"
GPUS_ARG=""
GPU_PER_TASK=0
EXTRA_ARGS=()

show_help() {
  cat <<'HELP'
ComputeFabric Self-Contained Cloud & GPU Agent (Linux x86_64)

Quick Start (Download & Run in 1 step):
  ./computefabric-agent-linux-x86_64.run --token "<YOUR_CLUSTER_TOKEN>" --name "aws-gpu-01"

Install + Auto-Install Matching CUDA PyTorch for NVIDIA GPUs:
  ./computefabric-agent-linux-x86_64.run --install-gpu --token "<YOUR_CLUSTER_TOKEN>" --name "aws-gpu-01"

Use Pre-Installed Cloud GPU Environment (e.g. AWS DLAMI / RunPod Conda PyTorch):
  ./computefabric-agent-linux-x86_64.run --use-env-python --token "<YOUR_CLUSTER_TOKEN>" --name "aws-gpu-01"

Install as a Persistent systemd Service (survives VM reboots):
  sudo ./computefabric-agent-linux-x86_64.run --install-service --token "<YOUR_CLUSTER_TOKEN>" --name "aws-gpu-01"

Join a LAN Cluster (Client Mode):
  ./computefabric-agent-linux-x86_64.run --mode client --head-url auto --token "<YOUR_CLUSTER_TOKEN>"

Options:
  --token <TOKEN>            Shared ComputeFabric cluster token (or CF_CLUSTER_TOKEN env var)
  --name <NAME>              Worker node name (defaults to hostname)
  --mode <server|client>     server (Cloud VM, default) or client (LAN worker)
  --listen-port <PORT>       WebSocket listen port in server mode (default: 8765)
  --listen-host <HOST>       Bind host in server mode (default: 0.0.0.0)
  --port <PORT>              Local HTTP health/specs port (default: 5000)
  --head-url <URL>           Head WebSocket URL or 'auto' (client mode)
  --gpu-per-task             Pin CUDA_VISIBLE_DEVICES per parallel task
  --gpus <all|N>             Launch one isolated worker per GPU (cluster-up)
  --install-gpu              Auto-detect NVIDIA CUDA driver and install CUDA PyTorch
  --use-env-python [PATH]    Run inside existing system/Conda GPU Python environment
  --install-service          Install and enable systemd service (computefabric-worker)
  --install-only             Install cf-cloud-worker CLI without starting the worker
  --install-dir <DIR>        Custom installation directory
  --doctor                   Install and run hardware/GPU diagnostics
  -h, --help                 Show this help message
HELP
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      show_help
      exit 0
      ;;
    --install-dir)
      INSTALL_DIR="$2"; shift 2 ;;
    --install-only)
      INSTALL_ONLY=1; shift ;;
    --install-service)
      INSTALL_SERVICE=1; shift ;;
    --install-gpu)
      INSTALL_GPU=1; shift ;;
    --doctor)
      RUN_DOCTOR=1; shift ;;
    --use-env-python)
      if [[ $# -ge 2 ]] && [[ "${2:-}" != -* ]]; then
        USE_ENV_PYTHON="$2"; shift 2
      else
        USE_ENV_PYTHON="auto"; shift
      fi
      ;;
    --mode)
      MODE="$2"; shift 2 ;;
    --listen-host)
      LISTEN_HOST="$2"; shift 2 ;;
    --listen-port)
      LISTEN_PORT="$2"; shift 2 ;;
    --port)
      HEALTH_PORT="$2"; shift 2 ;;
    --head-url)
      HEAD_URL="$2"; shift 2 ;;
    --token)
      TOKEN="$2"; shift 2 ;;
    --name)
      NODE_NAME="$2"; shift 2 ;;
    --gpus)
      GPUS_ARG="$2"; shift 2 ;;
    --gpu-per-task)
      GPU_PER_TASK=1; shift ;;
    *)
      EXTRA_ARGS+=("$1"); shift ;;
  esac
done

if [[ -z "$INSTALL_DIR" ]]; then
  if [[ "$(id -u)" -eq 0 ]]; then
    INSTALL_DIR="/opt/computefabric-agent"
  else
    INSTALL_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/computefabric-agent"
  fi
fi

if [[ "$(id -u)" -eq 0 ]]; then
  BIN_LINK_DIR="/usr/local/bin"
else
  BIN_LINK_DIR="$HOME/.local/bin"
fi

echo "==> Installing ComputeFabric Cloud Agent to $INSTALL_DIR..."
mkdir -p "$INSTALL_DIR" "$BIN_LINK_DIR"
rm -rf "$INSTALL_DIR/runtime" "$INSTALL_DIR/bin" "$INSTALL_DIR/wheel"

ARCHIVE_LINE="$(awk '/^__CF_ARCHIVE_BELOW__$/ {print NR + 1; exit 0;}' "$0")"
tail -n +"$ARCHIVE_LINE" "$0" | tar -xz -C "$INSTALL_DIR"

ln -sf "$INSTALL_DIR/bin/cf-cloud-worker" "$BIN_LINK_DIR/cf-cloud-worker"
echo "==> Installed CLI: $BIN_LINK_DIR/cf-cloud-worker"

WORKER_BIN="$INSTALL_DIR/bin/cf-cloud-worker"
WRAP_FLAGS=()
if [[ -n "$USE_ENV_PYTHON" ]]; then
  if [[ "$USE_ENV_PYTHON" == "auto" ]]; then
    WRAP_FLAGS+=(--use-env-python)
  else
    WRAP_FLAGS+=(--use-env-python "$USE_ENV_PYTHON")
  fi
fi

if [[ "$INSTALL_GPU" -eq 1 ]]; then
  echo "==> Installing CUDA-enabled PyTorch for detected NVIDIA GPU..."
  "$WORKER_BIN" "${WRAP_FLAGS[@]}" install-gpu
fi

if [[ "$RUN_DOCTOR" -eq 1 ]]; then
  exec "$WORKER_BIN" "${WRAP_FLAGS[@]}" doctor
fi

if [[ "$INSTALL_ONLY" -eq 1 ]]; then
  echo ""
  echo "ComputeFabric Agent is installed! Next steps:"
  echo "  $BIN_LINK_DIR/cf-cloud-worker doctor"
  echo "  $BIN_LINK_DIR/cf-cloud-worker run --mode server --token \"<YOUR_CLUSTER_TOKEN>\" --name \"$(hostname)\""
  exit 0
fi

if [[ -z "$TOKEN" ]]; then
  echo ""
  echo "ComputeFabric Agent installed to $INSTALL_DIR."
  echo "Pass --token \"<YOUR_CLUSTER_TOKEN>\" to start immediately, or run:"
  echo "  $BIN_LINK_DIR/cf-cloud-worker run --mode server --token \"<YOUR_CLUSTER_TOKEN>\" --name \"$(hostname)\""
  exit 0
fi

# Auto-enable --gpu-per-task if NVIDIA GPUs are present and user didn't disable
if [[ "$GPU_PER_TASK" -eq 0 ]] && command -v nvidia-smi >/dev/null 2>&1; then
  if nvidia-smi -L >/dev/null 2>&1; then
    GPU_PER_TASK=1
  fi
fi

COMMON_ARGS=(
  --mode "$MODE"
  --listen-host "$LISTEN_HOST"
  --listen-port "$LISTEN_PORT"
  --port "$HEALTH_PORT"
  --token "$TOKEN"
)
if [[ -n "$NODE_NAME" ]]; then
  COMMON_ARGS+=(--name "$NODE_NAME")
fi
if [[ -n "$HEAD_URL" ]]; then
  COMMON_ARGS+=(--head-url "$HEAD_URL")
fi
if [[ "$GPU_PER_TASK" -eq 1 ]]; then
  COMMON_ARGS+=(--gpu-per-task)
fi

if [[ "$INSTALL_SERVICE" -eq 1 ]]; then
  if [[ "$(id -u)" -ne 0 ]]; then
    echo "Error: --install-service requires root (re-run with sudo)." >&2
    exit 1
  fi
  "$WORKER_BIN" "${WRAP_FLAGS[@]}" systemd "${COMMON_ARGS[@]}" --install
  systemctl daemon-reload
  systemctl enable --now computefabric-worker
  echo "==> computefabric-worker systemd service is enabled and running!"
  systemctl --no-pager status computefabric-worker || true
  exit 0
fi

if [[ -n "$GPUS_ARG" ]]; then
  exec "$WORKER_BIN" "${WRAP_FLAGS[@]}" cluster-up --gpus "$GPUS_ARG" "${COMMON_ARGS[@]}" "${EXTRA_ARGS[@]}"
else
  exec "$WORKER_BIN" "${WRAP_FLAGS[@]}" run "${COMMON_ARGS[@]}" "${EXTRA_ARGS[@]}"
fi

exit 0
__CF_ARCHIVE_BELOW__
HEADER_EOF

RUN_STABLE="$DIST_DIR/computefabric-agent-linux-x86_64.run"
RUN_VERSIONED="$DIST_DIR/computefabric-agent-${VERSION}-linux-x86_64.run"
cat "$RUN_HEADER" "$PAYLOAD_TGZ" > "$RUN_STABLE"
chmod +x "$RUN_STABLE"
cp -f "$RUN_STABLE" "$RUN_VERSIONED"
chmod +x "$RUN_VERSIONED"

RUN_SIZE_MB="$(du -m "$RUN_STABLE" | awk '{print $1}')"
echo "    Built: $(basename "$RUN_STABLE") (${RUN_SIZE_MB} MB)"

# 7. Build Debian / Ubuntu .deb package
step "Building Debian / Ubuntu .deb package"
DEB_ROOT="$BUILD_ROOT/deb-pkg"
mkdir -p \
  "$DEB_ROOT/DEBIAN" \
  "$DEB_ROOT/opt/computefabric-agent" \
  "$DEB_ROOT/usr/local/bin" \
  "$DEB_ROOT/etc/computefabric" \
  "$DEB_ROOT/lib/systemd/system"

cp -a "$STAGE_DIR/." "$DEB_ROOT/opt/computefabric-agent/"
ln -s /opt/computefabric-agent/bin/cf-cloud-worker "$DEB_ROOT/usr/local/bin/cf-cloud-worker"

INSTALLED_KB="$(du -sk "$DEB_ROOT/opt/computefabric-agent" | awk '{print $1}')"

cat > "$DEB_ROOT/DEBIAN/control" <<EOF
Package: computefabric-agent
Version: ${VERSION}
Section: devel
Priority: optional
Architecture: amd64
Installed-Size: ${INSTALLED_KB}
Maintainer: ComputeFabric <https://github.com/sRiSh-JaNa-tech/ComputeFabric>
Homepage: https://computefabric.pages.dev/
Description: ComputeFabric self-contained Cloud & GPU Worker Agent
 Turns any Ubuntu/Debian cloud VM or workstation into a nonstop,
 self-healing ComputeFabric distributed Python & GPU compute worker.
 Bundles Python 3.11, ComputeAgent, and NVIDIA GPU telemetry (nvidia-ml-py)
 with zero host Python conflicts.
EOF

cat > "$DEB_ROOT/etc/computefabric/agent.env.example" <<'EOF'
# Copy to /etc/computefabric/agent.env and set your shared cluster token:
#   sudo cp /etc/computefabric/agent.env.example /etc/computefabric/agent.env
#   sudo nano /etc/computefabric/agent.env
#   sudo systemctl enable --now computefabric-worker

CF_CLUSTER_TOKEN=replace-with-your-cluster-token
CF_AGENT_MODE=server
CF_LISTEN_HOST=0.0.0.0
CF_LISTEN_PORT=8765
PORT=5000
CF_NODE_NAME=
CF_GPU_PER_TASK=1
EOF

cat > "$DEB_ROOT/lib/systemd/system/computefabric-worker.service" <<'EOF'
[Unit]
Description=ComputeFabric Nonstop Self-Healing Cloud & GPU Worker
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=/etc/computefabric/agent.env
Environment="PYTHONUNBUFFERED=1"
Environment="PATH=/usr/local/nvidia/bin:/usr/local/cuda/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
ExecStart=/usr/local/bin/cf-cloud-worker run
Restart=always
RestartSec=3
StartLimitIntervalSec=0

[Install]
WantedBy=multi-user.target
EOF

cat > "$DEB_ROOT/DEBIAN/postinst" <<'EOF'
#!/usr/bin/env bash
set -e
if command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload >/dev/null 2>&1 || true
fi
echo ""
echo "ComputeFabric Cloud Agent installed!"
echo "  Quick test:   cf-cloud-worker doctor"
echo "  Run now:      cf-cloud-worker run --mode server --token \"<YOUR_TOKEN>\" --name \"$(hostname)\""
echo "  GPU PyTorch:  sudo cf-cloud-worker install-gpu"
echo "  systemd svc:  sudo cp /etc/computefabric/agent.env.example /etc/computefabric/agent.env"
echo "                (edit CF_CLUSTER_TOKEN, then: sudo systemctl enable --now computefabric-worker)"
echo ""
EOF
chmod 755 "$DEB_ROOT/DEBIAN/postinst"

cat > "$DEB_ROOT/DEBIAN/prerm" <<'EOF'
#!/usr/bin/env bash
set -e
if command -v systemctl >/dev/null 2>&1; then
  systemctl stop computefabric-worker >/dev/null 2>&1 || true
  systemctl disable computefabric-worker >/dev/null 2>&1 || true
fi
EOF
chmod 755 "$DEB_ROOT/DEBIAN/prerm"

DEB_STABLE="$DIST_DIR/computefabric-agent-linux-amd64.deb"
DEB_VERSIONED="$DIST_DIR/computefabric-agent_${VERSION}_amd64.deb"
dpkg-deb --build --root-owner-group "$DEB_ROOT" "$DEB_STABLE"
cp -f "$DEB_STABLE" "$DEB_VERSIONED"

DEB_SIZE_MB="$(du -m "$DEB_STABLE" | awk '{print $1}')"
echo "    Built: $(basename "$DEB_STABLE") (${DEB_SIZE_MB} MB)"

# 8. Smoke-test .run bundle in an isolated PATH (no system Python required)
if [[ "$SKIP_SMOKE_TEST" -eq 0 ]]; then
  step "Smoke-testing .run bundle with isolated PATH (no system Python)"
  SMOKE_DIR="$(mktemp -d /tmp/cf_cloud_smoke.XXXXXX)"
  trap 'rm -rf "$SMOKE_DIR"' EXIT

  env -i HOME="$SMOKE_DIR" PATH="/usr/bin:/bin" \
    "$RUN_STABLE" --install-dir "$SMOKE_DIR/agent" --install-only

  env -i HOME="$SMOKE_DIR" PATH="/usr/bin:/bin" \
    "$SMOKE_DIR/agent/bin/cf-cloud-worker" doctor

  # Launch supervised worker in server mode and verify /health returns 200
  env -i HOME="$SMOKE_DIR" PATH="/usr/bin:/bin" \
    "$SMOKE_DIR/agent/bin/cf-cloud-worker" run \
      --mode server \
      --listen-host 127.0.0.1 \
      --listen-port 18765 \
      --port 15000 \
      --token "smoke-test-strong-token-1234567890" \
      --name "smoke-cloud-node" >"$SMOKE_DIR/agent.log" 2>&1 &
  AGENT_PID=$!

  READY=0
  for _ in $(seq 1 40); do
    if curl -fsS "http://127.0.0.1:15000/health" >/dev/null 2>&1; then
      READY=1
      break
    fi
    sleep 0.25
  done

  kill "$AGENT_PID" 2>/dev/null || true
  wait "$AGENT_PID" 2>/dev/null || true

  if [[ "$READY" -ne 1 ]]; then
    echo "Smoke test FAILED: /health did not respond on :15000" >&2
    cat "$SMOKE_DIR/agent.log" >&2 || true
    exit 1
  fi
  echo "    .run smoke test PASSED (isolated PATH, /health HTTP 200)"
fi

# 9. Generate SHA256SUMS-cloud.txt
step "Generating SHA256 checksums"
(
  cd "$DIST_DIR"
  sha256sum \
    "$(basename "$RUN_STABLE")" \
    "$(basename "$RUN_VERSIONED")" \
    "$(basename "$DEB_STABLE")" \
    "$(basename "$DEB_VERSIONED")" \
    "$(basename "$WHL_FILE")" \
    "computefabric-cloud-latest.tar.gz" \
    > SHA256SUMS-cloud.txt
)
cat "$DIST_DIR/SHA256SUMS-cloud.txt"

step "Done! All Linux cloud agent packages are in $DIST_DIR"
