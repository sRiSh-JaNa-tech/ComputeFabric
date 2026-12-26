import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

export interface AgentBundleResult {
  buffer: Buffer;
  sha256: string;
  buildHash: string;
  files: string[];
  agentSrcDir: string;
}

export function resolveAgentSrcDir(): string | null {
  const candidates = [
    process.env.CF_AGENT_SRC_DIR || '',
    path.resolve(process.cwd(), '..', 'ComputeAgent', 'src'),
    path.resolve(__dirname, '..', '..', 'ComputeAgent', 'src'),
    '/app/ComputeAgent/src',
  ].filter(Boolean);

  for (const dir of candidates) {
    if (fs.existsSync(dir) && fs.existsSync(path.join(dir, 'agent.py'))) {
      return path.resolve(dir);
    }
  }
  return null;
}

function codepointCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function collectPythonFiles(baseDir: string): Array<{ rel: string; full: string }> {
  const out: Array<{ rel: string; full: string }> = [];
  const walk = (dir: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => codepointCompare(a.name, b.name));
    for (const ent of entries) {
      if (ent.name === '__pycache__' || ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && ent.name.endsWith('.py')) {
        const rel = path.relative(baseDir, full).replace(/\\/g, '/');
        out.push({ rel, full });
      }
    }
  };
  walk(baseDir);
  out.sort((a, b) => codepointCompare(a.rel, b.rel));
  return out;
}

function makeTarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(512, 0);
  const nameBuf = Buffer.from(name, 'utf8');
  nameBuf.copy(header, 0, 0, Math.min(nameBuf.length, 100));
  Buffer.from('0000644\0', 'ascii').copy(header, 100);
  Buffer.from('0000000\0', 'ascii').copy(header, 108);
  Buffer.from('0000000\0', 'ascii').copy(header, 116);
  const sizeOctal = size.toString(8).padStart(11, '0') + '\0';
  Buffer.from(sizeOctal, 'ascii').copy(header, 124);
  // Fixed epoch mtime so .tar.gz bytes and SHA-256 are 100% reproducible across multi-node rollouts
  Buffer.from('00000000000\0', 'ascii').copy(header, 136);
  header.fill(0x20, 148, 156); // checksum placeholder spaces
  header[156] = '0'.charCodeAt(0); // regular file
  Buffer.from('ustar\0', 'ascii').copy(header, 257);
  Buffer.from('00', 'ascii').copy(header, 263);

  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i] ?? 0;
  const chkOctal = sum.toString(8).padStart(6, '0') + '\0 ';
  Buffer.from(chkOctal, 'ascii').copy(header, 148);
  return header;
}

/**
 * Package ComputeAgent/src/*.py into a deterministic POSIX ustar .tar.gz bundle
 * and compute the exact cross-platform buildHash matching ops_handlers.compute_agent_build_hash().
 */
