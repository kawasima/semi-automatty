import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { randomBytes } from 'crypto';
import os from 'os';
import type { ClientMessage, CurrentSession, ServerMessage, SessionEvents, SessionView } from '../../../shared/protocol.js';
import { startApp, SessionClient, saveConnection, saveList, type AppHarness } from './support/app-harness.js';
import { startTestSshServer, type TestSshServer } from './support/test-ssh-server.js';

// A session driven by a program through the HTTP API, and pages that watch a
// session: who may answer what, and what each is shown.

const COMMANDS = ['# first step', 'echo out-$((20+22))', '# second step', 'echo then-$((1+1))'].join('\n');
/** A command that asks for a password with echo off, and prints only its length. */
const ASKS = ['stty -echo; printf "Password: "; read p; stty echo; echo; echo length-${#p}', '*****'].join('\n');
const SECRET = 'not-for-the-program';
/**
 * A command that runs until Ctrl-C stops it, and says when it is in the
 * foreground: Ctrl-C sent before then may reach the shell instead, and the
 * command would go on.
 */
const RUNS = 'sh -c \'echo started-$((1+1)); exec sleep 30\' && echo never-$((2+2))';
const local = () => saveConnection({ connectionType: 'local', shellPath: '/bin/sh', workingDir: os.tmpdir() });

let app: AppHarness;
const pages: SessionClient[] = [];

beforeEach(async () => {
  app = await startApp();
});

afterEach(async () => {
  await Promise.all(pages.splice(0).map((p) => p.close()));
  await app.close();
});

async function page(): Promise<SessionClient> {
  const p = await SessionClient.connect(app.wsUrl);
  pages.push(p);
  return p;
}

/** A page that watches the current session; it answers host keys only when told to. */
async function watcher(): Promise<SessionClient> {
  const p = await page();
  p.trustHostKeys = false;
  p.send({ type: 'watch' });
  await p.next('watching');
  return p;
}

/** A program on the HTTP API, as the CLI is: it names itself by a secret identity. */
class Program {
  readonly identity = randomBytes(24).toString('hex');
  session = '';
  private cursor = 0;

