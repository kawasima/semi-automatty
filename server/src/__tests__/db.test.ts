import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Each run gets its own throwaway data directory; the database location is
// passed to initDB explicitly so tests can never touch the real data/ DB.
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'semi-automatty-db-test-'));

afterAll(() => {
  closeDB();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

import {
  initDB,
  closeDB,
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
  setHostKey,
  publicConnection,
} from '../db.js';
import type { ConnectionInput } from '../../../shared/types.js';

const ssh = (overrides: Partial<ConnectionInput> = {}): ConnectionInput => ({
  name: 'prod-server', connectionType: 'ssh', host: 'example.com', port: 22, username: 'deploy', authMethod: 'password',
  ...overrides,
});

describe('db - command lists', () => {
  beforeAll(() => {
    initDB(TEST_DATA_DIR);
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
    const conn = createConnection(ssh());
    expect(conn.id).toBeGreaterThan(0);
    expect(conn).toMatchObject({
      name: 'prod-server', connectionType: 'ssh', host: 'example.com', port: 22, username: 'deploy',
      authMethod: 'password', hasPrivateKey: false,
    });
  });

  it('keeps a private key on the server only', () => {
    const conn = createConnection(ssh({ authMethod: 'privateKey', privateKey: 'key-data' }));
    expect(conn.privateKey).toBe('key-data');
    expect(publicConnection(conn)).not.toHaveProperty('privateKey');
    expect(publicConnection(conn).hasPrivateKey).toBe(true);
  });

  it('creates a local shell connection', () => {
    const conn = createConnection({
      name: 'local', connectionType: 'local', host: '', port: 0, username: '', authMethod: 'password',
      shellPath: '/bin/bash', workingDir: '/home/user',
    });
    expect(conn).toMatchObject({ connectionType: 'local', shellPath: '/bin/bash', workingDir: '/home/user' });
  });

  it('returns undefined for non-existent connection', () => {
    expect(getConnection(999999)).toBeUndefined();
  });

  it('lists connections without secrets', () => {
    createConnection(ssh({ name: 'listed', authMethod: 'privateKey', privateKey: 'key-data' }));
    const listed = getAllConnections().find((c) => c.name === 'listed');
    expect(listed).toEqual({
      id: expect.any(Number), name: 'listed', connectionType: 'ssh', host: 'example.com', username: 'deploy',
      authMethod: 'privateKey', terminalSkin: undefined,
    });
  });

  it('updates a connection', () => {
    const created = createConnection(ssh());
    const updated = updateConnection(created.id, ssh({ name: 'new-name', host: 'new.com', port: 2222, promptPattern: '[$#]\\s*$' }));
    expect(updated).toMatchObject({ name: 'new-name', host: 'new.com', port: 2222, promptPattern: '[$#]\\s*$' });
  });

  it('keeps the stored private key when an update leaves it out, and drops it for password authentication', () => {
    const created = createConnection(ssh({ authMethod: 'privateKey', privateKey: 'key-data' }));
    expect(updateConnection(created.id, ssh({ name: 'renamed', authMethod: 'privateKey' }))!.privateKey).toBe('key-data');
    expect(updateConnection(created.id, ssh({ authMethod: 'privateKey', privateKey: 'new-key' }))!.privateKey).toBe('new-key');
    expect(updateConnection(created.id, ssh({ authMethod: 'password' }))!.hasPrivateKey).toBe(false);
  });

  it('keeps the trusted host key only while host and port stay the same', () => {
    const created = createConnection(ssh());
    setHostKey(created, 'SHA256:abc');
    expect(updateConnection(created.id, ssh({ name: 'renamed' }))!.hostKey).toBe('SHA256:abc');
    expect(updateConnection(created.id, ssh({ port: 2222 }))!.hostKey).toBeUndefined();
    setHostKey(created, 'SHA256:abc');
    expect(updateConnection(created.id, ssh({ port: 2222, host: 'other.example' }))!.hostKey).toBeUndefined();
  });

  it('trusts a host key only for the address it was seen at', () => {
    const created = createConnection(ssh());
    expect(setHostKey({ ...created, port: created.port + 1 }, 'SHA256:abc')).toBe(false);
    expect(getConnection(created.id)!.hostKey).toBeUndefined();
    expect(setHostKey(created, 'SHA256:abc')).toBe(true);
    deleteConnection(created.id);
    expect(setHostKey(created, 'SHA256:abc')).toBe(false);
  });

  it('returns undefined when updating non-existent connection', () => {
    expect(updateConnection(999999, ssh())).toBeUndefined();
  });

  it('deletes a connection', () => {
    const created = createConnection(ssh());
    expect(deleteConnection(created.id)).toBe(true);
    expect(getConnection(created.id)).toBeUndefined();
  });

  it('returns false when deleting non-existent connection', () => {
    expect(deleteConnection(999999)).toBe(false);
  });
});
