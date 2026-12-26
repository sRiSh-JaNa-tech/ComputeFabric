import express, { NextFunction, Request, Response } from 'express';
import crypto from 'crypto';
import http from 'http';
import dgram from 'dgram';
import path from 'path';
import WebSocket from 'ws';
import dotenv from 'dotenv';

import ITask from './schema/Task';
import { CloudNodeHooks, CloudNodeRecord, SqliteStateStore } from './store/sqliteStore';
import { buildAgentBundleTarGz, evaluateNodeCompliance, isValidPackageSpec } from './opsUtils';
import {
  hasActiveHooks,
  HookEvent,
  HookRunResult,
  resetHookCooldown,
  runCloudNodeHooks,
  sanitizeHooksInput,
  summarizeHooksForUi,
} from './hooks/cloudHooks';

dotenv.config();

const PORT = Number(process.env.PORT || 5380);
const COMM_HOST = (process.env.CF_COMM_HOST || '127.0.0.1').trim() || '127.0.0.1';
const PUBLIC_PORT = process.env.PUBLIC_PORT ? Number(process.env.PUBLIC_PORT) : 0;
const ALLOW_LAN_BIND =
  String(process.env.CF_ALLOW_LAN || 'false').toLowerCase() === 'true' ||
  process.env.CF_PUBLIC_HOST === '0.0.0.0';
const PUBLIC_HOST = (process.env.CF_PUBLIC_HOST || (ALLOW_LAN_BIND ? '0.0.0.0' : '127.0.0.1')).trim();
const NOTEBOOK_UPSTREAM_URL = (process.env.NOTEBOOK_UPSTREAM_URL || '').trim();
const DISCOVERY_PORT = Number(process.env.CF_DISCOVERY_PORT || 5381);
const SQLITE_DB_PATH = process.env.SQLITE_DB_PATH || path.join(process.cwd(), 'data', 'computefabric.db');
const CLUSTER_TOKEN = (process.env.CF_CLUSTER_TOKEN || '').trim();
const CLUSTER_NAME = process.env.CF_CLUSTER_NAME || 'ComputeFabric-LAN';

const INSECURE_DEFAULT_TOKENS = new Set(['', 'computefabric-lan-secret']);
if (
  INSECURE_DEFAULT_TOKENS.has(CLUSTER_TOKEN) &&
  String(process.env.CF_ALLOW_INSECURE_DEV || 'false').toLowerCase() !== 'true'
) {
  console.error(
    '[Security] Refusing to start CommServer without a strong non-default CF_CLUSTER_TOKEN. ' +
      'Set CF_CLUSTER_TOKEN (e.g., `openssl rand -hex 32`) or run via `python -m computefabric_app start`.'
  );
  process.exit(1);
}

