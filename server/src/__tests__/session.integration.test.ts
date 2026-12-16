import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import os from 'os';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import type { ConnectionConfig } from '../../../shared/types.js';
import { startApp, SessionClient, type AppHarness } from './support/app-harness.js';
import { startTestSshServer, type TestSshServer } from './support/test-ssh-server.js';

// End-to-end session flow over the real WebSocket protocol, against a real
// PTY (local shell) and a real SSH server. These exercise the native and
// network dependencies (node-pty, ssh2, ws) that unit tests never load.

// The output is computed by the shell, so it cannot be confused with the
// echoed command text.
const COMMANDS = ['# first step', 'echo out-$((20+22))', '', '# second step', 'echo never-run'].join('\n');
const LOCAL: ConnectionConfig = { type: 'local', shellPath: '/bin/sh', workingDir: os.tmpdir() };

let app: AppHarness;
let client: SessionClient;

beforeEach(async () => {
  app = await startApp();
  client = await SessionClient.connect(app.wsUrl);
});

afterEach(async () => {
  await client.close();
  await app.close();
});

async function openSession(config: ConnectionConfig, c: SessionClient = client): Promise<void> {
  c.send({ type: 'connect', config });
  await c.next('connected');
}

/** Waits a little to let anything that should not happen, happen. */
const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs COMMANDS: confirms the first step, skips the second, and checks every
 * observable effect on the way.
 */
async function runConfirmThenSkip(): Promise<void> {
  client.send({ type: 'start', commands: COMMANDS });

  const first = await client.next('prompt-confirm');
  expect(first.command.content).toBe('echo out-$((20+22))');
  expect(first.comments).toEqual(['first step']);

  client.send({ type: 'confirm', step: first.step });
  const done = await client.next('command-complete');
  expect(done).toMatchObject({ index: 1, outcome: { result: 'completed', basis: 'prompt-returned' } });
  expect(client.loggedOutput()).toContain('out-42');
  expect(client.output).toContain('out-42');

  const second = await client.next('prompt-confirm');
  expect(second.command.content).toBe('echo never-run');
  client.send({ type: 'skip', step: second.step });
  await client.next('session-complete');

  const state = client.messages.filter((m) => m.type === 'state-update').at(-1);
  expect(state && state.type === 'state-update' && state.state.commands.map((c) => c.status)).toEqual([
    'pending', 'completed', 'pending', 'pending', 'skipped',
  ]);
  expect(client.loggedOutput()).not.toContain('never-run\n');
}

describe('local shell session', () => {
  it('confirms a command and skips one', async () => {
    await openSession(LOCAL);
    await runConfirmThenSkip();
    client.send({ type: 'disconnect' });
    await client.next('disconnected');
  });

  it('ignores keystrokes while a typed command awaits approval, and passes them while it runs', async () => {
    await openSession(LOCAL);
    client.send({ type: 'start', commands: 'read answer; echo got-$answer' });
    const prompt = await client.next('prompt-confirm');

    // Enter, or an edit of the typed line, must not run or change it.
    client.type('x\r');
    await settle();
    expect(client.types()).not.toContain('command-complete');

    client.send({ type: 'confirm', step: prompt.step });
    await client.next('state-update', (m) => m.state.commands[0].status === 'executing');
    client.type('yes\r');
    await client.next('command-complete');
    expect(client.loggedOutput()).toContain('got-yes');
    expect(client.loggedOutput()).not.toContain('got-xyes');
  });

  it('rejects an answer for a step that is not pending', async () => {
    await openSession(LOCAL);
    client.send({ type: 'start', commands: 'echo one-$((0+1))\necho two-$((1+1))' });
    const first = await client.next('prompt-confirm');
    client.send({ type: 'confirm', step: first.step });
    await client.next('prompt-confirm');

    // A late duplicate of the first answer must not approve the second command.
    client.send({ type: 'confirm', step: first.step });
    const err = await client.next('error');
    expect(err.message).toMatch(/Ignored an answer for step/);
    await settle();
    expect(client.loggedOutput()).not.toContain('two-2');
  });

  it('aborts and clears the typed command', async () => {
    await openSession(LOCAL);
    client.send({ type: 'start', commands: COMMANDS });
    await client.next('prompt-confirm');
    client.send({ type: 'abort' });
    await client.next('state-update', (m) => m.state.phase === 'aborted');
    expect(client.loggedOutput()).not.toContain('out-42');
  });

  it.each([
    ['a missing file', '/nonexistent/shell'],
    ['a directory', os.tmpdir()],
  ])('rejects a shell path that is %s', async (_what, shellPath) => {
    client.send({ type: 'connect', config: { type: 'local', shellPath } });
    const msg = await client.next('error');
    expect(msg.message).toBe(`Connection failed: Shell is not an executable file: ${shellPath}`);
    expect(client.types()).not.toContain('connected');
  });

  it('rejects a working directory that does not exist', async () => {
    client.send({ type: 'connect', config: { ...LOCAL, workingDir: '/nonexistent/dir' } });
    const msg = await client.next('error');
    expect(msg.message).toBe('Connection failed: Working directory does not exist: /nonexistent/dir');
  });

  it('reports why the session ended when the shell exits', async () => {
    await openSession(LOCAL);
    client.type('exit 3\r');
    const msg = await client.next('disconnected');
    expect(msg.reason).toBe('Shell exited with code 3');
  });

  it('ends the session when the shell dies while a command awaits approval', async () => {
    await openSession(LOCAL);
    // The first command kills its own shell shortly after returning.
    client.send({ type: 'start', commands: '(sleep 0.5; kill -9 $$) &\necho second' });
    const first = await client.next('prompt-confirm');
    client.send({ type: 'confirm', step: first.step });
    const second = await client.next('prompt-confirm');
    await client.next('disconnected');

    client.send({ type: 'confirm', step: second.step });
    expect((await client.next('error')).message).toBe('Not connected');
  });
});

