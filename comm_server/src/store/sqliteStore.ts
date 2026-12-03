import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';

export class SqliteStateStore {
  private db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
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
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS blocked_nodes (
        node_id TEXT PRIMARY KEY,
        node_name TEXT,
        reason TEXT,
        blocked_at INTEGER NOT NULL
      );
    `);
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

  upsertCloudNode(record: {
    id: string;
    label: string;
    wsUrl: string;
    token?: string;
    nodeId?: string | null;
    status?: string;
    lastError?: string | null;
  }): void {
    const stmt = this.db.prepare(`
      INSERT INTO cloud_nodes (id, label, ws_url, token, node_id, status, last_error, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        label = excluded.label,
        ws_url = excluded.ws_url,
        token = excluded.token,
        node_id = COALESCE(excluded.node_id, cloud_nodes.node_id),
        status = excluded.status,
        last_error = excluded.last_error
    `);
    stmt.run(
      record.id,
      record.label,
      record.wsUrl,
      record.token || '',
      record.nodeId ?? null,
      record.status || 'connecting',
      record.lastError ?? null,
      Date.now()
    );
  }

  updateCloudNodeState(
    id: string,
    state: { nodeId?: string | null; status: string; lastError?: string | null }
  ): void {
    const stmt = this.db.prepare(`
      UPDATE cloud_nodes
      SET node_id = COALESCE(?, node_id),
          status = ?,
          last_error = ?
      WHERE id = ?
    `);
    stmt.run(state.nodeId ?? null, state.status, state.lastError ?? null, id);
  }

  getCloudNodes(): Array<{
    id: string;
    label: string;
    wsUrl: string;
    token: string;
    nodeId: string | null;
    status: string;
    lastError: string | null;
    createdAt: number;
  }> {
    const rows = this.db
      .prepare(
        'SELECT id, label, ws_url, token, node_id, status, last_error, created_at FROM cloud_nodes ORDER BY created_at ASC'
      )
      .all() as Array<any>;
    return rows.map((r) => ({
      id: r.id,
      label: r.label,
      wsUrl: r.ws_url,
      token: r.token || '',
      nodeId: r.node_id || null,
      status: r.status,
      lastError: r.last_error || null,
      createdAt: r.created_at,
    }));
  }

  getCloudNode(id: string) {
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

  close(): void {
    this.db.close();
  }
}
