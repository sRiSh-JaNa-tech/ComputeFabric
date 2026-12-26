import { exec, execFile } from 'child_process';
import net from 'net';
import { CloudNodeHooks, CloudNodeRecord } from '../store/sqliteStore';

const AWS_INSTANCE_ID_RE = /^i-[0-9a-f]{8,17}$/i;
const AWS_REGION_RE = /^[a-z]{2}(?:-[a-z]+)+-\d$/i;
const AWS_SG_ID_RE = /^sg-[0-9a-f]{8,17}$/i;

const HOOK_TIMEOUT_MS = Math.max(2000, Number(process.env.CF_HOOK_TIMEOUT_MS || 12000));
const HOOK_COOLDOWN_MS = Math.max(1000, Number(process.env.CF_HOOK_COOLDOWN_MS || 20000));

export type HookEvent = 'startup' | 'reconnect' | 'manual' | 'add';

export interface HookRunResult {
  ran: boolean;
  ok: boolean;
  skipped?: boolean;
  changed: boolean;
  oldUrl: string;
  wsUrl: string;
  message: string;
  preConnectRan?: boolean;
  preConnectMessage?: string;
}

const lastHookRunMap = new Map<string, number>();
const inFlightHooks = new Map<string, Promise<HookRunResult>>();

function isCustomHooksEnabled(): boolean {
  return String(process.env.CF_ENABLE_CUSTOM_HOOKS || 'false').toLowerCase() === 'true';
}

function execFileAsync(
  file: string,
  args: string[],
  timeoutMs = HOOK_TIMEOUT_MS
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const msg = (stderr || err.message || String(err)).trim();
        reject(new Error(msg));
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function execShellAsync(
  command: string,
  env: Record<string, string>,
  timeoutMs = HOOK_TIMEOUT_MS
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    exec(
      command,
      {
        timeout: timeoutMs,
        windowsHide: true,
        env: { ...process.env, ...env },
      },
      (err, stdout, stderr) => {
        if (err) {
          const msg = (stderr || err.message || String(err)).trim();
          reject(new Error(msg));
          return;
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    );
  });
}

export function sanitizeHooksInput(raw: any): CloudNodeHooks {
  if (!raw || typeof raw !== 'object') return {};

  const rawProvider = String(raw.provider || '').trim().toLowerCase();
  let provider: 'none' | 'aws-ec2' | 'custom' = 'none';
  if (rawProvider === 'aws-ec2' || rawProvider === 'aws') {
    provider = 'aws-ec2';
  } else if (rawProvider === 'custom') {
    provider = 'custom';
  } else if (raw.instanceId) {
    provider = 'aws-ec2';
  } else if (raw.resolveCmd || raw.preConnectCmd) {
    provider = 'custom';
  }

  const out: CloudNodeHooks = { provider };

  if (raw.wsPort !== undefined && raw.wsPort !== null && String(raw.wsPort).trim() !== '') {
    const portNum = Number(raw.wsPort);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new Error(`Invalid wsPort: ${raw.wsPort}`);
    }
    out.wsPort = portNum;
  }

  if (provider === 'aws-ec2') {
    const instanceId = String(raw.instanceId || '').trim();
    if (!AWS_INSTANCE_ID_RE.test(instanceId)) {
      throw new Error('AWS EC2 hook requires a valid Instance ID (e.g. i-0123456789abcdef0)');
    }
    out.instanceId = instanceId;

    const region = String(raw.region || '').trim();
    if (region) {
      if (!AWS_REGION_RE.test(region)) {
        throw new Error(`Invalid AWS region: ${region}`);
      }
      out.region = region;
    }

    const sgId = String(raw.securityGroupId || '').trim();
    if (sgId) {
      if (!AWS_SG_ID_RE.test(sgId)) {
        throw new Error('Invalid AWS Security Group ID (expected sg-...)');
      }
      out.securityGroupId = sgId;
    }
  } else if (provider === 'custom') {
    if (!isCustomHooksEnabled()) {
      throw new Error('Custom shell hooks are disabled by default (set CF_ENABLE_CUSTOM_HOOKS=true to enable)');
    }
    const resolveCmd = String(raw.resolveCmd || '').trim();
    const preConnectCmd = String(raw.preConnectCmd || '').trim();
    if (resolveCmd) out.resolveCmd = resolveCmd;
    if (preConnectCmd) out.preConnectCmd = preConnectCmd;
    if (!resolveCmd && !preConnectCmd) {
      out.provider = 'none';
    }
  }

  if (raw.preConnectCmd && provider === 'aws-ec2') {
    if (!isCustomHooksEnabled()) {
      throw new Error('Custom preConnectCmd hooks are disabled by default (set CF_ENABLE_CUSTOM_HOOKS=true to enable)');
    }
    const preConnectCmd = String(raw.preConnectCmd || '').trim();
    if (preConnectCmd) out.preConnectCmd = preConnectCmd;
  }

  return out;
}

