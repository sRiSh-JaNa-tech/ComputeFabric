import express, { NextFunction, Request, Response } from 'express';
import http from 'http';
import dgram from 'dgram';
import path from 'path';
import WebSocket from 'ws';
import dotenv from 'dotenv';
import cors from 'cors';

import ITask from './schema/Task';
import { SqliteStateStore } from './store/sqliteStore';

dotenv.config();

const PORT = Number(process.env.PORT || 5380);
const PUBLIC_PORT = process.env.PUBLIC_PORT ? Number(process.env.PUBLIC_PORT) : 0;
const NOTEBOOK_UPSTREAM_URL = (process.env.NOTEBOOK_UPSTREAM_URL || '').trim();
const DISCOVERY_PORT = Number(process.env.CF_DISCOVERY_PORT || 5381);
const SQLITE_DB_PATH = process.env.SQLITE_DB_PATH || path.join(process.cwd(), 'data', 'computefabric.db');
const CLUSTER_TOKEN = process.env.CF_CLUSTER_TOKEN || '';
const CLUSTER_NAME = process.env.CF_CLUSTER_NAME || 'ComputeFabric-LAN';

const store = new SqliteStateStore(SQLITE_DB_PATH);

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));
const server = http.createServer(app);
const wss = new WebSocket.Server({ noServer: true });

function attachWsUpgrade(httpServer: http.Server) {
  httpServer.on('upgrade', (req, socket, head) => {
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

const nodes: Record<string, WorkerNode> = {};
const browsers = new Set<WebSocket>();
const globalImports = new Set<string>(store.getImports());
const pendingTasks = new Map<string, PendingTask>();

function authMiddleware(req: Request, res: Response, next: NextFunction) {
  if (!CLUSTER_TOKEN) {
    next();
    return;
  }
  const headerToken = req.headers['x-cf-token'] as string | undefined;
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
  if (headerToken === CLUSTER_TOKEN || bearerToken === CLUSTER_TOKEN) {
    next();
    return;
  }
  res.status(401).json({ status: 'error', error: 'Unauthorized: invalid cluster token' });
}

function sendToNode(nodeId: string, message: ITask): boolean {
  const node = nodes[nodeId];
  if (!node) {
    console.log('Node not found:', nodeId);
    return false;
  }
  if (node.ws.readyState === WebSocket.OPEN) {
    node.ws.send(JSON.stringify(message));
    return true;
  }
  console.log('Connection not open for:', nodeId);
  return false;
}

function broadcastToBrowsers(payload: unknown) {
  const raw = JSON.stringify(payload);
  for (const browser of browsers) {
    if (browser.readyState === WebSocket.OPEN) {
      browser.send(raw);
    }
  }
}

function getWorkerNodes(excludeIds = new Set<string>()): WorkerNode[] {
  return Object.values(nodes).filter(
    (n) =>
      n.role === 'worker' &&
      n.ws.readyState === WebSocket.OPEN &&
      !excludeIds.has(n.nodeId)
  );
}

function scoreWorker(node: WorkerNode): number {
  const active = node.activeTasks.size;
  const capacityPenalty = active >= node.maxConcurrent ? 10000 : active * 100;
  const ramFreeGb = (node.specs?.RAM?.free || 0) / (1024 ** 3);
  const cpuLoad = typeof node.specs?.CPU?.loadPercent === 'number' ? node.specs.CPU.loadPercent : 25;
  const cores = node.specs?.CPU?.physicalCores || node.specs?.CPU?.cores || 1;

  // Higher score = better candidate
  return ramFreeGb * 6 + cores * 3 - cpuLoad * 0.05 - capacityPenalty;
}

function selectBestWorker(excludeIds = new Set<string>()): WorkerNode | null {
  const candidates = getWorkerNodes(excludeIds);
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => scoreWorker(b) - scoreWorker(a));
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

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingTasks.delete(message.taskId);
      node.activeTasks.delete(message.taskId);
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
      node.ws.send(syncMsg);
      broadcastCount++;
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
    workers: getWorkerNodes().length,
    pendingTasks: pendingTasks.size,
  });
});