function safeTokenEquals(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

const store = new SqliteStateStore(SQLITE_DB_PATH);
const HEAD_ID = store.getOrCreateHeadId();

// Short-lived single-use tickets so the browser UI never receives the cluster token
const browserTickets = new Map<string, number>();
function issueBrowserTicket(): string {
  const now = Date.now();
  for (const [k, exp] of browserTickets.entries()) {
    if (exp <= now) browserTickets.delete(k);
  }
  const ticket = crypto.randomBytes(24).toString('hex');
  browserTickets.set(ticket, now + 60_000);
  return ticket;
}
function consumeBrowserTicket(ticket?: string): boolean {
  if (!ticket) return false;
  const now = Date.now();
  const exp = browserTickets.get(ticket);
  browserTickets.delete(ticket);
  return Boolean(exp && exp > now);
}

// Discovery per-IP sliding rate limiter (prevents rapid offline proof harvesting)
const discoverRateMap = new Map<string, number[]>();
function allowDiscoverRequest(ip: string): boolean {
  const key = ip || 'unknown';
  const now = Date.now();
  const windowMs = 10_000;
  const recent = (discoverRateMap.get(key) || []).filter((ts) => now - ts < windowMs);
  if (recent.length >= 25) {
    discoverRateMap.set(key, recent);
    return false;
  }
  recent.push(now);
  discoverRateMap.set(key, recent);
  if (discoverRateMap.size > 512) {
    for (const [k, arr] of discoverRateMap.entries()) {
      if (arr.every((ts) => now - ts >= windowMs)) discoverRateMap.delete(k);
    }
  }
  return true;
}

const app = express();
const largeJson = express.json({ limit: '16mb' });
app.use(['/execute', '/distribute/batch', '/vars/batch', '/patch/apply'], largeJson);
app.use(express.json({ limit: '2mb' }));
const server = http.createServer(app);
const wss = new WebSocket.Server({ noServer: true, maxPayload: 32 * 1024 * 1024 });

function isAllowedWsOrigin(originHeader: string | undefined, hostHeader: string | undefined): boolean {
  if (!originHeader) return true; // Non-browser clients (Python workers) omit Origin
  if (originHeader.toLowerCase() === 'null') return false;
  try {
    const parsed = new URL(originHeader);
    return parsed.host.toLowerCase() === String(hostHeader || '').toLowerCase();
  } catch {
    return false;
  }
}

function attachWsUpgrade(httpServer: http.Server) {
  httpServer.on('upgrade', (req, socket, head) => {
    const origin = req.headers.origin;
    if (!isAllowedWsOrigin(origin, req.headers.host)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });
}

attachWsUpgrade(server);

interface WorkerNode {
  ws: WebSocket;
  nodeId: string;
  nodeName: string;
  role: 'worker' | 'notebook';
  origin: 'lan' | 'cloud';
  cloudId?: string;
  ip: string;
  lastSeen: number;
  specs: any;
  activeTasks: Set<string>;
  maxConcurrent: number;
  expectedSpecTask?: string | null;
  liveSpecsResult?: any;
  lastSpecRequestTime?: number;
}

interface PendingTask {
  taskId: string;
  batchId?: string;
  nodeId: string;
  resolve: (result: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface OfflineWorkerNode {
  nodeId: string;
  nodeName: string;
  origin: 'lan' | 'cloud';
  cloudId?: string;
  ip: string;
  maxConcurrent: number;
  specs: any;
  lastSeen: number;
  disconnectedAt: number;
  status: 'reconnecting' | 'offline';
  retryAttempt: number;
  lastError?: string | null;
  wsUrl?: string | null;
  hooks?: ReturnType<typeof summarizeHooksForUi> | null;
}

const nodes: Record<string, WorkerNode> = {};
const offlineNodes: Record<string, OfflineWorkerNode> = {};
const browsers = new Set<WebSocket>();
const globalImports = new Set<string>(store.getImports());
const pendingTasks = new Map<string, PendingTask>();
const cloudReconnectTimers = new Map<string, NodeJS.Timeout>();
const cloudRetryCounts = new Map<string, number>();
const activeCloudSockets = new Map<string, WebSocket>();
const drainingNodes = new Set<string>();

interface PendingOp {
  requestId: string;
  nodeId: string;
  resolve: (result: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}
const pendingOps = new Map<string, PendingOp>();

function authMiddleware(req: Request, res: Response, next: NextFunction) {
  if (!CLUSTER_TOKEN) {
    res.status(401).json({ status: 'error', error: 'Unauthorized: cluster token not configured' });
    return;
  }
  const headerToken = req.headers['x-cf-token'] as string | undefined;
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
  if (safeTokenEquals(headerToken, CLUSTER_TOKEN) || safeTokenEquals(bearerToken, CLUSTER_TOKEN)) {
    next();
    return;
  }
  res.status(401).json({ status: 'error', error: 'Unauthorized: invalid cluster token' });
}

app.post('/auth/browser-ticket', authMiddleware, (_req: Request, res: Response) => {
  res.json({ status: 'success', ticket: issueBrowserTicket(), expiresInSec: 60 });
});

const WORKER_STALE_MS = Math.max(15000, Number(process.env.CF_WORKER_STALE_MS || 45000));
const MAX_OFFLINE_NODES = 100;
const SAFE_IMPORT_LINE_RE =
  /^(?:import\s+[A-Za-z_][A-Za-z0-9_.]*(?:\s+as\s+[A-Za-z_][A-Za-z0-9_]*)?(?:\s*,\s*[A-Za-z_][A-Za-z0-9_.]*(?:\s+as\s+[A-Za-z_][A-Za-z0-9_]*)?)*|from\s+[A-Za-z_.][A-Za-z0-9_.]*\s+import\s+(?:\*|[A-Za-z_][A-Za-z0-9_]*(?:\s+as\s+[A-Za-z_][A-Za-z0-9_]*)?(?:\s*,\s*[A-Za-z_][A-Za-z0-9_]*(?:\s+as\s+[A-Za-z_][A-Za-z0-9_]*)?)*))$/;

function sendToNode(nodeId: string, message: ITask): boolean {
  const node = nodes[nodeId];
  if (!node) {
    console.log('Node not found:', nodeId);
    return false;
  }
  if (node.ws.readyState === WebSocket.OPEN) {
    try {
      node.ws.send(JSON.stringify(message));
      return true;
    } catch (err) {
      console.warn(`Failed to send WS message to ${nodeId}:`, err);
      return false;
    }
  }
  console.log('Connection not open for:', nodeId);
  return false;
}

function broadcastToBrowsers(payload: unknown) {
  const raw = JSON.stringify(payload);
  for (const browser of browsers) {
    if (browser.readyState === WebSocket.OPEN) {
      try {
        browser.send(raw);
      } catch {
        browsers.delete(browser);
      }
    }
  }
}

function getNodeGpus(node: WorkerNode): Array<{ name?: string; memoryTotalMB?: number; memoryFreeMB?: number }> {
  const gpus = node.liveSpecsResult?.GPU || node.specs?.GPU;
  return Array.isArray(gpus) ? gpus : [];
}

function getWorkerNodes(
  excludeIds = new Set<string>(),
  requireGpu = false,
  includeDraining = false
): WorkerNode[] {
  const now = Date.now();
  return Object.values(nodes).filter(
    (n) =>
      n.role === 'worker' &&
      n.ws.readyState === WebSocket.OPEN &&
      now - n.lastSeen <= WORKER_STALE_MS &&
      !excludeIds.has(n.nodeId) &&
      (includeDraining || !drainingNodes.has(n.nodeId)) &&
      (!requireGpu || getNodeGpus(n).length > 0)
  );
}

// Periodic WS ping/pong & stale-worker eviction sweep
setInterval(() => {
  const now = Date.now();
  for (const node of Object.values(nodes)) {
    if (node.ws.readyState !== WebSocket.OPEN) continue;
    if (node.role === 'worker' && now - node.lastSeen > WORKER_STALE_MS) {
      console.warn(`Worker [${node.nodeId}] missed heartbeats for >${WORKER_STALE_MS}ms; terminating stale socket.`);
      try {
        node.ws.terminate();
      } catch {
        // ignore
      }
      continue;
    }
    try {
      node.ws.ping();
    } catch {
      // ignore
    }
  }
  // Prune old offline LAN entries to prevent unbounded memory growth
  const offlineEntries = Object.entries(offlineNodes);
  if (offlineEntries.length > MAX_OFFLINE_NODES) {
    offlineEntries
      .filter(([, v]) => !v.cloudId)
      .sort((a, b) => a[1].disconnectedAt - b[1].disconnectedAt)
      .slice(0, offlineEntries.length - MAX_OFFLINE_NODES)
      .forEach(([k]) => delete offlineNodes[k]);
  }
}, 15000).unref();

function dispatchOpsToNode(
  nodeId: string,
  opType: 'patch_scan' | 'patch_apply' | 'ssm_run' | 'ssm_action',
  payload: any = {},
  timeoutMs = 120000
): Promise<any> {
  const node = nodes[nodeId];
  if (!node || node.ws.readyState !== WebSocket.OPEN) {
    return Promise.reject(new Error(`NODE_UNAVAILABLE:${nodeId}`));
  }
  const requestId = `ops-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingOps.delete(requestId);
      reject(new Error(`OPS_TIMEOUT:${opType}:${nodeId}`));
    }, timeoutMs);

    pendingOps.set(requestId, { requestId, nodeId, resolve, reject, timer });
    try {
      node.ws.send(JSON.stringify({ type: opType, requestId, payload }));
    } catch (err: any) {
      clearTimeout(timer);
      pendingOps.delete(requestId);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function rejectPendingOpsForNode(nodeId: string, errorCode: string) {
  for (const [reqId, op] of pendingOps.entries()) {
    if (op.nodeId === nodeId) {
      clearTimeout(op.timer);
      pendingOps.delete(reqId);
      op.reject(new Error(`${errorCode}:${nodeId}`));
    }
  }
}

function resolveTargetWorkers(target?: string, explicitNodeIds?: string[]): WorkerNode[] {
  const allWorkers = getWorkerNodes(new Set(), false, true);
  if (Array.isArray(explicitNodeIds) && explicitNodeIds.length > 0) {
    const idSet = new Set(explicitNodeIds.map((x) => String(x).trim()).filter(Boolean));
    return allWorkers.filter((w) => idSet.has(w.nodeId) || idSet.has(w.nodeName));
  }
  const selector = String(target || '@all').trim();
  if (!selector || selector === '@all' || selector === 'all') {
    return allWorkers;
  }
  if (selector === '@origin:lan') {
    return allWorkers.filter((w) => (w.origin || 'lan') === 'lan');
  }
  if (selector === '@origin:cloud') {
    return allWorkers.filter((w) => w.origin === 'cloud');
  }
  if (selector === '@gpu') {
    return allWorkers.filter((w) => getNodeGpus(w).length > 0);
  }
  if (selector.startsWith('@tag:')) {
    const tag = selector.slice(5).trim().toLowerCase();
    if (!tag) return [];
    const allTags = store.getAllNodeTags();
    return allWorkers.filter((w) =>
      (allTags[w.nodeId] || []).some((t) => t.toLowerCase() === tag)
    );
  }
  return allWorkers.filter((w) => w.nodeId === selector || w.nodeName === selector);
}

async function waitForNodeDrain(nodeId: string, maxWaitMs = 15000): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const node = nodes[nodeId];
    if (!node || node.activeTasks.size === 0) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  const node = nodes[nodeId];
  return !node || node.activeTasks.size === 0;
}

async function waitForNodeReconnect(
  nodeId: string,
  nodeName: string,
  prevWs: WebSocket,
  maxWaitMs = 12000
): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const byId = nodes[nodeId];
    if (byId && byId.ws !== prevWs && byId.ws.readyState === WebSocket.OPEN) {
      return true;
    }
    const byName = Object.values(nodes).find(
      (n) => n.role === 'worker' && n.nodeName === nodeName && n.ws !== prevWs && n.ws.readyState === WebSocket.OPEN
    );
    if (byName) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

function scoreWorker(node: WorkerNode, requireGpu = false): number {
  const active = node.activeTasks.size;
  const maxConc = Math.max(1, node.maxConcurrent);
  const loadRatio = active / maxConc;
  const capacityPenalty = active >= maxConc ? 10000 + active * 200 : loadRatio * 500;
  const effectiveSpecs = node.liveSpecsResult || node.specs || {};
  const ramFreeGb = Math.min(256, (effectiveSpecs?.RAM?.free || 0) / (1024 ** 3));
  const cpuLoad = typeof effectiveSpecs?.CPU?.loadPercent === 'number' ? effectiveSpecs.CPU.loadPercent : 25;
  const cores = Math.min(128, effectiveSpecs?.CPU?.physicalCores || effectiveSpecs?.CPU?.cores || 1);
  const gpus = getNodeGpus(node);

  if (requireGpu) {
    if (gpus.length === 0) return -1e9;
    const freeVramGb = Math.min(256, gpus.reduce((sum, g) => sum + ((g.memoryFreeMB || 0) / 1024), 0));
    return gpus.length * 40 + freeVramGb * 4 + ramFreeGb * 0.5 - cpuLoad * 0.1 - capacityPenalty;
  }

  // Higher score = better candidate (normalized load ratio dominates so idle nodes are always preferred)
  return ramFreeGb * 2 + cores * 2 + gpus.length * 2 - cpuLoad * 0.2 - capacityPenalty;
}

function selectBestWorker(excludeIds = new Set<string>(), requireGpu = false): WorkerNode | null {
  const candidates = getWorkerNodes(excludeIds, requireGpu);
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => scoreWorker(b, requireGpu) - scoreWorker(a, requireGpu));
  return candidates[0] || null;
}

function dispatchTaskToNode(
  nodeId: string,
  message: ITask,
  timeoutMs = 300000,
  batchId?: string
): Promise<any> {
  const node = nodes[nodeId];
  if (!node || node.ws.readyState !== WebSocket.OPEN) {
    return Promise.reject(new Error(`NODE_UNAVAILABLE:${nodeId}`));
  }
  if (pendingTasks.has(message.taskId)) {
    return Promise.reject(new Error(`DUPLICATE_TASK_ID:${message.taskId}`));
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingTasks.delete(message.taskId);
      node.activeTasks.delete(message.taskId);
      // Best-effort interrupt so timed-out tasks do not stay orphaned burning CPU/GPU on the worker
      sendToNode(nodeId, { type: 'interrupt', taskId: message.taskId, payload: null });
      reject(new Error(`TASK_TIMEOUT:${message.taskId}`));
    }, timeoutMs);

    pendingTasks.set(message.taskId, {
      taskId: message.taskId,
      batchId,
      nodeId,
      resolve,
      reject,
      timer,
    });
    node.activeTasks.add(message.taskId);

    const sent = sendToNode(nodeId, message);
    if (!sent) {
      clearTimeout(timer);
      pendingTasks.delete(message.taskId);
      node.activeTasks.delete(message.taskId);
      reject(new Error(`SEND_FAILED:${nodeId}`));
    }
  });
}

function syncVarsToStoreAndNodes(
  vars: Record<string, any>,
  originNodeId?: string
): number {
  if (!vars || Object.keys(vars).length === 0) return 0;

  const fields: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars)) {
    fields[k] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  store.setVarsBatch(fields);

  const syncMsg = JSON.stringify({
    type: 'var_sync',
    taskId: 'var-sync-' + Date.now(),
    payload: { vars },
  });

  let broadcastCount = 0;
  for (const id in nodes) {
    const node = nodes[id];
    if (node && id !== originNodeId && node.ws.readyState === WebSocket.OPEN) {
      try {
        node.ws.send(syncMsg);
        broadcastCount++;
      } catch (err) {
        console.warn(`Failed to broadcast var_sync to ${id}:`, err);
      }
    }
  }
  return broadcastCount;
}

// ── Public Health ────────────────────────────────────────────────────────────
app.get('/', (_req, res) => {
  res.send('ComputeFabric CommServer Running');
});

app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    workers: getWorkerNodes(new Set(), false, true).length,
    schedulableWorkers: getWorkerNodes().length,
    drainingWorkers: drainingNodes.size,
    pendingTasks: pendingTasks.size,
  });
});

// ── Cluster Discovery & Specs ────────────────────────────────────────────────
app.get('/available', authMiddleware, async (_req: Request, res: Response) => {
  try {
    const workers = getWorkerNodes(new Set(), false, true);
    if (workers.length === 0) {
      res.json({ status: 'success', agents: [], disconnected: buildOfflineWorkersSnapshot() });
      return;
    }

    const fetchId = 'live-' + Date.now() + '-' + Math.random().toString(36).substring(7);
    const currentTime = Date.now();

    workers.forEach((node) => {
      if (!node.lastSpecRequestTime || currentTime - node.lastSpecRequestTime > 15000) {
        node.expectedSpecTask = fetchId;
        node.liveSpecsResult = null;
        node.lastSpecRequestTime = currentTime;
        sendToNode(node.nodeId, {
          type: 'specs',
          taskId: fetchId,
          payload: null,
        });
      }
    });

    const timeout = 2500;
    const interval = 50;
    let elapsed = 0;

    await new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        elapsed += interval;
        const allDone = workers.every(
          (w) => w.expectedSpecTask !== fetchId || Boolean(w.liveSpecsResult)
        );
        if (allDone || elapsed >= timeout) {
          clearInterval(timer);
          resolve();
        }
      }, interval);
    });

    const allTags = store.getAllNodeTags();
    const cloudMap = new Map(store.getCloudNodes().map((c) => [c.id, c]));
    const availableNodes = workers.map((node) => {
      const specs = node.liveSpecsResult || node.specs || null;
      const draining = drainingNodes.has(node.nodeId);
      const cloudCfg = node.cloudId ? cloudMap.get(node.cloudId) : undefined;
      return {
        nodeId: node.nodeId,
        nodeName: node.nodeName,
        ip: node.ip,
        origin: node.origin || 'lan',
        cloudId: node.cloudId || null,
        wsUrl: cloudCfg?.wsUrl || null,
        hooks: cloudCfg ? summarizeHooksForUi(cloudCfg.hooks) : null,
        lastSeen: node.lastSeen,
        activeTasks: node.activeTasks.size,
        maxConcurrent: node.maxConcurrent,
        draining,
        tags: allTags[node.nodeId] || [],
        runtime: specs?.Runtime || null,
        status: draining ? 'draining' : node.activeTasks.size > 0 ? 'busy' : 'idle',
        specs,
      };
    });

    res.json({
      status: 'success',
      agents: availableNodes,
      disconnected: buildOfflineWorkersSnapshot(),
    });
  } catch (err) {
    console.error('/available error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

function buildOfflineWorkersSnapshot(): OfflineWorkerNode[] {
  const cloudNodesAll = store.getCloudNodes();
  const cloudById = new Map(cloudNodesAll.map((c) => [c.id, c]));
  const list = Object.values(offlineNodes).map((o) => {
    const cloudCfg = o.cloudId ? cloudById.get(o.cloudId) : undefined;
    return {
      ...o,
      wsUrl: cloudCfg?.wsUrl || o.wsUrl || null,
      hooks: cloudCfg ? summarizeHooksForUi(cloudCfg.hooks) : o.hooks || null,
      lastError: o.lastError || cloudCfg?.lastError || null,
    };
  });
  const coveredCloudIds = new Set(
    [...Object.values(nodes).map((n) => n.cloudId), ...list.map((o) => o.cloudId)].filter(Boolean)
  );
  for (const c of cloudNodesAll) {
    if (coveredCloudIds.has(c.id)) continue;
    let host = c.wsUrl;
    try {
      host = new URL(c.wsUrl).hostname;
    } catch {
      // keep raw
    }
    list.push({
      nodeId: c.nodeId || c.id,
      nodeName: c.label,
      origin: 'cloud',
      cloudId: c.id,
      ip: host,
      wsUrl: c.wsUrl,
      hooks: summarizeHooksForUi(c.hooks),
      maxConcurrent: 1,
      specs: null,
      lastSeen: c.createdAt,
      disconnectedAt: c.createdAt,
      status: c.status === 'error' ? 'offline' : 'reconnecting',
      retryAttempt: cloudRetryCounts.get(c.id) || 0,
      lastError: c.lastError,
    });
  }
  return list;
}

function buildAvailableWorkersSnapshot() {
  const allTags = store.getAllNodeTags();
  return getWorkerNodes(new Set(), false, true).map((node) => {
    const specs = node.liveSpecsResult || node.specs || null;
    const draining = drainingNodes.has(node.nodeId);
    return {
      nodeId: node.nodeId,
      nodeName: node.nodeName,
      ip: node.ip,
      origin: node.origin || 'lan',
      cloudId: node.cloudId || null,
      lastSeen: node.lastSeen,
      activeTasks: node.activeTasks.size,
      maxConcurrent: node.maxConcurrent,
      draining,
      tags: allTags[node.nodeId] || [],
      runtime: specs?.Runtime || null,
      status: draining ? 'draining' : node.activeTasks.size > 0 ? 'busy' : 'idle',
      specs,
    };
  });
}

async function executeSingleRequest(params: {
  type?: string;
  nodeId?: string;
  taskId?: string;
  payload: any;
  timeoutMs?: number;
  requireGpu?: boolean;
}) {
  const { type = 'execute', nodeId = 'auto', taskId, payload, timeoutMs, requireGpu = false } = params;
  const effectiveTaskId =
    taskId || 'task-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  const effectiveTimeout = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 300000;
  const needsGpu = Boolean(requireGpu) || nodeId === 'auto-gpu';

  if (nodeId === 'auto' || nodeId === 'auto-gpu') {
    const tried = new Set<string>();
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < 2; attempt++) {
      const candidate = selectBestWorker(tried, needsGpu);
      if (!candidate) break;
      tried.add(candidate.nodeId);
      const wireTaskId = attempt === 0 ? effectiveTaskId : `${effectiveTaskId}-r${attempt}`;

      try {
        const result = await dispatchTaskToNode(
          candidate.nodeId,
          { type, taskId: wireTaskId, payload },
          effectiveTimeout
        );
        return {
          statusCode: 200,
          body: {
            ...result,
            executedOn: candidate.nodeId,
            nodeName: candidate.nodeName,
          },
        };
      } catch (err: any) {
        lastError = err;
        const msg = String(err?.message || '');
        if (!msg.startsWith('NODE_') && !msg.startsWith('SEND_FAILED')) {
          break;
        }
      }
    }

    if (tried.size === 0) {
      return {
        statusCode: 503,
        body: {
          error: needsGpu
            ? 'No GPU worker nodes connected to cluster'
            : 'No worker agents connected to cluster',
        },
      };
    }
    return {
      statusCode: 500,
      body: { error: lastError?.message || 'Execution failed on auto-scheduled node' },
    };
  }

  const explicitNode = nodes[nodeId];
  if (!explicitNode || explicitNode.role !== 'worker') {
    return { statusCode: 404, body: { error: 'Worker node not found' } };
  }

  const result = await dispatchTaskToNode(
    nodeId,
    { type, taskId: effectiveTaskId, payload },
    effectiveTimeout
  );
  return {
    statusCode: 200,
    body: {
      ...result,
      executedOn: nodeId,
      nodeName: nodes[nodeId]?.nodeName || nodeId,
    },
  };
}

async function executeBatchRequest(params: {
  batchId?: string;
  tasks: Array<{ taskId?: string; type?: string; payload: any; targetNodeId?: string; requireGpu?: boolean }>;
  sharedPayload?: Record<string, any>;
  maxRetries?: number;
  timeoutMs?: number;
  requireGpu?: boolean;
}) {
  const { batchId, tasks, sharedPayload, maxRetries = 2, timeoutMs = 300000, requireGpu = false } = params;

  if (!Array.isArray(tasks) || tasks.length === 0) {
    return { statusCode: 400, body: { error: 'tasks array is required and must not be empty' } };
  }

  const anyNeedsGpu = Boolean(requireGpu) || tasks.some((t) => Boolean(t.requireGpu) || t.targetNodeId === 'auto-gpu');
  const allNeedGpu = Boolean(requireGpu) || tasks.every((t) => Boolean(t.requireGpu) || t.targetNodeId === 'auto-gpu');
  const gpuWorkersSnapshot = anyNeedsGpu ? getWorkerNodes(new Set(), true) : [];
  const workersSnapshot = getWorkerNodes(new Set(), allNeedGpu);
  if (workersSnapshot.length === 0 || (anyNeedsGpu && gpuWorkersSnapshot.length === 0)) {
    return {
      statusCode: 503,
      body: {
        error: anyNeedsGpu
          ? 'No GPU worker nodes connected to distribute work'
          : 'No worker containers connected to distribute work',
      },
    };
  }

  const slotSource = allNeedGpu ? gpuWorkersSnapshot : workersSnapshot;
  const totalSlots = Math.max(
    1,
    slotSource.reduce((acc, w) => acc + Math.max(1, w.maxConcurrent), 0)
  );

  const results: any[] = new Array(tasks.length);
  let nextIdx = 0;
  let completedCount = 0;

  const runOne = async (idx: number) => {
    const spec = tasks[idx]!;
    const taskId =
      spec.taskId || `dist-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`;
    const failedNodes = new Set<string>();
    const taskNeedsGpu = Boolean(spec.requireGpu || requireGpu || spec.targetNodeId === 'auto-gpu');
    const isPinnedTarget = Boolean(spec.targetNodeId && spec.targetNodeId !== 'auto' && spec.targetNodeId !== 'auto-gpu');
    const mergedPayload =
      sharedPayload && spec.payload && typeof spec.payload === 'object'
        ? { ...sharedPayload, ...spec.payload }
        : spec.payload;
    let lastErr = 'Unknown error';

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let target: WorkerNode | null = null;
      if (isPinnedTarget) {
        const pinned = nodes[spec.targetNodeId!];
        target = pinned && pinned.role === 'worker' && pinned.ws.readyState === WebSocket.OPEN ? pinned : null;
        if (!target) {
          lastErr = `Pinned worker unavailable: ${spec.targetNodeId}`;
          break;
        }
      } else {
        target = selectBestWorker(failedNodes, taskNeedsGpu);
        if (!target) {
          target = selectBestWorker(new Set(), taskNeedsGpu);
        }
      }

      if (!target) {
        lastErr = taskNeedsGpu ? 'No available GPU worker agents' : 'No available worker agents';
        break;
      }

      const wireTaskId = attempt === 0 ? taskId : `${taskId}-r${attempt}`;
      broadcastToBrowsers({
        type: 'task_progress',
        batchId,
        taskId,
        index: idx,
        completed: completedCount,
        total: tasks.length,
        workerCount: workersSnapshot.length,
        nodeId: target.nodeId,
        nodeName: target.nodeName,
        status: 'running',
      });

      try {
        const startedAt = Date.now();
        const resData = await dispatchTaskToNode(
          target.nodeId,
          {
            type: spec.type || 'execute',
            taskId: wireTaskId,
            payload: mergedPayload,
          },
          timeoutMs,
          batchId
        );
        const durationMs = Date.now() - startedAt;
        store.recordTask(
          taskId,
          target.nodeId,
          target.nodeName,
          resData.error ? 'error' : 'completed',
          durationMs
        );

        results[idx] = {
          ...resData,
          taskId,
          index: idx,
          executedOn: target.nodeId,
          nodeName: target.nodeName,
          durationMs,
        };

        completedCount++;
        broadcastToBrowsers({
          type: 'task_progress',
          batchId,
          taskId,
          index: idx,
          completed: completedCount,
          total: tasks.length,
          workerCount: workersSnapshot.length,
          nodeId: target.nodeId,
          nodeName: target.nodeName,
          status: resData.error ? 'error' : 'completed',
          durationMs,
        });
        return;
      } catch (err: any) {
        lastErr = String(err?.message || err);
        failedNodes.add(target.nodeId);
        if (isPinnedTarget || (!lastErr.startsWith('NODE_') && !lastErr.startsWith('SEND_FAILED'))) {
          break;
        }
      }
    }

    completedCount++;
    results[idx] = {
      taskId,
      index: idx,
      output: '',
      error: lastErr,
      images: [],
    };
    broadcastToBrowsers({
      type: 'task_progress',
      batchId,
      taskId,
      index: idx,
      completed: completedCount,
      total: tasks.length,
      workerCount: workersSnapshot.length,
      status: 'error',
    });
  };

  const workerCount = Math.min(totalSlots, tasks.length);
  const runners = Array.from({ length: workerCount }, async () => {
    while (true) {
      const current = nextIdx++;
      if (current >= tasks.length) break;
      await runOne(current);
    }
  });

  await Promise.all(runners);

  return {
    statusCode: 200,
    body: {
      status: 'success',
      total: tasks.length,
      workerCount: workersSnapshot.length,
      results,
    },
  };
}

// ── Single-Task Execution (Explicit Node or Auto-Scheduled) ──────────────────
app.post('/execute', authMiddleware, async (req: Request, res: Response) => {
  try {
    const out = await executeSingleRequest(req.body);
    res.status(out.statusCode).json(out.body);
  } catch (err: any) {
    const msg = String(err?.message || 'Internal server error');
    if (msg.startsWith('TASK_TIMEOUT:')) {
      res.status(408).json({ error: 'Execution timed out' });
      return;
    }
    res.status(500).json({ error: msg });
  }
});

// ── Distributed Parallel Batch Execution (cf.map / cf.submit / multi-cell) ──
app.post('/distribute/batch', authMiddleware, async (req: Request, res: Response) => {
  try {
    const out = await executeBatchRequest(req.body);
    res.status(out.statusCode).json(out.body);
  } catch (err) {
    console.error('/distribute/batch error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Interrupt & Kernel Reset ─────────────────────────────────────────────────
app.post('/interrupt', authMiddleware, async (req: Request, res: Response) => {
  try {
    const { nodeId, taskId, batchId } = req.body;

    if (batchId) {
      const cancelled: string[] = [];
      for (const [tid, pending] of pendingTasks.entries()) {
        if (pending.batchId === batchId) {
          sendToNode(pending.nodeId, { type: 'interrupt', taskId: tid, payload: null });
          cancelled.push(tid);
        }
      }
      res.json({ status: 'success', batchId, interruptedTasks: cancelled.length });
      return;
    }

    if (taskId && pendingTasks.has(taskId)) {
      const pending = pendingTasks.get(taskId)!;
      sendToNode(pending.nodeId, {
        type: 'interrupt',
        taskId,
        payload: null,
      });
      res.json({ status: 'success', nodeId: pending.nodeId, taskId });
      return;
    }

    if (nodeId === 'all') {
      getWorkerNodes().forEach((w) => {
        sendToNode(w.nodeId, {
          type: 'interrupt',
          taskId: 'interrupt-' + Date.now(),
          payload: null,
        });
      });
      res.json({ status: 'success', nodeId: 'all' });
      return;
    }

    if (!nodeId || !nodes[nodeId]) {
      res.status(404).json({ error: 'Node not found' });
      return;
    }
    sendToNode(nodeId, {
      type: 'interrupt',
      taskId: taskId || 'interrupt-' + Date.now(),
      payload: null,
    });
    res.json({ status: 'success', nodeId });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/kernel/reset', authMiddleware, (_req: Request, res: Response) => {
  try {
    globalImports.clear();
    store.clearImports();
    store.clearVars();

    let resetCount = 0;
    for (const id in nodes) {
      if (sendToNode(id, { type: 'reset_kernel', taskId: 'reset-' + Date.now(), payload: null })) {
        resetCount++;
      }
    }

    res.json({ status: 'success', resetNodes: resetCount });
  } catch (err) {
    console.error('/kernel/reset error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── Global Variable Cache (SQLite) ───────────────────────────────────────────
app.put('/vars/set', authMiddleware, (req: Request, res: Response) => {
  try {
    const { key, value } = req.body;
    if (!key) {
      res.status(400).json({ status: 'error', message: 'key is required' });
      return;
    }
    const serialized = typeof value === 'string' ? value : JSON.stringify(value);
    store.setVar(key, serialized);
    res.json({ status: 'success', key });
  } catch (err) {
    console.error('vars/set error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

app.put('/vars/batch', authMiddleware, (req: Request, res: Response) => {
  try {
    const { vars, originNodeId } = req.body as {
      vars: Record<string, any>;
      originNodeId?: string;
    };

    if (!vars || typeof vars !== 'object' || Object.keys(vars).length === 0) {
      res.status(400).json({ status: 'error', message: 'vars object is required and must not be empty' });
      return;
    }

    const broadcastCount = syncVarsToStoreAndNodes(vars, originNodeId);
    res.json({ status: 'success', count: Object.keys(vars).length, broadcast: broadcastCount });
  } catch (err) {
    console.error('vars/batch error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

app.get('/vars/get/:key', authMiddleware, (req: Request<{ key: string }>, res: Response) => {
  try {
    const { key } = req.params;
    const raw = store.getVar(key);

    if (raw === null) {
      res.status(404).json({ status: 'not_found', key });
      return;
    }

    let value: any;
    try {
      value = JSON.parse(raw);
    } catch {
      value = raw;
    }
    res.json({ status: 'found', key, value });
  } catch (err) {
    console.error('vars/get error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

app.get('/vars/list', authMiddleware, (_req: Request, res: Response) => {
  try {
    const raw = store.getAllVars();
    const vars: Record<string, any> = {};
    for (const [k, v] of Object.entries(raw)) {
      try {
        vars[k] = JSON.parse(v);
      } catch {
        vars[k] = v;
      }
    }
    res.json({ status: 'success', vars });
  } catch (err) {
    console.error('vars/list error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

app.delete('/vars/delete/:key', authMiddleware, (req: Request<{ key: string }>, res: Response) => {
  try {
    const { key } = req.params;
    const deleted = store.deleteVar(key);
    if (!deleted) {
      res.status(404).json({ status: 'not_found', key });
      return;
    }
    res.json({ status: 'success', key });
  } catch (err) {
    console.error('vars/delete error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

app.delete('/vars/clear', authMiddleware, (_req: Request, res: Response) => {
  try {
    store.clearVars();
    console.log('Global variable cache cleared.');
    res.json({ status: 'success', message: 'All global variables cleared' });
  } catch (err) {
    console.error('vars/clear error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

// ── Cluster Device Removal, Blocking & Cloud Server Management ───────────────
function clearCloudReconnect(cloudId: string) {
  const timer = cloudReconnectTimers.get(cloudId);
  if (timer) {
    clearTimeout(timer);
    cloudReconnectTimers.delete(cloudId);
  }
}

function rejectActiveTasksForNode(nodeId: string, errorCode: string) {
  const node = nodes[nodeId];
  if (!node) return;
  for (const taskId of node.activeTasks) {
    const pending = pendingTasks.get(taskId);
    if (pending) {
      clearTimeout(pending.timer);
      pendingTasks.delete(taskId);
      pending.reject(new Error(`${errorCode}:${nodeId}`));
    }
  }
}

function evictAndRemoveNode(
  nodeId: string,
  options: { block?: boolean; reason?: string; removeCloudConfig?: boolean } = {}
): { found: boolean; nodeName?: string; origin?: string } {
  const node = nodes[nodeId];
  const offline = offlineNodes[nodeId];
  const matchedCloud = store.getCloudNodes().find((c) => c.nodeId === nodeId || c.id === nodeId);
  const reason = options.reason || 'Removed from cluster by Head';

  if (options.block) {
    store.blockNode(nodeId, node?.nodeName || offline?.nodeName || matchedCloud?.label || nodeId, reason);
  }

  if (!node && !offline && !matchedCloud) {
    return { found: false };
  }

  const nodeName = node?.nodeName || offline?.nodeName || matchedCloud?.label || nodeId;
  const origin = node?.origin || offline?.origin || (matchedCloud ? 'cloud' : 'lan');
  const cloudId = node?.cloudId || offline?.cloudId || matchedCloud?.id;

  if (node) {
    rejectActiveTasksForNode(nodeId, 'NODE_REMOVED');
  }
  rejectPendingOpsForNode(nodeId, 'NODE_REMOVED');
  drainingNodes.delete(nodeId);

  if (cloudId) {
    clearCloudReconnect(cloudId);
    cloudRetryCounts.delete(cloudId);
    const sock = activeCloudSockets.get(cloudId);
    activeCloudSockets.delete(cloudId);
    if (sock && sock !== node?.ws) {
      try {
        sock.close(4003, reason);
      } catch {
        sock.terminate();
      }
    }
    if (options.removeCloudConfig !== false) {
      store.deleteCloudNode(cloudId);
    } else {
      store.updateCloudNodeState(cloudId, { status: 'disconnected', lastError: reason });
    }
  }

  delete nodes[nodeId];
  delete offlineNodes[nodeId];
  for (const key of Object.keys(offlineNodes)) {
    if (cloudId && offlineNodes[key]?.cloudId === cloudId) {
      delete offlineNodes[key];
    }
  }

  if (node?.ws) {
    try {
      if (node.ws.readyState === WebSocket.OPEN) {
        node.ws.send(JSON.stringify({ type: 'evict', reason }));
        node.ws.close(4003, reason);
      } else {
        node.ws.terminate();
      }
    } catch {
      // ignore socket teardown errors
    }
  }

  broadcastToBrowsers({ type: 'cluster_updated', reason: 'node_removed', nodeId, nodeName });
  console.log(`Evicted node [${origin}]: ${nodeId} (${nodeName}) - ${reason}`);
  return { found: true, nodeName, origin };
}

function normalizeWsUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('https://')) return trimmed.replace('https://', 'wss://');
  if (trimmed.startsWith('http://')) return trimmed.replace('http://', 'ws://');
  if (!trimmed.startsWith('ws://') && !trimmed.startsWith('wss://')) {
    return `ws://${trimmed}`;
  }
  return trimmed;
}

async function applyCloudHooksAndUpdate(
  record: CloudNodeRecord,
  options: { force?: boolean; event: HookEvent }
): Promise<{ record: CloudNodeRecord; hookResult: HookRunResult }> {
  const hookResult = await runCloudNodeHooks(record, options);
  if (!hookResult.ran) {
    return { record, hookResult };
  }

  const nextHooks: CloudNodeHooks = {
    ...(record.hooks || {}),
    lastHookRunAt: Date.now(),
    lastHookResult: hookResult.message,
  };

  let updated = record;
  if (hookResult.ok) {
    const patched = store.updateCloudNodeConfig(record.id, {
      wsUrl: hookResult.changed ? hookResult.wsUrl : record.wsUrl,
      hooks: nextHooks,
    });
    if (patched) updated = patched;

    if (hookResult.changed) {
      let newHost = updated.wsUrl;
      try {
        newHost = new URL(updated.wsUrl).hostname;
      } catch {
        // keep raw
      }
      for (const off of Object.values(offlineNodes)) {
        if (off.cloudId === record.id) {
          off.ip = newHost;
          off.wsUrl = updated.wsUrl;
          off.hooks = summarizeHooksForUi(updated.hooks);
        }
      }
      console.log(
        `Cloud hook [${record.label}] updated endpoint: ${hookResult.oldUrl} -> ${updated.wsUrl} (${hookResult.message})`
      );
      broadcastToBrowsers({
        type: 'cluster_updated',
        reason: 'cloud_url_resolved',
        cloudId: record.id,
        wsUrl: updated.wsUrl,
        message: hookResult.message,
      });
    } else {
      console.log(`Cloud hook [${record.label}] (${options.event}): ${hookResult.message}`);
    }
  } else {
    const patched = store.updateCloudNodeConfig(record.id, { hooks: nextHooks });
    if (patched) updated = patched;
    store.updateCloudNodeState(record.id, { status: 'error', lastError: hookResult.message });
    for (const off of Object.values(offlineNodes)) {
      if (off.cloudId === record.id) {
        off.lastError = hookResult.message;
        off.hooks = summarizeHooksForUi(updated.hooks);
      }
    }
    console.warn(`Cloud hook [${record.label}] (${options.event}) failed: ${hookResult.message}`);
    broadcastToBrowsers({
      type: 'cluster_updated',
      reason: 'cloud_hook_error',
      cloudId: record.id,
      error: hookResult.message,
    });
  }

  return { record: updated, hookResult };
}

function scheduleCloudReconnect(cloudId: string, delayMs?: number) {
  clearCloudReconnect(cloudId);
  const record = store.getCloudNode(cloudId);
  if (!record) return;

  const attempt = (cloudRetryCounts.get(cloudId) || 0) + 1;
  cloudRetryCounts.set(cloudId, attempt);
  const effectiveDelay =
    typeof delayMs === 'number'
      ? delayMs
      : Math.min(30000, 2000 * Math.pow(2, Math.min(4, attempt - 1)));

  for (const off of Object.values(offlineNodes)) {
    if (off.cloudId === cloudId) {
      off.status = 'reconnecting';
      off.retryAttempt = attempt;
    }
  }

  const timer = setTimeout(async () => {
    cloudReconnectTimers.delete(cloudId);
    try {
      const latest = store.getCloudNode(cloudId);
      if (!latest) return;

      let target = latest;
      if (hasActiveHooks(latest.hooks)) {
        const { record: refreshed, hookResult } = await applyCloudHooksAndUpdate(latest, {
          event: 'reconnect',
        });
        target = refreshed;
        if (hookResult.ran && !hookResult.ok && !target.wsUrl) {
          scheduleCloudReconnect(cloudId);
          return;
        }
      }

      console.log(`Auto-reconnecting cloud worker [${target.label}] -> ${target.wsUrl} (attempt #${attempt})...`);
      connectCloudNode(target);
    } catch (err: any) {
      const msg = String(err?.message || err);
      console.error(`Cloud reconnect error for [${cloudId}]: ${msg}`);
      store.updateCloudNodeState(cloudId, { status: 'error', lastError: msg });
      scheduleCloudReconnect(cloudId);
    }
  }, effectiveDelay);
  cloudReconnectTimers.set(cloudId, timer);
}

function connectCloudNode(record: {
  id: string;
  label: string;
  wsUrl: string;
  token: string;
}) {
  clearCloudReconnect(record.id);
  const existing = activeCloudSockets.get(record.id);
  if (existing && (existing.readyState === WebSocket.OPEN || existing.readyState === WebSocket.CONNECTING)) {
    return existing;
  }

  if (!record.wsUrl || !record.wsUrl.trim()) {
    store.updateCloudNodeState(record.id, { status: 'error', lastError: 'No WebSocket URL resolved yet' });
    scheduleCloudReconnect(record.id);
    return null;
  }

  // Preserve previous lastError until registration succeeds so the UI keeps showing the real failure
  store.updateCloudNodeState(record.id, { status: 'connecting' });
  let parsedHost = record.wsUrl;
  try {
    parsedHost = new URL(record.wsUrl).hostname;
  } catch {
    // keep raw string
  }

  const headers: Record<string, string> = {};
  if (record.token) {
    headers['X-CF-Token'] = record.token;
  }

  let ws: WebSocket;
  try {
    ws = new WebSocket(record.wsUrl, { headers, handshakeTimeout: 10000 });
  } catch (err: any) {
    const msg = String(err?.message || err);
    console.warn(`Invalid cloud WebSocket URL for [${record.label}]: ${msg}`);
    store.updateCloudNodeState(record.id, { status: 'error', lastError: msg });
    scheduleCloudReconnect(record.id);
    return null;
  }
  activeCloudSockets.set(record.id, ws);

  attachSocketHandlers(ws, parsedHost, {
    origin: 'cloud',
    cloudId: record.id,
    defaultLabel: record.label,
    expectedToken: record.token || CLUSTER_TOKEN,
  });

  ws.on('error', (err) => {
    const msg = String(err?.message || err);
    console.warn(`Cloud worker [${record.label}] WS error: ${msg}`);
    store.updateCloudNodeState(record.id, { status: 'error', lastError: msg });
    for (const off of Object.values(offlineNodes)) {
      if (off.cloudId === record.id) {
        off.lastError = msg;
      }
    }
  });

  return ws;
}

async function addAndConnectSingleCloudNode(input: {
  label?: string;
  wsUrl?: string;
  token?: string;
  hooks?: any;
}) {
  const cleanHooks = sanitizeHooksInput(input.hooks);
  const rawWsUrl = typeof input.wsUrl === 'string' ? input.wsUrl.trim() : '';
  let normalizedUrl = '';
  let defaultLabel = '';

  if (rawWsUrl) {
    normalizedUrl = normalizeWsUrl(rawWsUrl);
    const parsed = new URL(normalizedUrl);
    defaultLabel = parsed.host;
  } else if (hasActiveHooks(cleanHooks)) {
    defaultLabel = cleanHooks.instanceId || 'cloud-worker';
  } else {
    throw new Error('wsUrl is required unless a resolve hook (e.g. AWS EC2 Instance ID or resolveCmd) is configured');
  }

  const id = 'cloud-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
  const cleanLabel =
    typeof input.label === 'string' && input.label.trim() ? input.label.trim() : defaultLabel;
  const cleanToken = typeof input.token === 'string' ? input.token.trim() : '';

  store.upsertCloudNode({
    id,
    label: cleanLabel,
    wsUrl: normalizedUrl,
    token: cleanToken,
    status: 'connecting',
    hooks: cleanHooks,
  });

  let savedRecord = store.getCloudNode(id)!;
  if (hasActiveHooks(cleanHooks)) {
    const { record: refreshed, hookResult } = await applyCloudHooksAndUpdate(savedRecord, {
      force: true,
      event: 'add',
    });
    savedRecord = refreshed;
    if (!savedRecord.wsUrl) {
      return {
        status: 'error' as const,
        error: hookResult.message || 'Could not resolve cloud worker endpoint via hook',
        cloudNode: {
          id,
          label: cleanLabel,
          wsUrl: '',
          hooks: summarizeHooksForUi(savedRecord.hooks),
          connected: false,
        },
      };
    }
  }

  connectCloudNode(savedRecord);

  const deadline = Date.now() + 3500;
  while (Date.now() < deadline) {
    const liveNode = Object.values(nodes).find((n) => n.cloudId === id && n.ws.readyState === WebSocket.OPEN);
    if (liveNode) {
      return {
        status: 'success' as const,
        cloudNode: {
          id,
          label: cleanLabel,
          wsUrl: savedRecord.wsUrl,
          nodeId: liveNode.nodeId,
          hooks: summarizeHooksForUi(savedRecord.hooks),
          connected: true,
        },
      };
    }
    const saved = store.getCloudNode(id);
    if (saved && saved.status === 'error') {
      return {
        status: 'error' as const,
        error: saved.lastError || 'Failed to connect to cloud worker',
        cloudNode: {
          id,
          label: cleanLabel,
          wsUrl: saved.wsUrl,
          hooks: summarizeHooksForUi(saved.hooks),
          connected: false,
        },
      };
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  return {
    status: 'pending' as const,
    cloudNode: {
      id,
      label: cleanLabel,
      wsUrl: savedRecord.wsUrl,
      hooks: summarizeHooksForUi(savedRecord.hooks),
      connected: false,
    },
  };
}

app.get('/cloud-nodes', authMiddleware, (_req: Request, res: Response) => {
  try {
    const saved = store.getCloudNodes().map((c) => {
      const liveNode = c.nodeId ? nodes[c.nodeId] : Object.values(nodes).find((n) => n.cloudId === c.id);
      const isLive = Boolean(liveNode && liveNode.ws.readyState === WebSocket.OPEN);
      return {
        id: c.id,
        label: c.label,
        wsUrl: c.wsUrl,
        nodeId: liveNode?.nodeId || c.nodeId,
        status: isLive ? 'connected' : c.status,
        lastError: isLive ? null : c.lastError,
        hasToken: Boolean(c.token),
        hooks: summarizeHooksForUi(c.hooks),
        createdAt: c.createdAt,
      };
    });
    res.json({ status: 'success', cloudNodes: saved });
  } catch (err) {
    console.error('/cloud-nodes GET error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/cloud-nodes', authMiddleware, async (req: Request, res: Response) => {
  try {
    const { label, wsUrl, token, hooks } = req.body || {};
    const hasUrl = typeof wsUrl === 'string' && wsUrl.trim().length > 0;
    const hasHooks = Boolean(hooks && typeof hooks === 'object');
    if (!hasUrl && !hasHooks) {
      res.status(400).json({ error: 'wsUrl or hook config is required (e.g. ws://cloud-ip:8765)' });
      return;
    }

    let out;
    try {
      out = await addAndConnectSingleCloudNode({ label, wsUrl, token, hooks });
    } catch (err: any) {
      res.status(400).json({ error: String(err?.message || `Invalid cloud node configuration`) });
      return;
    }

    if (out.status === 'error') {
      res.status(502).json(out);
      return;
    }
    res.status(out.status === 'pending' ? 202 : 200).json(out);
  } catch (err) {
    console.error('/cloud-nodes POST error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.patch('/cloud-nodes/:id', authMiddleware, async (req: Request<{ id: string }>, res: Response) => {
  try {
    const { id } = req.params;
    const existing = store.getCloudNode(id);
    if (!existing) {
      res.status(404).json({ error: `Cloud node not found: ${id}` });
      return;
    }

    const body = req.body || {};
    const patch: { label?: string; wsUrl?: string; token?: string; hooks?: CloudNodeHooks } = {};
    if (typeof body.label === 'string' && body.label.trim()) {
      patch.label = body.label.trim();
    }
    if (typeof body.wsUrl === 'string' && body.wsUrl.trim()) {
      try {
        const normalized = normalizeWsUrl(body.wsUrl);
        new URL(normalized);
        patch.wsUrl = normalized;
      } catch {
        res.status(400).json({ error: `Invalid WebSocket URL: ${body.wsUrl}` });
        return;
      }
    }
    if (typeof body.token === 'string') {
      patch.token = body.token.trim();
    }
    if (body.hooks !== undefined) {
      try {
        const clean = sanitizeHooksInput(body.hooks);
        patch.hooks = {
          ...clean,
          lastHookRunAt: existing.hooks?.lastHookRunAt ?? null,
          lastHookResult: existing.hooks?.lastHookResult ?? null,
        };
      } catch (err: any) {
        res.status(400).json({ error: String(err?.message || 'Invalid hooks configuration') });
        return;
      }
    }

    const updated = store.updateCloudNodeConfig(id, patch)!;
    resetHookCooldown(id);

    // Tear down old socket and reconnect immediately if requested (default true)
    if (body.reconnect !== false) {
      clearCloudReconnect(id);
      cloudRetryCounts.set(id, 0);
      const oldSock = activeCloudSockets.get(id);
      const liveNode = Object.values(nodes).find((n) => n.cloudId === id);
      if (oldSock) {
        activeCloudSockets.delete(id);
        if (liveNode) {
          rejectActiveTasksForNode(liveNode.nodeId, 'NODE_RECONNECTING');
          delete nodes[liveNode.nodeId];
        }
        try {
          oldSock.terminate();
        } catch {
          // ignore
        }
      }

      let target = updated;
      if (body.runHook !== false && hasActiveHooks(updated.hooks)) {
        const { record: resolved } = await applyCloudHooksAndUpdate(updated, {
          force: true,
          event: 'manual',
        });
        target = resolved;
      }
      connectCloudNode(target);
      broadcastToBrowsers({ type: 'cluster_updated', reason: 'cloud_updated', cloudId: id });
      res.json({
        status: 'success',
        cloudNode: {
          id: target.id,
          label: target.label,
          wsUrl: target.wsUrl,
          nodeId: target.nodeId,
          hooks: summarizeHooksForUi(target.hooks),
        },
      });
      return;
    }

    broadcastToBrowsers({ type: 'cluster_updated', reason: 'cloud_updated', cloudId: id });
    res.json({
      status: 'success',
      cloudNode: {
        id: updated.id,
        label: updated.label,
        wsUrl: updated.wsUrl,
        nodeId: updated.nodeId,
        hooks: summarizeHooksForUi(updated.hooks),
      },
    });
  } catch (err) {
    console.error('/cloud-nodes PATCH error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/cloud-nodes/:id/run-hook', authMiddleware, async (req: Request<{ id: string }>, res: Response) => {
  try {
    const { id } = req.params;
    const record =
      store.getCloudNode(id) ||
      store.getCloudNodes().find((c) => c.nodeId === id) ||
      null;
    if (!record) {
      res.status(404).json({ error: `Cloud node not found: ${id}` });
      return;
    }
    if (!hasActiveHooks(record.hooks)) {
      res.status(400).json({ error: 'No hooks configured on this cloud node' });
      return;
    }

    resetHookCooldown(record.id);
    const { record: updated, hookResult } = await applyCloudHooksAndUpdate(record, {
      force: true,
      event: 'manual',
    });

    if (!hookResult.ok) {
      res.status(502).json({
        status: 'error',
        error: hookResult.message,
        changed: false,
        wsUrl: updated.wsUrl,
        hooks: summarizeHooksForUi(updated.hooks),
      });
      return;
    }

    // Reconnect to the resolved URL if not already connected or if URL changed
    const liveNode = Object.values(nodes).find(
      (n) => n.cloudId === record.id && n.ws.readyState === WebSocket.OPEN
    );
    if (!liveNode || hookResult.changed) {
      clearCloudReconnect(record.id);
      cloudRetryCounts.set(record.id, 0);
      const oldSock = activeCloudSockets.get(record.id) || liveNode?.ws;
      if (oldSock) {
        activeCloudSockets.delete(record.id);
        if (liveNode) {
          rejectActiveTasksForNode(liveNode.nodeId, 'NODE_RECONNECTING');
          delete nodes[liveNode.nodeId];
        }
        try {
          oldSock.terminate();
        } catch {
          // ignore
        }
      }
      connectCloudNode(updated);
    }

    const deadline = Date.now() + 3500;
    let connected = false;
    while (Date.now() < deadline) {
      const active = Object.values(nodes).find(
        (n) => n.cloudId === record.id && n.ws.readyState === WebSocket.OPEN
      );
      if (active) {
        connected = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    res.json({
      status: 'success',
      changed: hookResult.changed,
      oldUrl: hookResult.oldUrl,
      wsUrl: updated.wsUrl,
      message: hookResult.message,
      reconnected: connected,
      hooks: summarizeHooksForUi(updated.hooks),
    });
  } catch (err) {
    console.error('/cloud-nodes/:id/run-hook error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/cloud-nodes/batch', authMiddleware, async (req: Request, res: Response) => {
  try {
    const { urls, token, labelPrefix } = req.body || {};
    if (!Array.isArray(urls) || urls.length === 0) {
      res.status(400).json({ error: 'urls array is required and must not be empty' });
      return;
    }

    const cleaned = urls
      .map((u: unknown) => (typeof u === 'string' ? u.trim() : ''))
      .filter((u: string) => u.length > 0);

    const results = await Promise.all(
      cleaned.map(async (rawUrl: string, idx: number) => {
        const label = labelPrefix ? `${String(labelPrefix).trim()}-${idx + 1}` : undefined;
        try {
          return await addAndConnectSingleCloudNode({ label, wsUrl: rawUrl, token });
        } catch {
          return { status: 'error', error: `Invalid WebSocket URL: ${rawUrl}`, cloudNode: { wsUrl: rawUrl, connected: false } };
        }
      })
    );

    res.json({ status: 'success', results });
  } catch (err) {
    console.error('/cloud-nodes/batch POST error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete('/cloud-nodes/:id', authMiddleware, (req: Request<{ id: string }>, res: Response) => {
  try {
    const { id } = req.params;
    clearCloudReconnect(id);
    const liveNode = Object.values(nodes).find((n) => n.cloudId === id);
    if (liveNode) {
      evictAndRemoveNode(liveNode.nodeId, { reason: 'Cloud server removed by Head', removeCloudConfig: true });
    } else {
      const sock = activeCloudSockets.get(id);
      activeCloudSockets.delete(id);
      if (sock) {
        try {
          sock.close(4003, 'Cloud server removed by Head');
        } catch {
          sock.terminate();
        }
      }
      store.deleteCloudNode(id);
      broadcastToBrowsers({ type: 'cluster_updated', reason: 'cloud_removed', cloudId: id });
    }
    res.json({ status: 'success', id });
  } catch (err) {
    console.error('/cloud-nodes DELETE error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/nodes/:nodeId/remove', authMiddleware, (req: Request<{ nodeId: string }>, res: Response) => {
  try {
    const { nodeId } = req.params;
    const { block = false, reason } = req.body || {};
    const out = evictAndRemoveNode(nodeId, {
      block: Boolean(block),
      reason: typeof reason === 'string' && reason.trim() ? reason.trim() : 'Removed from cluster by Head',
      removeCloudConfig: true,
    });
    if (!out.found && !block) {
      res.status(404).json({ error: `Node not found: ${nodeId}` });
      return;
    }
    res.json({
      status: 'success',
      nodeId,
      blocked: Boolean(block),
      nodeName: out.nodeName || nodeId,
    });
  } catch (err) {
    console.error('/nodes/:nodeId/remove error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/nodes/blocked', authMiddleware, (_req: Request, res: Response) => {
  try {
    res.json({ status: 'success', blocked: store.getBlockedNodes() });
  } catch (err) {
    console.error('/nodes/blocked error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/nodes/:nodeId/reconnect', authMiddleware, async (req: Request<{ nodeId: string }>, res: Response) => {
  try {
    const { nodeId } = req.params;
    const liveNode = nodes[nodeId];
    const offline = offlineNodes[nodeId];
    const cloudRecord =
      (liveNode?.cloudId && store.getCloudNode(liveNode.cloudId)) ||
      (offline?.cloudId && store.getCloudNode(offline.cloudId)) ||
      store.getCloudNodes().find((c) => c.nodeId === nodeId || c.id === nodeId) ||
      null;

    if (cloudRecord) {
      clearCloudReconnect(cloudRecord.id);
      cloudRetryCounts.set(cloudRecord.id, 0);
      resetHookCooldown(cloudRecord.id);
      const oldSock = activeCloudSockets.get(cloudRecord.id) || liveNode?.ws;
      if (oldSock) {
        activeCloudSockets.delete(cloudRecord.id);
        if (liveNode) {
          rejectActiveTasksForNode(nodeId, 'NODE_RECONNECTING');
          delete nodes[nodeId];
        }
        try {
          oldSock.terminate();
        } catch {
          // ignore
        }
      }

      let targetCloud = cloudRecord;
      if (hasActiveHooks(cloudRecord.hooks)) {
        const { record: resolved, hookResult } = await applyCloudHooksAndUpdate(cloudRecord, {
          force: true,
          event: 'manual',
        });
        targetCloud = resolved;
        if (!hookResult.ok) {
          res.status(502).json({
            status: 'error',
            error: hookResult.message,
            reconnected: false,
          });
          return;
        }
      }

      connectCloudNode(targetCloud);
      const deadline = Date.now() + 3500;
      while (Date.now() < deadline) {
        const reconnected = Object.values(nodes).find(
          (n) => n.cloudId === cloudRecord.id && n.ws.readyState === WebSocket.OPEN
        );
        if (reconnected) {
          res.json({
            status: 'success',
            reconnected: true,
            nodeId: reconnected.nodeId,
            nodeName: reconnected.nodeName,
          });
          return;
        }
        const saved = store.getCloudNode(cloudRecord.id);
        if (saved && saved.status === 'error') {
          res.status(502).json({
            status: 'error',
            error: saved.lastError || 'Reconnect failed',
            reconnected: false,
          });
          return;
        }
        await new Promise((r) => setTimeout(r, 100));
      }

      res.status(202).json({
        status: 'pending',
        reconnected: false,
        message: 'Reconnect initiated; waiting for cloud worker handshake.',
      });
      return;
    }

    if (liveNode) {
      const sent = sendToNode(nodeId, {
        type: 'reconnect',
        taskId: 'reconnect-' + Date.now(),
        payload: { reason: 'Manual reconnect requested from Head' } as any,
      });
      res.json({
        status: 'success',
        reconnected: sent,
        nodeId,
        nodeName: liveNode.nodeName,
        message: 'Reconnect signal sent to LAN worker.',
      });
      return;
    }

    if (offline) {
      offline.status = 'reconnecting';
      offline.retryAttempt += 1;
      broadcastToBrowsers({ type: 'cluster_updated', reason: 'reconnect_requested', nodeId });
      res.status(202).json({
        status: 'pending',
        reconnected: false,
        nodeId,
        message: 'Listening for LAN worker to reconnect.',
      });
      return;
    }

    res.status(404).json({ error: `Node not found: ${nodeId}` });
  } catch (err) {
    console.error('/nodes/:nodeId/reconnect error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/nodes/:nodeId/unblock', authMiddleware, (req: Request<{ nodeId: string }>, res: Response) => {
  try {
    const { nodeId } = req.params;
    const removed = store.unblockNode(nodeId);
    broadcastToBrowsers({ type: 'cluster_updated', reason: 'node_unblocked', nodeId });
    res.json({ status: 'success', nodeId, unblocked: removed });
  } catch (err) {
    console.error('/nodes/:nodeId/unblock error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── WebSocket Lifecycle (Inbound LAN + Outbound Cloud) ───────────────────────
function attachSocketHandlers(
  ws: WebSocket,
  remoteIp: string,
  opts: {
    origin?: 'lan' | 'cloud';
    cloudId?: string;
    defaultLabel?: string;
    expectedToken?: string;
  } = {}
) {
  const origin: 'lan' | 'cloud' = opts.origin || 'lan';
  const expectedToken = opts.expectedToken !== undefined ? opts.expectedToken : CLUSTER_TOKEN;
  let socketRole: 'browser' | 'worker' | 'notebook' | null = null;
  let boundNodeId: string | null = null;
  let authTimer: NodeJS.Timeout | null = null;

  const armAuthTimer = () => {
    if (authTimer) clearTimeout(authTimer);
    authTimer = setTimeout(() => {
      if (!socketRole && ws.readyState === WebSocket.OPEN) {
        ws.close(4008, 'Authentication timeout');
      }
    }, 5000);
  };

  if (ws.readyState === WebSocket.OPEN) {
    armAuthTimer();
  } else {
    ws.once('open', armAuthTimer);
  }

  // Always attach an error listener so malformed frames, resets, or maxPayload overflows never crash Node
  ws.on('error', (err) => {
    console.warn(`WebSocket error (${boundNodeId || remoteIp}):`, String((err as any)?.message || err));
  });

  ws.on('pong', () => {
    if (boundNodeId && nodes[boundNodeId]) {
      nodes[boundNodeId]!.lastSeen = Date.now();
    }
  });

  ws.on('close', () => {
    if (authTimer) clearTimeout(authTimer);
  });

  ws.on('message', async (msg) => {
    try {
      const data = JSON.parse(msg.toString());

      if (data.type === 'register') {
        if (!expectedToken || !safeTokenEquals(data.token, expectedToken)) {
          ws.send(JSON.stringify({ type: 'auth_error', code: 'invalid_token', message: 'Invalid cluster token' }));
          ws.close(4001, 'Unauthorized');
          return;
        }
        const role: 'worker' | 'notebook' =
          data.role === 'notebook' || data.nodeId === 'notebook-engine' ? 'notebook' : 'worker';
        socketRole = role;
        if (authTimer) clearTimeout(authTimer);
      } else if (data.type === 'register_browser') {
        const ticketOk = consumeBrowserTicket(data.ticket);
        const tokenOk = Boolean(expectedToken && safeTokenEquals(data.token, expectedToken));
        if (!ticketOk && !tokenOk) {
          ws.send(JSON.stringify({ type: 'auth_error', code: 'invalid_token', message: 'Invalid browser ticket or token' }));
          ws.close(4001, 'Unauthorized');
          return;
        }
        socketRole = 'browser';
        if (authTimer) clearTimeout(authTimer);
      } else if (!socketRole) {
        ws.close(4001, 'Unauthorized: register first');
        return;
      }

      if (data.type === 'register') {
        const role: 'worker' | 'notebook' = socketRole === 'notebook' ? 'notebook' : 'worker';
        const regNodeId = String(data.nodeId || '').trim();
        if (!regNodeId) {
          ws.close(4002, 'Invalid nodeId');
          return;
        }

        if (role === 'worker' && store.isNodeBlocked(regNodeId)) {
          ws.send(
            JSON.stringify({
              type: 'auth_error',
              code: 'node_blocked',
              message: 'Device is blocked by Head coordinator',
            })
          );
          ws.close(4003, 'Blocked by Head');
          return;
        }

        // Cleanly replace any prior socket registered under the same nodeId
        const prevNode = nodes[regNodeId];
        if (prevNode && prevNode.ws !== ws) {
          rejectActiveTasksForNode(regNodeId, 'NODE_REPLACED');
          rejectPendingOpsForNode(regNodeId, 'NODE_REPLACED');
          try {
            prevNode.ws.terminate();
          } catch {
            // ignore
          }
        }

        boundNodeId = regNodeId;
        const nodeOrigin: 'lan' | 'cloud' =
          origin === 'cloud' || data.origin === 'cloud' ? 'cloud' : 'lan';
        const resolvedName = data.nodeName || opts.defaultLabel || regNodeId;

        delete offlineNodes[regNodeId];
        for (const key of Object.keys(offlineNodes)) {
          const entry = offlineNodes[key];
          if (
            (opts.cloudId && entry?.cloudId === opts.cloudId) ||
            (nodeOrigin === 'lan' && entry?.origin === 'lan' && entry?.nodeName === resolvedName)
          ) {
            delete offlineNodes[key];
          }
        }

        nodes[regNodeId] = {
          ws,
          nodeId: regNodeId,
          nodeName: resolvedName,
          role,
          origin: nodeOrigin,
          cloudId: opts.cloudId,
          ip: remoteIp,
          lastSeen: Date.now(),
          specs: data.specs || null,
          activeTasks: new Set<string>(),
          maxConcurrent: Math.max(1, Number(data.maxConcurrent || 2)),
        };

        if (opts.cloudId) {
          cloudRetryCounts.delete(opts.cloudId);
          store.updateCloudNodeState(opts.cloudId, {
            nodeId: regNodeId,
            status: 'connected',
            lastError: null,
          });
        }

        console.log(
          `Node registered [${role}/${nodeOrigin}]: ${regNodeId} (${nodes[regNodeId]!.nodeName}) @ ${remoteIp}`
        );

        if (role === 'worker') {
          sendToNode(regNodeId, {
            type: 'specs',
            taskId: 'get-specs-on-register',
            payload: null,
          });
          broadcastToBrowsers({
            type: 'cluster_updated',
            reason: 'node_registered',
            nodeId: regNodeId,
            nodeName: nodes[regNodeId]!.nodeName,
          });
        }

        if (globalImports.size > 0) {
          sendToNode(regNodeId, {
            type: 'import_sync',
            taskId: 'initial-sync-' + Date.now(),
            payload: { imports: Array.from(globalImports).join('\n') },
          });
        }

        const raw = store.getAllVars();
        if (Object.keys(raw).length > 0 && nodes[regNodeId]?.ws?.readyState === WebSocket.OPEN) {
          const vars: Record<string, any> = {};
          for (const [k, v] of Object.entries(raw)) {
            try {
              vars[k] = JSON.parse(v);
            } catch {
              vars[k] = v;
            }
          }
          try {
            nodes[regNodeId]!.ws.send(
              JSON.stringify({
                type: 'var_sync',
                taskId: 'var-sync-initial-' + Date.now(),
                payload: { vars },
              })
            );
          } catch {
            // ignore
          }
        }
        return;
      }

      if (data.type === 'register_browser') {
        browsers.add(ws);
        console.log('Browser registered for live updates.');
        return;
      }

      // Browser sockets are strictly read-only subscribers (never allowed control-plane/worker commands)
      if (socketRole === 'browser') {
        return;
      }

      const senderNodeId = boundNodeId || String(data.nodeId || '');

      if (data.type === 'heartbeat') {
        const node = nodes[senderNodeId];
        if (node) {
          node.lastSeen = Date.now();
          if (data.specs) {
            node.specs = data.specs;
          }
        }
      }

      if (data.type === 'specs_result') {
        const node = nodes[senderNodeId];
        if (node) {
          node.lastSeen = Date.now();
          node.specs = data.specs;
          if (data.taskId && node.expectedSpecTask === data.taskId) {
            node.liveSpecsResult = data.specs;
          }
        }
      }

      if (data.type === 'execute_result') {
        const node = nodes[senderNodeId];
        if (node) {
          node.lastSeen = Date.now();
          node.activeTasks.delete(data.taskId);
        }

        // Sync back variables mutated/created on the worker if provided
        if (data.updatedVars && typeof data.updatedVars === 'object' && Object.keys(data.updatedVars).length > 0) {
          try {
            syncVarsToStoreAndNodes(data.updatedVars, senderNodeId);
          } catch (err) {
            console.error('Failed to sync worker vars:', err);
          }
        }

        const pending = pendingTasks.get(data.taskId);
        if (pending && pending.nodeId === senderNodeId) {
          clearTimeout(pending.timer);
          pendingTasks.delete(data.taskId);
          pending.resolve({
            output: data.output || '',
            error: data.error || null,
            images: data.images || [],
            result_json: data.result_json !== undefined ? data.result_json : null,
            result_b64: data.result_b64 || null,
            result_sig: data.result_sig || null,
            updatedVars: data.updatedVars || null,
          });
        }
      }

      if (data.type === 'execute_output') {
        broadcastToBrowsers({ ...data, nodeId: senderNodeId });
      }

      if (data.type === 'ops_result') {
        const op = pendingOps.get(data.requestId);
        if (op && op.nodeId === senderNodeId) {
          clearTimeout(op.timer);
          pendingOps.delete(data.requestId);
          op.resolve(data.result ?? { ok: true });
        }
      }

      if (data.type === 'cf_rpc') {
        const requestId = data.requestId;
        const action = data.action;
        const rpcPayload = data.payload || {};
        const reply = (body: any, statusCode = 200) => {
          if (ws.readyState === WebSocket.OPEN) {
            try {
              ws.send(JSON.stringify({ type: 'cf_rpc_result', requestId, statusCode, body }));
            } catch {
              // ignore
            }
          }
        };

        (async () => {
          try {
            if (action === 'cluster_info') {
              reply({ status: 'success', agents: buildAvailableWorkersSnapshot() });
            } else if (action === 'execute') {
              const out = await executeSingleRequest(rpcPayload);
              reply(out.body, out.statusCode);
            } else if (action === 'distribute_batch') {
              const out = await executeBatchRequest(rpcPayload);
              reply(out.body, out.statusCode);
            } else if (action === 'get_param') {
              const paramName = String(rpcPayload.name || '').trim();
              const param = paramName ? store.getParameterValue(paramName) : null;
              reply({
                status: param ? 'found' : 'not_found',
                found: Boolean(param),
                name: paramName,
                value: param ? param.value : null,
              });
            } else {
              reply({ error: `Unknown cf_rpc action: ${action}` }, 400);
            }
          } catch (err: any) {
            reply({ error: String(err?.message || err) }, 500);
          }
        })();
      }

      // Only the Head Notebook is permitted to broadcast safe import statements (never Worker -> Head RCE)
      if (data.type === 'broadcast_imports' && data.imports && socketRole === 'notebook') {
        const newImports = String(data.imports)
          .split('\n')
          .map((i: string) => i.trim())
          .filter((i: string) => i !== '' && SAFE_IMPORT_LINE_RE.test(i));
        if (newImports.length > 0) {
          newImports.forEach((imp: string) => globalImports.add(imp));
          store.addImports(newImports);
          const safeImportsStr = newImports.join('\n');

          for (const id in nodes) {
            if (id !== senderNodeId) {
              sendToNode(id, {
                type: 'import_sync',
                taskId: 'sync-' + Date.now(),
                payload: { imports: safeImportsStr },
              });
            }
          }
        }
      }
    } catch (err) {
      console.error('Invalid JSON or WS error:', err);
    }
  });

  ws.on('close', () => {
    browsers.delete(ws);

    let closedCloudId = opts.cloudId;
    const wasActiveCloudSocket = Boolean(opts.cloudId && activeCloudSockets.get(opts.cloudId) === ws);
    if (opts.cloudId) {
      if (wasActiveCloudSocket) {
        activeCloudSockets.delete(opts.cloudId);
        const existingCloud = store.getCloudNode(opts.cloudId);
        if (existingCloud) {
          if (existingCloud.status !== 'error') {
            store.updateCloudNodeState(opts.cloudId, { status: 'disconnected' });
          }
        } else {
          closedCloudId = undefined;
        }
      } else {
        // Superseded socket closing asynchronously: do not overwrite newer connection status or spawn duplicate reconnects
        closedCloudId = undefined;
      }
    }

    for (const id in nodes) {
      if (nodes[id]?.ws === ws) {
        const dropped = nodes[id]!;
        const wasWorker = dropped.role === 'worker';
        rejectActiveTasksForNode(id, 'NODE_DISCONNECTED');
        rejectPendingOpsForNode(id, 'NODE_DISCONNECTED');
        drainingNodes.delete(id);
        delete nodes[id];
        console.log('Node disconnected unexpectedly:', id);
        if (wasWorker) {
          const isCloud = dropped.origin === 'cloud' && Boolean(closedCloudId);
          offlineNodes[id] = {
            nodeId: id,
            nodeName: dropped.nodeName,
            origin: dropped.origin,
            cloudId: closedCloudId,
            ip: dropped.ip,
            maxConcurrent: dropped.maxConcurrent,
            specs: dropped.liveSpecsResult || dropped.specs || null,
            lastSeen: dropped.lastSeen,
            disconnectedAt: Date.now(),
            status: isCloud ? 'reconnecting' : 'offline',
            retryAttempt: isCloud ? (cloudRetryCounts.get(closedCloudId!) || 0) : 0,
            lastError: closedCloudId ? store.getCloudNode(closedCloudId)?.lastError || null : null,
          };
          broadcastToBrowsers({ type: 'cluster_updated', reason: 'node_disconnected', nodeId: id });
        }
      }
    }

    if (wasActiveCloudSocket && closedCloudId && store.getCloudNode(closedCloudId)) {
      scheduleCloudReconnect(closedCloudId);
      broadcastToBrowsers({ type: 'cluster_updated', reason: 'cloud_reconnecting', cloudId: closedCloudId });
    }
  });
}

wss.on('connection', (ws, req) => {
  const trustProxy = String(process.env.CF_TRUST_PROXY || 'false').toLowerCase() === 'true';
  const remoteIp =
    (trustProxy ? (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() : '') ||
    req.socket.remoteAddress ||
    'unknown';
  attachSocketHandlers(ws, remoteIp, { origin: 'lan' });
});

// ── Multi-Head Token-Matched Discovery Beacon & Endpoint ────────────────────
function computeDiscoveryTokenProof(token: string, serverSalt: string, nonce: string): string {
  return crypto.createHmac('sha256', token).update(`cf-discover:${serverSalt}:${nonce}`).digest('hex');
}

function buildDiscoveryPayload(nonce: string) {
  const cleanNonce = String(nonce || '').trim().slice(0, 64);
  const serverSalt = crypto.randomBytes(16).toString('hex');
  return {
    service: 'computefabric-head',
    headId: HEAD_ID,
    clusterName: CLUSTER_NAME,
    wsPort: PUBLIC_PORT || PORT,
    requiresToken: Boolean(CLUSTER_TOKEN),
    serverSalt,
    nonce: cleanNonce,
    tokenProof: computeDiscoveryTokenProof(CLUSTER_TOKEN, serverSalt, cleanNonce),
  };
}

app.get('/_cf/discover', (req: Request, res: Response) => {
  const ip = req.socket.remoteAddress || 'unknown';
  if (!allowDiscoverRequest(ip)) {
    res.status(429).json({ status: 'error', error: 'Rate limit exceeded' });
    return;
  }
  const nonce = typeof req.query.nonce === 'string' ? req.query.nonce : '';
  res.json(buildDiscoveryPayload(nonce));
});

// ── Agent Bundle Distribution (Head -> Workers) ─────────────────────────────
app.get('/_cf/agent-bundle/meta', authMiddleware, (_req: Request, res: Response) => {
  const bundle = buildAgentBundleTarGz();
  if (!bundle) {
    res.status(404).json({ status: 'error', error: 'ComputeAgent source directory not found on Head' });
    return;
  }
  res.json({
    status: 'success',
    buildHash: bundle.buildHash,
    sha256: bundle.sha256,
    sizeBytes: bundle.buffer.length,
    files: bundle.files,
  });
});

app.get('/_cf/agent-bundle.tar.gz', authMiddleware, (_req: Request, res: Response) => {
  const bundle = buildAgentBundleTarGz();
  if (!bundle) {
    res.status(404).json({ status: 'error', error: 'ComputeAgent source directory not found on Head' });
    return;
  }
  res.setHeader('Content-Type', 'application/gzip');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-CF-Build-Hash', bundle.buildHash);
  res.setHeader('X-CF-Bundle-SHA256', bundle.sha256);
  res.send(bundle.buffer);
});

// ── Patch Manager Control Plane ─────────────────────────────────────────────
app.get('/patch/baselines', authMiddleware, (_req: Request, res: Response) => {
  res.json({
    status: 'success',
    baselines: store.getPatchBaselines(),
    active: store.getActivePatchBaseline(),
  });
});

app.post('/patch/baselines', authMiddleware, (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    const id = String(body.id || `baseline-${Date.now()}`).trim();
    const name = String(body.name || id).trim();
    const rawPackages = Array.isArray(body.packages)
      ? body.packages
      : typeof body.packages === 'string'
        ? body.packages.split(/[\r\n,]+/)
        : [];
    const packages = rawPackages.map((p: any) => String(p || '').trim()).filter(Boolean);
    const badPkg = packages.find((p: string) => !isValidPackageSpec(p));
    if (badPkg) {
      res.status(400).json({ status: 'error', error: `Invalid or unsafe package specification: ${badPkg}` });
      return;
    }
    const parsedDisk = body.minFreeDiskGB !== undefined ? Number(body.minFreeDiskGB) : 1.0;
    store.upsertPatchBaseline({
      id,
      name,
      packages,
      minFreeDiskGB: Number.isFinite(parsedDisk) && parsedDisk >= 0 ? parsedDisk : 1.0,
      enforcePythonMinor: body.enforcePythonMinor !== false,
      isActive: body.isActive !== false,
    });
    res.json({
      status: 'success',
      baselines: store.getPatchBaselines(),
      active: store.getActivePatchBaseline(),
    });
  } catch (err: any) {
    res.status(500).json({ status: 'error', error: String(err?.message || err) });
  }
});

app.delete('/patch/baselines/:id', authMiddleware, (req: Request<{ id: string }>, res: Response) => {
  const id = String(req.params.id || '').trim();
  if (id === 'default') {
    res.status(400).json({ status: 'error', error: 'Cannot delete the default baseline' });
    return;
  }
  const deleted = store.deletePatchBaseline(id);
  if (!deleted) {
    res.status(404).json({ status: 'error', error: 'Baseline not found' });
    return;
  }
  res.json({ status: 'success', id, baselines: store.getPatchBaselines() });
});

app.get('/patch/compliance', authMiddleware, async (req: Request, res: Response) => {
  try {
    const headPythonMinor =
      typeof req.query.headPythonMinor === 'string' && req.query.headPythonMinor.trim()
        ? req.query.headPythonMinor.trim()
        : null;
    const bundle = buildAgentBundleTarGz();
    const headBuildHash = bundle?.buildHash || null;
    const baseline = store.getActivePatchBaseline();
    const workers = getWorkerNodes(new Set(), false, true);
    const allTags = store.getAllNodeTags();

    const scans = await Promise.all(
      workers.map(async (w) => {
        try {
          const scan = await dispatchOpsToNode(w.nodeId, 'patch_scan', {}, 20000);
          const evalRes = evaluateNodeCompliance(scan, baseline, {
            agentBuildHash: headBuildHash,
            pythonMinor: headPythonMinor,
          });
          return {
            nodeId: w.nodeId,
            nodeName: w.nodeName,
            ip: w.ip,
            origin: w.origin || 'lan',
            draining: drainingNodes.has(w.nodeId),
            tags: allTags[w.nodeId] || [],
            scan,
            compliance: evalRes,
          };
        } catch (err: any) {
          return {
            nodeId: w.nodeId,
            nodeName: w.nodeName,
            ip: w.ip,
            origin: w.origin || 'lan',
            draining: drainingNodes.has(w.nodeId),
            tags: allTags[w.nodeId] || [],
            scan: null,
            compliance: {
              status: 'SCAN_FAILED',
              agentOutdated: false,
              pythonSkew: false,
              lowDisk: false,
              missingPackages: [],
              outdatedPackages: [],
              issues: [String(err?.message || err)],
            },
          };
        }
      })
    );

    const summary = {
      total: scans.length,
      compliant: scans.filter((s) => s.compliance.status === 'COMPLIANT').length,
      drifted: scans.filter((s) => s.compliance.status === 'DRIFTED').length,
      outdatedAgent: scans.filter((s) => s.compliance.status === 'OUTDATED_AGENT').length,
      lowDisk: scans.filter((s) => s.compliance.status === 'LOW_DISK').length,
      failed: scans.filter((s) => s.compliance.status === 'SCAN_FAILED').length,
    };

    res.json({
      status: 'success',
      head: {
        agentBuildHash: headBuildHash,
        bundleSha256: bundle?.sha256 || null,
        pythonMinor: headPythonMinor,
      },
      baseline,
      summary,
      nodes: scans,
    });
  } catch (err: any) {
    res.status(500).json({ status: 'error', error: String(err?.message || err) });
  }
});

app.post('/patch/apply', authMiddleware, async (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    const mode = String(body.mode || 'pip_sync').trim();
    const target = String(body.target || '@all').trim();
    const nodeIds = Array.isArray(body.nodeIds) ? body.nodeIds : undefined;
    const canary = body.canary !== false;
    const dryRun = Boolean(body.dryRun);
    const headBaseUrl = typeof body.headBaseUrl === 'string' ? body.headBaseUrl.trim().replace(/\/$/, '') : '';
    const baseline = store.getActivePatchBaseline();
    const packages = Array.isArray(body.packages) && body.packages.length > 0
      ? body.packages.map((p: any) => String(p || '').trim()).filter(Boolean)
      : baseline?.packages || [];
    const badPkg = packages.find((p: string) => !isValidPackageSpec(p));
    if (badPkg) {
      res.status(400).json({ status: 'error', error: `Invalid or unsafe package specification: ${badPkg}` });
      return;
    }

    const targets = resolveTargetWorkers(target, nodeIds);
    if (targets.length === 0) {
      res.status(400).json({ status: 'error', error: 'No online workers match the selected target' });
      return;
    }

    let bundle: ReturnType<typeof buildAgentBundleTarGz> = null;
    if (mode === 'agent_update') {
      bundle = buildAgentBundleTarGz();
      if (!bundle) {
        res.status(500).json({ status: 'error', error: 'ComputeAgent source bundle unavailable on Head' });
        return;
      }
    }

    const runId = `patch-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const createdAt = Date.now();
    const results: any[] = [];
    const rollbackMap: Record<string, string[]> = {};
    let haltedOnCanary = false;

    store.savePatchRun({
      id: runId,
      mode,
      target: nodeIds && nodeIds.length ? nodeIds.join(',') : target,
      canary,
      status: 'running',
      results: [],
      createdAt,
    });

    for (let idx = 0; idx < targets.length; idx++) {
      const worker = targets[idx]!;
      const wasDraining = drainingNodes.has(worker.nodeId);
      if (!dryRun) {
        drainingNodes.add(worker.nodeId);
        broadcastToBrowsers({ type: 'cluster_updated', reason: 'node_draining', nodeId: worker.nodeId });
        await waitForNodeDrain(worker.nodeId, 12000);
      }

      const opPayload: Record<string, any> = {
        mode,
        packages,
        dryRun,
        timeoutSec: Number(body.timeoutSec || 180),
      };

      if (mode === 'agent_update' && bundle) {
        opPayload.expectedSha256 = bundle.sha256;
        opPayload.bundlePath = '/_cf/agent-bundle.tar.gz';
        if (worker.origin === 'cloud') {
          // Inline bundle for cloud workers; never leak the Head's master CLUSTER_TOKEN to isolated cloud nodes
          opPayload.bundleBase64 = bundle.buffer.toString('base64');
        } else {
          if (headBaseUrl) {
            opPayload.bundleUrl = `${headBaseUrl}/_cf/agent-bundle.tar.gz`;
          }
          if (CLUSTER_TOKEN) {
            opPayload.token = CLUSTER_TOKEN;
          }
        }
      }

      const prevWs = worker.ws;
      let outcome: any;
      try {
        outcome = await dispatchOpsToNode(worker.nodeId, 'patch_apply', opPayload, 210000);
        if (mode === 'agent_update' && !dryRun && outcome?.ok && outcome?.restartScheduled) {
          const reconnected = await waitForNodeReconnect(worker.nodeId, worker.nodeName, prevWs, 12000);
          outcome.reconnected = reconnected;
          if (!reconnected) {
            outcome.ok = false;
            outcome.error = 'Worker did not reconnect within 12s after hot-respawn';
          }
        }
      } catch (err: any) {
        outcome = { ok: false, mode, error: String(err?.message || err) };
      } finally {
        if (!wasDraining) {
          drainingNodes.delete(worker.nodeId);
          broadcastToBrowsers({ type: 'cluster_updated', reason: 'node_resumed', nodeId: worker.nodeId });
        }
      }

      if (Array.isArray(outcome?.rollbackPackages) && outcome.rollbackPackages.length > 0) {
        rollbackMap[worker.nodeId] = outcome.rollbackPackages;
      }

      results.push({
        nodeId: worker.nodeId,
        nodeName: worker.nodeName,
        isCanary: canary && idx === 0,
        ok: Boolean(outcome?.ok),
        result: outcome,
      });

      if (canary && idx === 0 && !outcome?.ok && targets.length > 1) {
        haltedOnCanary = true;
        for (let rest = 1; rest < targets.length; rest++) {
          const skipped = targets[rest]!;
          results.push({
            nodeId: skipped.nodeId,
            nodeName: skipped.nodeName,
            isCanary: false,
            ok: false,
            skipped: true,
            result: { ok: false, skipped: true, error: 'Rollout halted because canary node failed' },
          });
        }
        break;
      }
    }

    const okCount = results.filter((r) => r.ok).length;
    const status = haltedOnCanary
      ? 'halted_canary'
      : okCount === results.length
        ? 'succeeded'
        : okCount > 0
          ? 'partial'
          : 'failed';

    const finishedAt = Date.now();
    store.savePatchRun({
      id: runId,
      mode,
      target: nodeIds && nodeIds.length ? nodeIds.join(',') : target,
      canary,
      status,
      results,
      rollback: Object.keys(rollbackMap).length > 0 ? rollbackMap : null,
      createdAt,
      finishedAt,
    });

    broadcastToBrowsers({ type: 'cluster_updated', reason: 'patch_completed', runId, status });
    res.json({
      status: 'success',
      run: {
        id: runId,
        mode,
        target: nodeIds && nodeIds.length ? nodeIds.join(',') : target,
        canary,
        status,
        haltedOnCanary,
        results,
        rollback: Object.keys(rollbackMap).length > 0 ? rollbackMap : null,
        createdAt,
        finishedAt,
      },
    });
  } catch (err: any) {
    res.status(500).json({ status: 'error', error: String(err?.message || err) });
  }
});

app.get('/patch/runs', authMiddleware, (req: Request, res: Response) => {
  const limit = Math.min(Math.max(Number(req.query.limit || 25), 1), 100);
  res.json({ status: 'success', runs: store.getPatchRuns(limit) });
});

app.post('/patch/rollback/:runId', authMiddleware, async (req: Request<{ runId: string }>, res: Response) => {
  try {
    const run = store.getPatchRun(req.params.runId);
    if (!run) {
      res.status(404).json({ status: 'error', error: 'Patch run not found' });
      return;
    }
    if (!run.rollback || Object.keys(run.rollback).length === 0) {
      res.status(400).json({ status: 'error', error: 'No rollback package snapshot recorded for this run' });
      return;
    }

    const rollbackId = `rollback-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const results: any[] = [];

    for (const [nodeId, pkgSpecs] of Object.entries(run.rollback as Record<string, string[]>)) {
      const worker = nodes[nodeId];
      if (!worker || worker.ws.readyState !== WebSocket.OPEN) {
        results.push({ nodeId, nodeName: nodeId, ok: false, result: { ok: false, error: 'Worker offline' } });
        continue;
      }
      const wasDraining = drainingNodes.has(nodeId);
      drainingNodes.add(nodeId);
      broadcastToBrowsers({ type: 'cluster_updated', reason: 'node_draining', nodeId });
      await waitForNodeDrain(nodeId, 12000);

      let outcome: any;
      try {
        outcome = await dispatchOpsToNode(
          nodeId,
          'patch_apply',
          { mode: 'rollback', packages: pkgSpecs, timeoutSec: 180 },
          210000
        );
      } catch (err: any) {
        outcome = { ok: false, mode: 'rollback', error: String(err?.message || err) };
      } finally {
        if (!wasDraining) {
          drainingNodes.delete(nodeId);
          broadcastToBrowsers({ type: 'cluster_updated', reason: 'node_resumed', nodeId });
        }
      }
      results.push({ nodeId, nodeName: worker.nodeName, ok: Boolean(outcome?.ok), result: outcome });
    }

    const okCount = results.filter((r) => r.ok).length;
    const status = okCount === results.length ? 'succeeded' : okCount > 0 ? 'partial' : 'failed';
    store.savePatchRun({
      id: rollbackId,
      mode: 'rollback',
      target: `rollback:${run.id}`,
      canary: false,
      status,
      results,
      createdAt: Date.now(),
      finishedAt: Date.now(),
    });
    broadcastToBrowsers({ type: 'cluster_updated', reason: 'patch_rollback_completed', runId: rollbackId, status });

    res.json({ status: 'success', rollbackId, runStatus: status, results });
  } catch (err: any) {
    res.status(500).json({ status: 'error', error: String(err?.message || err) });
  }
});

// ── Systems Manager Control Plane ───────────────────────────────────────────
app.get('/ssm/inventory', authMiddleware, (_req: Request, res: Response) => {
  const allTags = store.getAllNodeTags();
  const online = buildAvailableWorkersSnapshot();
  const offline = buildOfflineWorkersSnapshot().map((o) => ({
    ...o,
    tags: allTags[o.nodeId] || [],
    draining: drainingNodes.has(o.nodeId),
    runtime: o.specs?.Runtime || null,
  }));
  const tagSet = new Set<string>();
  online.forEach((n) => (n.tags || []).forEach((t) => tagSet.add(t)));
  offline.forEach((o) => (o.tags || []).forEach((t) => tagSet.add(t)));
  res.json({
    status: 'success',
    online,
    offline,
    allTags: Array.from(tagSet).sort(),
    drainingNodeIds: Array.from(drainingNodes),
  });
});

app.post('/ssm/nodes/:nodeId/tags', authMiddleware, (req: Request<{ nodeId: string }>, res: Response) => {
  const nodeId = String(req.params.nodeId || '').trim();
  const rawTags = Array.isArray(req.body?.tags)
    ? req.body.tags
    : typeof req.body?.tags === 'string'
      ? req.body.tags.split(',')
      : [];
  const saved = store.setNodeTags(nodeId, rawTags);
  broadcastToBrowsers({ type: 'cluster_updated', reason: 'tags_updated', nodeId, tags: saved });
  res.json({ status: 'success', nodeId, tags: saved });
});

app.post('/ssm/nodes/:nodeId/drain', authMiddleware, (req: Request<{ nodeId: string }>, res: Response) => {
  const nodeId = String(req.params.nodeId || '').trim();
  const drain = req.body?.draining !== undefined ? Boolean(req.body.draining) : !drainingNodes.has(nodeId);
  if (drain) {
    drainingNodes.add(nodeId);
  } else {
    drainingNodes.delete(nodeId);
  }
  broadcastToBrowsers({ type: 'cluster_updated', reason: drain ? 'node_draining' : 'node_resumed', nodeId, draining: drain });
  res.json({ status: 'success', nodeId, draining: drain });
});

app.post('/ssm/nodes/:nodeId/action', authMiddleware, async (req: Request<{ nodeId: string }>, res: Response) => {
  try {
    const nodeId = String(req.params.nodeId || '').trim();
    const action = String(req.body?.action || '').trim();
    if (!['prune_storage', 'restart', 'doctor'].includes(action)) {
      res.status(400).json({ status: 'error', error: 'action must be prune_storage, restart, or doctor' });
      return;
    }
    if (!nodes[nodeId] || nodes[nodeId]!.ws.readyState !== WebSocket.OPEN) {
      res.status(404).json({ status: 'error', error: 'Worker node not online' });
      return;
    }
    const result = await dispatchOpsToNode(nodeId, 'ssm_action', { action }, 30000);
    res.json({ status: 'success', nodeId, action, result });
  } catch (err: any) {
    res.status(500).json({ status: 'error', error: String(err?.message || err) });
  }
});

app.post('/ssm/command', authMiddleware, async (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    const target = String(body.target || '@all').trim();
    const nodeIds = Array.isArray(body.nodeIds) ? body.nodeIds : undefined;
    const mode = String(body.mode || 'shell').trim().toLowerCase() === 'python' ? 'python' : 'shell';
    const command = String(body.command || '').trim();
    const timeoutSec = Math.min(Math.max(Number(body.timeoutSec || 30), 2), 120);

    if (!command) {
      res.status(400).json({ status: 'error', error: 'command is required' });
      return;
    }
    const targets = resolveTargetWorkers(target, nodeIds);
    if (targets.length === 0) {
      res.status(400).json({ status: 'error', error: 'No online workers match the selected target' });
      return;
    }

    const cmdId = `ssm-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const createdAt = Date.now();
    const results = await Promise.all(
      targets.map(async (w) => {
        try {
          const out = await dispatchOpsToNode(
            w.nodeId,
            'ssm_run',
            { mode, command, timeoutSec },
            (timeoutSec + 10) * 1000
          );
          return {
            nodeId: w.nodeId,
            nodeName: w.nodeName,
            ok: Boolean(out?.ok),
            exitCode: out?.exitCode ?? (out?.ok ? 0 : 1),
            stdout: out?.stdout || '',
            stderr: out?.stderr || out?.error || '',
            durationMs: out?.durationMs ?? 0,
          };
        } catch (err: any) {
          return {
            nodeId: w.nodeId,
            nodeName: w.nodeName,
            ok: false,
            exitCode: 1,
            stdout: '',
            stderr: String(err?.message || err),
            durationMs: 0,
          };
        }
      })
    );

    const okCount = results.filter((r) => r.ok).length;
    const status = okCount === results.length ? 'succeeded' : okCount > 0 ? 'partial' : 'failed';
    const finishedAt = Date.now();
    const record = {
      id: cmdId,
      target: nodeIds && nodeIds.length ? nodeIds.join(',') : target,
      mode,
      command,
      status,
      results,
      createdAt,
      finishedAt,
    };
    store.saveSsmCommand(record);
    res.json({ status: 'success', command: record });
  } catch (err: any) {
    res.status(500).json({ status: 'error', error: String(err?.message || err) });
  }
});

app.get('/ssm/commands', authMiddleware, (req: Request, res: Response) => {
  const limit = Math.min(Math.max(Number(req.query.limit || 25), 1), 100);
  res.json({ status: 'success', commands: store.getSsmCommands(limit) });
});

app.get('/ssm/params', authMiddleware, (_req: Request, res: Response) => {
  res.json({ status: 'success', params: store.listParameters(false) });
});

app.post('/ssm/params', authMiddleware, (req: Request, res: Response) => {
  const name = String(req.body?.name || '').trim();
  const value = req.body?.value !== undefined && req.body?.value !== null ? String(req.body.value) : '';
  if (!name) {
    res.status(400).json({ status: 'error', error: 'name is required' });
    return;
  }
  store.upsertParameter({
    name,
    value,
    isSecret: Boolean(req.body?.isSecret),
    scope: String(req.body?.scope || 'global'),
    description: String(req.body?.description || ''),
  });
  res.json({ status: 'success', params: store.listParameters(false) });
});

app.delete('/ssm/params/:name', authMiddleware, (req: Request<{ name: string }>, res: Response) => {
  const name = String(req.params.name || '').trim();
  const deleted = store.deleteParameter(name);
  if (!deleted) {
    res.status(404).json({ status: 'error', error: 'Parameter not found' });
    return;
  }
  res.json({ status: 'success', name, params: store.listParameters(false) });
});

app.get('/ssm/params/:name/value', authMiddleware, (req: Request<{ name: string }>, res: Response) => {
  const name = String(req.params.name || '').trim();
  const found = store.getParameterValue(name);
  if (!found) {
    res.status(404).json({ status: 'not_found', found: false, name });
    return;
  }
  res.json({ status: 'found', found: true, ...found });
});

function startLanDiscoveryBeacon() {
  const explicit = String(process.env.ENABLE_LAN_DISCOVERY || '').trim().toLowerCase();
  if (explicit === 'false') return;
  if (!ALLOW_LAN_BIND && explicit !== 'true') return;
  try {
    const udp = dgram.createSocket('udp4');
    udp.on('message', (msg, rinfo) => {
      if (!allowDiscoverRequest(rinfo.address)) return;
      const text = msg.toString().trim();
      if (text === 'COMPUTEFABRIC_DISCOVER' || text.startsWith('COMPUTEFABRIC_DISCOVER:')) {
        const nonce = text.includes(':') ? text.slice(text.indexOf(':') + 1).trim() : '';
        const reply = Buffer.from(JSON.stringify(buildDiscoveryPayload(nonce)));
        udp.send(reply, rinfo.port, rinfo.address);
      }
    });
    udp.on('error', (err) => {
      console.warn('LAN UDP discovery disabled:', err.message);
    });
    udp.bind(DISCOVERY_PORT, () => {
      console.log(`LAN discovery responder listening on UDP ${DISCOVERY_PORT}`);
    });
  } catch (err) {
    console.warn('Could not start LAN UDP discovery:', err);
  }
}

function startSinglePortGateway() {
  if (!PUBLIC_PORT || !NOTEBOOK_UPSTREAM_URL) return;

  const upstream = new URL(NOTEBOOK_UPSTREAM_URL);
  const gatewayServer = http.createServer((req, res) => {
    const reqUrl = req.url || '/';
    if (req.method === 'GET' && (reqUrl === '/_cf/discover' || reqUrl.startsWith('/_cf/discover?'))) {
      if (!allowDiscoverRequest(req.socket.remoteAddress || 'unknown')) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'error', error: 'Rate limit exceeded' }));
        return;
      }
      const parsed = new URL(reqUrl, `http://127.0.0.1:${PUBLIC_PORT}`);
      const nonce = parsed.searchParams.get('nonce') || '';
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(buildDiscoveryPayload(nonce)));
      return;
    }

    if (req.method === 'GET' && (reqUrl === '/_cf/agent-bundle.tar.gz' || reqUrl === '/_cf/agent-bundle/meta')) {
      const headerToken = req.headers['x-cf-token'] as string | undefined;
      const authHeader = req.headers.authorization;
      const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
      if (
        !CLUSTER_TOKEN ||
        (!safeTokenEquals(headerToken, CLUSTER_TOKEN) && !safeTokenEquals(bearerToken, CLUSTER_TOKEN))
      ) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'error', error: 'Unauthorized: invalid cluster token' }));
        return;
      }
      const bundle = buildAgentBundleTarGz();
      if (!bundle) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'error', error: 'ComputeAgent source bundle unavailable' }));
        return;
      }
      if (reqUrl === '/_cf/agent-bundle/meta') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(
          JSON.stringify({
            status: 'success',
            buildHash: bundle.buildHash,
            sha256: bundle.sha256,
            sizeBytes: bundle.buffer.length,
            files: bundle.files,
          })
        );
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/gzip',
        'Cache-Control': 'no-store',
        'X-CF-Build-Hash': bundle.buildHash,
        'X-CF-Bundle-SHA256': bundle.sha256,
      });
      res.end(bundle.buffer);
      return;
    }

    const proxyReq = http.request(
      {
        hostname: upstream.hostname,
        port: Number(upstream.port || 80),
        path: req.url,
        method: req.method,
        headers: {
          ...req.headers,
          // Preserve client Host header so Notebook's same-origin (Origin vs Host) security check works
          host: req.headers.host || upstream.host,
        },
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        proxyRes.pipe(res, { end: true });
      }
    );

    res.on('close', () => {
      if (!res.writableEnded) {
        proxyReq.destroy();
      }
    });

    proxyReq.on('error', (err) => {
      console.error('Gateway proxy error:', err.message);
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
      }
      res.end(JSON.stringify({ error: 'Notebook backend starting or unreachable' }));
    });

    req.pipe(proxyReq, { end: true });
  });

  attachWsUpgrade(gatewayServer);
  gatewayServer.listen(PUBLIC_PORT, PUBLIC_HOST, () => {
    console.log(`Single-port gateway listening on ${PUBLIC_HOST}:${PUBLIC_PORT} -> ${NOTEBOOK_UPSTREAM_URL}`);
  });
}

async function startServer() {
  console.log(`SQLite state store ready at ${SQLITE_DB_PATH}`);

  startLanDiscoveryBeacon();
  server.listen(PORT, COMM_HOST, () => {
    console.log(`CommServer internal API listening on ${COMM_HOST}:${PORT}`);
  });
  startSinglePortGateway();

  // Reconnect any saved cloud server workers on startup (running resolve hooks first if configured)
  for (const cloudRecord of store.getCloudNodes()) {
    if (hasActiveHooks(cloudRecord.hooks)) {
      applyCloudHooksAndUpdate(cloudRecord, { force: true, event: 'startup' })
        .then(({ record }) => connectCloudNode(record))
        .catch(() => connectCloudNode(cloudRecord));
    } else {
      connectCloudNode(cloudRecord);
    }
  }
}

process.on('SIGINT', () => {
  store.close();
  process.exit(0);
});

process.on('SIGTERM', () => {
  store.close();
  process.exit(0);
});

startServer();
