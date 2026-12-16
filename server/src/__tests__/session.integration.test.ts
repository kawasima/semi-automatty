import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import os from 'os';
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