// ── Cluster Discovery & Specs ────────────────────────────────────────────────
app.get('/available', authMiddleware, async (_req: Request, res: Response) => {
  try {
    const workers = getWorkerNodes();
    if (workers.length === 0) {
      res.json({ status: 'success', agents: [] });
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

    const availableNodes = workers.map((node) => ({
      nodeId: node.nodeId,
      nodeName: node.nodeName,
      ip: node.ip,
      lastSeen: node.lastSeen,
      activeTasks: node.activeTasks.size,
      maxConcurrent: node.maxConcurrent,
      status: node.activeTasks.size > 0 ? 'busy' : 'idle',
      specs: node.liveSpecsResult || node.specs || null,
    }));

    res.json({ status: 'success', agents: availableNodes });
  } catch (err) {
    console.error('/available error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

function buildAvailableWorkersSnapshot() {
  return getWorkerNodes().map((node) => ({
    nodeId: node.nodeId,
    nodeName: node.nodeName,
    ip: node.ip,
    lastSeen: node.lastSeen,
    activeTasks: node.activeTasks.size,
    maxConcurrent: node.maxConcurrent,
    status: node.activeTasks.size > 0 ? 'busy' : 'idle',
    specs: node.liveSpecsResult || node.specs || null,
  }));
}

async function executeSingleRequest(params: {
  type?: string;
  nodeId?: string;
  taskId?: string;
  payload: any;
  timeoutMs?: number;
}) {
  const { type = 'execute', nodeId = 'auto', taskId, payload, timeoutMs } = params;
  const effectiveTaskId =
    taskId || 'task-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  const effectiveTimeout = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 300000;

  if (nodeId === 'auto') {
    const tried = new Set<string>();
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < 2; attempt++) {
      const candidate = selectBestWorker(tried);
      if (!candidate) break;
      tried.add(candidate.nodeId);

      try {
        const result = await dispatchTaskToNode(
          candidate.nodeId,
          { type, taskId: effectiveTaskId, payload },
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
        if (!String(err?.message || '').startsWith('NODE_')) {
          break;
        }
      }
    }

    if (tried.size === 0) {
      return { statusCode: 503, body: { error: 'No worker agents connected to cluster' } };
    }
    return {
      statusCode: 500,
      body: { error: lastError?.message || 'Execution failed on auto-scheduled node' },
    };
  }

  if (!nodes[nodeId]) {
    return { statusCode: 404, body: { error: 'Node not found' } };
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
  tasks: Array<{ taskId?: string; type?: string; payload: any; targetNodeId?: string }>;
  maxRetries?: number;
  timeoutMs?: number;
}) {
  const { batchId, tasks, maxRetries = 2, timeoutMs = 300000 } = params;

  if (!Array.isArray(tasks) || tasks.length === 0) {
    return { statusCode: 400, body: { error: 'tasks array is required and must not be empty' } };
  }

  const workersSnapshot = getWorkerNodes();
  if (workersSnapshot.length === 0) {
    return {
      statusCode: 503,
      body: { error: 'No worker containers connected to distribute work' },
    };
  }

  const totalSlots = Math.max(
    1,
    workersSnapshot.reduce((acc, w) => acc + Math.max(1, w.maxConcurrent), 0)
  );

  const results: any[] = new Array(tasks.length);
  let nextIdx = 0;
  let completedCount = 0;

  const runOne = async (idx: number) => {
    const spec = tasks[idx]!;
    const taskId =
      spec.taskId || `dist-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`;
    const failedNodes = new Set<string>();
    let lastErr = 'Unknown error';

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let target: WorkerNode | null = null;
      if (spec.targetNodeId && spec.targetNodeId !== 'auto' && attempt === 0) {
        target = nodes[spec.targetNodeId] || null;
      } else {
        target = selectBestWorker(failedNodes);
        if (!target) {
          target = selectBestWorker();
        }
      }

      if (!target) {
        lastErr = 'No available worker agents';
        break;
      }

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
            taskId,
            payload: spec.payload,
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
        if (!lastErr.startsWith('NODE_') && !lastErr.startsWith('SEND_FAILED')) {
          break;
        }
      }
    }

    results[idx] = {
      taskId,
      index: idx,
      output: '',
      error: lastErr,
      images: [],
    };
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

// ── WebSocket Lifecycle ──────────────────────────────────────────────────────
wss.on('connection', (ws, req) => {
  const remoteIp =
    (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
    req.socket.remoteAddress ||
    'unknown';

  ws.on('message', async (msg) => {
    try {
      const data = JSON.parse(msg.toString());

      if (data.type === 'register' || data.type === 'register_browser') {
        if (CLUSTER_TOKEN && data.token !== CLUSTER_TOKEN) {
          ws.send(JSON.stringify({ type: 'auth_error', message: 'Invalid cluster token' }));
          ws.close(4001, 'Unauthorized');
          return;
        }
      }

      if (data.type === 'register') {
        const role: 'worker' | 'notebook' =
          data.role === 'notebook' || data.nodeId === 'notebook-engine' ? 'notebook' : 'worker';

        nodes[data.nodeId] = {
          ws,
          nodeId: data.nodeId,
          nodeName: data.nodeName || data.nodeId,
          role,
          ip: remoteIp,
          lastSeen: Date.now(),
          specs: data.specs || null,
          activeTasks: new Set<string>(),
          maxConcurrent: Math.max(1, Number(data.maxConcurrent || 2)),
        };
        console.log(`Node registered [${role}]: ${data.nodeId} (${nodes[data.nodeId]!.nodeName}) @ ${remoteIp}`);

        if (role === 'worker') {
          sendToNode(data.nodeId, {
            type: 'specs',
            taskId: 'get-specs-on-register',
            payload: null,
          });
        }

        if (globalImports.size > 0) {
          sendToNode(data.nodeId, {
            type: 'import_sync',
            taskId: 'initial-sync-' + Date.now(),
            payload: { imports: Array.from(globalImports).join('\n') },
          });
        }

        const raw = store.getAllVars();
        if (Object.keys(raw).length > 0 && nodes[data.nodeId]?.ws?.readyState === WebSocket.OPEN) {
          const vars: Record<string, any> = {};
          for (const [k, v] of Object.entries(raw)) {
            try {
              vars[k] = JSON.parse(v);
            } catch {
              vars[k] = v;
            }
          }
          nodes[data.nodeId]!.ws.send(
            JSON.stringify({
              type: 'var_sync',
              taskId: 'var-sync-initial-' + Date.now(),
              payload: { vars },
            })
          );
        }
      }

      if (data.type === 'register_browser') {
        browsers.add(ws);
        console.log('Browser registered for live updates.');
      }

      if (data.type === 'heartbeat') {
        const node = nodes[data.nodeId];
        if (node) {
          node.lastSeen = Date.now();
          if (data.specs) {
            node.specs = data.specs;
          }
        }
      }

      if (data.type === 'specs_result') {
        const node = nodes[data.nodeId];
        if (node) {
          node.specs = data.specs;
          if (data.taskId && node.expectedSpecTask === data.taskId) {
            node.liveSpecsResult = data.specs;
          }
        }
      }

      if (data.type === 'execute_result') {
        const node = nodes[data.nodeId];
        if (node) {
          node.activeTasks.delete(data.taskId);
        }

        // Sync back variables mutated/created on the worker if provided
        if (data.updatedVars && typeof data.updatedVars === 'object' && Object.keys(data.updatedVars).length > 0) {
          try {
            syncVarsToStoreAndNodes(data.updatedVars, data.nodeId);
          } catch (err) {
            console.error('Failed to sync worker vars:', err);
          }
        }

        const pending = pendingTasks.get(data.taskId);
        if (pending) {
          clearTimeout(pending.timer);
          pendingTasks.delete(data.taskId);
          pending.resolve({
            output: data.output || '',
            error: data.error || null,
            images: data.images || [],
            result_b64: data.result_b64 || null,
            updatedVars: data.updatedVars || null,
          });
        }
      }

      if (data.type === 'execute_output') {
        broadcastToBrowsers(data);
      }

      if (data.type === 'cf_rpc') {
        const requestId = data.requestId;
        const action = data.action;
        const rpcPayload = data.payload || {};
        const reply = (body: any, statusCode = 200) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'cf_rpc_result', requestId, statusCode, body }));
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
            } else {
              reply({ error: `Unknown cf_rpc action: ${action}` }, 400);
            }
          } catch (err: any) {
            reply({ error: String(err?.message || err) }, 500);
          }
        })();
      }

      if (data.type === 'broadcast_imports' && data.imports) {
        const newImports = String(data.imports)
          .split('\n')
          .filter((i: string) => i.trim() !== '');
        newImports.forEach((imp: string) => globalImports.add(imp));
        store.addImports(newImports);

        for (const id in nodes) {
          if (id !== data.nodeId) {
            sendToNode(id, {
              type: 'import_sync',
              taskId: 'sync-' + Date.now(),
              payload: { imports: data.imports },
            });
          }
        }
      }
    } catch (err) {
      console.error('Invalid JSON or WS error:', err);
    }
  });

  ws.on('close', () => {
    browsers.delete(ws);

    for (const id in nodes) {
      if (nodes[id]?.ws === ws) {
        const disconnectedNode = nodes[id]!;
        for (const taskId of disconnectedNode.activeTasks) {
          const pending = pendingTasks.get(taskId);
          if (pending) {
            clearTimeout(pending.timer);
            pendingTasks.delete(taskId);
            pending.reject(new Error(`NODE_DISCONNECTED:${id}`));
          }
        }
        delete nodes[id];
        console.log('Removed node:', id);
      }
    }
  });
});

