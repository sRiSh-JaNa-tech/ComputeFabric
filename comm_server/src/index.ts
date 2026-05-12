import express from 'express';
import { Request, Response } from 'express';
import http from 'http';
import WebSocket from 'ws';
import fs from 'fs';
import dotenv from 'dotenv';
import cors from 'cors';
import { createClient } from 'redis';

import ITask from './schema/Task';

dotenv.config();

// ── Redis client (Upstash) ────────────────────────────────────────────────────
const redisClient = createClient({
  url: process.env.REDIS_URL
});
redisClient.on('error', (err) => console.error('Redis Client Error:', err));

const GLOBALS_KEY = 'cf:globals'; // Redis hash key for all shared variables

const app = express();
app.use(cors());
app.use(express.json());
const server = http.createServer(app);

const wss = new WebSocket.Server({ server });
const PORT=5380;

const nodes: Record<string, any> = {};
const browsers = new Set<WebSocket>();
const globalImports = new Set<string>();

function sendToNode(nodeId: string, message: ITask) {
  const node = nodes[nodeId];

  if (!node) {
    console.log("Node not found:", nodeId);
    return;
  }

  if (node.ws.readyState === WebSocket.OPEN) {
    node.ws.send(JSON.stringify(message));
    console.log("Sent to", nodeId, message);
    return true;
  } else {
    console.log("Connection not open for:", nodeId);
    return false;
  }
}


app.get("/", (req, res) => {
  res.send("Heart Server Running");
});

app.get("/health", (req, res) => {
  res.json({ status: "ok" });
});

app.get("/available", async (req: Request, res: Response) => {
  try {
    const activeNodes = Object.keys(nodes);
    
    if (activeNodes.length === 0) {
      res.json({ status: "success", agents: [] });
      return;
    }

    const fetchId = "live-" + Date.now() + "-" + Math.random().toString(36).substring(7);

    const currentTime = Date.now();

    // Broadcast live spec request to all connected agents (throttled to 45s)
    activeNodes.forEach(id => {
      if (nodes[id]) {
        if (!nodes[id].lastSpecRequestTime || (currentTime - nodes[id].lastSpecRequestTime > 45000)) {
          nodes[id].expectedSpecTask = fetchId;
          nodes[id].liveSpecsResult = null;
          nodes[id].lastSpecRequestTime = currentTime;
          sendToNode(id, {
            type: "specs",
            taskId: fetchId,
            payload: null
          });
        }
      }
    });

    // Wait asynchronously for agents to compute and return live specs (max 3500ms)
    const timeout = 3500;
    const interval = 50;
    let elapsed = 0;

    await new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        elapsed += interval;
        let allDone = true;
        
        for (const id of activeNodes) {
          if (nodes[id] && nodes[id].expectedSpecTask === fetchId && !nodes[id].liveSpecsResult) {
            allDone = false;
            break;
          }
        }

        if (allDone || elapsed >= timeout) {
          clearInterval(timer);
          resolve();
        }
      }, interval);
    });

    // Compile results
    const availableNodes = activeNodes.map(id => ({
      nodeId: id,
      lastSeen: nodes[id]?.lastSeen || Date.now(),
      // Prioritize the freshly minted live specs, fallback to registration cache if they timed out
      specs: nodes[id]?.liveSpecsResult || nodes[id]?.specs || null
    }));

    res.json({
      status: "success",
      agents: availableNodes
    });
    return;
  } catch (err) {
    res.status(500).json({ error: "Internal server error" });
    return;
  }
});


app.post("/execute", async (req: Request, res: Response) => {
  try {
    const { type, nodeId, taskId, payload } = req.body;
    const message = {
      type: type,
      taskId: taskId,
      payload: payload
    };

    if (!nodes[nodeId]) {
      res.status(404).json({ error: "Node not found" });
      return;
    }

    nodes[nodeId].expectedExecuteTask = taskId;
    nodes[nodeId].executeResult = null;

    const sent = sendToNode(nodeId, message);
    if (!sent) {
      res.status(500).json({ error: "Failed to send to node" });
      return;
    }

    // Wait for result
    const timeout = 50000; // 50s for execution
    const interval = 100;
    let elapsed = 0;

    await new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        elapsed += interval;
        if ((nodes[nodeId] && nodes[nodeId].executeResult) || elapsed >= timeout) {
          clearInterval(timer);
          resolve();
        }
      }, interval);
    });

    if (nodes[nodeId] && nodes[nodeId].executeResult) {
      res.json(nodes[nodeId].executeResult);
      nodes[nodeId].executeResult = null; // Clear after use
    } else {
      res.status(408).json({ error: "Execution timed out" });
    }
  } catch (err) {
    res.status(500).json({ error: "Internal server error" });
  }
});

