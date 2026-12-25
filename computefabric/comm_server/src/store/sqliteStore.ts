import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';

function deriveSecretKey(dbPath?: string): Buffer {
  const envSeed = (process.env.CF_PARAM_KEY || process.env.CF_CLUSTER_TOKEN || '').trim();
  if (envSeed) {
    return crypto.createHash('sha256').update(`cf-param-aes:${envSeed}`).digest();
  }
  const keyFile =
    dbPath && dbPath !== ':memory:'
      ? path.join(path.dirname(dbPath), '.cf_param.key')
      : null;
  if (keyFile) {
    try {
      if (fs.existsSync(keyFile)) {
        const stored = fs.readFileSync(keyFile, 'utf8').trim();
        if (stored) {
          return crypto.createHash('sha256').update(`cf-param-aes:${stored}`).digest();
        }
      }
      const generated = crypto.randomBytes(32).toString('hex');
      fs.writeFileSync(keyFile, `${generated}\n`, { mode: 0o600 });
      try {
        fs.chmodSync(keyFile, 0o600);
      } catch {
        // Windows ACLs handle user isolation
      }
      return crypto.createHash('sha256').update(`cf-param-aes:${generated}`).digest();
    } catch {
      // fall through to ephemeral in-memory random seed
    }
  }
  const ephemeral = crypto.randomBytes(32).toString('hex');
  return crypto.createHash('sha256').update(`cf-param-aes:${ephemeral}`).digest();
}

function encryptSecret(plain: string, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
}

