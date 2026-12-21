import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import os from 'os';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import http from 'http';
import type { ConnectionInput } from '../../../shared/types.js';
import { startApp, SessionClient, saveConnection, type AppHarness } from './support/app-harness.js';
import { startTestSshServer, type TestSshServer } from './support/test-ssh-server.js';
import pty from 'node-pty';
import { shellIntegration, STATUS_OSC } from '../shell-integration.js';
import { deleteConnection, getConnection, setHostKey, updateConnection } from '../db.js';

// End-to-end session flow over the real WebSocket protocol, against a real
// PTY (local shell) and a real SSH server. These exercise the native and
// network dependencies (node-pty, ssh2, ws) that unit tests never load.

// The output is computed by the shell, so it cannot be confused with the
// echoed command text.
const COMMANDS = ['# first step', 'echo out-$((20+22))', '', '# second step', 'echo never-run'].join('\n');
/** A saved local connection on /bin/sh, so prompts do not depend on the developer's shell. */
const local = () => saveConnection({ connectionType: 'local', shellPath: '/bin/sh', workingDir: os.tmpdir() });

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

async function openSession(connection: number | 'local', secret?: string, c: SessionClient = client): Promise<void> {
  c.send({ type: 'connect', connection, secret });
  await c.next('connected');
}