app.post("/interrupt", async (req: Request, res: Response) => {
  try {
    const { nodeId } = req.body;
    if (!nodes[nodeId]) {
      res.status(404).json({ error: "Node not found" });
      return;
    }
    sendToNode(nodeId, {
      type: "interrupt",
      taskId: "interrupt-" + Date.now(),
      payload: null
    });
    res.json({ status: "success" });
  } catch (err) {
    res.status(500).json({ error: "Internal server error" });
  }
});


// ── Global Variable Cache (Upstash Redis) ────────────────────────────────────

/**
 * PUT /vars/set
 * Body: { key: string, value: any }
 * Called by the Notebook to store a shared variable.
 */
app.put('/vars/set', async (req: Request, res: Response) => {
  try {
    const { key, value } = req.body;

    if (!key) {
      res.status(400).json({ status: 'error', message: 'key is required' });
      return;
    }

    // Serialize non-string values so anything can be stored
    const serialized = typeof value === 'string' ? value : JSON.stringify(value);
    await redisClient.hSet(GLOBALS_KEY, key, serialized);

    res.json({ status: 'success', key });
  } catch (err) {
    console.error('vars/set error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * PUT /vars/batch
 * Body: { vars: Record<string, any> }
 * Called by the Notebook after each cell execution to push the full
 * kernel_globals snapshot in a single Redis HSET call.
 */
app.put('/vars/batch', async (req: Request, res: Response) => {
  try {
    const { vars } = req.body as { vars: Record<string, any> };

    if (!vars || typeof vars !== 'object' || Object.keys(vars).length === 0) {
      res.status(400).json({ status: 'error', message: 'vars object is required and must not be empty' });
      return;
    }

    // Build flat field-value array for a single HSET call
    const fields: Record<string, string> = {};
    for (const [k, v] of Object.entries(vars)) {
      fields[k] = typeof v === 'string' ? v : JSON.stringify(v);
    }

    await redisClient.hSet(GLOBALS_KEY, fields);

    // Broadcast updated vars to all connected agents via WebSocket
    const syncMsg = JSON.stringify({
      type: 'var_sync',
      taskId: 'var-sync-' + Date.now(),
      payload: { vars }  // send the original (already deserialized) values
    });
    let broadcastCount = 0;
    for (const nodeId in nodes) {
      if (nodes[nodeId].ws?.readyState === WebSocket.OPEN) {
        nodes[nodeId].ws.send(syncMsg);
        broadcastCount++;
      }
    }
    console.log(`var_sync broadcast to ${broadcastCount} agent(s): ${Object.keys(vars).join(', ')}`);

    res.json({ status: 'success', count: Object.keys(vars).length, broadcast: broadcastCount });
  } catch (err) {
    console.error('vars/batch error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});



/**
 * GET /vars/get/:key
 * Called by Agents to fetch a shared variable by name.
 */
app.get('/vars/get/:key', async (req: Request<{ key: string }>, res: Response) => {
  try {
    const { key } = req.params;
    const raw = await redisClient.hGet(GLOBALS_KEY, key);

    if (raw === null || raw === undefined) {
      res.status(404).json({ status: 'not_found', key });
      return;
    }

    // Try to parse JSON; return raw string if not valid JSON
    let value: any;
    try { value = JSON.parse(raw); } catch { value = raw; }

    res.json({ status: 'found', key, value });
  } catch (err) {
    console.error('vars/get error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * GET /vars/list
 * Returns all cached global variables (keys + deserialized values).
 */
app.get('/vars/list', async (_req: Request, res: Response) => {
  try {
    const raw = await redisClient.hGetAll(GLOBALS_KEY);

    // Deserialize every value
    const vars: Record<string, any> = {};
    for (const [k, v] of Object.entries(raw)) {
      try { vars[k] = JSON.parse(v); } catch { vars[k] = v; }
    }

    res.json({ status: 'success', vars });
  } catch (err) {
    console.error('vars/list error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * DELETE /vars/delete/:key
 * Removes a single variable from the global cache.
 */
app.delete('/vars/delete/:key', async (req: Request<{ key: string }>, res: Response) => {
  try {
    const { key } = req.params;
    const deleted = await redisClient.hDel(GLOBALS_KEY, key);

    if (deleted === 0) {
      res.status(404).json({ status: 'not_found', key });
      return;
    }

    res.json({ status: 'success', key });
  } catch (err) {
    console.error('vars/delete error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * DELETE /vars/clear
 * Wipes the entire cf:globals hash from Redis.
 * Called automatically by the Notebook on shutdown (atexit / SIGTERM / SIGINT).
 */
app.delete('/vars/clear', async (_req: Request, res: Response) => {
  try {
    await redisClient.del(GLOBALS_KEY);
    console.log('Global variable cache cleared (notebook shutdown).');
    res.json({ status: 'success', message: 'All global variables cleared' });
  } catch (err) {
    console.error('vars/clear error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});


wss.on("connection", (ws) => {
  console.log("Agent connected");

  ws.on("message", (msg) => {
    try {
      const data = JSON.parse(msg.toString());

      if (data.type === "register") {
        nodes[data.nodeId] = { ws, lastSeen: Date.now(), specs: null };
        console.log("Node registered:", data.nodeId);
        
        // Automatically request specs on connection
        sendToNode(data.nodeId, {
          type: "specs",
          taskId: "get-specs-on-register",
          payload: null
        });

        // Sync existing global imports to the new node
        if (globalImports.size > 0) {
          console.log(`Syncing ${globalImports.size} existing imports to new node ${data.nodeId}`);
          sendToNode(data.nodeId, {
            type: "import_sync",
            taskId: "initial-sync-" + Date.now(),
            payload: {
              imports: Array.from(globalImports).join('\n')
            }
          });
        }

        // Send current cached variables to the newly connected agent
        redisClient.hGetAll(GLOBALS_KEY).then((raw) => {
          if (Object.keys(raw).length === 0) return;
          const vars: Record<string, any> = {};
          for (const [k, v] of Object.entries(raw)) {
            try { vars[k] = JSON.parse(v); } catch { vars[k] = v; }
          }
          if (nodes[data.nodeId]?.ws?.readyState === WebSocket.OPEN) {
            nodes[data.nodeId].ws.send(JSON.stringify({
              type: 'var_sync',
              taskId: 'var-sync-initial-' + Date.now(),
              payload: { vars }
            }));
            console.log(`Sent ${Object.keys(vars).length} cached var(s) to new agent ${data.nodeId}`);
          }
        }).catch(() => {});
      }

      if (data.type === "register_browser") {
        browsers.add(ws);
        console.log("Browser registered for live updates.");
      }

      if (data.type === "heartbeat") {
        if (nodes[data.nodeId]) {
          nodes[data.nodeId].lastSeen = Date.now();
        }
      }

      if (data.type === "specs_result") {
        if (nodes[data.nodeId]) {
          nodes[data.nodeId].specs = data.specs; // Update long-term cache
          
          // If this result matches a live API request block, attach it for immediate response
          if (data.taskId && nodes[data.nodeId].expectedSpecTask === data.taskId) {
            nodes[data.nodeId].liveSpecsResult = data.specs;
          }
          
          console.log(`Live specs synced for ${data.nodeId}`);
        }
      }

      if (data.type === "execute_result") {
        if (nodes[data.nodeId] && nodes[data.nodeId].expectedExecuteTask === data.taskId) {
          nodes[data.nodeId].executeResult = {
            output: data.output,
            error: data.error,
            images: data.images
          };
          console.log(`Execution result received for ${data.nodeId}`);
        }
      }

      if (data.type === "execute_output") {
        // Relay live output to all connected browsers
        const relayMsg = JSON.stringify(data);
        browsers.forEach(browser => {
          if (browser.readyState === WebSocket.OPEN) {
            browser.send(relayMsg);
          }
        });
      }

      if (data.type === "result") {
        console.log(`Task result received for ${data.nodeId}:`, data.result);
      }

      if (data.type === "broadcast_imports" && data.imports) {
        console.log(`Broadcasting imports from ${data.nodeId}...`);
        
        // Track the imports globally
        const newImports = data.imports.split('\n').filter((i: string) => i.trim() !== '');
        newImports.forEach((imp: string) => globalImports.add(imp));

        for (const id in nodes) {
          if (id !== data.nodeId) { // Skip sender
            sendToNode(id, {
              type: "import_sync",
              taskId: "sync-" + Date.now(),
              payload: {
                imports: data.imports
              }
            });
          }
        }
      }

    } catch (err) {
      console.error("Invalid JSON or error:", err);
    }
  });

  ws.on("close", () => {
    console.log("Connection closed");
    browsers.delete(ws);

    for (const id in nodes) {
      if (nodes[id].ws === ws) {
        delete nodes[id];
        console.log("Removed node:", id);
      }
    }
  });
});

// setInterval(() => {
//     sendToNode("node-1", {
//         type: "task",
//         taskId: "task-123",
//         payload: {
//             operation: "multiply",
//             value: 5
//         }
//     });
//   }, 5000);

async function startServer() {
  await redisClient.connect();
  console.log('Connected to Upstash Redis');

  server.listen(PORT, () => {
    console.log(`Server running on ${PORT}`);
  });
}

startServer();