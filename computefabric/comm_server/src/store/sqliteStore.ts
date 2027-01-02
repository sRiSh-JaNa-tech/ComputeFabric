import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';

function deriveSecretKey(dbPath?: string): Buffer {
  const envSeed = (process.env.CF_PARAM_KEY || '').trim();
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

function deriveLegacyClusterSecretKey(): Buffer | null {
  const legacySeed = (process.env.CF_CLUSTER_TOKEN || '').trim();
  if (!legacySeed) return null;
  return crypto.createHash('sha256').update(`cf-param-aes:${legacySeed}`).digest();
}

function encryptSecret(plain: string, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
}

function decryptSecretWithKey(stored: string, key: Buffer): string | null {
  try {
    const parts = stored.split(':');
    const ivB64 = parts[2] || '';
    const tagB64 = parts[3] || '';
    const dataB64 = parts[4] || '';
    if (!ivB64 || !tagB64) return null;
    const iv = Buffer.from(ivB64, 'base64');
    const tag = Buffer.from(tagB64, 'base64');
    const data = Buffer.from(dataB64, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

function decryptSecret(stored: string, key: Buffer, legacyKey?: Buffer | null): string {
  if (!stored || !stored.startsWith('enc:v1:')) return stored;
  const primary = decryptSecretWithKey(stored, key);
  if (primary !== null) return primary;
  if (legacyKey && !legacyKey.equals(key)) {
    const fallback = decryptSecretWithKey(stored, legacyKey);
    if (fallback !== null) return fallback;
  }
  return '';
}

export interface CloudNodeHooks {
  provider?: 'none' | 'aws-ec2' | 'runpod' | 'vastai' | 'custom';
  instanceId?: string;
  providerId?: string;
  region?: string;
  securityGroupId?: string;
  wsPort?: number;
  resolveCmd?: string;
  preConnectCmd?: string;
  stopAction?: 'none' | 'stop-instance' | 'terminate-instance' | 'custom-stop';
  stopCmd?: string;
  idleShutdownMinutes?: number;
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
  private legacySecretKey: Buffer | null;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.secretKey = deriveSecretKey(dbPath);
    this.legacySecretKey = deriveLegacyClusterSecretKey();
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.initSchema();
    if (dbPath !== ':memory:') {
      for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
        try {
          if (fs.existsSync(f)) fs.chmodSync(f, 0o600);
        } catch {
          // ignore on filesystems without POSIX mode bits
        }
      }
    }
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
      CREATE TABLE IF NOT EXISTS experiments (
        id TEXT PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        description TEXT DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS experiment_runs (
        id TEXT PRIMARY KEY,
        experiment_id TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'running',
        node_id TEXT DEFAULT 'head',
        params_json TEXT DEFAULT '{}',
        tags_json TEXT DEFAULT '{}',
        notebook_path TEXT DEFAULT '',
        started_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS run_metrics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        key TEXT NOT NULL,
        step INTEGER NOT NULL DEFAULT 0,
        value REAL NOT NULL,
        ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_run_metrics_run_key ON run_metrics(run_id, key, step);
      CREATE TABLE IF NOT EXISTS run_artifacts (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        name TEXT NOT NULL,
        blob_id TEXT NOT NULL,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        sha256 TEXT DEFAULT '',
        mime_type TEXT DEFAULT 'application/octet-stream',
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS batch_jobs (
        batch_id TEXT PRIMARY KEY,
        total_items INTEGER NOT NULL,
        completed_items INTEGER NOT NULL DEFAULT 0,
        failed_items INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'running',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS batch_shards (
        batch_id TEXT NOT NULL,
        shard_index INTEGER NOT NULL,
        task_id TEXT NOT NULL,
        status TEXT NOT NULL,
        assigned_node_id TEXT DEFAULT '',
        node_name TEXT DEFAULT '',
        attempts INTEGER NOT NULL DEFAULT 1,
        result_json TEXT,
        error_text TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (batch_id, shard_index)
      );
      CREATE TABLE IF NOT EXISTS cloud_burst_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        provider TEXT NOT NULL,
        config_json TEXT NOT NULL DEFAULT '{}',
        idle_shutdown_minutes INTEGER NOT NULL DEFAULT 15,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        actor TEXT NOT NULL,
        role TEXT NOT NULL,
        action TEXT NOT NULL,
        target_node TEXT DEFAULT '',
        resource TEXT DEFAULT '',
        outcome TEXT NOT NULL DEFAULT 'ok',
        details_json TEXT DEFAULT '{}',
        prev_hash TEXT NOT NULL,
        entry_hash TEXT NOT NULL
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

  clearEphemeralSessionState(): { clearedVars: number; clearedImports: number } {
    const varsRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM globals').get() as { cnt?: number } | undefined;
    const impRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM global_imports').get() as { cnt?: number } | undefined;
    const clearedVars = Number(varsRow?.cnt || 0);
    const clearedImports = Number(impRow?.cnt || 0);
    if (clearedVars > 0) {
      this.db.exec('DELETE FROM globals;');
    }
    if (clearedImports > 0) {
      this.db.exec('DELETE FROM global_imports;');
    }
    if (clearedVars > 0 || clearedImports > 0) {
      try {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        this.db.exec('VACUUM;');
      } catch {
        // Best-effort compaction; ignore if locked or in-memory
      }
    }
    return { clearedVars, clearedImports };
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
      token: r.token ? decryptSecret(r.token, this.secretKey, this.legacySecretKey) : '',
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
        val = includeSecretValues
          ? decryptSecret(r.value_stored, this.secretKey, this.legacySecretKey)
          : '••••••••';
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
      value: isSecret
        ? decryptSecret(row.value_stored, this.secretKey, this.legacySecretKey)
        : row.value_stored,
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

  // ── Experiment Tracking (Local-First MLflow-Compatible Store) ────────────

  getOrCreateExperiment(name: string, description = ''): {
    id: string;
    name: string;
    description: string;
    createdAt: number;
  } {
    const cleanName = String(name || 'default').trim() || 'default';
    const existing = this.db
      .prepare('SELECT id, name, description, created_at FROM experiments WHERE name = ?')
      .get(cleanName) as any;
    if (existing) {
      return {
        id: existing.id,
        name: existing.name,
        description: existing.description || '',
        createdAt: existing.created_at,
      };
    }
    const id = `exp-${crypto.randomBytes(6).toString('hex')}`;
    const now = Date.now();
    this.db
      .prepare('INSERT INTO experiments (id, name, description, created_at) VALUES (?, ?, ?, ?)')
      .run(id, cleanName, String(description || ''), now);
    return { id, name: cleanName, description: String(description || ''), createdAt: now };
  }

  getExperimentByIdOrName(idOrName: string) {
    const q = String(idOrName || '').trim();
    if (!q) return null;
    const row = this.db
      .prepare('SELECT id, name, description, created_at FROM experiments WHERE id = ? OR name = ?')
      .get(q, q) as any;
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      description: row.description || '',
      createdAt: row.created_at,
    };
  }

  listExperiments(): Array<{
    id: string;
    name: string;
    description: string;
    createdAt: number;
    runCount: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT e.id, e.name, e.description, e.created_at,
                (SELECT COUNT(*) FROM experiment_runs r WHERE r.experiment_id = e.id) AS run_count
         FROM experiments e
         ORDER BY e.created_at DESC`
      )
      .all() as Array<any>;
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description || '',
      createdAt: r.created_at,
      runCount: Number(r.run_count || 0),
    }));
  }

  createExperimentRun(input: {
    experimentName?: string;
    experimentId?: string;
    name?: string;
    nodeId?: string;
    params?: Record<string, any>;
    tags?: Record<string, any>;
    notebookPath?: string;
  }) {
    const exp = input.experimentId
      ? this.getExperimentByIdOrName(input.experimentId) || this.getOrCreateExperiment(input.experimentName || 'default')
      : this.getOrCreateExperiment(input.experimentName || 'default');
    const id = `run-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    const now = Date.now();
    const runName = String(input.name || id).trim() || id;
    this.db
      .prepare(
        `INSERT INTO experiment_runs
         (id, experiment_id, name, status, node_id, params_json, tags_json, notebook_path, started_at, finished_at)
         VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?, NULL)`
      )
      .run(
        id,
        exp.id,
        runName,
        String(input.nodeId || 'head'),
        JSON.stringify(input.params || {}),
        JSON.stringify(input.tags || {}),
        String(input.notebookPath || ''),
        now
      );
    return this.getExperimentRun(id)!;
  }

  updateExperimentRun(
    runId: string,
    patch: {
      status?: string;
      name?: string;
      params?: Record<string, any>;
      tags?: Record<string, any>;
      finishedAt?: number | null;
    }
  ) {
    const existing = this.getExperimentRun(runId);
    if (!existing) return null;
    const nextStatus = patch.status !== undefined ? String(patch.status) : existing.status;
    const nextName = patch.name !== undefined ? String(patch.name) : existing.name;
    const nextParams = patch.params ? { ...existing.params, ...patch.params } : existing.params;
    const nextTags = patch.tags ? { ...existing.tags, ...patch.tags } : existing.tags;
    const nextFinished =
      patch.finishedAt !== undefined
        ? patch.finishedAt
        : ['finished', 'failed', 'killed'].includes(nextStatus) && !existing.finishedAt
          ? Date.now()
          : existing.finishedAt;
    this.db
      .prepare(
        `UPDATE experiment_runs
         SET status = ?, name = ?, params_json = ?, tags_json = ?, finished_at = ?
         WHERE id = ?`
      )
      .run(
        nextStatus,
        nextName,
        JSON.stringify(nextParams),
        JSON.stringify(nextTags),
        nextFinished ?? null,
        runId
      );
    return this.getExperimentRun(runId);
  }

  logRunMetrics(
    runId: string,
    metrics: Array<{ key: string; value: number; step?: number; ts?: number }>
  ): number {
    if (!Array.isArray(metrics) || metrics.length === 0) return 0;
    const stmt = this.db.prepare(
      'INSERT INTO run_metrics (run_id, key, step, value, ts) VALUES (?, ?, ?, ?, ?)'
    );
    const now = Date.now();
    let count = 0;
    for (const m of metrics) {
      const k = String(m.key || '').trim();
      const v = Number(m.value);
      if (!k || !Number.isFinite(v)) continue;
      stmt.run(runId, k, Math.trunc(Number(m.step ?? 0)), v, Number(m.ts || now));
      count++;
    }
    return count;
  }

  getRunMetrics(runId: string): Record<string, Array<{ step: number; value: number; ts: number }>> {
    const rows = this.db
      .prepare('SELECT key, step, value, ts FROM run_metrics WHERE run_id = ? ORDER BY step ASC, id ASC')
      .all(runId) as Array<any>;
    const out: Record<string, Array<{ step: number; value: number; ts: number }>> = {};
    for (const r of rows) {
      if (!out[r.key]) out[r.key] = [];
      out[r.key]!.push({ step: Number(r.step), value: Number(r.value), ts: Number(r.ts) });
    }
    return out;
  }

  addRunArtifact(input: {
    runId: string;
    name: string;
    blobId: string;
    sizeBytes?: number;
    sha256?: string;
    mimeType?: string;
  }) {
    const id = `art-${crypto.randomBytes(6).toString('hex')}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO run_artifacts (id, run_id, name, blob_id, size_bytes, sha256, mime_type, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.runId,
        String(input.name || 'artifact'),
        String(input.blobId || ''),
        Number(input.sizeBytes || 0),
        String(input.sha256 || ''),
        String(input.mimeType || 'application/octet-stream'),
        now
      );
    return {
      id,
      runId: input.runId,
      name: String(input.name || 'artifact'),
      blobId: String(input.blobId || ''),
      sizeBytes: Number(input.sizeBytes || 0),
      sha256: String(input.sha256 || ''),
      mimeType: String(input.mimeType || 'application/octet-stream'),
      createdAt: now,
    };
  }

  /**
   * Every blob id / SHA-256 that some run artifact still points at. Blob GC
   * treats anything outside this set as a collection candidate.
   */
  getReferencedBlobIds(): Set<string> {
    const rows = this.db
      .prepare('SELECT blob_id, sha256 FROM run_artifacts')
      .all() as Array<{ blob_id?: string | null; sha256?: string | null }>;
    const refs = new Set<string>();
    for (const r of rows) {
      const blobId = String(r.blob_id || '').trim().toLowerCase();
      const sha = String(r.sha256 || '').trim().toLowerCase();
      if (blobId) refs.add(blobId);
      if (sha) refs.add(sha);
    }
    // Shard results are not artifacts, but they can hold a blob reference a
    // paused batch still needs: map_parquet uploads shard inputs with put_blob
    // and never registers them in run_artifacts, and a shard function can hand
    // a blob ref back in result_json. Any SHA-256 in a result is a reference.
    const shards = this.db
      .prepare("SELECT result_json FROM batch_shards WHERE result_json IS NOT NULL")
      .all() as Array<{ result_json?: string | null }>;
    for (const row of shards) {
      const found = String(row.result_json || '').match(/[0-9a-fA-F]{64}/g);
      if (!found) continue;
      for (const sha of found) refs.add(sha.toLowerCase());
    }
    return refs;
  }

  getRunArtifacts(runId: string) {
    const rows = this.db
      .prepare('SELECT * FROM run_artifacts WHERE run_id = ? ORDER BY created_at DESC')
      .all(runId) as Array<any>;
    return rows.map((r) => ({
      id: r.id,
      runId: r.run_id,
      name: r.name,
      blobId: r.blob_id,
      sizeBytes: Number(r.size_bytes || 0),
      sha256: r.sha256 || '',
      mimeType: r.mime_type || 'application/octet-stream',
      createdAt: r.created_at,
    }));
  }

  getExperimentRun(runId: string) {
    const r = this.db
      .prepare(
        `SELECT r.*, e.name AS experiment_name
         FROM experiment_runs r
         LEFT JOIN experiments e ON e.id = r.experiment_id
         WHERE r.id = ?`
      )
      .get(runId) as any;
    if (!r) return null;
    const history = this.getRunMetrics(runId);
    const latestMetrics: Record<string, number> = {};
    for (const [k, pts] of Object.entries(history)) {
      if (pts.length > 0) latestMetrics[k] = pts[pts.length - 1]!.value;
    }
    return {
      id: r.id,
      experimentId: r.experiment_id,
      experimentName: r.experiment_name || 'default',
      name: r.name,
      status: r.status,
      nodeId: r.node_id || 'head',
      params: (() => {
        try {
          return JSON.parse(r.params_json || '{}');
        } catch {
          return {};
        }
      })(),
      tags: (() => {
        try {
          return JSON.parse(r.tags_json || '{}');
        } catch {
          return {};
        }
      })(),
      notebookPath: r.notebook_path || '',
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      metrics: latestMetrics,
      metricHistory: history,
      artifacts: this.getRunArtifacts(runId),
    };
  }

  listExperimentRuns(
    experimentIdOrName?: string,
    limit = 100,
    options: { status?: string; search?: string; tag?: string; offset?: number } = {}
  ) {
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (options.status) { conditions.push('status = ?'); params.push(options.status); }
    if (options.search) { conditions.push('(name LIKE ? OR params_json LIKE ?)'); params.push(`%${options.search}%`, `%${options.search}%`); }
    if (options.tag) {
      const sep = options.tag.indexOf(':');
      if (sep > 0) {
        const k = options.tag.slice(0, sep).trim();
        const v = options.tag.slice(sep + 1).trim();
        if (/^[A-Za-z0-9._-]{1,64}$/.test(k)) {
          conditions.push('CAST(json_extract(tags_json, ?) AS TEXT) = ?');
          params.push(`$."${k}"`, v);
        }
      }
    }
    const offset = Math.max(0, Math.trunc(options.offset || 0));
    const where = conditions.length ? ` AND ${conditions.join(' AND ')}` : '';
    const whereAll = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
    let rows: Array<any>;
    if (experimentIdOrName) {
      const exp = this.getExperimentByIdOrName(experimentIdOrName);
      if (!exp) return [];
      rows = this.db
        .prepare(`SELECT id FROM experiment_runs WHERE experiment_id = ?${where} ORDER BY started_at DESC LIMIT ? OFFSET ?`)
        .all(exp.id, ...params, limit, offset) as Array<any>;
    } else {
      rows = this.db
        .prepare(`SELECT id FROM experiment_runs${whereAll} ORDER BY started_at DESC LIMIT ? OFFSET ?`)
        .all(...params, limit, offset) as Array<any>;
    }
    return rows.map((r) => this.getExperimentRun(r.id)).filter(Boolean) as Array<NonNullable<ReturnType<SqliteStateStore['getExperimentRun']>>>;
  }

  deleteExperimentRun(runId: string): boolean {
    this.db.prepare('DELETE FROM run_metrics WHERE run_id = ?').run(runId);
    this.db.prepare('DELETE FROM run_artifacts WHERE run_id = ?').run(runId);
    const res = this.db.prepare('DELETE FROM experiment_runs WHERE id = ?').run(runId);
    return Number(res.changes) > 0;
  }

  // ── Fault-Tolerant Batch Job Checkpoints (cf.map resume) ─────────────────

  upsertBatchJob(input: {
    batchId: string;
    totalItems: number;
    completedItems: number;
    failedItems: number;
    status: string;
  }): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO batch_jobs (batch_id, total_items, completed_items, failed_items, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(batch_id) DO UPDATE SET
           total_items = excluded.total_items,
           completed_items = excluded.completed_items,
           failed_items = excluded.failed_items,
           status = excluded.status,
           updated_at = excluded.updated_at`
      )
      .run(
        input.batchId,
        input.totalItems,
        input.completedItems,
        input.failedItems,
        input.status,
        now,
        now
      );
  }

  saveBatchShard(input: {
    batchId: string;
    shardIndex: number;
    taskId: string;
    status: string;
    assignedNodeId?: string;
    nodeName?: string;
    attempts?: number;
    result?: any;
    errorText?: string | null;
  }): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO batch_shards
         (batch_id, shard_index, task_id, status, assigned_node_id, node_name, attempts, result_json, error_text, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(batch_id, shard_index) DO UPDATE SET
           task_id = excluded.task_id,
           status = excluded.status,
           assigned_node_id = excluded.assigned_node_id,
           node_name = excluded.node_name,
           attempts = excluded.attempts,
           result_json = excluded.result_json,
           error_text = excluded.error_text,
           updated_at = excluded.updated_at`
      )
      .run(
        input.batchId,
        input.shardIndex,
        input.taskId,
        input.status,
        input.assignedNodeId || '',
        input.nodeName || '',
        input.attempts ?? 1,
        input.result !== undefined ? JSON.stringify(input.result) : null,
        input.errorText ?? null,
        now
      );
  }

  getBatchJob(batchId: string) {
    const job = this.db.prepare('SELECT * FROM batch_jobs WHERE batch_id = ?').get(batchId) as any;
    if (!job) return null;
    const shardRows = this.db
      .prepare('SELECT * FROM batch_shards WHERE batch_id = ? ORDER BY shard_index ASC')
      .all(batchId) as Array<any>;
    return {
      batchId: job.batch_id,
      totalItems: Number(job.total_items),
      completedItems: Number(job.completed_items),
      failedItems: Number(job.failed_items),
      status: job.status,
      createdAt: job.created_at,
      updatedAt: job.updated_at,
      shards: shardRows.map((s) => ({
        shardIndex: Number(s.shard_index),
        taskId: s.task_id,
        status: s.status,
        assignedNodeId: s.assigned_node_id || '',
        nodeName: s.node_name || '',
        attempts: Number(s.attempts || 1),
        result: (() => {
          try {
            return s.result_json ? JSON.parse(s.result_json) : null;
          } catch {
            return null;
          }
        })(),
        errorText: s.error_text || null,
        updatedAt: s.updated_at,
      })),
    };
  }

  listBatchJobs(limit = 25) {
    const rows = this.db
      .prepare('SELECT * FROM batch_jobs ORDER BY updated_at DESC LIMIT ?')
      .all(limit) as Array<any>;
    return rows.map((j) => ({
      batchId: j.batch_id,
      totalItems: Number(j.total_items),
      completedItems: Number(j.completed_items),
      failedItems: Number(j.failed_items),
      status: j.status,
      createdAt: j.created_at,
      updatedAt: j.updated_at,
    }));
  }

  // ── Cloud GPU Burst Templates ────────────────────────────────────────────

  upsertBurstTemplate(input: {
    id?: string;
    name: string;
    provider: string;
    config?: Record<string, any>;
    idleShutdownMinutes?: number;
  }) {
    const id = (input.id && String(input.id).trim()) || `burst-${crypto.randomBytes(5).toString('hex')}`;
    const now = Date.now();
    const idleMin = Math.max(0, Math.min(1440, Number(input.idleShutdownMinutes ?? 15)));
    this.db
      .prepare(
        `INSERT INTO cloud_burst_templates (id, name, provider, config_json, idle_shutdown_minutes, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           provider = excluded.provider,
           config_json = excluded.config_json,
           idle_shutdown_minutes = excluded.idle_shutdown_minutes`
      )
      .run(
        id,
        String(input.name || id).trim(),
        String(input.provider || 'aws-ec2').trim().toLowerCase(),
        JSON.stringify(input.config || {}),
        idleMin,
        now
      );
    return this.getBurstTemplate(id)!;
  }

  getBurstTemplate(id: string) {
    const r = this.db
      .prepare('SELECT * FROM cloud_burst_templates WHERE id = ? OR name = ?')
      .get(id, id) as any;
    if (!r) return null;
    return {
      id: r.id,
      name: r.name,
      provider: r.provider,
      config: (() => {
        try {
          return JSON.parse(r.config_json || '{}');
        } catch {
          return {};
        }
      })(),
      idleShutdownMinutes: Number(r.idle_shutdown_minutes || 0),
      createdAt: r.created_at,
    };
  }

  listBurstTemplates() {
    const rows = this.db
      .prepare('SELECT * FROM cloud_burst_templates ORDER BY created_at DESC')
      .all() as Array<any>;
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      provider: r.provider,
      config: (() => {
        try {
          return JSON.parse(r.config_json || '{}');
        } catch {
          return {};
        }
      })(),
      idleShutdownMinutes: Number(r.idle_shutdown_minutes || 0),
      createdAt: r.created_at,
    }));
  }

  deleteBurstTemplate(id: string): boolean {
    const res = this.db.prepare('DELETE FROM cloud_burst_templates WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  // ── Tamper-Evident Hash-Chained Audit Log ────────────────────────────────

  private computeAuditHash(
    prevHash: string,
    ts: number,
    actor: string,
    role: string,
    action: string,
    targetNode: string,
    resource: string,
    outcome: string,
    detailsJson: string
  ): string {
    return crypto
      .createHash('sha256')
      .update(
        `${prevHash}|${ts}|${actor}|${role}|${action}|${targetNode}|${resource}|${outcome}|${detailsJson}`
      )
      .digest('hex');
  }

  appendAuditEvent(input: {
    actor: string;
    role: string;
    action: string;
    targetNode?: string;
    resource?: string;
    outcome?: string;
    details?: Record<string, any>;
  }) {
    const last = this.db
      .prepare('SELECT entry_hash FROM audit_events ORDER BY seq DESC LIMIT 1')
      .get() as { entry_hash?: string } | undefined;
    const prevHash = last?.entry_hash || 'GENESIS';
    const ts = Date.now();
    const actor = String(input.actor || 'system');
    const role = String(input.role || 'system');
    const action = String(input.action || 'unknown');
    const targetNode = String(input.targetNode || '');
    const resource = String(input.resource || '');
    const outcome = String(input.outcome || 'ok');
    const detailsJson = JSON.stringify(input.details || {});
    const entryHash = this.computeAuditHash(
      prevHash,
      ts,
      actor,
      role,
      action,
      targetNode,
      resource,
      outcome,
      detailsJson
    );
    const res = this.db
      .prepare(
        `INSERT INTO audit_events
         (ts, actor, role, action, target_node, resource, outcome, details_json, prev_hash, entry_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(ts, actor, role, action, targetNode, resource, outcome, detailsJson, prevHash, entryHash);
    return {
      seq: Number(res.lastInsertRowid),
      ts,
      actor,
      role,
      action,
      targetNode,
      resource,
      outcome,
      details: input.details || {},
      prevHash,
      entryHash,
    };
  }

  listAuditEvents(limit = 100, actionFilter?: string) {
    const rows = actionFilter
      ? (this.db
          .prepare('SELECT * FROM audit_events WHERE action = ? ORDER BY seq DESC LIMIT ?')
          .all(actionFilter, limit) as Array<any>)
      : (this.db.prepare('SELECT * FROM audit_events ORDER BY seq DESC LIMIT ?').all(limit) as Array<any>);
    return rows.map((r) => ({
      seq: Number(r.seq),
      ts: Number(r.ts),
      actor: r.actor,
      role: r.role,
      action: r.action,
      targetNode: r.target_node || '',
      resource: r.resource || '',
      outcome: r.outcome || 'ok',
      details: (() => {
        try {
          return JSON.parse(r.details_json || '{}');
        } catch {
          return {};
        }
      })(),
      prevHash: r.prev_hash,
      entryHash: r.entry_hash,
    }));
  }

  verifyAuditChain(): { valid: boolean; checked: number; brokenAtSeq: number | null; headHash: string } {
    const rows = this.db.prepare('SELECT * FROM audit_events ORDER BY seq ASC').all() as Array<any>;
    let expectedPrev = 'GENESIS';
    let checked = 0;
    for (const r of rows) {
      checked++;
      const expectedHash = this.computeAuditHash(
        expectedPrev,
        Number(r.ts),
        String(r.actor),
        String(r.role),
        String(r.action),
        String(r.target_node || ''),
        String(r.resource || ''),
        String(r.outcome || 'ok'),
        String(r.details_json || '{}')
      );
      if (r.prev_hash !== expectedPrev || r.entry_hash !== expectedHash) {
        return {
          valid: false,
          checked,
          brokenAtSeq: Number(r.seq),
          headHash: expectedPrev,
        };
      }
      expectedPrev = r.entry_hash;
    }
    return { valid: true, checked, brokenAtSeq: null, headHash: expectedPrev };
  }

  close(): void {
    this.db.close();
  }
}
