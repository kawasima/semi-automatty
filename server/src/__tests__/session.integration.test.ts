import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import os from 'os';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import type { ConnectionConfig } from '../../../shared/types.js';
import { startApp, ControlClient, TerminalClient, type AppHarness } from './support/app-harness.js';
import { startTestSshServer, type TestSshServer } from './support/test-ssh-server.js';

// End-to-end session flow over the real WebSocket protocol, against a real
// PTY (local shell) and a real SSH server. These exercise the native and
// network dependencies (node-pty, ssh2, ws) that unit tests never load.

// The output is computed by the shell, so it cannot be confused with the
// echoed command text.
const COMMANDS = ['# first step', 'echo out-$((20+22))', '', '# second step', 'echo never-run'].join('\n');

let app: AppHarness;
let control: ControlClient;
let terminal: TerminalClient | null;

beforeEach(async () => {
  app = await startApp();
  control = await ControlClient.connect(app.wsUrl);
  terminal = null;
});

afterEach(async () => {
  terminal?.close();
  control.close();
  await app.close();
});

async function openSession(config: ConnectionConfig): Promise<void> {
  control.send({ type: 'connect', config });
  await control.next('connected');
  terminal = await TerminalClient.connect(app.wsUrl);
}

/**
 * Runs COMMANDS: confirms the first step with `approve`, skips the second,
 * and checks every observable effect on the way.
 */
async function runConfirmThenSkip(approve: () => void): Promise<void> {
  control.send({ type: 'upload-commands', commands: COMMANDS });
  control.send({ type: 'start' });

  const first = await control.next('prompt-confirm');
  expect(first.command.content).toBe('echo out-$((20+22))');
  expect(first.comments).toEqual(['first step']);

  approve();
  const done = await control.next('command-complete');
  expect(done).toMatchObject({ index: 1, success: true });
  expect(control.loggedOutput()).toContain('out-42');
  // The terminal channel is a separate socket; its data may arrive after the
  // control message.
  await expect.poll(() => terminal!.output).toContain('out-42');

  const second = await control.next('prompt-confirm');
  expect(second.command.content).toBe('echo never-run');
  control.send({ type: 'skip' });
  await control.next('session-complete');

  const state = control.messages.filter((m) => m.type === 'state-update').at(-1);
  expect(state && state.type === 'state-update' && state.state.commands.map((c) => c.status)).toEqual([
    'pending', 'completed', 'pending', 'pending', 'skipped',
  ]);
  expect(control.loggedOutput()).not.toContain('never-run\n');
}

describe('local shell session', () => {
  it('confirms with the control channel and skips', async () => {
    await openSession({ type: 'local', shellPath: '/bin/sh', workingDir: os.tmpdir() });
    await runConfirmThenSkip(() => control.send({ type: 'confirm' }));
    control.send({ type: 'disconnect' });
    await control.next('disconnected');
  });

  it('confirms by Enter typed into the terminal', async () => {
    await openSession({ type: 'local', shellPath: '/bin/sh', workingDir: os.tmpdir() });
    await runConfirmThenSkip(() => terminal!.type('\r'));
  });

  it('aborts and clears the typed command', async () => {
    await openSession({ type: 'local', shellPath: '/bin/sh', workingDir: os.tmpdir() });
    control.send({ type: 'upload-commands', commands: COMMANDS });
    control.send({ type: 'start' });
    await control.next('prompt-confirm');
    control.send({ type: 'abort' });
    await control.next('state-update', (m) => m.state.phase === 'aborted');
    expect(control.loggedOutput()).not.toContain('out-42');
  });

  it('rejects a shell path that is not executable', async () => {
    control.send({ type: 'connect', config: { type: 'local', shellPath: '/nonexistent/shell' } });
    const msg = await control.next('error');
    expect(msg.message).toBe('Connection failed: Shell is not an executable file: /nonexistent/shell');
    expect(control.messages.map((m) => m.type)).not.toContain('connected');
  });

  it('rejects a working directory that does not exist', async () => {
    control.send({ type: 'connect', config: { type: 'local', shellPath: '/bin/sh', workingDir: '/nonexistent/dir' } });
    const msg = await control.next('error');
    expect(msg.message).toBe('Connection failed: Working directory does not exist: /nonexistent/dir');
  });

  it('reports why the session ended when the shell exits', async () => {
    await openSession({ type: 'local', shellPath: '/bin/sh', workingDir: os.tmpdir() });
    terminal!.type('exit 3\r');
    await control.next('disconnected');
    expect(control.messages).toContainEqual(
      expect.objectContaining({ type: 'log', entry: expect.objectContaining({ level: 'warn', message: 'Shell exited with code 3' }) }),
    );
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

    await runConfirmThenSkip(() => control.send({ type: 'confirm' }));

    control.send({ type: 'disconnect' });
    await control.next('disconnected');
    await expect.poll(() => sshd.events).toContain('shell:closed');
  });

  it('authenticates with a private key', async () => {
    await openSession({ ...base(), authMethod: 'privateKey', privateKey: sshd.clientPrivateKey });
    expect(sshd.events).toContain('auth:publickey:ok');
    await runConfirmThenSkip(() => terminal!.type('\r'));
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
        control.send({ type: 'disconnect' });
        await control.next('disconnected');

        control.send({ type: 'connect', config: { ...config, passphrase: 'wrong' } });
        const err = await control.next('error');
        expect(err.message).toMatch(/Connection failed/);
      } finally {
        await keyed.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses output sent before the session exists', async () => {
    const early = await startTestSshServer({ greeting: 'Welcome to the test host\r\n$ ' });
    try {
      control.send({
        type: 'connect',
        config: { type: 'ssh', host: '127.0.0.1', port: early.port, username: early.username, authMethod: 'password', password: early.password },
      });
      await control.next('connected');
      terminal = await TerminalClient.connect(app.wsUrl);
      // The terminal attaches after `connected` and still gets the banner.
      await expect.poll(() => terminal!.output).toContain('Welcome to the test host');

      control.send({ type: 'upload-commands', commands: 'echo hi' });
      control.send({ type: 'start' });
      // The only prompt was in the early output: without it this would wait
      // for the 30 s fallback.
      await control.next('prompt-confirm', () => true, 3_000);
    } finally {
      control.send({ type: 'disconnect' });
      await early.close();
    }
  });

  it('rejects a wrong password without opening a shell', async () => {
    control.send({ type: 'connect', config: { ...base(), authMethod: 'password', password: 'wrong' } });
    const msg = await control.next('error');
    expect(msg.message).toMatch(/Connection failed: SSH: /);
    expect(sshd.events).toContain('auth:password:rejected');
    expect(sshd.events).not.toContain('shell');
  });

  it('rejects an unknown private key', async () => {
    const other = await startTestSshServer();
    try {
      control.send({ type: 'connect', config: { ...base(), authMethod: 'privateKey', privateKey: other.clientPrivateKey } });
      await control.next('error');
      expect(sshd.events).toContain('auth:publickey:rejected');
      expect(sshd.events).not.toContain('shell');
    } finally {
      await other.close();
    }
  });

  it('reports why the session ended when the remote shell exits', async () => {
    await openSession({ ...base(), authMethod: 'password', password: sshd.password });
    terminal!.type('exit 4\r');
    await control.next('disconnected');
    expect(control.messages).toContainEqual(
      expect.objectContaining({ type: 'log', entry: expect.objectContaining({ message: 'Remote shell exited with code 4' }) }),
    );
  });
});

