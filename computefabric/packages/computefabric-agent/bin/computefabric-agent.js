#!/usr/bin/env node
'use strict';

/**
 * ComputeFabric Cloud & GPU Worker Agent CLI (npm wrapper)
 *
 * Turns any cloud VM, GPU server, or laptop into a ComputeFabric compute agent
 * in a single command (`npx computefabric-agent run --token ...`).
 *
 * GPU-first runtime resolution:
 *   1. Explicit --python <path> or CF_USE_PYTHON env var
 *   2. Active Conda / venv / Cloud DLAMI Python that already has CUDA-enabled PyTorch
 *   3. Pre-installed self-contained Linux agent (/opt/computefabric-agent or ~/.local/share/computefabric-agent)
 *   4. Auto-downloaded self-contained Linux x86_64 .run bundle (zero system Python required)
 *   5. Managed Python 3.10+ venv (~/.computefabric-agent/venv) on macOS / Windows / ARM64
 */

const fs = require('fs');
const https = require('https');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const PKG = require('../package.json');
const DEFAULT_RELEASE_BASE =
  process.env.CF_RELEASE_BASE_URL ||
  'https://github.com/sRiSh-JaNa-tech/ComputeFabric/releases/latest/download';

const AGENT_HOME =
  process.env.CF_AGENT_HOME ||
  (process.platform === 'linux'
    ? path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'computefabric-agent')
    : path.join(os.homedir(), '.computefabric-agent'));

function printHelp() {
  console.log(`ComputeFabric Cloud & GPU Agent CLI v${PKG.version} (npm)

Quick Start:
  computefabric-agent run --token "<YOUR_CLUSTER_TOKEN>" --name "aws-gpu-01"

Auto-install CUDA PyTorch matching your NVIDIA driver:
  computefabric-agent install-gpu

Inspect CPU, RAM, NVIDIA GPUs, CUDA driver, and PyTorch readiness:
  computefabric-agent doctor

Launch one isolated worker per GPU on a multi-GPU server:
  computefabric-agent cluster-up --gpus all --token "<YOUR_CLUSTER_TOKEN>"

Install as a persistent Linux systemd service:
  sudo computefabric-agent systemd --token "<YOUR_CLUSTER_TOKEN>" --install

Wrapper Options (passed before or alongside cf-cloud-worker args):
  --python <PATH>     Use a specific Python (e.g. Conda/PyTorch GPU env)
  --standalone        Force the self-contained Linux x86_64 bundled runtime
  --no-gpu-auto       Do not auto-enable --gpu-per-task when GPUs are present
  --version           Show version
  -h, --help          Show this help
`);
}

function augmentGpuEnv(baseEnv) {
  const env = { ...baseEnv };
  if (process.platform === 'linux') {
    const extraBins = ['/usr/local/nvidia/bin', '/usr/local/cuda/bin'].filter((d) => fs.existsSync(d));
    if (extraBins.length) {
      const parts = (env.PATH || '/usr/local/bin:/usr/bin:/bin').split(':').filter(Boolean);
      for (const d of extraBins.reverse()) {
        if (!parts.includes(d)) parts.unshift(d);
      }
      env.PATH = parts.join(':');
    }
    const extraLibs = [
      '/usr/local/nvidia/lib64',
      '/usr/local/cuda/lib64',
      '/usr/local/cuda/targets/x86_64-linux/lib',
    ].filter((d) => fs.existsSync(d));
    if (extraLibs.length) {
      const parts = (env.LD_LIBRARY_PATH || '').split(':').filter(Boolean);
      for (const d of extraLibs.reverse()) {
        if (!parts.includes(d)) parts.unshift(d);
      }
      env.LD_LIBRARY_PATH = parts.join(':');
    }
  }
  return env;
}

function hasNvidiaGpu(env) {
  const candidates =
    process.platform === 'win32'
      ? ['nvidia-smi.exe', 'nvidia-smi']
      : ['nvidia-smi', '/usr/bin/nvidia-smi', '/usr/local/nvidia/bin/nvidia-smi'];
  for (const bin of candidates) {
    const r = spawnSync(bin, ['-L'], { env, stdio: 'pipe', timeout: 3000 });
    if (r.status === 0 && String(r.stdout || '').trim().length > 0) {
      return true;
    }
  }
  return false;
}

function probePython(pyBin, env) {
  if (!pyBin) return null;
  const code =
    'import json, sys; ' +
    'ok = sys.version_info >= (3, 10); ' +
    'has_cf = False\n' +
    'try:\n import computefabric_cloud; has_cf = True\n' +
    'except Exception: pass\n' +
    'torch_cuda = False\n' +
    'try:\n import torch; torch_cuda = bool(torch.cuda.is_available())\n' +
    'except Exception: pass\n' +
    'print(json.dumps({"exe": sys.executable, "ok": ok, "has_cf": has_cf, "torch_cuda": torch_cuda}))';

  const res = spawnSync(pyBin, ['-c', code], { env, encoding: 'utf8', timeout: 8000 });
  if (res.status !== 0 || !res.stdout) return null;
  try {
    const info = JSON.parse(res.stdout.trim().split(/\r?\n/).pop());
    return info.ok ? info : null;
  } catch {
    return null;
  }
}