  async request(method: string, path: string, body?: unknown, identity = this.identity): Promise<{ status: number; body: any }> {
    const res = await fetch(`${app.baseUrl}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(identity ? { 'X-Semi-Automatty-Driver': identity } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: res.status === 204 ? null : await res.json() };
  }

  /** Asks for a session; the answer as it came. */
  open(connection: number | 'local', listId: number) {
    return this.request('POST', '/api/sessions', { connection, list: listId });
  }

  async start(connection: number | 'local', commands: string): Promise<void> {
    const res = await this.open(connection, saveList(commands));
    expect(res.status).toBe(201);
    this.session = res.body.session;
    this.cursor = 0;
  }

  answer(msg: Extract<ClientMessage, { type: 'confirm' | 'confirm-with-password' | 'skip' | 'resolve' | 'abort' | 'interrupt' }>, session = this.session) {
    return this.request('POST', `/api/sessions/${session}/answer`, msg);
  }

  end(session = this.session) {
    return this.request('DELETE', `/api/sessions/${session}`);
  }

  /** Every session kept, as this program is told of them. */
  async sessions(): Promise<SessionView[]> {
    return (await this.request('GET', '/api/sessions')).body.sessions;
  }

  /** Its session, as it is now. */
  async status(): Promise<SessionView> {
    return (await this.events(Number.MAX_SAFE_INTEGER)).session;
  }

  /** The session in the slot now, whoever drives it. */
  async current(): Promise<CurrentSession> {
    return (await this.request('GET', '/api/session')).body;
  }

  async events(after: number, wait = 0): Promise<SessionEvents> {
    const res = await this.request('GET', `/api/sessions/${this.session}/events?after=${after}&wait=${wait}`);
    expect(res.status).toBe(200);
    return res.body;
  }

  /** Every message of its session so far. */
  async messages(): Promise<ServerMessage[]> {
    return (await this.events(0)).events.map((e) => e.message);
  }

  /** The next message of `type` after the last one taken, waiting for it on the API. */
  async next<T extends ServerMessage['type']>(type: T): Promise<Extract<ServerMessage, { type: T }>> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const read = await this.events(this.cursor, 5);
      for (const e of read.events) {
        this.cursor = e.seq;
        if (e.message.type === type) return e.message as Extract<ServerMessage, { type: T }>;
      }
    }
    throw new Error(`timed out waiting for ${type}`);
  }
}

describe('a session a program drives', () => {
  it('runs a list: the program reads each decision and answers it', async () => {
    const program = new Program();
    await program.start(local(), COMMANDS);

    const first = await program.next('prompt-confirm');
    expect(first).toMatchObject({ command: { content: 'echo out-$((20+22))' }, comments: ['first step'] });
    expect(await program.status()).toMatchObject({ driver: 'program', phase: 'open', pending: first, yours: true });

    expect((await program.answer({ type: 'confirm', step: first.step })).status).toBe(200);
    const second = await program.next('prompt-confirm');
    expect((await program.answer({ type: 'skip', step: second.step })).status).toBe(200);
    await program.next('session-complete');

    const log = (await program.messages()).flatMap((m) => (m.type === 'log' && m.entry.level === 'output' ? [m.entry.message] : [])).join('');
    expect(log).toContain('out-42');
    expect(log).not.toContain('then-2');
    expect((await program.status()).run?.commands.map((c) => c.status)).toEqual(['pending', 'completed', 'pending', 'skipped']);

    expect((await program.end()).status).toBe(204);
    expect(await program.status()).toMatchObject({ phase: 'ended', ended: 'Ended by the program that drove it' });
  });

  it('is refused, and not opened, for a list or prompt pattern wrong whatever the shell', async () => {
    const program = new Program();
    const list = await program.open('local', saveList('#!no-such-directive\necho x'));
    expect(list).toMatchObject({ status: 409, body: { error: expect.stringContaining('unknown directive #!no-such-directive') } });
    const pattern = saveConnection({ connectionType: 'local', shellPath: '/bin/sh', workingDir: os.tmpdir(), promptPattern: '(' });
    const prompt = await program.open(pattern, saveList('echo x'));
    expect(prompt).toMatchObject({ status: 409, body: { error: expect.stringContaining('Invalid prompt pattern') } });
    // Before anyone is asked for the connection's secret.
    const ssh = saveConnection({ connectionType: 'ssh', host: '127.0.0.1', port: 1, username: 'u', authMethod: 'password' });
    const exit = await program.open(ssh, saveList('#!require-exit-status\necho x'));
    expect(exit).toMatchObject({ status: 409, body: { error: 'Line 1: this list requires exit statuses, and an SSH connection does not report them' } });
    expect((await program.current()).session).toBeNull();
  });

  it('is opened only for a program that names itself with a secret identity', async () => {
    const program = new Program();
    for (const identity of ['', 'short']) {
      const res = await program.request('POST', '/api/sessions', { connection: 'local', list: saveList(COMMANDS) }, identity);
      expect(res).toMatchObject({ status: 400, body: { error: expect.stringContaining('X-Semi-Automatty-Driver') } });
    }
    expect((await program.current()).session).toBeNull();
  });

  it('refuses a step of an earlier session, in that session and in the next', async () => {
    const program = new Program();
    await program.start(local(), COMMANDS);
    const old = await program.next('prompt-confirm');
    const earlier = program.session;
    expect((await program.end()).status).toBe(204);

    await program.start(local(), COMMANDS);
    const now = await program.next('prompt-confirm');
    // Every question has a number of its own, across sessions.
    expect(now.step).not.toBe(old.step);
    expect((await program.answer({ type: 'confirm', step: old.step }, earlier)).body.error).toBe(`Session ${earlier} has ended: Ended by the program that drove it`);
    expect((await program.answer({ type: 'confirm', step: old.step })).body.error).toContain(`step ${now.step} is pending`);
    // Nor does an end meant for the earlier one end this one.
    expect((await program.end(earlier)).status).toBe(409);
    expect(await program.status()).toMatchObject({ phase: 'open', pending: now });
  });

  it('tells a program which sessions it opened, in the order they were opened', async () => {
    const program = new Program();
    await program.start(local(), COMMANDS);
    const first = program.session;
    await program.end();
    await program.start(local(), COMMANDS);
    const other = new Program();
    expect((await program.sessions()).map((s) => [s.id, s.yours])).toEqual([[first, true], [program.session, true]]);
    expect((await other.sessions()).map((s) => s.yours)).toEqual([false, false]);
    // Nor may another program act on them.
    expect((await other.end(program.session)).body.error).toBe(`This program does not drive session ${program.session}`);
  });

  it('answers a stale step with the refusal, and nothing runs', async () => {
    const program = new Program();
    await program.start(local(), COMMANDS);
    const first = await program.next('prompt-confirm');
    const person = await watcher();
    const seen = person.messages.length;
    const kept = (await program.events(0)).seq;
    const res = await program.answer({ type: 'confirm', step: first.step + 1 });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain(`step ${first.step} is pending`);
    expect((await program.status()).pending).toEqual(first);
    // The refusal was the program's answer alone: the page that watches is
    // shown nothing of it (the abort after it is the next it sees), and nothing is kept.
    expect((await program.events(0)).seq).toBe(kept);
    person.send({ type: 'abort' });
    await person.next('state-update');
    expect(person.messages.slice(seen).map((m) => m.type)).not.toContain('error');
  });

  it('takes answers only from the program that opened it', async () => {
    const program = new Program();
    await program.start(local(), COMMANDS);
    const first = await program.next('prompt-confirm');
    const res = await new Program().answer({ type: 'confirm', step: first.step }, program.session);
    expect(res.status).toBe(409);
    expect((await program.status()).pending).toEqual(first);
  });

  it('is not opened while a page has a session: a program never takes the shell', async () => {
    const driver = await page();
    driver.send({ type: 'connect', connection: local() });
    await driver.next('connected');

    const res = await new Program().open('local', saveList(COMMANDS));
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('driven by a page');
    expect(driver.types()).not.toContain('disconnected');
  });

  it('ends when a page connects: a person may always take the shell', async () => {
    const program = new Program();
    await program.start(local(), COMMANDS);
    const first = await program.next('prompt-confirm');

    const person = await page();
    person.send({ type: 'connect', connection: local() });
    await person.next('connected');

    expect(await program.next('disconnected')).toEqual({ type: 'disconnected', reason: 'Replaced by a new connection' });
    expect((await program.answer({ type: 'confirm', step: first.step })).status).toBe(409);
  });

  it('asks a page that watches for a password, and refuses it from the program', async () => {
    const program = new Program();
    await program.start(local(), ASKS);
    const command = await program.next('prompt-confirm');
    const person = await watcher();
    await program.answer({ type: 'confirm', step: command.step });

    const asked = await person.next('prompt-password');
    const refused = await program.answer({ type: 'confirm-with-password', step: asked.step, password: 'guessed' });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain('a person\'s to give');
    expect((await program.answer({ type: 'skip', step: asked.step })).status).toBe(409);

    person.send({ type: 'confirm-with-password', step: asked.step, password: SECRET });
    await program.next('session-complete');
    const said = JSON.stringify(await program.messages());
    expect(said).toContain(`length-${SECRET.length}`);
    expect(said).not.toContain(SECRET);
  });
});

describe('a page that watches', () => {
  it('is shown what happened so far, and then what happens', async () => {
    const program = new Program();
    await program.start(local(), COMMANDS);
    const first = await program.next('prompt-confirm');

    const person = await watcher();
    expect(person.messages[0]).toEqual({ type: 'watching', session: program.session, driver: 'program', connected: true });
    expect(person.messages.some((m) => m.type === 'log' && m.entry.message === 'Local shell started')).toBe(true);
    expect(await person.next('state-update')).toMatchObject({ state: { phase: 'running', list: 'test' } });
    expect(await person.next('prompt-confirm')).toEqual(first);
    await expect.poll(() => person.output).toContain('echo out-$((20+22))');

    await program.answer({ type: 'confirm', step: first.step });
    await person.next('command-complete');
    await expect.poll(() => person.output).toContain('out-42');
  });

  it('may not answer the run', async () => {
    const program = new Program();
    await program.start(local(), COMMANDS);
    const first = await program.next('prompt-confirm');
    const person = await watcher();

    person.send({ type: 'confirm', step: first.step });
    expect(await person.next('error')).toMatchObject({ message: expect.stringContaining('may stop it or end it') });
    expect((await program.status()).pending).toEqual(first);
  });

  it('aborts the run while a command runs: nothing more is typed, and the command goes on', async () => {
    const program = new Program();
    await program.start(local(), ['sleep 1; echo after-$((1+1))', 'echo never-$((2+2))'].join('\n'));
    await program.answer({ type: 'confirm', step: (await program.next('prompt-confirm')).step });
    const person = await watcher();
    await expect.poll(async () => (await program.status()).run?.commands[0].status).toBe('executing');

    person.send({ type: 'abort' });
    await expect.poll(async () => (await program.status()).run?.phase).toBe('aborted');
    // The shell stays open, and the command that ran ends as it would have.
    await expect.poll(() => person.output, { timeout: 5000 }).toContain('after-2');
    expect(await program.status()).toMatchObject({ phase: 'open', pending: null });
    expect(person.output).not.toContain('echo never-');
  });

  it('stops the command that runs with Ctrl-C, and the run goes on observing it', async () => {
    const program = new Program();
    // `&&`: after `;` the shell would go on to the echo, as it decides.
    await program.start(local(), RUNS);
    const first = await program.next('prompt-confirm');
    const person = await watcher();
    // Nothing runs while the typed command awaits approval: Skip erases it.
    person.send({ type: 'interrupt' });
    expect((await person.next('error')).message).toContain('No command is running');

    await program.answer({ type: 'confirm', step: first.step });
    await expect.poll(() => person.output).toContain('started-2');
    person.send({ type: 'interrupt' });
    // The prompt comes back: the command no longer runs, and never printed.
    await expect.poll(async () => (await program.status()).run?.commands[0].status, { timeout: 5000 }).not.toBe('executing');
    expect(person.output).not.toContain('never-4');
    expect((await program.messages()).some((m) => m.type === 'log' && m.entry.message.startsWith('Sent Ctrl-C'))).toBe(true);
  });

  it('ends the session: the shell closes, for the program that drove it too', async () => {
    const program = new Program();
    await program.start(local(), COMMANDS);
    const first = await program.next('prompt-confirm');
    const person = await watcher();

    person.send({ type: 'end-session' });
    expect(await program.next('disconnected')).toEqual({ type: 'disconnected', reason: 'Ended by a person who watched it' });
    expect(await person.next('disconnected')).toEqual({ type: 'disconnected', reason: 'Ended by a person who watched it' });
    expect((await program.current()).session).toBeNull();
    expect((await program.answer({ type: 'confirm', step: first.step })).body.error).toBe(`Session ${program.session} has ended: Ended by a person who watched it`);
  });

  it('leaves the session as it is when it stops watching', async () => {
    const program = new Program();
    await program.start(local(), COMMANDS);
    const first = await program.next('prompt-confirm');
    const person = await watcher();
    person.send({ type: 'disconnect' });
    await person.close();
    expect(await program.status()).toMatchObject({ phase: 'open', pending: first });
  });

  it('may not give the password of a session a page drives', async () => {
    const driver = await page();
    driver.send({ type: 'connect', connection: local() });
    await driver.next('connected');
    driver.start(ASKS);
    const command = await driver.next('prompt-confirm');
    const person = await watcher();
    driver.send({ type: 'confirm', step: command.step });

    const asked = await person.next('prompt-password');
    person.send({ type: 'confirm-with-password', step: asked.step, password: SECRET });
    expect(await person.next('error')).toMatchObject({ message: 'The page that drives this session answers its passwords' });
    driver.send({ type: 'confirm-with-password', step: asked.step, password: SECRET });
    await driver.next('session-complete');
  });

  it('stops watching when the session ends', async () => {
    const driver = await page();
    driver.send({ type: 'connect', connection: local() });
    await driver.next('connected');
    const person = await watcher();
    await driver.close();
    expect(await person.next('disconnected')).toEqual({ type: 'disconnected', reason: 'Client disconnected' });

    // The next session is not shown to it, nor does it take its answers.
    const next = await page();
    next.send({ type: 'connect', connection: local() });
    await next.next('connected');
    next.start(COMMANDS);
    await next.next('prompt-confirm');
    const seen = person.messages.length;
    person.send({ type: 'abort' });
    expect((await person.next('error')).message).toBe('Session is owned by another client');
    expect(person.messages.slice(seen).map((m) => m.type)).toEqual(['error']);
    expect(person.output).not.toContain('echo out-');
  });

  it('is shown that a run it came to after its end has finished', async () => {
    const program = new Program();
    await program.start(local(), 'echo done-$((2+2))');
    await program.answer({ type: 'confirm', step: (await program.next('prompt-confirm')).step });
    await program.next('session-complete');

    const person = await watcher();
    expect(await person.next('session-complete')).toMatchObject({ type: 'session-complete' });
  });

  it('has nothing to watch without a session', async () => {
    const person = await page();
    person.send({ type: 'watch' });
    expect(await person.next('error')).toEqual({ type: 'error', message: 'No session to watch' });
  });
});

describe('an SSH connection a program opens', () => {
  let sshd: TestSshServer;

  beforeEach(async () => {
    sshd = await startTestSshServer();
  });

  afterEach(async () => {
    await sshd.close();
  });

  it('waits for a page that watches to give the secret and trust the host key', async () => {
    const connection = saveConnection({
      connectionType: 'ssh', host: '127.0.0.1', port: sshd.port, username: sshd.username, authMethod: 'password',
    });
    const program = new Program();
    await program.start(connection, COMMANDS);
    const secret = await program.next('prompt-secret');
    expect(await program.status()).toMatchObject({ phase: 'connecting', pending: secret });

    const person = await watcher();
    expect(await person.next('prompt-secret')).toEqual({ type: 'prompt-secret', step: secret.step, what: 'password', connection: `${sshd.username}@127.0.0.1:${sshd.port}` });
    person.send({ type: 'give-secret', step: secret.step, secret: sshd.password });

    const key = await person.next('prompt-host-key');
    expect((await program.status()).pending).toEqual(key);
    // Each question has its own number: the secret's answers nothing now.
    person.send({ type: 'trust-host-key', step: secret.step });
    expect((await person.next('error')).message).toBe(`Question ${secret.step} is not awaiting your answer`);
    person.send({ type: 'trust-host-key', step: key.step });

    const first = await program.next('prompt-confirm');
    expect(first.step).toBeGreaterThan(key.step);
    expect(sshd.events).toContain('auth:password:ok');
    expect(JSON.stringify(await program.messages())).not.toContain(sshd.password);
  });

  it('ends when a page that watches declines the host key', async () => {
    const connection = saveConnection({
      connectionType: 'ssh', host: '127.0.0.1', port: sshd.port, username: sshd.username, authMethod: 'password',
    });
    const program = new Program();
    await program.start(connection, COMMANDS);
    const person = await watcher();
    const secret = await person.next('prompt-secret');
    person.send({ type: 'give-secret', step: secret.step, secret: sshd.password });
    const key = await person.next('prompt-host-key');

    person.send({ type: 'decline', step: key.step });
    expect(await program.next('disconnected')).toEqual({ type: 'disconnected', reason: 'Connection cancelled: the host key was not trusted' });
    expect((await program.status()).phase).toBe('ended');
  });

  it('refuses a decline of a question another page answered, and the run goes on', async () => {
    const connection = saveConnection({
      connectionType: 'ssh', host: '127.0.0.1', port: sshd.port, username: sshd.username, authMethod: 'password',
    });
    const program = new Program();
    await program.start(connection, COMMANDS);
    const first = await watcher();
    const second = await watcher();
    const secret = await first.next('prompt-secret');
    await second.next('prompt-secret');
    first.send({ type: 'give-secret', step: secret.step, secret: sshd.password });
    // The second page stops asking for what the first gave.
    expect(await second.next('question-answered')).toEqual({ type: 'question-answered', step: secret.step });
    const key = await first.next('prompt-host-key');
    await second.next('prompt-host-key');
    first.send({ type: 'trust-host-key', step: key.step });
    await program.next('prompt-confirm');

    // The second page's dialogs, answered late.
    second.send({ type: 'decline', step: key.step });
    expect((await second.next('error')).message).toBe(`Question ${key.step} is not awaiting your answer`);
    second.send({ type: 'decline', step: secret.step });
    expect((await second.next('error')).message).toBe(`Question ${secret.step} is not awaiting your answer`);
    expect(await program.status()).toMatchObject({ phase: 'open', run: { phase: 'running' } });
  });
});

describe('what a session says of itself', () => {
  it('names the list the run has, not one a start the run refused', async () => {
    const driver = await page();
    driver.send({ type: 'connect', connection: local() });
    await driver.next('connected');
    driver.start(COMMANDS);
    await driver.next('prompt-confirm');
    const running = (await new Program().current()).session?.run?.list;
    expect(running).toBe('test');

    driver.start('echo another');
    expect((await driver.next('error')).message).toBe('The run has already started');
    expect((await new Program().current()).session?.run?.list).toBe(running);
  });

  it('says a run the end of its session cut short was aborted', async () => {
    const program = new Program();
    await program.start(local(), COMMANDS);
    await program.next('prompt-confirm');
    expect((await program.end()).status).toBe(204);
    expect(await program.status()).toMatchObject({ phase: 'ended', run: { phase: 'aborted' } });
  });

  it('is read with its events at one moment: ended, and why, once another session has begun', async () => {
    const program = new Program();
    await program.start(local(), COMMANDS);
    await program.next('prompt-confirm');
    const person = await page();
    person.send({ type: 'connect', connection: local() });
    await person.next('connected');

    // The prompt the program read is followed, in the same answer, by the
    // end; the session as of that end waits for nothing.
    const after = await program.events(0);
    expect(after.events.at(-1)?.message).toEqual({ type: 'disconnected', reason: 'Replaced by a new connection' });
    expect(after.seq).toBe(after.events.at(-1)?.seq);
    expect(after.session).toMatchObject({ id: program.session, phase: 'ended', ended: 'Replaced by a new connection', pending: null, yours: true });
    expect((await program.current()).session?.id).not.toBe(program.session);
  });

  it('is gone for a server that did not open it', async () => {
    const res = await new Program().request('GET', '/api/sessions/00000000-0000-4000-8000-000000000000/events?after=0');
    expect(res).toMatchObject({ status: 404, body: { error: expect.stringContaining('before the server restarted') } });
    expect((await new Program().request('GET', '/api/sessions/1/events?after=0')).status).toBe(400);
  });

  it('keeps its events and not its state: a long run keeps what it logged from the start', async () => {
    const program = new Program();
    // Each step's state-update carries the whole list: kept, they would grow with its square.
    const lines = Array.from({ length: 400 }, (_, i) => `echo line-${i}`).join('\n');
    await program.start(local(), lines);
    for (let i = 0; i < 400; i++) {
      const asked = await program.next('prompt-confirm');
      expect((await program.answer({ type: 'skip', step: asked.step })).status).toBe(200);
    }
    await program.next('session-complete');
    const read = await program.events(0);
    expect(read.from).toBe(1);
    expect(read.events.map((e) => e.message.type)).not.toContain('state-update');
    expect(read.events.some((e) => e.message.type === 'log' && e.message.entry.message === 'Local shell started')).toBe(true);
    expect(JSON.stringify(read.events).length).toBeLessThan(400 * 2000);
  }, 60_000);
});