const gates: string[] = [];
/** A path a command waits on until the test creates it: the test decides when the command goes on. */
function gatePath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'semi-automatty-gate-'));
  gates.push(dir);
  return path.join(dir, 'open');
}
afterAll(() => {
  for (const dir of gates) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * Runs COMMANDS: confirms the first step, skips the second, and checks every
 * observable effect on the way.
 */
async function runConfirmThenSkip(): Promise<void> {
  client.start(COMMANDS);

  const first = await client.next('prompt-confirm');
  expect(first.command.content).toBe('echo out-$((20+22))');
  expect(first.comments).toEqual(['first step']);

  client.send({ type: 'confirm', step: first.step });
  const done = await client.next('command-complete');
  expect(done).toMatchObject({ index: 1, outcome: { result: 'completed', basis: 'shell-prompt' } });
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

/** Where `name` is on the PATH, or null. */
function which(name: string): string | null {
  try {
    return execFileSync('/usr/bin/which', [name], { encoding: 'utf-8' }).trim() || null;
  } catch {
    return null;
  }
}

/** Whether a bash reports exit statuses: from 5.1 (see shell-integration.ts). Asked of the bash itself. */
function bashReports(bashPath: string): boolean {
  const [major, minor] = execFileSync(bashPath, ['-c', 'echo ${BASH_VERSINFO[0]} ${BASH_VERSINFO[1]}'], { encoding: 'utf-8' })
    .trim().split(' ').map(Number);
  return major > 5 || (major === 5 && minor >= 1);
}

/**
 * The trace of what `shellPath` runs from its startup files (-x), with
 * `args` before it, in `env`: the commands traced, in order.
 */
function startupTrace(shellPath: string, args: string[], env: NodeJS.ProcessEnv): Promise<string[]> {
  return new Promise((resolve, reject) => {
    let out = '';
    const term = pty.spawn(shellPath, [...args, '-x'], {
      cols: 200, rows: 24, cwd: os.tmpdir(),
      // Debian's /etc/zsh/zshrc runs compinit unless told not to, and on a CI
      // runner compinit asks about group-writable directories; with ZDOTDIR
      // empty, no file of the test's is there to tell it.
      env: { ...env, PS4: '+trace+ ', skip_global_compinit: '1' } as Record<string, string>,
    });
    // A shell that asks something at startup never reaches the `exit` below:
    // fail with what it showed rather than at the test's timeout.
    const timer = setTimeout(() => {
      term.kill();
      reject(new Error(`${shellPath} did not exit; its output ends ${JSON.stringify(out.slice(-300))}`));
    }, 5_000);
    term.onData((d) => {
      out += d;
      // fish 4 asks what the terminal is; the others never do.
      if (/\x1b\[0?c/.test(d)) term.write('\x1b[?62;22c');
    });
    // bash repeats PS4's first character for each level of sourcing: a file
    // ours sources is one level deeper. The commands are what is compared.
    term.onExit(() => {
      clearTimeout(timer);
      resolve(out.split(/\r?\n/).flatMap((l) => {
        const m = /^\++trace\+ (.*)$/.exec(l);
        return m ? [m[1]] : [];
      }));
    });
    // Read once the startup files have run: the shell exits at its first prompt.
    term.write('exit\r');
  });
}

describe('exit statuses from a real shell', () => {
  // On CI every one of these must be there; elsewhere a missing shell is skipped.
  const shells = (['bash', 'zsh', 'fish'] as const).map((name) => ({ name, path: which(name) }));

  /**
   * A HOME whose startup files set FROM_RC, so a test can see they were read.
   * The operator's prompt hooks record the status and pipeline statuses they
   * are given, so a test can see the hook of ours changed neither.
   */
  let home: string;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'semi-automatty-home-'));
    fs.writeFileSync(path.join(home, '.bashrc'), [
      'export FROM_RC=bashrc',
      'PROMPT_COMMAND=\'__seen="${PIPESTATUS[*]}"\'',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(home, '.zshenv'), [
      'export FROM_ENV=zshenv',
      // Debian's /etc/zsh/zshrc runs compinit, which on a CI runner finds group-writable
      // directories and asks whether to go on; the operator would answer it, the test cannot.
      'skip_global_compinit=1',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(home, '.zshrc'), [
      'export FROM_RC=zshrc',
      // What the system's and the operator's files are read with, as HISTFILE is set from it.
      'export RC_ZDOTDIR=${ZDOTDIR-unset}',
      '__seen_hook() { __seen="$pipestatus" }',
      'precmd_functions+=(__seen_hook)',
      '',
    ].join('\n'));
    fs.mkdirSync(path.join(home, '.config', 'fish'), { recursive: true });
    fs.writeFileSync(path.join(home, '.config', 'fish', 'config.fish'), [
      'set -gx FROM_RC config.fish',
      'function __seen_hook --on-event fish_prompt; set -g __seen $pipestatus; end',
      '',
    ].join('\n'));
    for (const key of ['HOME', 'ZDOTDIR', 'XDG_CONFIG_HOME']) saved[key] = process.env[key];
    process.env.HOME = home;
    delete process.env.ZDOTDIR;
    delete process.env.XDG_CONFIG_HOME;
  });
  const homes: string[] = [];
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    homes.push(home);
  });
  // Not after each test: the shell (fish writes its history there) ends after this describe's hooks.
  afterAll(() => {
    for (const dir of homes) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  /** Confirms the next typed command and returns how it ended. */
  async function confirmNext() {
    client.send({ type: 'confirm', step: (await client.next('prompt-confirm')).step });
    return client.next('command-complete');
  }

  describe.each(shells)('$name', ({ name, path: shellPath }) => {
    // Two separate questions. A shell that is not installed is skipped here
    // and fails on CI (connection() throws). Of an installed one, the shell
    // itself says whether it reports; a missing one is taken to, so that
    // every test of it runs, and fails, on CI.
    const skipMissing = !shellPath && !process.env.CI;
    const reports = !shellPath || name !== 'bash' || bashReports(shellPath);
    const connection = () => {
      if (!shellPath) throw new Error(`${name} is not installed`);
      return saveConnection({ connectionType: 'local', shellPath, workingDir: os.tmpdir() });
    };

    it.skipIf(skipMissing || !reports)('completes on exit 0 and stops on another status', async () => {
      await openSession(connection());
      client.start(['#!require-exit-status', 'echo rc-$FROM_RC', 'sh -c "exit 3"', 'echo never-run'].join('\n'));

      expect(await confirmNext()).toMatchObject({
        index: 1,
        outcome: { result: 'completed', basis: 'exit-status', exitStatus: 0 },
      });
      // The operator's own startup file was read.
      expect(client.loggedOutput()).toMatch(/rc-(bashrc|zshrc|config\.fish)/);

      client.send({ type: 'confirm', step: (await client.next('prompt-confirm')).step });
      const failed = await client.next('prompt-exit-status');
      expect(failed).toMatchObject({ index: 2, exitStatus: 3 });
      client.send({ type: 'resolve', step: failed.step, result: 'failed' });
      await client.next('state-update', (m) => m.state.phase === 'failed');
      expect(client.loggedOutput()).not.toContain('never-run\n');
    });

    it.skipIf(skipMissing || !reports)('gives the operator\'s prompt hooks the pipeline statuses they would have had', async () => {
      await openSession(connection());
      client.start(name === 'fish'
        // Quoted: fish joins a list with spaces only in quotes.
        ? ['false | true', 'echo "seen-$__seen"'].join('\n')
        : ['false | true', 'echo seen-${__seen}'].join('\n'));
      await confirmNext();
      await confirmNext();
      expect(client.loggedOutput()).toContain('seen-1 0');
    });

    it.skipIf(skipMissing || !reports)('leaves no trace of itself in the output or the environment', async () => {
      await openSession(connection());
      client.start(name === 'fish'
        ? 'echo zdot-(set -q ZDOTDIR; and echo set; or echo unset)'
        : 'echo zdot-${ZDOTDIR:-unset} rc-zdot-${RC_ZDOTDIR:-none} env-${FROM_ENV:-none}');
      await confirmNext();
      expect(client.loggedOutput()).toContain('zdot-unset');
      if (name === 'zsh') {
        expect(client.loggedOutput()).toContain('env-zshenv');
        // ZDOTDIR was the operator's while their startup files ran, not a directory of ours.
        expect(client.loggedOutput()).toContain('rc-zdot-unset');
      }
      // The report is an OSC the terminal does not show: neither the screen's text nor the log carries it.
      expect(client.loggedOutput()).not.toMatch(/6973/);
    });

    it.skipIf(skipMissing || !reports || name !== 'zsh')('reports and puts ZDOTDIR back when the operator turns off the startup files after .zshenv', async () => {
      fs.appendFileSync(path.join(home, '.zshenv'), 'unsetopt RCS\n');
      await openSession(connection());
      client.start(['#!require-exit-status', 'echo zdot-${ZDOTDIR:-unset} rc-${FROM_RC:-none}', 'f() { return 1000 }; f'].join('\n'));
      expect(await confirmNext()).toMatchObject({ outcome: { basis: 'exit-status' } });
      expect(client.loggedOutput()).toContain('zdot-unset rc-none');
      client.send({ type: 'confirm', step: (await client.next('prompt-confirm')).step });
      expect(await client.next('prompt-exit-status')).toMatchObject({ exitStatus: 1000 });
    });

    // zsh looks for its files in ZDOTDIR if it is set, even to nothing, and in HOME if not.
    const zdotdirs = name === 'zsh' ? [undefined, '', 'own'] as const : [undefined] as const;
    it.skipIf(skipMissing || name === 'fish').each(zdotdirs)('reads the system\'s and the operator\'s startup files once each, as the shell alone does (ZDOTDIR %s)', async (zdotdir) => {
      if (!shellPath) throw new Error(`${name} is not installed`);
      if (zdotdir === 'own') {
        const own = path.join(home, 'zdot');
        fs.mkdirSync(own);
        fs.writeFileSync(path.join(own, '.zshenv'), 'export FROM_OWN_ZDOTDIR=1\nskip_global_compinit=1\n');
        fs.writeFileSync(path.join(own, '.zshrc'), 'export OWN_RC=1\n');
      }
      const env: NodeJS.ProcessEnv = { ...process.env };
      if (zdotdir === 'own') env.ZDOTDIR = path.join(home, 'zdot');
      else if (zdotdir === '') env.ZDOTDIR = '';
      // The shell traces every command of its startup files (-x) with PS4 as
      // the prefix. Without and with the hook, the traces differ only in
      // the lines of ours.
      const ours = new RegExp(`__semi_automatty|BASH_VERSINFO|PROMPT_COMMAND\\+=|precmd_functions\\+=|\\.bashrc|\\.zshenv|ZDOTDIR|\\]${STATUS_OSC};`);
      const integration = shellIntegration(shellPath, env)!;
      try {
        const hooked = await startupTrace(shellPath, integration.args, { ...env, ...integration.env });
        if (zdotdir === '') {
          // zsh reads no $HOME/.zshenv when ZDOTDIR is empty. Compared with
          // the shell alone, it would offer the new-user wizard here, which
          // ours keeps it from (see shell-integration.ts), so the traces
          // are not compared whole.
          expect(hooked).not.toContain('export FROM_ENV=zshenv');
          return;
        }
        const plain = await startupTrace(shellPath, [], env);
        // A `return` right after a line of ours is the end of a function of ours.
        const theirs = (trace: string[]) => trace.filter((line, i) => !ours.test(line) && !(/^return -?\d+$/.test(line) && ours.test(trace[i - 1] ?? '')));
        expect(theirs(hooked)).toEqual(theirs(plain));
        expect(plain.length).toBeGreaterThan(0);
      } finally {
        integration.dispose();
      }
    });

    it.skipIf(skipMissing || reports)('says so, and refuses a list that requires them, when the shell does not report them', async () => {
      await openSession(connection());
      client.start(['#!require-exit-status', 'echo never-run'].join('\n'));
      expect((await client.next('log', (m) => m.entry.level === 'error')).entry.message).toMatch(/requires exit statuses, and the shell did not report/);
      await client.next('state-update', (m) => m.state.phase === 'failed');
      expect(client.loggedOutput()).not.toContain('never-run');
    });
  });
});

describe('local shell session', () => {
  it('confirms a command and skips one', async () => {
    await openSession(local());
    await runConfirmThenSkip();
    client.send({ type: 'disconnect' });
    await client.next('disconnected');
  });

  it('ignores keystrokes while a typed command awaits approval, and passes them while it runs', async () => {
    await openSession(local());
    client.start('read answer; echo got-$answer');
    const prompt = await client.next('prompt-confirm');

    // Enter, or an edit of the typed line, must not run or change it: had
    // they reached the shell, `got-yes` below would not be printed.
    client.type('x\r');

    client.send({ type: 'confirm', step: prompt.step });
    await client.next('state-update', (m) => m.state.commands[0].status === 'executing');
    client.type('yes\r');
    await client.next('command-complete');
    expect(client.loggedOutput()).toContain('got-yes');
    expect(client.loggedOutput()).not.toContain('got-xyes');
  });

  it('rejects an answer for a step that is not pending', async () => {
    await openSession(local());
    client.start('echo one-$((0+1))\necho two-$((1+1))');
    const first = await client.next('prompt-confirm');
    client.send({ type: 'confirm', step: first.step });
    await client.next('prompt-confirm');

    // A late duplicate of the first answer must not approve the second command.
    client.send({ type: 'confirm', step: first.step });
    const err = await client.next('error');
    expect(err.message).toMatch(/Ignored an answer for step/);
    // An answer is handled whole before the reply to it: had it approved the
    // second command, the state saying so would have come first.
    expect(client.messages.some((m) => m.type === 'state-update' && m.state.commands[1].status === 'executing')).toBe(false);
  });

  it('aborts and clears the typed command', async () => {
    await openSession(local());
    client.start(COMMANDS);
    await client.next('prompt-confirm');
    client.send({ type: 'abort' });
    await client.next('state-update', (m) => m.state.phase === 'aborted');
    expect(client.loggedOutput()).not.toContain('out-42');
  });

  it.each([
    ['a missing file', '/nonexistent/shell'],
    ['a directory', os.tmpdir()],
  ])('rejects a shell path that is %s', async (_what, shellPath) => {
    client.send({ type: 'connect', connection: saveConnection({ connectionType: 'local', shellPath }) });
    const msg = await client.next('disconnected');
    expect(msg.reason).toBe(`Connection failed: Shell is not an executable file: ${shellPath}`);
    expect(client.types()).not.toContain('connected');
  });

  it('rejects a working directory that does not exist', async () => {
    client.send({ type: 'connect', connection: saveConnection({ connectionType: 'local', shellPath: '/bin/sh', workingDir: '/nonexistent/dir' }) });
    const msg = await client.next('disconnected');
    expect(msg.reason).toBe('Connection failed: Working directory does not exist: /nonexistent/dir');
  });

  it('does not let keys typed while a command ran become part of the next command', async () => {
    // The typeahead is echoed beside the prompt ("$ rm ", or "rm $ "): a
    // pattern that finds the prompt anywhere on the line.
    await openSession(saveConnection({ connectionType: 'local', shellPath: '/bin/sh', workingDir: os.tmpdir(), promptPattern: '\\$' }));
    client.start('true\necho two-$((1+1))');
    client.send({ type: 'confirm', step: (await client.next('prompt-confirm')).step });
    // Typed after Enter: the shell reads it once the command returns.
    client.type('rm ');

    const second = await client.next('prompt-confirm', (m) => m.command.content.startsWith('echo two'));
    client.send({ type: 'confirm', step: second.step });
    await client.next('session-complete');
    expect(client.loggedOutput()).toContain('two-2');
    expect(client.loggedOutput()).not.toMatch(/rm: /);
  });

  it('answers a password prompt of a running command and waits for that command to end', async () => {
    await openSession(local());
    client.start(["printf 'Password: '; stty -echo; read pw; stty echo; echo; echo len-${#pw}", '*****', 'echo next'].join('\n'));
    client.send({ type: 'confirm', step: (await client.next('prompt-confirm')).step });
    const prompt = await client.next('prompt-password');
    expect(client.types()).not.toContain('command-complete');
    client.send({ type: 'confirm-with-password', step: prompt.step, password: 'hunter2' });
    expect(await client.next('command-complete')).toMatchObject({ index: 0, outcome: { basis: 'shell-prompt' } });
    expect(client.loggedOutput()).toContain('len-7');
    expect(client.loggedOutput()).not.toContain('hunter2');
    expect((await client.next('prompt-confirm')).command.content).toBe('echo next');
  });

  it('after a skipped password, waits for the command instead of typing the next one into it', async () => {
    await openSession(local());
    client.start(["printf 'Password: '; read pw; echo len-${#pw}", '*****', 'echo next'].join('\n'));
    client.send({ type: 'confirm', step: (await client.next('prompt-confirm')).step });
    client.send({ type: 'skip', step: (await client.next('prompt-password')).step });
    // The operator answers in the terminal instead.
    client.type('abc\r');
    expect((await client.next('command-complete')).index).toBe(0);
    expect(client.loggedOutput()).toContain('len-3');
    expect((await client.next('prompt-confirm')).command.content).toBe('echo next');
    // The next command was typed only once this one had ended.
    const types = client.types();
    expect(types.indexOf('command-complete')).toBeLessThan(types.lastIndexOf('prompt-confirm'));
    expect(types.filter((t) => t === 'prompt-confirm')).toHaveLength(2);
  });

  it('withdraws a password request the command stopped making, and sends nothing to the shell', async () => {
    await openSession(local());
    // Asks, and gives up without reading once the test lets it.
    const gate = gatePath();
    client.start([`printf 'Password: '; while [ ! -e ${gate} ]; do sleep 0.01; done; echo; echo gave-up`, '*****', 'echo next'].join('\n'));
    client.send({ type: 'confirm', step: (await client.next('prompt-confirm')).step });
    const prompt = await client.next('prompt-password');
    fs.writeFileSync(gate, '');
    expect((await client.next('decision-withdrawn')).step).toBe(prompt.step);
    expect((await client.next('command-complete')).index).toBe(0);
    const next = await client.next('prompt-confirm');
    expect(next.command.content).toBe('echo next');

    client.send({ type: 'confirm-with-password', step: prompt.step, password: 'hunter2' });
    await client.next('error');
    client.send({ type: 'confirm', step: next.step });
    await client.next('session-complete');
    expect(client.output).not.toContain('hunter2');
    const state = client.messages.filter((m) => m.type === 'state-update').at(-1);
    expect(state?.type === 'state-update' && state.state.commands.map((c) => c.status)).toEqual(['completed', 'skipped', 'completed']);
  });

  it('reports why the session ended when the shell exits', async () => {
    await openSession(local());
    client.type('exit 3\r');
    const msg = await client.next('disconnected');
    expect(msg.reason).toBe('Shell exited with code 3');
  });

  it('ends the session when the shell dies while a command awaits approval', async () => {
    await openSession(local());
    // The first command kills its own shell, once the test lets it.
    const gate = gatePath();
    client.start(`(while [ ! -e ${gate} ]; do sleep 0.01; done; kill -9 $$) &\necho second`);
    const first = await client.next('prompt-confirm');
    client.send({ type: 'confirm', step: first.step });
    const second = await client.next('prompt-confirm');
    fs.writeFileSync(gate, '');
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

  const saved = (overrides: Partial<ConnectionInput> = {}, server: TestSshServer = sshd) => saveConnection({
    connectionType: 'ssh',
    host: '127.0.0.1',
    port: server.port,
    username: server.username,
    authMethod: 'password',
    ...overrides,
  });

  it('authenticates with a password, runs commands on a PTY and disconnects', async () => {
    await openSession(saved(), sshd.password);
    expect(sshd.events).toContain('auth:password:ok');
    expect(sshd.events).toContain('pty:xterm-256color:80x24');
    expect(sshd.events).toContain('shell');

    await runConfirmThenSkip();

    client.send({ type: 'disconnect' });
    await client.next('disconnected');
    await expect.poll(() => sshd.events).toContain('shell:closed');
  });

  it('authenticates with a private key', async () => {
    await openSession(saved({ authMethod: 'privateKey', privateKey: sshd.clientPrivateKey }));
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
        const connection = saved({ authMethod: 'privateKey', privateKey: fs.readFileSync(keyPath, 'utf-8') }, keyed);
        await openSession(connection, 'key-passphrase');
        expect(keyed.events).toContain('auth:publickey:ok');
        client.send({ type: 'disconnect' });
        await client.next('disconnected');

        client.send({ type: 'connect', connection, secret: 'wrong' });
        expect((await client.next('disconnected')).reason).toMatch(/Connection failed/);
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
      await openSession(saved({}, early), early.password);
      await expect.poll(() => client.output).toContain('Welcome to the test host');
      client.start('echo hi');
      // The only prompt was in the early output.
      await client.next('prompt-confirm', () => true, 3_000);
    } finally {
      client.send({ type: 'disconnect' });
      await early.close();
    }
  });

  it('rejects a wrong password without opening a shell', async () => {
    client.send({ type: 'connect', connection: saved(), secret: 'wrong' });
    const msg = await client.next('disconnected');
    expect(msg.reason).toMatch(/Connection failed: SSH: /);
    expect(sshd.events).toContain('auth:password:rejected');
    expect(sshd.events).not.toContain('shell');
  });

  it('rejects an unknown private key', async () => {
    const other = await startTestSshServer();
    try {
      client.send({ type: 'connect', connection: saved({ authMethod: 'privateKey', privateKey: other.clientPrivateKey }) });
      await client.next('disconnected');
      expect(sshd.events).toContain('auth:publickey:rejected');
      expect(sshd.events).not.toContain('shell');
    } finally {
      await other.close();
    }
  });

  it('rejects an invalid prompt pattern before connecting', async () => {
    client.send({ type: 'connect', connection: saved({ promptPattern: '(' }), secret: sshd.password });
    expect((await client.next('disconnected')).reason).toMatch(/^Connection failed: Invalid prompt pattern/);
    // A connection the refused attempt had opened would reach the server before this one.
    await openSession(saved(), sshd.password);
    expect(sshd.events.filter((e) => e.startsWith('auth:') || e.startsWith('connection:'))).toEqual(['auth:password:ok']);
  });

  it('asks about an unknown host key once, and remembers the one trusted', async () => {
    const connection = saved();
    await openSession(connection, sshd.password);
    const asked = client.messages.filter((m) => m.type === 'prompt-host-key');
    expect(asked).toEqual([{ type: 'prompt-host-key', step: expect.any(Number), host: `127.0.0.1:${sshd.port}`, fingerprint: expect.stringMatching(/^SHA256:/), known: null }]);
    client.send({ type: 'disconnect' });
    await client.next('disconnected');

    await openSession(connection, sshd.password);
    expect(client.messages.filter((m) => m.type === 'prompt-host-key')).toHaveLength(1);
  });

  it('does not authenticate to a host whose key changed until the operator trusts it', async () => {
    const connection = saved();
    await openSession(connection, sshd.password);
    const trusted = client.messages.find((m) => m.type === 'prompt-host-key')!;
    client.send({ type: 'disconnect' });
    await client.next('disconnected');

    // Another server (another host key) answers on the saved address.
    const impostor = await startTestSshServer({ username: sshd.username, password: sshd.password });
    try {
      const moved = saved({}, impostor);
      // Same host and port as the trusted entry, as an attacker would see it.
      setHostKey({ id: moved, host: '127.0.0.1', port: impostor.port }, (trusted as { fingerprint: string }).fingerprint);
      client.trustHostKeys = false;
      const from = client.messages.length;
      client.send({ type: 'connect', connection: moved, secret: impostor.password });
      const asked = await client.next('prompt-host-key');
      expect(asked.known).toBe((trusted as { fingerprint: string }).fingerprint);
      expect(asked.fingerprint).not.toBe(asked.known);

      // An answer to the question of the earlier connection trusts nothing here.
      client.send({ type: 'trust-host-key', step: (trusted as { step: number }).step });
      expect((await client.next('error')).message).toBe(`Question ${(trusted as { step: number }).step} is not awaiting your answer`);
      client.send({ type: 'disconnect' });
      await client.next('disconnected');
      await expect.poll(() => impostor.events).toContain('connection:closed');
      expect(impostor.events.filter((e) => e.startsWith('auth:'))).toEqual([]);
      expect(client.types().slice(from)).not.toContain('connected');
    } finally {
      await impostor.close();
    }
  });

  it.each([
    ['given another address', (id: number) => updateConnection(id, {
      name: 'moved', connectionType: 'ssh', host: '127.0.0.1', port: sshd.port + 1, username: sshd.username, authMethod: 'password',
    })],
    ['deleted', (id: number) => deleteConnection(id)],
  ])('does not trust a host key for a connection %s while the key awaited a decision', async (_, change) => {
    const connection = saved();
    client.trustHostKeys = false;
    client.send({ type: 'connect', connection, secret: sshd.password });
    const asked = await client.next('prompt-host-key');
    change(connection);
    client.send({ type: 'trust-host-key', step: asked.step });
    expect((await client.next('disconnected')).reason).toMatch(/no longer this connection's address/);
    expect(sshd.events.filter((e) => e.startsWith('auth:'))).toEqual([]);
    expect(getConnection(connection)?.hostKey).toBeUndefined();
  });

  it('reports why the session ended when the remote shell exits', async () => {
    await openSession(saved(), sshd.password);
    client.type('exit 4\r');
    const msg = await client.next('disconnected');
    expect(msg.reason).toBe('Remote shell exited with code 4');
  });
});

describe('session lifecycle and ownership', () => {
  let sshd: TestSshServer;
  /** Never answers authentication: a client stays mid-connect. */
  let slow: TestSshServer;
  let other: SessionClient | null;

  beforeEach(async () => {
    sshd = await startTestSshServer();
    slow = await startTestSshServer({ holdAuth: true });
    other = null;
  });

  afterEach(async () => {
    await other?.close();
    await sshd.close();
    await slow.close();
  });

  /** Connects `c` to `server` with the right password. */
  const connectTo = (server: TestSshServer = sshd, c: SessionClient = client) => c.send({
    type: 'connect',
    connection: saveConnection({ connectionType: 'ssh', host: '127.0.0.1', port: server.port, username: server.username, authMethod: 'password' }),
    secret: server.password,
  });
  const openSsh = async (c: SessionClient = client) => {
    connectTo(sshd, c);
    await c.next('connected');
  };

  const shellsClosed = (server: TestSshServer = sshd) => server.events.filter((e) => e === 'shell:closed').length;

  it('closes the previous shell when a new session replaces it', async () => {
    await openSsh();
    await openSsh();
    await expect.poll(() => shellsClosed()).toBe(1);

    client.start('echo fresh-$((2+2))');
    const prompt = await client.next('prompt-confirm');
    client.send({ type: 'confirm', step: prompt.step });
    await client.next('command-complete');
    expect(client.loggedOutput()).toContain('fresh-4');
  });

  it('tells the previous owner when another client takes over', async () => {
    await openSsh();
    other = await SessionClient.connect(app.wsUrl);
    await openSsh(other);
    expect((await client.next('disconnected')).reason).toBe('Replaced by a new connection');
  });

  it('ends the session when its socket closes', async () => {
    await openSsh();
    await client.close();
    await expect.poll(() => shellsClosed()).toBe(1);
  });

  it('accepts neither commands nor keystrokes from a client that does not own the session', async () => {
    await openSsh();
    client.start('echo owned-$((3+3))');
    const prompt = await client.next('prompt-confirm');

    other = await SessionClient.connect(app.wsUrl);
    other.send({ type: 'confirm', step: prompt.step });
    expect((await other.next('error')).message).toBe('Session is owned by another client');

    client.send({ type: 'confirm', step: prompt.step });
    await client.next('command-complete');
    // The shell accepts keystrokes again, but only from its owner. The other
    // client's reply comes after its keystrokes were handled; the owner's line
    // then reaches the shell after anything they had let through.
    other.type('echo intruder-$((4+4))\r');
    other.send({ type: 'confirm', step: prompt.step });
    await other.next('error');
    client.type('echo fence-$((5+5))\r');
    await expect.poll(() => client.loggedOutput()).toContain('fence-10');
    expect(client.loggedOutput()).toContain('owned-6');
    expect(client.loggedOutput()).not.toContain('intruder-8');
    expect(other.output).toBe('');
  });

  it('reports a disconnect it was asked for once, not again when the shell closes', async () => {
    await openSsh();
    client.send({ type: 'disconnect' });
    await client.next('disconnected');
    await expect.poll(() => sshd.events).toContain('connection:closed');
    // A round trip after the connection closed: a second notice would come before its reply.
    client.send({ type: 'abort' });
    await client.next('error');
    expect(client.types().filter((t) => t === 'disconnected')).toHaveLength(1);
  });

  it('cancels a connection attempt on disconnect', async () => {
    connectTo(slow);
    await expect.poll(() => slow.events).toContain('auth:held');
    client.send({ type: 'disconnect' });
    expect((await client.next('disconnected')).reason).toBe('Disconnected by the client');
    await expect.poll(() => slow.events).toContain('connection:closed');
    expect(client.types()).not.toContain('connected');
    expect(slow.events).not.toContain('shell');
  });

  it('discards a connection attempt that a newer request superseded', async () => {
    connectTo(slow);
    await expect.poll(() => slow.events).toContain('auth:held');
    connectTo();
    await client.next('connected');
    await expect.poll(() => slow.events).toContain('connection:closed');
    expect(client.types().filter((t) => t === 'connected')).toHaveLength(1);
    expect(slow.events).not.toContain('shell');

    client.start('echo current-$((5+5))');
    const prompt = await client.next('prompt-confirm');
    client.send({ type: 'confirm', step: prompt.step });
    await client.next('command-complete');
    expect(client.loggedOutput()).toContain('current-10');
  });

  it('cancels a connection attempt when its socket closes', async () => {
    connectTo(slow);
    await expect.poll(() => slow.events).toContain('auth:held');
    await client.close();
    await expect.poll(() => slow.events).toContain('connection:closed');
    expect(slow.events).not.toContain('shell');

    // The slot is free for the next client.
    other = await SessionClient.connect(app.wsUrl);
    await openSsh(other);
  });
});

describe('the boundary to the outside', () => {
  /** An HTTP request with headers fetch() does not allow (Host). */
  function request(method: string, path: string, headers: Record<string, string> = {}, body?: unknown): Promise<{ status: number; body: string }> {
    const url = new URL(path, app.baseUrl);
    return new Promise((resolve, reject) => {
      const req = http.request(url, { method, headers: { 'content-type': 'application/json', ...headers } }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode!, body: data }));
      });
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }

  it.each([
    ['another site', { Origin: 'http://evil.example' }],
    ['a DNS-rebinding host name', { Host: 'evil.example:3000' }],
  ])('refuses a session socket from %s', async (_what, headers) => {
    await expect(SessionClient.connect(app.wsUrl, headers)).rejects.toThrow(/403/);
  });

  it('refuses an upgrade with a malformed Host header and keeps serving', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(new URL('/ws/session', app.baseUrl), {
        headers: {
          Host: '[bad',
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        },
      });
      req.on('response', (res) => resolve(res.statusCode!));
      req.on('upgrade', (res) => resolve(res.statusCode!));
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(403);
    expect((await request('GET', '/api/health')).status).toBe(200);
  });

  it('accepts a session socket from its own page', async () => {
    const own = await SessionClient.connect(app.wsUrl, { Origin: app.baseUrl });
    await own.close();
  });

  it.each([
    ['another site', { Origin: 'http://evil.example' }],
    ['a DNS-rebinding host name', { Host: 'evil.example:3000' }],
  ])('refuses API requests from %s', async (_what, headers) => {
    expect((await request('GET', '/api/connections', headers)).status).toBe(403);
    expect((await request('POST', '/api/command-lists', headers, { name: 'x' })).status).toBe(403);
  });

  it.each([
    ['not JSON', 'not json', 'Invalid JSON'],
    ['null', 'null', 'message must be an object'],
    ['an array', '[]', 'message must be an object'],
    ['an unknown type', '{"type":"rm -rf"}', 'Unknown message type: rm -rf'],
    ['start without a list', '{"type":"start"}', 'id must be an integer'],
    ['a password that is not a string', '{"type":"confirm-with-password","step":1}', 'password is required'],
    ['an unknown result', '{"type":"resolve","step":1,"result":"maybe"}', 'result must be one of completed, failed'],
    ['a huge terminal', '{"type":"resize","cols":1000000000,"rows":24}', 'cols must be an integer from 1 to 1000'],
  ])('answers a message that is %s with an error and keeps serving', async (_what, text, error) => {
    await openSession(local());
    client.sendRaw(text);
    const msg = await client.next('error');
    expect(msg.message).toContain(error);
    // The server and the session are still there.
    client.start('echo alive-$((1+1))');
    client.send({ type: 'confirm', step: (await client.next('prompt-confirm')).step });
    await client.next('command-complete');
    expect(client.loggedOutput()).toContain('alive-2');
  });

  it('rejects a connection that does not exist', async () => {
    client.send({ type: 'connect', connection: 424242 });
    expect((await client.next('disconnected')).reason).toBe('Connection failed: No such connection');
  });

  it('rejects a list that does not exist', async () => {
    await openSession(local());
    client.send({ type: 'start', listId: 424242 });
    expect((await client.next('error')).message).toBe('No such command list');
  });

  it.each([
    ['a port that is not a number', { port: 'abc' }, 'port must be an integer from 1 to 65535'],
    ['a port out of range', { port: 70000 }, 'port must be an integer from 1 to 65535'],
    ['an unknown auth method', { authMethod: 'weird' }, 'authMethod must be one of password, privateKey'],
    ['a name that is not a string', { name: { a: 1 } }, 'name must be a string'],
    ['key authentication without a key', { authMethod: 'privateKey' }, 'privateKey is required'],
  ])('refuses to save a connection with %s, answering in JSON', async (_what, change, error) => {
    const res = await request('POST', '/api/connections', {}, {
      name: 'x', connectionType: 'ssh', host: 'h', port: 22, username: 'u', authMethod: 'password', ...change,
    });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: expect.stringContaining(error) });
  });

  it('answers malformed JSON and unknown ids in JSON, without internals', async () => {
    const bad = await request('POST', '/api/command-lists', {}, undefined);
    expect(bad.status).toBe(400);
    const raw = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(new URL('/api/command-lists', app.baseUrl), { method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode!, body: data }));
      });
      req.on('error', reject);
      req.end('{"name":');
    });
    expect(raw.status).toBe(400);
    expect(raw.body).not.toMatch(/at .*\.js/);
    expect((await request('PUT', '/api/command-lists/424242', {}, { name: 'x' })).status).toBe(404);
    expect(JSON.parse((await request('GET', '/api/connections/abc')).body)).toEqual({ error: expect.stringContaining('id') });
  });

  it('never returns a saved private key', async () => {
    const created = await request('POST', '/api/connections', {}, {
      name: 'k', connectionType: 'ssh', host: 'h', port: 22, username: 'u', authMethod: 'privateKey', privateKey: 'SECRET-KEY',
    });
    expect(created.status).toBe(201);
    const { id } = JSON.parse(created.body);
    for (const res of [created, await request('GET', `/api/connections/${id}`), await request('GET', '/api/connections')]) {
      expect(res.body).not.toContain('SECRET-KEY');
    }
    expect(JSON.parse((await request('GET', `/api/connections/${id}`)).body).hasPrivateKey).toBe(true);
  });
});