export function buildAgentBundleTarGz(srcDirOverride?: string): AgentBundleResult | null {
  const srcDir = srcDirOverride ? path.resolve(srcDirOverride) : resolveAgentSrcDir();
  if (!srcDir || !fs.existsSync(srcDir)) return null;

  const files = collectPythonFiles(srcDir);
  const buildHasher = crypto.createHash('sha256');
  const tarChunks: Buffer[] = [];

  for (const { rel, full } of files) {
    const raw = fs.readFileSync(full);
    const normalized = Buffer.from(raw.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
    buildHasher.update(Buffer.from(rel, 'utf8'));
    buildHasher.update(Buffer.from([0]));
    buildHasher.update(normalized);
    buildHasher.update(Buffer.from([0]));

    tarChunks.push(makeTarHeader(rel, normalized.length));
    tarChunks.push(normalized);
    const rem = normalized.length % 512;
    if (rem !== 0) {
      tarChunks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  tarChunks.push(Buffer.alloc(1024, 0)); // end-of-archive zero blocks

  const tarBuf = Buffer.concat(tarChunks);
  const gzBuf = zlib.gzipSync(tarBuf, { level: 6 });
  const sha256 = crypto.createHash('sha256').update(gzBuf).digest('hex');

  return {
    buffer: gzBuf,
    sha256,
    buildHash: buildHasher.digest('hex').slice(0, 16),
    files: files.map((f) => f.rel),
    agentSrcDir: srcDir,
  };
}

function parseVersionTuple(v: string): number[] {
  return String(v || '0')
    .split(/[.+-]/)
    .slice(0, 4)
    .map((part) => {
      const m = part.match(/^\d+/);
      return m ? parseInt(m[0], 10) : 0;
    });
}

function compareVersions(a: string, b: string): number {
  const va = parseVersionTuple(a);
  const vb = parseVersionTuple(b);
  const len = Math.max(va.length, vb.length);
  for (let i = 0; i < len; i++) {
    const da = va[i] || 0;
    const db = vb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

const SAFE_PKG_SPEC_RE =
  /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[A-Za-z0-9.,_-]+\])?(?:\s*(?:==|>=|<=|~=|!=|>|<)\s*[A-Za-z0-9.*_+!-]+(?:\s*,\s*(?:==|>=|<=|~=|!=|>|<)\s*[A-Za-z0-9.*_+!-]+)*)?$/;

export function isValidPackageSpec(spec: string): boolean {
  const s = String(spec || '').trim();
  if (!s || s.length > 160 || s.startsWith('-')) return false;
  if (s.includes('@') || s.includes('://') || s.includes(';') || s.includes('`') || s.includes('$')) {
    return false;
  }
  return SAFE_PKG_SPEC_RE.test(s);
}

export function canonicalizePkgName(name: string): string {
  return String(name || '').trim().replace(/[-_.]+/g, '-').toLowerCase();
}

export function parsePackageSpec(spec: string): {
  name: string;
  constraints: Array<{ op: string; version: string }>;
  raw: string;
} {
  const trimmed = String(spec || '').split(';')[0]?.trim() || '';
  const m = trimmed.match(/^([A-Za-z0-9_.-]+)(?:\[[^\]]*\])?\s*(.*)$/);
  if (!m) return { name: canonicalizePkgName(trimmed), constraints: [], raw: trimmed };
  const name = canonicalizePkgName(m[1] || trimmed);
  const rest = (m[2] || '').trim();
  const constraints: Array<{ op: string; version: string }> = [];
  if (rest) {
    for (const part of rest.split(',')) {
      const cm = part.trim().match(/^(==|>=|<=|~=|!=|>|<)\s*(.+)$/);
      if (cm && cm[1] && cm[2]) {
        constraints.push({ op: cm[1], version: cm[2].trim() });
      }
    }
  }
  return { name, constraints, raw: trimmed };
}

function checkSingleConstraint(installedVersion: string, op: string, version: string): boolean {
  // Handle PEP 440 wildcard equality/inequality (e.g. ==1.26.*, !=2.0.*)
  if ((op === '==' || op === '!=') && version.endsWith('.*')) {
    const prefix = version.slice(0, -2);
    const matches = installedVersion === prefix || installedVersion.startsWith(`${prefix}.`);
    return op === '==' ? matches : !matches;
  }
  const cmp = compareVersions(installedVersion, version);
  if (op === '==') return cmp === 0;
  if (op === '>=') return cmp >= 0;
  if (op === '<=') return cmp <= 0;
  if (op === '>') return cmp > 0;
  if (op === '<') return cmp < 0;
  if (op === '!=') return cmp !== 0;
  if (op === '~=') {
    if (cmp < 0) return false;
    // PEP 440 compatible release: ~=X.Y means >=X.Y, <(X+1).0; ~=X.Y.Z means >=X.Y.Z, <X.(Y+1).0
    const parts = parseVersionTuple(version);
    if (parts.length <= 1) return true;
    const upper = parts.slice(0, -1);
    upper[upper.length - 1] = (upper[upper.length - 1] ?? 0) + 1;
    return compareVersions(installedVersion, upper.join('.')) < 0;
  }
  return true;
}

export function packageSatisfiesSpec(installedVersion: string | undefined, specStr: string): boolean {
  if (!installedVersion) return false;
  const { constraints } = parsePackageSpec(specStr);
  if (constraints.length === 0) return true;
  return constraints.every((c) => checkSingleConstraint(installedVersion, c.op, c.version));
}

export function evaluateNodeCompliance(
  scan: {
    pythonVersion?: string;
    pythonMinor?: string;
    agentBuildHash?: string;
    runtimeType?: string;
    packages?: Record<string, string>;
    freeDiskGB?: number;
  },
  baseline: {
    packages: string[];
    minFreeDiskGB: number;
    enforcePythonMinor: boolean;
  } | null,
  headMeta: {
    agentBuildHash: string | null;
    pythonMinor: string | null;
  }
) {
  const installed = scan.packages || {};
  const missingPackages: string[] = [];
  const outdatedPackages: Array<{ spec: string; installed: string }> = [];
  const issues: string[] = [];

  const installedNormalized: Record<string, string> = {};
  for (const [k, v] of Object.entries(installed)) {
    installedNormalized[canonicalizePkgName(k)] = v;
  }

  for (const rawSpec of baseline?.packages || []) {
    const parsed = parsePackageSpec(rawSpec);
    const instVer = installedNormalized[parsed.name];
    if (!instVer) {
      missingPackages.push(rawSpec);
    } else if (!packageSatisfiesSpec(instVer, rawSpec)) {
      outdatedPackages.push({ spec: rawSpec, installed: instVer });
    }
  }

  const agentOutdated = Boolean(
    headMeta.agentBuildHash && scan.agentBuildHash && scan.agentBuildHash !== headMeta.agentBuildHash
  );
  if (agentOutdated) {
    issues.push(`Agent build outdated (${scan.agentBuildHash} vs Head ${headMeta.agentBuildHash})`);
  }

  const pythonSkew = Boolean(
    baseline?.enforcePythonMinor &&
      headMeta.pythonMinor &&
      scan.pythonMinor &&
      scan.pythonMinor !== headMeta.pythonMinor
  );
  if (pythonSkew) {
    issues.push(`Python version skew (worker ${scan.pythonVersion} vs Head ${headMeta.pythonMinor})`);
  }

  if (missingPackages.length > 0) {
    issues.push(`Missing packages: ${missingPackages.join(', ')}`);
  }
  if (outdatedPackages.length > 0) {
    issues.push(
      `Outdated packages: ${outdatedPackages.map((o) => `${o.spec} (has ${o.installed})`).join(', ')}`
    );
  }

  const minDisk = baseline?.minFreeDiskGB ?? 1.0;
  const freeDiskGB = typeof scan.freeDiskGB === 'number' ? scan.freeDiskGB : null;
  const lowDisk = freeDiskGB !== null && freeDiskGB < minDisk;
  if (lowDisk) {
    issues.push(`Low free disk: ${freeDiskGB} GB < ${minDisk} GB`);
  }

  let status: 'COMPLIANT' | 'OUTDATED_AGENT' | 'DRIFTED' | 'LOW_DISK' = 'COMPLIANT';
  if (agentOutdated) status = 'OUTDATED_AGENT';
  else if (missingPackages.length > 0 || outdatedPackages.length > 0 || pythonSkew) status = 'DRIFTED';
  else if (lowDisk) status = 'LOW_DISK';

  return {
    status,
    agentOutdated,
    pythonSkew,
    lowDisk,
    missingPackages,
    outdatedPackages,
    issues,
  };
}
