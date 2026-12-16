import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import type { CommandList, CommandListSummary, ConnectionInput, SavedConnection, SavedConnectionSummary } from '../../shared/types.js';

let db: Database.Database;

export function initDB(dataDir: string): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'semi-automatty.db');
  db = new Database(dbPath);
  db.pragma('journal_mode = WAL');

  db.exec(`
    CREATE TABLE IF NOT EXISTS command_lists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS connections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      connection_type TEXT NOT NULL DEFAULT 'ssh',
      host TEXT NOT NULL DEFAULT '',
      port INTEGER NOT NULL DEFAULT 22,
      username TEXT NOT NULL DEFAULT '',
      auth_method TEXT NOT NULL DEFAULT 'password',
      private_key TEXT,
      prompt_pattern TEXT,
      shell_path TEXT,
      working_dir TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // Migration: add new columns to existing tables
  const cols = db.prepare("PRAGMA table_info(connections)").all() as Array<{ name: string }>;
  const colNames = new Set(cols.map((c) => c.name));
  if (!colNames.has('connection_type')) {
    db.exec("ALTER TABLE connections ADD COLUMN connection_type TEXT NOT NULL DEFAULT 'ssh'");
  }
  if (!colNames.has('shell_path')) {
    db.exec("ALTER TABLE connections ADD COLUMN shell_path TEXT");
  }
  if (!colNames.has('working_dir')) {
    db.exec("ALTER TABLE connections ADD COLUMN working_dir TEXT");
  }
  if (!colNames.has('terminal_skin')) {
    db.exec("ALTER TABLE connections ADD COLUMN terminal_skin TEXT");
  }
  if (!colNames.has('host_key')) {
    db.exec("ALTER TABLE connections ADD COLUMN host_key TEXT");
  }

  console.log(`[db] Initialized at ${dbPath}`);
}

export function closeDB(): void {
  db?.close();
}

export function getAllLists(): CommandListSummary[] {
  const rows = db.prepare(
    'SELECT id, name, updated_at FROM command_lists ORDER BY updated_at DESC',
  ).all() as Array<{ id: number; name: string; updated_at: string }>;

  return rows.map((r) => ({ id: r.id, name: r.name, updatedAt: r.updated_at }));
}

export function getList(id: number): CommandList | undefined {
  const row = db.prepare(
    'SELECT id, name, content, created_at, updated_at FROM command_lists WHERE id = ?',
  ).get(id) as { id: number; name: string; content: string; created_at: string; updated_at: string } | undefined;

  if (!row) return undefined;
  return {
    id: row.id,
    name: row.name,
    content: row.content,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createList(name: string, content: string): CommandList {
  const result = db.prepare(
    'INSERT INTO command_lists (name, content) VALUES (?, ?)',
  ).run(name, content);

  return getList(Number(result.lastInsertRowid))!;
}

export function updateList(id: number, name: string, content: string): CommandList | undefined {
  const changes = db.prepare(
    "UPDATE command_lists SET name = ?, content = ?, updated_at = datetime('now') WHERE id = ?",
  ).run(name, content, id).changes;

  if (changes === 0) return undefined;
  return getList(id);
}

export function deleteList(id: number): boolean {
  const changes = db.prepare('DELETE FROM command_lists WHERE id = ?').run(id).changes;
  return changes > 0;
}

export function duplicateList(id: number, newName: string): CommandList | undefined {
  const original = getList(id);
  if (!original) return undefined;
  return createList(newName, original.content);
}

// --- Connections ---

interface ConnectionRow {
  id: number;
  name: string;
  connection_type: 'ssh' | 'local';
  host: string;
  port: number;
  username: string;
  auth_method: 'password' | 'privateKey';
  private_key: string | null;
  prompt_pattern: string | null;
  shell_path: string | null;
  working_dir: string | null;
  terminal_skin: string | null;
  host_key: string | null;
  created_at: string;
  updated_at: string;
}

/** A saved connection with what only the server uses: the key and the trusted host key. */
export interface StoredConnection extends SavedConnection {
  privateKey?: string;
  /** SHA256 fingerprint of the host key the operator trusted. */
  hostKey?: string;
}

function rowToConnection(row: ConnectionRow): StoredConnection {
  return {
    id: row.id,
    name: row.name,
    connectionType: row.connection_type,
    host: row.host,
    port: row.port,
    username: row.username,
    authMethod: row.auth_method,
    hasPrivateKey: row.private_key !== null,
    privateKey: row.private_key ?? undefined,
    promptPattern: row.prompt_pattern ?? undefined,
    shellPath: row.shell_path ?? undefined,
    workingDir: row.working_dir ?? undefined,
    terminalSkin: row.terminal_skin ?? undefined,
    hostKey: row.host_key ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** What the API may return: no secrets. */
export function publicConnection({ privateKey: _key, hostKey: _hostKey, ...conn }: StoredConnection): SavedConnection {
  return conn;
}

export function getAllConnections(): SavedConnectionSummary[] {
  const rows = db.prepare(
    'SELECT * FROM connections ORDER BY updated_at DESC',
  ).all() as ConnectionRow[];

  return rows.map((row) => {
    const { id, name, connectionType, host, username, authMethod, terminalSkin } = rowToConnection(row);
    return { id, name, connectionType, host, username, authMethod, terminalSkin };
  });
}

export function getConnection(id: number): StoredConnection | undefined {
  const row = db.prepare(
    'SELECT * FROM connections WHERE id = ?',
  ).get(id) as ConnectionRow | undefined;

  if (!row) return undefined;
  return rowToConnection(row);
}

function params(c: ConnectionInput) {
  return {
    name: c.name,
    connection_type: c.connectionType,
    host: c.host,
    port: c.port,
    username: c.username,
    auth_method: c.authMethod,
    private_key: c.authMethod === 'privateKey' ? c.privateKey ?? null : null,
    prompt_pattern: c.promptPattern ?? null,
    shell_path: c.shellPath ?? null,
    working_dir: c.workingDir ?? null,
    terminal_skin: c.terminalSkin ?? null,
  };
}

export function createConnection(input: ConnectionInput): StoredConnection {
  const result = db.prepare(
    `INSERT INTO connections (name, connection_type, host, port, username, auth_method, private_key, prompt_pattern, shell_path, working_dir, terminal_skin)
     VALUES (@name, @connection_type, @host, @port, @username, @auth_method, @private_key, @prompt_pattern, @shell_path, @working_dir, @terminal_skin)`,
  ).run(params(input));

  return getConnection(Number(result.lastInsertRowid))!;
}

/**
 * Updates a connection. A private key left out keeps the stored one (the
 * client never has it); switching to password authentication drops it. The
 * trusted host key is kept only while host and port stay the same.
 */
export function updateConnection(id: number, input: ConnectionInput): StoredConnection | undefined {
  const changes = db.prepare(
    `UPDATE connections SET
       name = @name, connection_type = @connection_type, username = @username, auth_method = @auth_method,
       private_key = CASE WHEN @auth_method = 'privateKey' THEN coalesce(@private_key, private_key) END,
       host_key = CASE WHEN host = @host AND port = @port THEN host_key END,
       host = @host, port = @port,
       prompt_pattern = @prompt_pattern, shell_path = @shell_path, working_dir = @working_dir,
       terminal_skin = @terminal_skin, updated_at = datetime('now')
     WHERE id = @id`,
  ).run({ ...params(input), id }).changes;

  if (changes === 0) return undefined;
  return getConnection(id);
}

/**
 * Trusts a host key for the address it was seen at. Returns false when the
 * connection no longer has that address (edited or deleted since): the key
 * says nothing about the new one.
 */
export function setHostKey(at: { id: number; host: string; port: number }, fingerprint: string): boolean {
  return db.prepare('UPDATE connections SET host_key = ? WHERE id = ? AND host = ? AND port = ?')
    .run(fingerprint, at.id, at.host, at.port).changes > 0;
}

export function deleteConnection(id: number): boolean {
  const changes = db.prepare('DELETE FROM connections WHERE id = ?').run(id).changes;
  return changes > 0;
}