export function hasActiveHooks(hooks?: CloudNodeHooks | null): boolean {
  if (!hooks) return false;
  if (hooks.provider === 'none') return false;
  if (hooks.provider === 'aws-ec2' && Boolean(hooks.instanceId)) return true;
  if (hooks.provider === 'custom' && Boolean(hooks.resolveCmd || hooks.preConnectCmd)) return true;
  return Boolean(hooks.resolveCmd || hooks.preConnectCmd);
}

export function summarizeHooksForUi(hooks?: CloudNodeHooks | null) {
  const h = hooks || {};
  return {
    provider: h.provider || 'none',
    instanceId: h.instanceId || '',
    region: h.region || '',
    securityGroupId: h.securityGroupId || '',
    wsPort: h.wsPort || 8765,
    resolveCmd: h.resolveCmd || '',
    preConnectCmd: h.preConnectCmd || '',
    hasResolveHook: Boolean(
      (h.provider === 'aws-ec2' && h.instanceId) || (h.resolveCmd && h.resolveCmd.trim())
    ),
    hasPreConnectHook: Boolean(
      (h.provider === 'aws-ec2' && h.securityGroupId) || (h.preConnectCmd && h.preConnectCmd.trim())
    ),
    lastHookRunAt: h.lastHookRunAt || null,
    lastHookResult: h.lastHookResult || null,
  };
}

function inferProtocolAndPort(existingUrl: string, configuredPort?: number): { proto: string; port: number } {
  let proto = 'ws:';
  let port = configuredPort || 8765;
  if (existingUrl) {
    try {
      const parsed = new URL(existingUrl);
      if (parsed.protocol === 'wss:' || parsed.protocol === 'https:') {
        proto = 'wss:';
      }
      if (!configuredPort && parsed.port) {
        const p = Number(parsed.port);
        if (Number.isInteger(p) && p > 0 && p <= 65535) port = p;
      }
    } catch {
      // use defaults
    }
  }
  return { proto, port };
}