// ── Optional LAN UDP Discovery Responder ─────────────────────────────────────
function startLanDiscoveryBeacon() {
  if (process.env.ENABLE_LAN_DISCOVERY === 'false') return;
  try {
    const udp = dgram.createSocket('udp4');
    udp.on('message', (msg, rinfo) => {
      if (msg.toString().trim() === 'COMPUTEFABRIC_DISCOVER') {
        const reply = Buffer.from(
          JSON.stringify({
            service: 'computefabric-head',
            clusterName: CLUSTER_NAME,
            wsPort: PORT,
          })
        );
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
    const proxyReq = http.request(
      {
        hostname: upstream.hostname,
        port: Number(upstream.port || 80),
        path: req.url,
        method: req.method,
        headers: {
          ...req.headers,
          host: upstream.host,
        },
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        proxyRes.pipe(res, { end: true });
      }
    );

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
  gatewayServer.listen(PUBLIC_PORT, '0.0.0.0', () => {
    console.log(`Single-port LAN gateway listening on 0.0.0.0:${PUBLIC_PORT} -> ${NOTEBOOK_UPSTREAM_URL}`);
  });
}

async function startServer() {
  console.log(`SQLite state store ready at ${SQLITE_DB_PATH}`);

  startLanDiscoveryBeacon();
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`CommServer internal API listening on 0.0.0.0:${PORT}`);
  });
  startSinglePortGateway();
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