describe('SSH session', () => {
  let sshd: TestSshServer;

  beforeEach(async () => {
    sshd = await startTestSshServer();
  });

  afterEach(async () => {
    await sshd.close();
  });

  const base = (): ConnectionConfig => ({
    type: 'ssh',
    host: '127.0.0.1',
    port: sshd.port,
    username: sshd.username,
  });

  it('authenticates with a password, runs commands on a PTY and disconnects', async () => {
    await openSession({ ...base(), authMethod: 'password', password: sshd.password });
    expect(sshd.events).toContain('auth:password:ok');
    expect(sshd.events).toContain('pty:xterm-256color:80x24');
    expect(sshd.events).toContain('shell');

    await runConfirmThenSkip();

    client.send({ type: 'disconnect' });
    await client.next('disconnected');
    await expect.poll(() => sshd.events).toContain('shell:closed');
  });

  it('authenticates with a private key', async () => {
    await openSession({ ...base(), authMethod: 'privateKey', privateKey: sshd.clientPrivateKey });
    expect(sshd.events).toContain('auth:publickey:ok');
    await runConfirmThenSkip();
  });

  it('authenticates with a passphrase-protected key made by ssh-keygen', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'semi-automatty-key-'));
    try {
      const keyPath = path.join(dir, 'id_ed25519');
      // One KDF round instead of 16: decryption takes the same path, and ssh2
      // runs bcrypt-pbkdf in JavaScript (twice here, with the wrong passphrase).
      execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-a', '1', '-N', 'key-passphrase', '-C', 'test', '-f', keyPath]);
      const keyed = await startTestSshServer({ authorizedKey: fs.readFileSync(`${keyPath}.pub`, 'utf-8') });
      try {
        const config: ConnectionConfig = {
          type: 'ssh',
          host: '127.0.0.1',
          port: keyed.port,
          username: keyed.username,
          authMethod: 'privateKey',
          privateKey: fs.readFileSync(keyPath, 'utf-8'),
          passphrase: 'key-passphrase',
        };
        await openSession(config);
        expect(keyed.events).toContain('auth:publickey:ok');
        client.send({ type: 'disconnect' });
        await client.next('disconnected');

        client.send({ type: 'connect', config: { ...config, passphrase: 'wrong' } });
        const err = await client.next('error');
        expect(err.message).toMatch(/Connection failed/);
      } finally {
        await keyed.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses output sent before the session is established', async () => {
    const early = await startTestSshServer({ greeting: 'Welcome to the test host\r\n$ ' });
    try {
      await openSession({ type: 'ssh', host: '127.0.0.1', port: early.port, username: early.username, authMethod: 'password', password: early.password });
      await expect.poll(() => client.output).toContain('Welcome to the test host');
      client.send({ type: 'start', commands: 'echo hi' });
      // The only prompt was in the early output.
      await client.next('prompt-confirm', () => true, 3_000);
    } finally {
      client.send({ type: 'disconnect' });
      await early.close();
    }
  });

  it('rejects a wrong password without opening a shell', async () => {
    client.send({ type: 'connect', config: { ...base(), authMethod: 'password', password: 'wrong' } });
    const msg = await client.next('error');
    expect(msg.message).toMatch(/Connection failed: SSH: /);
    expect(sshd.events).toContain('auth:password:rejected');
    expect(sshd.events).not.toContain('shell');
  });

  it('rejects an unknown private key', async () => {
    const other = await startTestSshServer();
    try {
      client.send({ type: 'connect', config: { ...base(), authMethod: 'privateKey', privateKey: other.clientPrivateKey } });
      await client.next('error');
      expect(sshd.events).toContain('auth:publickey:rejected');
      expect(sshd.events).not.toContain('shell');
    } finally {
      await other.close();
    }
  });

  it('rejects an invalid prompt pattern before connecting', async () => {
    client.send({ type: 'connect', config: { ...base(), authMethod: 'password', password: sshd.password, promptPattern: '(' } });
    const err = await client.next('error');
    expect(err.message).toMatch(/^Connection failed: Invalid prompt pattern/);
    await settle();
    expect(sshd.events).toEqual([]);
  });

  it('reports why the session ended when the remote shell exits', async () => {
    await openSession({ ...base(), authMethod: 'password', password: sshd.password });
    client.type('exit 4\r');
    const msg = await client.next('disconnected');
    expect(msg.reason).toBe('Remote shell exited with code 4');
  });
});