function decryptSecret(stored: string, key: Buffer): string {
  if (!stored || !stored.startsWith('enc:v1:')) return stored;
  try {
    const parts = stored.split(':');
    const ivB64 = parts[2] || '';
    const tagB64 = parts[3] || '';
    const dataB64 = parts[4] || '';
    if (!ivB64 || !tagB64) return '';
    const iv = Buffer.from(ivB64, 'base64');
    const tag = Buffer.from(tagB64, 'base64');
    const data = Buffer.from(dataB64, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

export interface CloudNodeHooks {
  provider?: 'none' | 'aws-ec2' | 'custom';
  instanceId?: string;
  region?: string;
  securityGroupId?: string;
  wsPort?: number;
  resolveCmd?: string;
  preConnectCmd?: string;
  lastHookRunAt?: number | null;
  lastHookResult?: string | null;
}

export interface CloudNodeRecord {
  id: string;
  label: string;
  wsUrl: string;
  token: string;
  nodeId: string | null;
  status: string;
  lastError: string | null;
  hooks: CloudNodeHooks;
  createdAt: number;
}

export class SqliteStateStore {
  private db: DatabaseSync;
  private secretKey: Buffer;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.secretKey = deriveSecretKey(dbPath);
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      try {
        fs.chmodSync(dbPath, 0o600);
      } catch {
        // ignore on filesystems without POSIX mode bits
      }
    }
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.initSchema();
  }

  private initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS globals (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS global_imports (
        statement TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_history (
        task_id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL,
        node_name TEXT,
        status TEXT NOT NULL,
        duration_ms INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cloud_nodes (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        ws_url TEXT NOT NULL,
        token TEXT,
        node_id TEXT,
        status TEXT NOT NULL,
        last_error TEXT,
        hooks_json TEXT DEFAULT '{}',
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS blocked_nodes (
        node_id TEXT PRIMARY KEY,
        node_name TEXT,
        reason TEXT,
        blocked_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS node_tags (
        node_id TEXT PRIMARY KEY,
        tags_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS parameters (
        name TEXT PRIMARY KEY,
        value_stored TEXT NOT NULL,
        is_secret INTEGER NOT NULL DEFAULT 0,
        scope TEXT NOT NULL DEFAULT 'global',
        description TEXT DEFAULT '',
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ssm_commands (
        id TEXT PRIMARY KEY,
        target TEXT NOT NULL,
        mode TEXT NOT NULL,
        command TEXT NOT NULL,
        status TEXT NOT NULL,
        results_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS patch_baselines (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        packages_json TEXT NOT NULL,
        min_free_disk_gb REAL NOT NULL DEFAULT 1.0,
        enforce_python_minor INTEGER NOT NULL DEFAULT 1,
        is_active INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS patch_runs (
        id TEXT PRIMARY KEY,
        mode TEXT NOT NULL,
        target TEXT NOT NULL,
        canary INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        results_json TEXT NOT NULL,
        rollback_json TEXT,
        created_at INTEGER NOT NULL,
        finished_at INTEGER
      );
    `);

    // Safe schema migration for existing databases missing cloud_nodes.hooks_json
    const cloudCols = this.db.prepare('PRAGMA table_info(cloud_nodes)').all() as Array<{ name: string }>;
    if (!cloudCols.some((c) => c.name === 'hooks_json')) {
      this.db.exec("ALTER TABLE cloud_nodes ADD COLUMN hooks_json TEXT DEFAULT '{}';");
    }

    // Seed default patch baseline if none exists
    const existingBaseline = this.db.prepare('SELECT id FROM patch_baselines LIMIT 1').get();
    if (!existingBaseline) {
      const defaultPkgs = ['numpy', 'pandas', 'scikit-learn', 'cloudpickle', 'psutil', 'requests', 'ipython'];
      this.db
        .prepare(
          `INSERT INTO patch_baselines (id, name, packages_json, min_free_disk_gb, enforce_python_minor, is_active, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run('default', 'ComputeFabric Core Baseline', JSON.stringify(defaultPkgs), 1.0, 1, 1, Date.now());
    }
  }

  getOrCreateHeadId(): string {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get('head_id') as
      | { value: string }
      | undefined;
    if (row && row.value) return row.value;
    const generated = `head-${crypto.randomBytes(16).toString('hex')}`;
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('head_id', generated);
    return generated;
  }

  setVar(key: string, serializedValue: string): void {
    const stmt = this.db.prepare(`
      INSERT INTO globals (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `);
    stmt.run(key, serializedValue, Date.now());
  }

  setVarsBatch(fields: Record<string, string>): void {
    const entries = Object.entries(fields);
    if (entries.length === 0) return;

    const now = Date.now();
    const stmt = this.db.prepare(`
      INSERT INTO globals (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `);

    this.db.exec('BEGIN');
    try {
      for (const [k, v] of entries) {
        stmt.run(k, v, now);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  getVar(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM globals WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row ? row.value : null;
  }

  getAllVars(): Record<string, string> {
    const rows = this.db.prepare('SELECT key, value FROM globals').all() as Array<{
      key: string;
      value: string;
    }>;
    const out: Record<string, string> = {};
    for (const row of rows) {
      out[row.key] = row.value;
    }
    return out;
  }

  deleteVar(key: string): boolean {
    const result = this.db.prepare('DELETE FROM globals WHERE key = ?').run(key);
    return Number(result.changes) > 0;
  }

  clearVars(): void {
    this.db.exec('DELETE FROM globals;');
  }

  addImports(statements: string[]): void {
    if (statements.length === 0) return;
    const now = Date.now();
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO global_imports (statement, created_at) VALUES (?, ?)
    `);
    this.db.exec('BEGIN');
    try {
      for (const s of statements) {
        if (s.trim()) stmt.run(s, now);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  getImports(): string[] {
    const rows = this.db
      .prepare('SELECT statement FROM global_imports ORDER BY rowid ASC')
      .all() as Array<{ statement: string }>;
    return rows.map((r) => r.statement);
  }

  clearImports(): void {
    this.db.exec('DELETE FROM global_imports;');
  }

  recordTask(
    taskId: string,
    nodeId: string,
    nodeName: string,
    status: string,
    durationMs?: number
  ): void {
    const stmt = this.db.prepare(`
      INSERT INTO task_history (task_id, node_id, node_name, status, duration_ms, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(task_id) DO UPDATE SET
        status = excluded.status,
        duration_ms = excluded.duration_ms
    `);
    stmt.run(taskId, nodeId, nodeName, status, durationMs ?? null, Date.now());
  }

  private parseHooks(raw: unknown): CloudNodeHooks {
    if (!raw || typeof raw !== 'string') return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as CloudNodeHooks) : {};
    } catch {
      return {};
    }
  }

  upsertCloudNode(record: {
    id: string;
    label: string;
    wsUrl: string;
    token?: string;
    nodeId?: string | null;
    status?: string;
    lastError?: string | null;
    hooks?: CloudNodeHooks;
  }): void {
    const hooksJson = JSON.stringify(record.hooks || {});
    const stmt = this.db.prepare(`
      INSERT INTO cloud_nodes (id, label, ws_url, token, node_id, status, last_error, hooks_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        label = excluded.label,
        ws_url = excluded.ws_url,
        token = excluded.token,
        node_id = COALESCE(excluded.node_id, cloud_nodes.node_id),
        status = excluded.status,
        last_error = excluded.last_error,
        hooks_json = excluded.hooks_json
    `);
    const storedToken = record.token ? encryptSecret(record.token, this.secretKey) : '';
    stmt.run(
      record.id,
      record.label,
      record.wsUrl,
      storedToken,
      record.nodeId ?? null,
      record.status || 'connecting',
      record.lastError ?? null,
      hooksJson,
      Date.now()
    );
  }

  updateCloudNodeState(
    id: string,
    state: { nodeId?: string | null; status: string; lastError?: string | null }
  ): void {
    if (state.lastError !== undefined) {
      const stmt = this.db.prepare(`
        UPDATE cloud_nodes
        SET node_id = COALESCE(?, node_id),
            status = ?,
            last_error = ?
        WHERE id = ?
      `);
      stmt.run(state.nodeId ?? null, state.status, state.lastError, id);
    } else {
      const stmt = this.db.prepare(`
        UPDATE cloud_nodes
        SET node_id = COALESCE(?, node_id),
            status = ?
        WHERE id = ?
      `);
      stmt.run(state.nodeId ?? null, state.status, id);
    }
  }

  updateCloudNodeConfig(
    id: string,
    patch: {
      label?: string;
      wsUrl?: string;
      token?: string;
      hooks?: CloudNodeHooks;
    }
  ): CloudNodeRecord | null {
    const existing = this.getCloudNode(id);
    if (!existing) return null;
    const nextLabel = patch.label !== undefined ? patch.label : existing.label;
    const nextWsUrl = patch.wsUrl !== undefined ? patch.wsUrl : existing.wsUrl;
    const rawNextToken = patch.token !== undefined ? patch.token : existing.token;
    const nextToken = rawNextToken ? encryptSecret(rawNextToken, this.secretKey) : '';
    const nextHooks = patch.hooks !== undefined ? { ...existing.hooks, ...patch.hooks } : existing.hooks;
    this.db
      .prepare(
        `UPDATE cloud_nodes
         SET label = ?, ws_url = ?, token = ?, hooks_json = ?
         WHERE id = ?`
      )
      .run(nextLabel, nextWsUrl, nextToken, JSON.stringify(nextHooks), id);
    return this.getCloudNode(id);
  }

  getCloudNodes(): CloudNodeRecord[] {
    const rows = this.db
      .prepare(
        'SELECT id, label, ws_url, token, node_id, status, last_error, hooks_json, created_at FROM cloud_nodes ORDER BY created_at ASC'
      )
      .all() as Array<any>;
    return rows.map((r) => ({
      id: r.id,
      label: r.label,
      wsUrl: r.ws_url,
      token: r.token ? decryptSecret(r.token, this.secretKey) : '',
      nodeId: r.node_id || null,
      status: r.status,
      lastError: r.last_error || null,
      hooks: this.parseHooks(r.hooks_json),
      createdAt: r.created_at,
    }));
  }

  getCloudNode(id: string): CloudNodeRecord | null {
    return this.getCloudNodes().find((n) => n.id === id) || null;
  }

  deleteCloudNode(id: string): boolean {
    const result = this.db.prepare('DELETE FROM cloud_nodes WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  blockNode(nodeId: string, nodeName?: string, reason?: string): void {
    const stmt = this.db.prepare(`
      INSERT INTO blocked_nodes (node_id, node_name, reason, blocked_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(node_id) DO UPDATE SET
        node_name = excluded.node_name,
        reason = excluded.reason,
        blocked_at = excluded.blocked_at
    `);
    stmt.run(nodeId, nodeName || nodeId, reason || 'Removed by Head', Date.now());
  }

  unblockNode(nodeId: string): boolean {
    const result = this.db.prepare('DELETE FROM blocked_nodes WHERE node_id = ?').run(nodeId);
    return Number(result.changes) > 0;
  }

  isNodeBlocked(nodeId: string): boolean {
    const row = this.db.prepare('SELECT 1 FROM blocked_nodes WHERE node_id = ?').get(nodeId);
    return Boolean(row);
  }

  getBlockedNodes(): Array<{ nodeId: string; nodeName: string; reason: string; blockedAt: number }> {
    const rows = this.db
      .prepare('SELECT node_id, node_name, reason, blocked_at FROM blocked_nodes ORDER BY blocked_at DESC')
      .all() as Array<any>;
    return rows.map((r) => ({
      nodeId: r.node_id,
      nodeName: r.node_name || r.node_id,
      reason: r.reason || '',
      blockedAt: r.blocked_at,
    }));
  }

  // ── Systems Manager: Node Tags, Parameters, Run Command Audit ────────────

  setNodeTags(nodeId: string, tags: string[]): string[] {
    const clean = Array.from(
      new Set(
        (tags || [])
          .map((t) => String(t || '').trim())
          .filter(Boolean)
          .slice(0, 32)
      )
    );
    if (clean.length === 0) {
      this.db.prepare('DELETE FROM node_tags WHERE node_id = ?').run(nodeId);
      return [];
    }
    this.db
      .prepare(
        `INSERT INTO node_tags (node_id, tags_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(node_id) DO UPDATE SET tags_json = excluded.tags_json, updated_at = excluded.updated_at`
      )
      .run(nodeId, JSON.stringify(clean), Date.now());
    return clean;
  }

  getNodeTags(nodeId: string): string[] {
    const row = this.db.prepare('SELECT tags_json FROM node_tags WHERE node_id = ?').get(nodeId) as
      | { tags_json: string }
      | undefined;
    if (!row) return [];
    try {
      const parsed = JSON.parse(row.tags_json);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  getAllNodeTags(): Record<string, string[]> {
    const rows = this.db.prepare('SELECT node_id, tags_json FROM node_tags').all() as Array<any>;
    const out: Record<string, string[]> = {};
    for (const r of rows) {
      try {
        out[r.node_id] = JSON.parse(r.tags_json);
      } catch {
        out[r.node_id] = [];
      }
    }
    return out;
  }

  upsertParameter(param: {
    name: string;
    value: string;
    isSecret?: boolean;
    scope?: string;
    description?: string;
  }): void {
    const isSecret = param.isSecret ? 1 : 0;
    const stored = isSecret ? encryptSecret(param.value, this.secretKey) : param.value;
    this.db
      .prepare(
        `INSERT INTO parameters (name, value_stored, is_secret, scope, description, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           value_stored = excluded.value_stored,
           is_secret = excluded.is_secret,
           scope = excluded.scope,
           description = excluded.description,
           updated_at = excluded.updated_at`
      )
      .run(
        param.name.trim(),
        stored,
        isSecret,
        (param.scope || 'global').trim() || 'global',
        (param.description || '').trim(),
        Date.now()
      );
  }

  listParameters(includeSecretValues = false): Array<{
    name: string;
    value: string;
    isSecret: boolean;
    scope: string;
    description: string;
    updatedAt: number;
  }> {
    const rows = this.db
      .prepare(
        'SELECT name, value_stored, is_secret, scope, description, updated_at FROM parameters ORDER BY name ASC'
      )
      .all() as Array<any>;
    return rows.map((r) => {
      const isSecret = Boolean(r.is_secret);
      let val = r.value_stored;
      if (isSecret) {
        val = includeSecretValues ? decryptSecret(r.value_stored, this.secretKey) : '••••••••';
      }
      return {
        name: r.name,
        value: val,
        isSecret,
        scope: r.scope || 'global',
        description: r.description || '',
        updatedAt: r.updated_at,
      };
    });
  }

  getParameterValue(name: string): { name: string; value: string; isSecret: boolean; scope: string } | null {
    const row = this.db
      .prepare('SELECT name, value_stored, is_secret, scope FROM parameters WHERE name = ?')
      .get(name) as any;
    if (!row) return null;
    const isSecret = Boolean(row.is_secret);
    return {
      name: row.name,
      value: isSecret ? decryptSecret(row.value_stored, this.secretKey) : row.value_stored,
      isSecret,
      scope: row.scope || 'global',
    };
  }

  deleteParameter(name: string): boolean {
    const res = this.db.prepare('DELETE FROM parameters WHERE name = ?').run(name);
    return Number(res.changes) > 0;
  }

  saveSsmCommand(record: {
    id: string;
    target: string;
    mode: string;
    command: string;
    status: string;
    results: any[];
    createdAt?: number;
    finishedAt?: number | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO ssm_commands (id, target, mode, command, status, results_json, created_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           results_json = excluded.results_json,
           finished_at = excluded.finished_at`
      )
      .run(
        record.id,
        record.target,
        record.mode,
        record.command,
        record.status,
        JSON.stringify(record.results || []),
        record.createdAt || Date.now(),
        record.finishedAt ?? null
      );
  }

  getSsmCommands(limit = 25): Array<any> {
    const rows = this.db
      .prepare('SELECT * FROM ssm_commands ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<any>;
    return rows.map((r) => ({
      id: r.id,
      target: r.target,
      mode: r.mode,
      command: r.command,
      status: r.status,
      results: (() => {
        try {
          return JSON.parse(r.results_json);
        } catch {
          return [];
        }
      })(),
      createdAt: r.created_at,
      finishedAt: r.finished_at,
    }));
  }

  // ── Patch Manager: Baselines & Rollout Runs ──────────────────────────────

  upsertPatchBaseline(b: {
    id: string;
    name: string;
    packages: string[];
    minFreeDiskGB?: number;
    enforcePythonMinor?: boolean;
    isActive?: boolean;
  }): void {
    if (b.isActive) {
      this.db.exec('UPDATE patch_baselines SET is_active = 0;');
    }
    this.db
      .prepare(
        `INSERT INTO patch_baselines (id, name, packages_json, min_free_disk_gb, enforce_python_minor, is_active, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           packages_json = excluded.packages_json,
           min_free_disk_gb = excluded.min_free_disk_gb,
           enforce_python_minor = excluded.enforce_python_minor,
           is_active = excluded.is_active,
           updated_at = excluded.updated_at`
      )
      .run(
        b.id,
        b.name,
        JSON.stringify(b.packages || []),
        b.minFreeDiskGB ?? 1.0,
        b.enforcePythonMinor === false ? 0 : 1,
        b.isActive === false ? 0 : 1,
        Date.now()
      );
  }

  getPatchBaselines(): Array<{
    id: string;
    name: string;
    packages: string[];
    minFreeDiskGB: number;
    enforcePythonMinor: boolean;
    isActive: boolean;
    updatedAt: number;
  }> {
    const rows = this.db
      .prepare('SELECT * FROM patch_baselines ORDER BY is_active DESC, updated_at DESC')
      .all() as Array<any>;
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      packages: (() => {
        try {
          return JSON.parse(r.packages_json);
        } catch {
          return [];
        }
      })(),
      minFreeDiskGB: Number(r.min_free_disk_gb ?? 1.0),
      enforcePythonMinor: Boolean(r.enforce_python_minor),
      isActive: Boolean(r.is_active),
      updatedAt: r.updated_at,
    }));
  }

  getActivePatchBaseline() {
    const list = this.getPatchBaselines();
    return list.find((b) => b.isActive) || list[0] || null;
  }

  deletePatchBaseline(id: string): boolean {
    if (id === 'default') return false;
    const res = this.db.prepare('DELETE FROM patch_baselines WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  savePatchRun(run: {
    id: string;
    mode: string;
    target: string;
    canary: boolean;
    status: string;
    results: any[];
    rollback?: Record<string, any> | null;
    createdAt?: number;
    finishedAt?: number | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO patch_runs (id, mode, target, canary, status, results_json, rollback_json, created_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           results_json = excluded.results_json,
           rollback_json = COALESCE(excluded.rollback_json, patch_runs.rollback_json),
           finished_at = excluded.finished_at`
      )
      .run(
        run.id,
        run.mode,
        run.target,
        run.canary ? 1 : 0,
        run.status,
        JSON.stringify(run.results || []),
        run.rollback ? JSON.stringify(run.rollback) : null,
        run.createdAt || Date.now(),
        run.finishedAt ?? null
      );
  }

  getPatchRuns(limit = 25): Array<any> {
    const rows = this.db
      .prepare('SELECT * FROM patch_runs ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<any>;
    return rows.map((r) => ({
      id: r.id,
      mode: r.mode,
      target: r.target,
      canary: Boolean(r.canary),
      status: r.status,
      results: (() => {
        try {
          return JSON.parse(r.results_json);
        } catch {
          return [];
        }
      })(),
      rollback: (() => {
        try {
          return r.rollback_json ? JSON.parse(r.rollback_json) : null;
        } catch {
          return null;
        }
      })(),
      createdAt: r.created_at,
      finishedAt: r.finished_at,
    }));
  }

  getPatchRun(id: string) {
    const r = this.db.prepare('SELECT * FROM patch_runs WHERE id = ?').get(id) as any;
    if (!r) return null;
    return {
      id: r.id,
      mode: r.mode,
      target: r.target,
      canary: Boolean(r.canary),
      status: r.status,
      results: (() => {
        try {
          return JSON.parse(r.results_json);
        } catch {
          return [];
        }
      })(),
      rollback: (() => {
        try {
          return r.rollback_json ? JSON.parse(r.rollback_json) : null;
        } catch {
          return null;
        }
      })(),
      createdAt: r.created_at,
      finishedAt: r.finished_at,
    };
  }

  close(): void {
    this.db.close();
  }
}
