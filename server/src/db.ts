import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import type { CommandList, CommandListSummary, SavedConnection, SavedConnectionSummary } from '../../shared/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '../../data');
const DB_PATH = path.join(DATA_DIR, 'semi-automatty.db');

let db: Database.Database;

export function initDB(): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  db = new Database(DB_PATH);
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

  console.log(`[db] Initialized at ${DB_PATH}`);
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
  connection_type: string;
  host: string;
  port: number;
  username: string;
  auth_method: string;
  private_key: string | null;
  prompt_pattern: string | null;
  shell_path: string | null;
  working_dir: string | null;
  terminal_skin: string | null;
  created_at: string;
  updated_at: string;
}

function rowToConnection(row: ConnectionRow): SavedConnection {
  return {
    id: row.id,
    name: row.name,
    connectionType: row.connection_type as 'ssh' | 'local',
    host: row.host,
    port: row.port,
    username: row.username,
    authMethod: row.auth_method as 'password' | 'privateKey',
    privateKey: row.private_key ?? undefined,
    promptPattern: row.prompt_pattern ?? undefined,
    shellPath: row.shell_path ?? undefined,
    workingDir: row.working_dir ?? undefined,
    terminalSkin: row.terminal_skin ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getAllConnections(): SavedConnectionSummary[] {
  const rows = db.prepare(
    'SELECT id, name, connection_type, host, username FROM connections ORDER BY updated_at DESC',
  ).all() as Array<{ id: number; name: string; connection_type: string; host: string; username: string }>;

  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    connectionType: r.connection_type as 'ssh' | 'local',
    host: r.host,
    username: r.username,
  }));
}

export function getConnection(id: number): SavedConnection | undefined {
  const row = db.prepare(
    'SELECT * FROM connections WHERE id = ?',
  ).get(id) as ConnectionRow | undefined;

  if (!row) return undefined;
  return rowToConnection(row);
}

export function createConnection(
  name: string, connectionType: string, host: string, port: number, username: string,
  authMethod: string, privateKey?: string, promptPattern?: string,
  shellPath?: string, workingDir?: string, terminalSkin?: string,
): SavedConnection {
  const result = db.prepare(
    'INSERT INTO connections (name, connection_type, host, port, username, auth_method, private_key, prompt_pattern, shell_path, working_dir, terminal_skin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(name, connectionType, host, port, username, authMethod, privateKey ?? null, promptPattern ?? null, shellPath ?? null, workingDir ?? null, terminalSkin ?? null);

  return getConnection(Number(result.lastInsertRowid))!;
}

export function updateConnection(
  id: number, name: string, connectionType: string, host: string, port: number, username: string,
  authMethod: string, privateKey?: string, promptPattern?: string,
  shellPath?: string, workingDir?: string, terminalSkin?: string,
): SavedConnection | undefined {
  const changes = db.prepare(
    "UPDATE connections SET name = ?, connection_type = ?, host = ?, port = ?, username = ?, auth_method = ?, private_key = ?, prompt_pattern = ?, shell_path = ?, working_dir = ?, terminal_skin = ?, updated_at = datetime('now') WHERE id = ?",
  ).run(name, connectionType, host, port, username, authMethod, privateKey ?? null, promptPattern ?? null, shellPath ?? null, workingDir ?? null, terminalSkin ?? null, id).changes;

  if (changes === 0) return undefined;
  return getConnection(id);
}

export function deleteConnection(id: number): boolean {
  const changes = db.prepare('DELETE FROM connections WHERE id = ?').run(id).changes;
  return changes > 0;
}
