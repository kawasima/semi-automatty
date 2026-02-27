import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// db.ts initializes on import via initDB(), so we set up a temp data dir first
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEST_DATA_DIR = path.join(__dirname, '../../data-test');

// Override data dir by setting env before import
// Instead, we directly call initDB after ensuring the directory
beforeAll(() => {
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
});

afterAll(() => {
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

// Since db.ts uses a hardcoded path, we test through the module directly.
// We import lazily after setup.
import {
  initDB,
  getAllLists,
  getList,
  createList,
  updateList,
  deleteList,
  duplicateList,
  getAllConnections,
  getConnection,
  createConnection,
  updateConnection,
  deleteConnection,
} from '../db.js';

describe('db - command lists', () => {
  beforeAll(() => {
    initDB();
  });

  it('starts with no lists or has existing lists', () => {
    const lists = getAllLists();
    expect(Array.isArray(lists)).toBe(true);
  });

  it('creates a command list', () => {
    const list = createList('Test List', 'echo hello\necho world');
    expect(list.id).toBeGreaterThan(0);
    expect(list.name).toBe('Test List');
    expect(list.content).toBe('echo hello\necho world');
    expect(list.createdAt).toBeDefined();
    expect(list.updatedAt).toBeDefined();
  });

  it('retrieves a command list by id', () => {
    const created = createList('Get Test', 'ls -la');
    const fetched = getList(created.id);
    expect(fetched).toBeDefined();
    expect(fetched!.name).toBe('Get Test');
    expect(fetched!.content).toBe('ls -la');
  });

  it('returns undefined for non-existent id', () => {
    const result = getList(999999);
    expect(result).toBeUndefined();
  });

  it('lists all command lists', () => {
    const before = getAllLists().length;
    createList('List A', '');
    createList('List B', '');
    const after = getAllLists();
    expect(after.length).toBeGreaterThanOrEqual(before + 2);
  });

  it('updates a command list', () => {
    const created = createList('Before', 'old content');
    const updated = updateList(created.id, 'After', 'new content');
    expect(updated).toBeDefined();
    expect(updated!.name).toBe('After');
    expect(updated!.content).toBe('new content');
  });

  it('returns undefined when updating non-existent id', () => {
    const result = updateList(999999, 'x', 'y');
    expect(result).toBeUndefined();
  });

  it('deletes a command list', () => {
    const created = createList('To Delete', '');
    expect(deleteList(created.id)).toBe(true);
    expect(getList(created.id)).toBeUndefined();
  });

  it('returns false when deleting non-existent id', () => {
    expect(deleteList(999999)).toBe(false);
  });

  it('duplicates a command list', () => {
    const original = createList('Original', '# commands\nls');
    const copy = duplicateList(original.id, 'Copy of Original');
    expect(copy).toBeDefined();
    expect(copy!.name).toBe('Copy of Original');
    expect(copy!.content).toBe('# commands\nls');
    expect(copy!.id).not.toBe(original.id);
  });

  it('returns undefined when duplicating non-existent id', () => {
    const result = duplicateList(999999, 'nope');
    expect(result).toBeUndefined();
  });
});

describe('db - connections', () => {
  it('creates a connection', () => {
    const conn = createConnection(
      'prod-server', 'ssh', 'example.com', 22, 'deploy', 'password',
    );
    expect(conn.id).toBeGreaterThan(0);
    expect(conn.name).toBe('prod-server');
    expect(conn.connectionType).toBe('ssh');
    expect(conn.host).toBe('example.com');
    expect(conn.port).toBe(22);
    expect(conn.username).toBe('deploy');
    expect(conn.authMethod).toBe('password');
  });

  it('creates a connection with private key', () => {
    const conn = createConnection(
      'key-server', 'ssh', 'example.com', 22, 'admin', 'privateKey',
      '-----BEGIN RSA PRIVATE KEY-----\nfake\n-----END RSA PRIVATE KEY-----',
    );
    expect(conn.authMethod).toBe('privateKey');
    expect(conn.privateKey).toContain('BEGIN RSA');
  });

  it('creates a local shell connection', () => {
    const conn = createConnection(
      'local', 'local', '', 0, '', 'password',
      undefined, undefined, '/bin/bash', '/home/user',
    );
    expect(conn.connectionType).toBe('local');
    expect(conn.shellPath).toBe('/bin/bash');
    expect(conn.workingDir).toBe('/home/user');
  });

  it('retrieves a connection by id', () => {
    const created = createConnection('fetch-test', 'ssh', 'host', 22, 'user', 'password');
    const fetched = getConnection(created.id);
    expect(fetched).toBeDefined();
    expect(fetched!.name).toBe('fetch-test');
  });

  it('returns undefined for non-existent connection', () => {
    expect(getConnection(999999)).toBeUndefined();
  });

  it('lists all connections', () => {
    const before = getAllConnections().length;
    createConnection('conn-a', 'ssh', 'a.com', 22, 'user', 'password');
    const after = getAllConnections();
    expect(after.length).toBeGreaterThan(before);
  });

  it('updates a connection', () => {
    const created = createConnection('old-name', 'ssh', 'old.com', 22, 'old', 'password');
    const updated = updateConnection(
      created.id, 'new-name', 'ssh', 'new.com', 2222, 'newuser', 'privateKey',
      'key-data', '[$#]\\s*$',
    );
    expect(updated).toBeDefined();
    expect(updated!.name).toBe('new-name');
    expect(updated!.host).toBe('new.com');
    expect(updated!.port).toBe(2222);
    expect(updated!.username).toBe('newuser');
    expect(updated!.authMethod).toBe('privateKey');
    expect(updated!.promptPattern).toBe('[$#]\\s*$');
  });

  it('returns undefined when updating non-existent connection', () => {
    const result = updateConnection(999999, 'x', 'ssh', 'x', 22, 'x', 'password');
    expect(result).toBeUndefined();
  });

  it('deletes a connection', () => {
    const created = createConnection('to-delete', 'ssh', 'x', 22, 'x', 'password');
    expect(deleteConnection(created.id)).toBe(true);
    expect(getConnection(created.id)).toBeUndefined();
  });

  it('returns false when deleting non-existent connection', () => {
    expect(deleteConnection(999999)).toBe(false);
  });
});