export function parseResolvedEndpoint(rawOutput: string, existingUrl: string, configuredPort?: number): string {
  const lines = String(rawOutput || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) {
    throw new Error('Resolve hook returned empty output');
  }

  const candidate = lines[lines.length - 1]!.replace(/^["']|["']$/g, '').trim();
  if (!candidate || candidate.toLowerCase() === 'none' || candidate.toLowerCase() === 'null') {
    throw new Error(`Resolve hook returned no reachable address (${candidate || 'empty'})`);
  }

  const { proto, port } = inferProtocolAndPort(existingUrl, configuredPort);

  if (candidate.startsWith('ws://') || candidate.startsWith('wss://')) {
    const u = new URL(candidate);
    return u.toString().replace(/\/$/, '');
  }
  if (candidate.startsWith('http://')) {
    const u = new URL(candidate.replace(/^http:\/\//, 'ws://'));
    return u.toString().replace(/\/$/, '');
  }
  if (candidate.startsWith('https://')) {
    const u = new URL(candidate.replace(/^https:\/\//, 'wss://'));
    return u.toString().replace(/\/$/, '');
  }

  // Bare IPv6 address (e.g. 2600:1f18:...)
  if (net.isIPv6(candidate)) {
    return `${proto}//[${candidate}]:${port}`;
  }
  // Bracketed IPv6 with or without port
  if (candidate.startsWith('[')) {
    const withProto = `${proto}//${candidate}`;
    const u = new URL(withProto);
    if (!u.port) u.port = String(port);
    return u.toString().replace(/\/$/, '');
  }

  // Bare IPv4, host, or host:port
  const hasPort = /:\d{1,5}$/.test(candidate);
  const full = `${proto}//${candidate}${hasPort ? '' : `:${port}`}`;
  const u = new URL(full);
  if (!u.hostname) {
    throw new Error(`Invalid endpoint returned by hook: ${candidate}`);
  }
  return u.toString().replace(/\/$/, '');
}

async function fetchPublicIpv4(): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const resp = await fetch('https://checkip.amazonaws.com', { signal: controller.signal });
    if (!resp.ok) return null;
    const ip = (await resp.text()).trim();
    return net.isIPv4(ip) ? ip : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function syncAwsSecurityGroup(sgId: string, port: number, region?: string): Promise<string> {
  const myIp = await fetchPublicIpv4();
  if (!myIp) {
    throw new Error('Could not determine Head public IPv4 for Security Group sync');
  }
  const args = [
    'ec2',
    'authorize-security-group-ingress',
    '--group-id',
    sgId,
    '--protocol',
    'tcp',
    '--port',
    String(port),
    '--cidr',
    `${myIp}/32`,
  ];
  if (region) {
    args.push('--region', region);
  }
  try {
    await execFileAsync('aws', args, HOOK_TIMEOUT_MS);
    return `Authorized ${myIp}/32 on ${sgId}:${port}`;
  } catch (err: any) {
    const msg = String(err?.message || err);
    if (msg.includes('InvalidPermission.Duplicate')) {
      return `${myIp}/32 already authorized on ${sgId}:${port}`;
    }
    throw err;
  }
}

async function resolveAwsEc2Node(
  record: CloudNodeRecord,
  hooks: CloudNodeHooks
): Promise<{ wsUrl: string; message: string }> {
  const instanceId = String(hooks.instanceId || '').trim();
  if (!AWS_INSTANCE_ID_RE.test(instanceId)) {
    throw new Error(`Invalid AWS Instance ID: ${instanceId}`);
  }

  const args = [
    'ec2',
    'describe-instances',
    '--instance-ids',
    instanceId,
    '--query',
    'Reservations[0].Instances[0].{State:State.Name,PublicIp:PublicIpAddress,Ipv6:NetworkInterfaces[0].Ipv6Addresses[0].Ipv6Address}',
    '--output',
    'json',
  ];
  if (hooks.region) {
    args.push('--region', hooks.region);
  }

  const { stdout } = await execFileAsync('aws', args, HOOK_TIMEOUT_MS);
  let info: { State?: string; PublicIp?: string | null; Ipv6?: string | null } = {};
  try {
    info = JSON.parse(stdout.trim() || '{}') || {};
  } catch {
    throw new Error(`Unexpected AWS CLI output: ${stdout.slice(0, 120)}`);
  }

  const state = String(info.State || 'unknown');
  if (state !== 'running') {
    throw new Error(`EC2 instance ${instanceId} is currently ${state}`);
  }

  const rawIp = info.PublicIp || info.Ipv6 || '';
  if (!rawIp) {
    throw new Error(`EC2 instance ${instanceId} is running but has no public IPv4 or IPv6 address`);
  }

  const wsUrl = parseResolvedEndpoint(rawIp, record.wsUrl, hooks.wsPort);
  return {
    wsUrl,
    message: `AWS EC2 ${instanceId} (${state}) -> ${wsUrl}`,
  };
}

async function executeHooksInternal(
  record: CloudNodeRecord,
  event: HookEvent
): Promise<HookRunResult> {
  const hooks = record.hooks || {};
  const oldUrl = record.wsUrl;
  let nextUrl = oldUrl;
  const messages: string[] = [];
  let preConnectRan = false;
  let preConnectMessage = '';

  const { port } = inferProtocolAndPort(oldUrl, hooks.wsPort);
  const hookEnv: Record<string, string> = {
    CF_CLOUD_ID: record.id,
    CF_CLOUD_LABEL: record.label,
    CF_CLOUD_WS_URL: oldUrl,
    CF_CLOUD_PORT: String(port),
    CF_NODE_ID: record.nodeId || '',
    CF_HOOK_EVENT: event,
  };

  try {
    // 1. Resolve endpoint (AWS EC2 preset or custom resolveCmd)
    if (hooks.provider === 'aws-ec2' && hooks.instanceId) {
      const resolved = await resolveAwsEc2Node(record, hooks);
      nextUrl = resolved.wsUrl;
      messages.push(resolved.message);
    } else if (hooks.resolveCmd && hooks.resolveCmd.trim()) {
      if (!isCustomHooksEnabled()) {
        throw new Error('Custom hooks disabled by CF_ENABLE_CUSTOM_HOOKS=false');
      }
      const { stdout } = await execShellAsync(hooks.resolveCmd, hookEnv, HOOK_TIMEOUT_MS);
      nextUrl = parseResolvedEndpoint(stdout, oldUrl, hooks.wsPort);
      messages.push(`resolveCmd -> ${nextUrl}`);
    }

    // 2. Optional pre-connect hook (AWS SG sync and/or custom preConnectCmd)
    if (hooks.provider === 'aws-ec2' && hooks.securityGroupId) {
      preConnectRan = true;
      const sgMsg = await syncAwsSecurityGroup(hooks.securityGroupId, port, hooks.region);
      preConnectMessage = sgMsg;
      messages.push(sgMsg);
    }

    if (hooks.preConnectCmd && hooks.preConnectCmd.trim()) {
      if (!isCustomHooksEnabled()) {
        throw new Error('Custom preConnectCmd disabled by CF_ENABLE_CUSTOM_HOOKS=false');
      }
      preConnectRan = true;
      const { stdout } = await execShellAsync(
        hooks.preConnectCmd,
        { ...hookEnv, CF_CLOUD_WS_URL: nextUrl },
        HOOK_TIMEOUT_MS
      );
      const trimmed = stdout.trim().split(/\r?\n/).pop() || 'preConnectCmd ok';
      preConnectMessage = preConnectMessage ? `${preConnectMessage}; ${trimmed}` : trimmed;
      messages.push(trimmed);
    }

    const changed = Boolean(nextUrl && nextUrl !== oldUrl);
    return {
      ran: true,
      ok: true,
      changed,
      oldUrl,
      wsUrl: nextUrl,
      message: messages.join(' | ') || 'Hook completed',
      preConnectRan,
      preConnectMessage: preConnectMessage || undefined,
    };
  } catch (err: any) {
    const errMsg = String(err?.message || err);
    return {
      ran: true,
      ok: false,
      changed: false,
      oldUrl,
      wsUrl: oldUrl,
      message: errMsg,
      preConnectRan,
      preConnectMessage: preConnectMessage || undefined,
    };
  }
}

export async function runCloudNodeHooks(
  record: CloudNodeRecord,
  options: { force?: boolean; event: HookEvent }
): Promise<HookRunResult> {
  if (!hasActiveHooks(record.hooks)) {
    return {
      ran: false,
      ok: true,
      skipped: true,
      changed: false,
      oldUrl: record.wsUrl,
      wsUrl: record.wsUrl,
      message: 'No hooks configured',
    };
  }

  const existingPromise = inFlightHooks.get(record.id);
  if (existingPromise) {
    return existingPromise;
  }

  const now = Date.now();
  const lastRun = lastHookRunMap.get(record.id) || 0;
  if (!options.force && now - lastRun < HOOK_COOLDOWN_MS) {
    return {
      ran: false,
      ok: true,
      skipped: true,
      changed: false,
      oldUrl: record.wsUrl,
      wsUrl: record.wsUrl,
      message: 'Hook cooldown active',
    };
  }

  lastHookRunMap.set(record.id, now);
  const promise = executeHooksInternal(record, options.event).finally(() => {
    inFlightHooks.delete(record.id);
  });
  inFlightHooks.set(record.id, promise);
  return promise;
}

export function resetHookCooldown(cloudId: string): void {
  lastHookRunMap.delete(cloudId);
}