describe('session lifecycle and ownership', () => {
  let sshd: TestSshServer;
  /** Answers authentication only after a delay: a client stays mid-connect. */
  let slow: TestSshServer;
  let other: SessionClient | null;

  beforeEach(async () => {
    sshd = await startTestSshServer();
    slow = await startTestSshServer({ authDelayMs: 400 });
    other = null;
  });

  afterEach(async () => {
    await other?.close();
    await sshd.close();
    await slow.close();
  });

  const sshConfig = (server: TestSshServer = sshd): ConnectionConfig => ({
    type: 'ssh',
    host: '127.0.0.1',
    port: server.port,
    username: server.username,
    authMethod: 'password',
    password: server.password,
  });

  const shellsClosed = (server: TestSshServer = sshd) => server.events.filter((e) => e === 'shell:closed').length;

  it('closes the previous shell when a new session replaces it', async () => {
    await openSession(sshConfig());
    await openSession(sshConfig());
    await expect.poll(() => shellsClosed()).toBe(1);

    client.send({ type: 'start', commands: 'echo fresh-$((2+2))' });
    const prompt = await client.next('prompt-confirm');
    client.send({ type: 'confirm', step: prompt.step });
    await client.next('command-complete');
    expect(client.loggedOutput()).toContain('fresh-4');
  });

  it('tells the previous owner when another client takes over', async () => {
    await openSession(sshConfig());
    other = await SessionClient.connect(app.wsUrl);
    await openSession(sshConfig(), other);
    expect((await client.next('disconnected')).reason).toBe('Replaced by a new connection');
  });

  it('ends the session when its socket closes', async () => {
    await openSession(sshConfig());
    await client.close();
    await expect.poll(() => shellsClosed()).toBe(1);
  });

  it('accepts neither commands nor keystrokes from a client that does not own the session', async () => {
    await openSession(sshConfig());
    client.send({ type: 'start', commands: 'echo owned-$((3+3))' });
    const prompt = await client.next('prompt-confirm');

    other = await SessionClient.connect(app.wsUrl);
    other.send({ type: 'confirm', step: prompt.step });
    expect((await other.next('error')).message).toBe('Session is owned by another client');

    client.send({ type: 'confirm', step: prompt.step });
    await client.next('command-complete');
    // The shell accepts keystrokes again, but only from its owner.
    other.type('echo intruder-$((4+4))\r');
    await settle();
    expect(client.loggedOutput()).toContain('owned-6');
    expect(client.loggedOutput()).not.toContain('intruder-8');
    expect(other.output).toBe('');
  });

  it('reports a disconnect it was asked for once, not again when the shell closes', async () => {
    await openSession(sshConfig());
    client.send({ type: 'disconnect' });
    await client.next('disconnected');
    await expect.poll(() => shellsClosed()).toBe(1);
    await settle(200);
    expect(client.types().filter((t) => t === 'disconnected')).toHaveLength(1);
  });

  it('cancels a connection attempt on disconnect', async () => {
    client.send({ type: 'connect', config: sshConfig(slow) });
    await settle(100);
    client.send({ type: 'disconnect' });
    expect((await client.next('disconnected')).reason).toBe('Disconnected by the client');
    await settle(800); // past the authentication delay
    expect(client.types()).not.toContain('connected');
    expect(slow.events).not.toContain('shell');
  });

  it('discards a connection attempt that a newer request superseded', async () => {
    client.send({ type: 'connect', config: sshConfig(slow) });
    client.send({ type: 'connect', config: sshConfig() });
    await client.next('connected');
    await settle(800); // the first attempt would have completed by now
    expect(client.types().filter((t) => t === 'connected')).toHaveLength(1);
    expect(slow.events).not.toContain('shell');

    client.send({ type: 'start', commands: 'echo current-$((5+5))' });
    const prompt = await client.next('prompt-confirm');
    client.send({ type: 'confirm', step: prompt.step });
    await client.next('command-complete');
    expect(client.loggedOutput()).toContain('current-10');
  });

  it('cancels a connection attempt when its socket closes', async () => {
    client.send({ type: 'connect', config: sshConfig(slow) });
    await settle(100);
    await client.close();
    await settle(800);
    expect(slow.events).not.toContain('shell');

    // The slot is free for the next client.
    other = await SessionClient.connect(app.wsUrl);
    await openSession(sshConfig(), other);
  });
});