describe('session lifecycle and ownership', () => {
  let sshd: TestSshServer;

  beforeEach(async () => {
    sshd = await startTestSshServer();
  });

  afterEach(async () => {
    await sshd.close();
  });

  const sshConfig = (): ConnectionConfig => ({
    type: 'ssh',
    host: '127.0.0.1',
    port: sshd.port,
    username: sshd.username,
    authMethod: 'password',
    password: sshd.password,
  });

  const shellsClosed = () => sshd.events.filter((e) => e === 'shell:closed').length;

  it('closes the previous shell when a new session replaces it', async () => {
    await openSession(sshConfig());
    const oldTerminal = terminal!;

    control.send({ type: 'connect', config: sshConfig() });
    await control.next('connected');
    await expect.poll(shellsClosed).toBe(1);

    // Keystrokes on the old session's terminal must not reach the new one.
    oldTerminal.type('echo leaked-$((1+1))\r');
    terminal = await TerminalClient.connect(app.wsUrl);
    control.send({ type: 'upload-commands', commands: 'echo fresh-$((2+2))' });
    control.send({ type: 'start' });
    await control.next('prompt-confirm');
    control.send({ type: 'confirm' });
    await control.next('command-complete');
    expect(control.loggedOutput()).toContain('fresh-4');
    expect(control.loggedOutput()).not.toContain('leaked-2');
    oldTerminal.close();
  });

  it('ends the session when its control connection closes', async () => {
    await openSession(sshConfig());
    control.close();
    await expect.poll(shellsClosed).toBe(1);
  });

  it('rejects commands from a client that does not own the session', async () => {
    await openSession(sshConfig());
    control.send({ type: 'upload-commands', commands: 'echo owned-$((3+3))' });
    control.send({ type: 'start' });
    await control.next('prompt-confirm');

    const intruder = await ControlClient.connect(app.wsUrl);
    try {
      intruder.send({ type: 'confirm' });
      const err = await intruder.next('error');
      expect(err.message).toBe('Session is owned by another client');
      await new Promise((r) => setTimeout(r, 300));
      expect(control.messages.map((m) => m.type)).not.toContain('command-complete');
    } finally {
      intruder.close();
    }

    control.send({ type: 'confirm' });
    await control.next('command-complete');
    expect(control.loggedOutput()).toContain('owned-6');
  });

  it('does not report the shell exit of a session it ended itself', async () => {
    await openSession(sshConfig());
    control.send({ type: 'disconnect' });
    await control.next('disconnected');
    await expect.poll(shellsClosed).toBe(1);
    await new Promise((r) => setTimeout(r, 200));
    expect(control.messages.filter((m) => m.type === 'disconnected')).toHaveLength(1);
  });
});