function collectCandidatePythons() {
  const out = [];
  const add = (p) => {
    if (p && !out.includes(p)) out.push(p);
  };
  const isWin = process.platform === 'win32';
  const pySub = isWin ? path.join('Scripts', 'python.exe') : path.join('bin', 'python');

  if (process.env.VIRTUAL_ENV) add(path.join(process.env.VIRTUAL_ENV, pySub));
  if (process.env.CONDA_PREFIX) {
    add(isWin ? path.join(process.env.CONDA_PREFIX, 'python.exe') : path.join(process.env.CONDA_PREFIX, 'bin', 'python'));
  }

  // Common Cloud GPU AMI / RunPod / Vast.ai / DLAMI PyTorch environments
  if (process.platform === 'linux') {
    for (const p of [
      '/opt/pytorch/bin/python',
      '/opt/conda/envs/pytorch/bin/python',
      '/opt/conda/bin/python',
      '/usr/local/bin/python3',
      '/usr/bin/python3',
    ]) {
      if (fs.existsSync(p)) add(p);
    }
  }

  add(isWin ? 'python.exe' : 'python3');
  add(isWin ? 'python' : 'python');
  return out;
}

function downloadFile(url, destPath, redirectsLeft = 6) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? https : http;
    const req = mod.get(url, { headers: { 'User-Agent': `computefabric-agent/${PKG.version}` } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) return reject(new Error(`Too many redirects fetching ${url}`));
        const nextUrl = new URL(res.headers.location, url).toString();
        return resolve(downloadFile(nextUrl, destPath, redirectsLeft - 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} downloading ${url}`));
      }
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      const tmp = `${destPath}.tmp`;
      const out = fs.createWriteStream(tmp);
      res.pipe(out);
      out.on('finish', () => {
        out.close(() => {
          fs.renameSync(tmp, destPath);
          resolve(destPath);
        });
      });
      out.on('error', (err) => {
        try {
          fs.unlinkSync(tmp);
        } catch {}
        reject(err);
      });
    });
    req.on('error', reject);
  });
}

function ensureAgentInPython(pyExe, env, installGpuPkg) {
  const pkgSpec =
    process.env.CF_CLOUD_PACKAGE_URL ||
    `${DEFAULT_RELEASE_BASE}/computefabric-cloud-latest.tar.gz`;
  console.error(`[computefabric-agent] Installing computefabric-cloud into ${pyExe}...`);
  const pipArgs = ['-m', 'pip', 'install', '--upgrade', pkgSpec];
  if (installGpuPkg) pipArgs.push('nvidia-ml-py>=12.0');
  const r = spawnSync(pyExe, pipArgs, { env, stdio: 'inherit' });
  if (r.status !== 0) {
    throw new Error(`pip install failed (exit code ${r.status}).`);
  }
}

async function ensureStandaloneLinuxAgent(env) {
  for (const existing of [
    '/opt/computefabric-agent/bin/cf-cloud-worker',
    path.join(AGENT_HOME, 'bin', 'cf-cloud-worker'),
  ]) {
    if (fs.existsSync(existing)) return existing;
  }

  const runUrl = `${DEFAULT_RELEASE_BASE}/computefabric-agent-linux-x86_64.run`;
  const runPath = path.join(os.tmpdir(), `computefabric-agent-${process.pid}.run`);
  console.error(`[computefabric-agent] Downloading self-contained Linux x86_64 agent from ${runUrl}...`);
  await downloadFile(runUrl, runPath);
  fs.chmodSync(runPath, 0o755);

  const installRes = spawnSync(runPath, ['--install-dir', AGENT_HOME, '--install-only'], {
    env,
    stdio: 'inherit',
  });
  try {
    fs.unlinkSync(runPath);
  } catch {}
  if (installRes.status !== 0) {
    throw new Error(`Standalone Linux agent installation failed (exit code ${installRes.status}).`);
  }
  return path.join(AGENT_HOME, 'bin', 'cf-cloud-worker');
}

function ensureManagedVenv(basePy, env, gpuDetected) {
  const venvDir = path.join(AGENT_HOME, 'venv');
  const isWin = process.platform === 'win32';
  const venvPy = isWin
    ? path.join(venvDir, 'Scripts', 'python.exe')
    : path.join(venvDir, 'bin', 'python');

  if (!fs.existsSync(venvPy)) {
    fs.mkdirSync(AGENT_HOME, { recursive: true });
    console.error(`[computefabric-agent] Creating dedicated agent venv at ${venvDir}...`);
    const mk = spawnSync(basePy, ['-m', 'venv', venvDir], { env, stdio: 'inherit' });
    if (mk.status !== 0) {
      throw new Error(`Failed to create Python venv at ${venvDir}`);
    }
  }

  const probe = probePython(venvPy, env);
  if (!probe || !probe.has_cf) {
    ensureAgentInPython(venvPy, env, gpuDetected);
  }
  return venvPy;
}

function runCommandPassthrough(cmd, args, env) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env, stdio: 'inherit' });
    const forward = (sig) => {
      try {
        child.kill(sig);
      } catch {}
    };
    process.on('SIGINT', () => forward('SIGINT'));
    process.on('SIGTERM', () => forward('SIGTERM'));
    child.on('exit', (code, sig) => {
      if (sig) resolve(128);
      else resolve(code == null ? 0 : code);
    });
  });
}

async function main() {
  const rawArgs = process.argv.slice(2);
  let explicitPython = process.env.CF_USE_PYTHON || '';
  let forceStandalone = false;
  let noGpuAuto = false;
  const passArgs = [];

  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i];
    if (a === '--version') {
      console.log(`computefabric-agent ${PKG.version}`);
      return 0;
    }
    if ((a === '-h' || a === '--help') && passArgs.length === 0) {
      printHelp();
      return 0;
    }
    if (a === '--python' && i + 1 < rawArgs.length) {
      explicitPython = rawArgs[++i];
      continue;
    }
    if (a.startsWith('--python=')) {
      explicitPython = a.slice('--python='.length);
      continue;
    }
    if (a === '--standalone') {
      forceStandalone = true;
      continue;
    }
    if (a === '--no-gpu-auto') {
      noGpuAuto = true;
      continue;
    }
    passArgs.push(a);
  }

  if (passArgs.length === 0) {
    printHelp();
    return 0;
  }

  const env = augmentGpuEnv(process.env);
  const gpuPresent = hasNvidiaGpu(env);

  // Auto-enable --gpu-per-task on `run` if an NVIDIA GPU is present and not already set
  if (
    !noGpuAuto &&
    gpuPresent &&
    passArgs[0] === 'run' &&
    !passArgs.includes('--gpu-per-task') &&
    !env.CF_GPU_PER_TASK
  ) {
    passArgs.push('--gpu-per-task');
  }

  // 1. Explicit --python / CF_USE_PYTHON
  if (explicitPython) {
    const info = probePython(explicitPython, env);
    if (!info) {
      console.error(`[computefabric-agent] Error: Python 3.10+ not usable at ${explicitPython}`);
      return 1;
    }
    if (!info.has_cf) ensureAgentInPython(info.exe, env, gpuPresent);
    return runCommandPassthrough(info.exe, ['-m', 'computefabric_cloud.cli', ...passArgs], env);
  }

  // 2. Auto-detect existing GPU-ready Python environment (Conda / PyTorch / Cloud DLAMI)
  if (!forceStandalone) {
    const candidates = collectCandidatePythons();
    let fallbackPy = null;
    for (const c of candidates) {
      const info = probePython(c, env);
      if (!info) continue;
      if (!fallbackPy) fallbackPy = info;

      if (info.torch_cuda) {
        console.error(`[computefabric-agent] Detected CUDA-enabled PyTorch environment: ${info.exe}`);
        if (!info.has_cf) ensureAgentInPython(info.exe, env, true);
        return runCommandPassthrough(info.exe, ['-m', 'computefabric_cloud.cli', ...passArgs], env);
      }
      if (info.has_cf) {
        return runCommandPassthrough(info.exe, ['-m', 'computefabric_cloud.cli', ...passArgs], env);
      }
    }

    // 3. On Linux x86_64, prefer zero-prereq self-contained agent bundle
    if (process.platform === 'linux' && process.arch === 'x64') {
      const bin = await ensureStandaloneLinuxAgent(env);
      return runCommandPassthrough(bin, passArgs, env);
    }

    // 4. On macOS / Windows / ARM64, install into dedicated managed venv
    if (fallbackPy) {
      const venvPy = ensureManagedVenv(fallbackPy.exe, env, gpuPresent);
      return runCommandPassthrough(venvPy, ['-m', 'computefabric_cloud.cli', ...passArgs], env);
    }

    console.error('[computefabric-agent] Error: Python 3.10+ is required on this platform.');
    return 1;
  }

  // Forced --standalone on Linux x86_64
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    console.error('[computefabric-agent] --standalone is currently supported on Linux x86_64.');
    return 1;
  }
  const bin = await ensureStandaloneLinuxAgent(env);
  return runCommandPassthrough(bin, passArgs, env);
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(`[computefabric-agent] Fatal error: ${err.message}`);
    process.exit(1);
  });
