import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { execFile } from 'child_process';
import { fileURLToPath } from 'url';
import { startApp, SessionClient, saveConnection, type AppHarness } from './support/app-harness.js';
import { createList } from '../db.js';

// scripts/semi as an agent runs it: one process per command, against a
// running server, keeping what it needs between them.

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../scripts/semi.ts');

let app: AppHarness;
let state: string;
let proxy: Proxy;

/**
 * Stands between the command and the server, so a test decides when a
 * request reaches the server, or when its answer reaches the command. A
 * request held is sent on only once released, and is answered by whatever
 * server is there then; an answer held was given when the request came.
 */
class Proxy {
  readonly url: string;
  private held: Array<{ path: string; release: () => void }> = [];
  private holding: { pattern: RegExp; what: 'request' | 'answer' } | null = null;
  private arrived: Array<() => void> = [];

  private constructor(private readonly server: http.Server, port: number) {
    this.url = `http://127.0.0.1:${port}`;
  }

  static async start(): Promise<Proxy> {
    let proxy!: Proxy;
    const server = http.createServer((req, res) => {
      const asked = `${req.method} ${req.url}`;
      const hold = proxy.holding?.pattern.test(asked) ? proxy.holding.what : null;
      if (hold) proxy.holding = null;
      const keep = (release: () => void) => {
        proxy.held.push({ path: asked, release });
        for (const wake of proxy.arrived.splice(0)) wake();
      };
      const forward = () => {
        const target = new URL(req.url!, app.baseUrl);
        const out = http.request(target, { method: req.method, headers: { ...req.headers, host: target.host } }, (answer) => {
          const pass = () => {
            res.writeHead(answer.statusCode!, answer.headers);
            answer.pipe(res);
          };
          if (hold === 'answer') keep(pass);
          else pass();
        });
        out.on('error', () => res.destroy());
        req.pipe(out);
      };
      if (hold === 'request') keep(forward);
      else forward();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    proxy = new Proxy(server, (server.address() as { port: number }).port);
    return proxy;
  }

  /** Holds the next request (`METHOD path`) that matches `pattern`, or the answer to it. */
  hold(pattern: RegExp, what: 'request' | 'answer' = 'request'): void {
    this.holding = { pattern, what };
  }

  /** Waits until what was asked to be held has come. */
  async heldRequest(): Promise<string> {
    if (this.held.length === 0) await new Promise<void>((resolve) => this.arrived.push(resolve));
    return this.held[0].path;
  }

  release(): void {
    this.held.shift()!.release();
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

beforeEach(async () => {
  app = await startApp();
  proxy = await Proxy.start();
  state = fs.mkdtempSync(path.join(os.tmpdir(), 'semi-state-'));
});

afterEach(async () => {
  await proxy.close();
  await app.close();
  fs.rmSync(state, { recursive: true, force: true });
});

function semi(...args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], {
      env: { ...process.env, SEMI_AUTOMATTY_URL: proxy.url, XDG_STATE_HOME: state },
    }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: stdout + stderr });
    });
  });
}

/** The decision `out` names, as it is answered: <session>:<step>. */
const refIn = (out: string) => /([0-9a-f-]{36}:\d+)/.exec(out)![1];
const sessionIn = (out: string) => /session ([0-9a-f-]{36})/.exec(out)![1];
const sh = () => saveConnection({ name: 'sh', connectionType: 'local', shellPath: '/bin/sh', workingDir: os.tmpdir() });
const current = async () => (await fetch(`${app.baseUrl}/api/session`).then((r) => r.json())).session;

/** The sessions this program keeps marks for. */
function marked(): string[] {
  const root = path.join(state, 'semi-automatty');
  if (!fs.existsSync(root)) return [];
  const [host] = fs.readdirSync(root);
  const sessions = path.join(root, host, 'sessions');
  return fs.existsSync(sessions) ? fs.readdirSync(sessions).sort() : [];
}

describe('semi', () => {
  it('runs a list: start, wait, confirm, skip, end', async () => {
    sh();
    createList('two steps', ['# first', 'echo out-$((20+22))', 'echo then-$((1+1))'].join('\n'));

    const started = await semi('start', 'two steps', '--on', 'sh');
    expect(started.code).toBe(0);
    const id = sessionIn(started.out);
    const first = await semi('wait', '--timeout', '10');
    expect(first.code).toBe(0);
    expect(first.out).toContain(`waits for ${id}:`);
    expect(first.out).toContain('line 2: echo out-$((20+22))');
    expect(first.out).toContain('  # first');
    // A decision this program makes is said by every wait until it is made.
    expect((await semi('wait', '--timeout', '10')).code).toBe(0);

    expect((await semi('confirm', refIn(first.out))).code).toBe(0);
    const second = await semi('wait', '--timeout', '10');
    expect(second).toMatchObject({ code: 0 });
    expect(second.out).toContain('out-42');
    expect(second.out).toContain('line 3: echo then-$((1+1))');

    await semi('skip', refIn(second.out));
    const over = await semi('wait', '--timeout', '10');
    expect(over.code).toBe(3);
    expect(over.out).toContain('completed');
    expect(await semi('end')).toMatchObject({ code: 0, out: expect.stringContaining(`session ${id}, driven by this program, running "two steps": ended (Ended by the program that drove it)`) });
    expect(await semi('end')).toMatchObject({ code: 0, out: 'this program drives no session\n' });
  });

  it('says when the session waits for a person, once, and may not skip the password', async () => {
    sh();
    createList('asks', ['stty -echo; printf "Password: "; read p; stty echo; echo', '*****'].join('\n'));
    await semi('start', 'asks', '--on', 'sh');
    await semi('confirm', refIn((await semi('wait', '--timeout', '10')).out));

    const asked = await semi('wait', '--timeout', '10');
    expect(asked.code).toBe(2);
    expect(asked.out).toContain('waits for a person on a page that watches it: the password line 2');
    expect(asked.out).toContain('for line 1: stty -echo');
    const refused = await semi('skip', refIn(asked.out.split('\n').at(-2)!));
    expect(refused).toMatchObject({ code: 1, out: expect.stringContaining('a person\'s to give') });
    // Told once: the next wait waits for the person, here until its timeout.
    const started = Date.now();
    expect((await semi('wait', '--timeout', '2')).code).toBe(124);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1500);
  });

  it('gives up waiting at its timeout while a command runs, and stops it with Ctrl-C', async () => {
    sh();
    // It says when it is in the foreground: Ctrl-C before then may reach the shell instead.
    createList('slow', 'sh -c \'echo started-$((1+1)); exec sleep 30\' && echo never-$((2+2))');
    await semi('start', 'slow', '--on', 'sh');
    await semi('confirm', refIn((await semi('wait', '--timeout', '10')).out));
    const waited = await semi('wait', '--timeout', '1');
    expect(waited.code).toBe(124);
    expect(waited.out).toContain('started-2');
    expect(waited.out).toContain(': running');
    expect((await semi('interrupt')).code).toBe(0);
    const after = await semi('wait', '--timeout', '10');
    expect(after.out).toContain('[warn] Sent Ctrl-C to the running command (line 1)');
    expect(after.out).not.toContain('never-4');
  });

  it('says why its session ended once a page has taken the shell, and reads the page\'s next', async () => {
    const connection = sh();
    createList('mine', 'echo mine');
    await semi('start', 'mine', '--on', 'sh');
    const mine = refIn((await semi('wait', '--timeout', '10')).out);

    const page = await SessionClient.connect(app.wsUrl);
    try {
      page.send({ type: 'connect', connection });
      await page.next('connected');
      page.start('echo theirs');
      const theirs = await page.next('prompt-confirm');

      const waited = await semi('wait', '--timeout', '10');
      expect(waited.code).toBe(3);
      expect(waited.out).toContain('ended (Replaced by a new connection)');
      // The decision of the session that ended answers nothing, here or in the page's.
      expect(await semi('confirm', mine)).toMatchObject({ code: 1, out: expect.stringContaining('has ended: Replaced by a new connection') });
      const page_ = (await current()).id;
      expect(await semi('confirm', `${page_}:${theirs.step}`)).toMatchObject({ code: 1, out: expect.stringContaining(`This program does not drive session ${page_}`) });
      expect(await semi('abort')).toMatchObject({ code: 1, out: expect.stringContaining('drives no session') });
      // The page's session is read from its first event.
      const next = await semi('wait', '--timeout', '10');
      expect(next.out).toContain('[info] Local shell started');
      expect(next.out).toContain('[command] Typed: echo theirs');
      expect(next.out).toContain('driven by a page');
    } finally {
      await page.close();
    }
  });

  it('is told, when it starts the next session, of the end of one it never waited for', async () => {
    const connection = sh();
    createList('mine', 'echo mine');
    const old = sessionIn((await semi('start', 'mine', '--on', 'sh')).out);
    expect((await semi('status')).out).toContain(`session ${old}, driven by this program`);

    const page = await SessionClient.connect(app.wsUrl);
    try {
      page.send({ type: 'connect', connection });
      await page.next('connected');
    } finally {
      await page.close();
    }
    await expect.poll(current).toBeNull();
    // The old session's end is said before the new one opens, and only once.
    const started = await semi('start', 'mine', '--on', 'sh');
    expect(started.out).toContain(`session ${old}, driven by this program, running "mine": ended (Replaced by a new connection)`);
    const id = sessionIn(started.out.split('\n').at(-2)!);
    const status = await semi('status');
    expect(status.out).toMatch(new RegExp(`^session ${id}, driven by this program`));
    expect(status.out).not.toContain(old);
    expect((await semi('wait', '--timeout', '10')).out).not.toContain(old);
  });

  it('follows the session it opened last, as the server opened them, whatever order their answers came in', async () => {
    sh();
    createList('mine', 'echo mine');
    // The answer to the first start comes after the second start's.
    proxy.hold(/^POST \/api\/sessions$/, 'answer');
    const first = semi('start', 'mine', '--on', 'sh');
    await proxy.heldRequest();
    const older = (await current()).id;
    expect((await semi('end')).code).toBe(0);
    const newer = sessionIn((await semi('start', 'mine', '--on', 'sh')).out);
    proxy.release();
    expect(sessionIn((await first).out)).toBe(older);

    const waited = await semi('wait', '--timeout', '10');
    expect(waited).toMatchObject({ code: 0, out: expect.stringContaining(`waits for ${newer}:`) });
    expect(await semi('status')).toMatchObject({ out: expect.stringMatching(new RegExp(`^session ${newer}, driven by this program`)) });
    expect((await semi('confirm', refIn(waited.out))).code).toBe(0);
  });

  it('keeps no marks of a session it reads once that session is gone', async () => {
    const page = await SessionClient.connect(app.wsUrl);
    let id: string;
    try {
      page.send({ type: 'connect', connection: sh() });
      await page.next('connected');
      id = sessionIn((await semi('wait', '--timeout', '1')).out);
      expect(marked()).toEqual([id]);
    } finally {
      await page.close();
    }
    await expect.poll(current).toBeNull();
    expect((await semi('status')).out).toBe('no session\n');
    expect(marked()).toEqual([]);
  });

  it('keeps the marks of a session opened while another run read which sessions there are', async () => {
    sh();
    createList('mine', 'echo mine');
    // The status was told of no session, and is answered only after one was opened and waited on.
    proxy.hold(/^GET \/api\/sessions$/, 'answer');
    const status = semi('status');
    await proxy.heldRequest();
    const id = sessionIn((await semi('start', 'mine', '--on', 'sh')).out);
    const first = await semi('wait', '--timeout', '10');
    expect(first.code).toBe(0);
    proxy.release();
    expect((await status).out).toBe('no session\n');

    expect(marked()).toEqual([id]);
    const again = await semi('wait', '--timeout', '10');
    // Read on from where the first wait stopped.
    expect(again.out).not.toContain('[info] Local shell started');
    expect(again.out).toContain(`waits for ${id}:`);
  });

  it('reads the end of its session even when it comes between two of its reads', async () => {
    const connection = sh();
    createList('mine', 'echo mine');
    await semi('start', 'mine', '--on', 'sh');
    const id = sessionIn((await semi('wait', '--timeout', '10')).out);

    // The wait has read its session waiting for a decision; its next read is held.
    proxy.hold(/\/events\?/);
    const waiting = semi('wait', '--timeout', '10');
    await proxy.heldRequest();
    const page = await SessionClient.connect(app.wsUrl);
    try {
      page.send({ type: 'connect', connection });
      await page.next('connected');
      proxy.release();
      const waited = await waiting;
      expect(waited.code).toBe(3);
      expect(waited.out).toContain(`session ${id}, driven by this program, running "mine": ended (Replaced by a new connection)`);
      expect(waited.out).not.toContain('waits for');
    } finally {
      await page.close();
    }
  });

  it('never goes back to events it printed when a slower wait finishes after a faster one', async () => {
    sh();
    createList('two', ['echo out-$((20+22))', 'echo then'].join('\n'));
    await semi('start', 'two', '--on', 'sh');
    const first = await semi('wait', '--timeout', '10');

    // A wait whose answer was given before the run moved on, and comes late.
    proxy.hold(/\/events\?/, 'answer');
    const late = semi('wait', '--timeout', '10');
    await proxy.heldRequest();
    await semi('confirm', refIn(first.out));
    const fast = await semi('wait', '--timeout', '10');
    expect(fast.out).toContain('out-42');
    proxy.release();
    await late;

    const next = await semi('wait', '--timeout', '10');
    expect(next.code).toBe(0);
    expect(next.out).not.toContain('out-42');
  });

  it('leaves the session it opened next to an older wait that ends late', async () => {
    sh();
    createList('mine', 'echo mine');
    await semi('start', 'mine', '--on', 'sh');
    const old = sessionIn((await semi('wait', '--timeout', '10')).out);

    // A wait on the old session, held until a new session has been opened.
    proxy.hold(/\/events\?/);
    const waiting = semi('wait', '--timeout', '10');
    await proxy.heldRequest();
    expect((await semi('end')).code).toBe(0);
    const started = await semi('start', 'mine', '--on', 'sh');
    const id = sessionIn(started.out);
    proxy.release();
    expect(await waiting).toMatchObject({ code: 3, out: expect.stringContaining(`session ${old}`) });

    const next = await semi('wait', '--timeout', '10');
    expect(next).toMatchObject({ code: 0, out: expect.stringContaining(`session ${id}, driven by this program`) });
    expect((await semi('confirm', refIn(next.out.split('\n').at(-2)!))).code).toBe(0);
  });

  it('says its session is gone when the server restarted during a read, and drives none of the new ones', async () => {
    sh();
    createList('mine', 'echo mine');
    await semi('start', 'mine', '--on', 'sh');
    const asked = await semi('wait', '--timeout', '10');
    const id = sessionIn(asked.out);

    proxy.hold(/\/events\?/);
    const waiting = semi('wait', '--timeout', '10');
    await proxy.heldRequest();
    const port = Number(new URL(app.baseUrl).port);
    await app.close();
    app = await startApp({ port });
    // The new server's session is driven by someone else.
    const page = await SessionClient.connect(app.wsUrl);
    try {
      page.send({ type: 'connect', connection: sh() });
      await page.next('connected');
      page.start('echo theirs');
      const theirs = await page.next('prompt-confirm');
      proxy.release();

      expect(await waiting).toMatchObject({ code: 3, out: expect.stringContaining(`session ${id}, which this program opened: no longer kept (the server restarted`) });
      expect(marked()).toEqual([]);
      // Its decision names a session the new server does not keep; nor does it drive the new one.
      expect(await semi('confirm', refIn(asked.out))).toMatchObject({ code: 1, out: expect.stringContaining('is kept') });
      expect(await semi('confirm', `${(await current()).id}:${theirs.step}`)).toMatchObject({ code: 1, out: expect.stringContaining('This program does not drive') });
    } finally {
      await page.close();
    }
  });

  it('is told by wait that its session is gone when the server restarted between two of its runs', async () => {
    sh();
    createList('mine', 'echo mine');
    const id = sessionIn((await semi('start', 'mine', '--on', 'sh')).out);
    expect((await semi('wait', '--timeout', '10')).code).toBe(0);

    const port = Number(new URL(app.baseUrl).port);
    await app.close();
    app = await startApp({ port });
    const waited = await semi('wait', '--timeout', '1');
    expect(waited).toMatchObject({ code: 3, out: `session ${id}, which this program opened: no longer kept (the server restarted, or it ended long ago)\nno session\n` });
    expect(marked()).toEqual([]);
  });

  it('is told by wait that its session is no longer kept, and follows the session there is now', async () => {
    await app.close();
    // The server keeps one session: a new one pushes out the last.
    app = await startApp({ maxSessions: 1 });
    const connection = sh();
    createList('mine', 'echo mine');
    const id = sessionIn((await semi('start', 'mine', '--on', 'sh')).out);
    expect((await semi('wait', '--timeout', '10')).code).toBe(0);

    const page = await SessionClient.connect(app.wsUrl);
    try {
      page.send({ type: 'connect', connection });
      await page.next('connected');
      page.start('echo theirs');
      await page.next('prompt-confirm');
      const waited = await semi('wait', '--timeout', '10');
      expect(waited.out.split('\n')[0]).toBe(`session ${id}, which this program opened: no longer kept (the server restarted, or it ended long ago)`);
      expect(waited).toMatchObject({ code: 2, out: expect.stringContaining('driven by a page') });
      expect(marked()).toEqual([(await current()).id]);
    } finally {
      await page.close();
    }
  });

  it('reports a question someone else is asked even when its event is no longer kept', async () => {
    await app.close();
    // Every session keeps its last event alone.
    app = await startApp({ maxEvents: 1 });
    const page = await SessionClient.connect(app.wsUrl);
    try {
      page.send({ type: 'connect', connection: sh() });
      await page.next('connected');
      page.start('echo seen');
      const asked = await page.next('prompt-confirm');
      // The prompt came before what was logged after it.
      await page.next('log');
      const read = await semi('wait', '--timeout', '10');
      expect(read.code).toBe(2);
      expect(read.out).toContain(`waits for ${(await current()).id}:${asked.step}`);
    } finally {
      await page.close();
    }
  });

  it('ends a session that already ended without an error, waited for or not', async () => {
    sh();
    createList('exits', 'exit');
    await semi('start', 'exits', '--on', 'sh');
    await semi('confirm', refIn((await semi('wait', '--timeout', '10')).out));
    await expect.poll(async () => (await current()) === null).toBe(true);
    expect(await semi('end')).toMatchObject({ code: 0, out: expect.stringMatching(/: ended \(Shell exited/) });

    await semi('start', 'exits', '--on', 'sh');
    await semi('confirm', refIn((await semi('wait', '--timeout', '10')).out));
    const waited = await semi('wait', '--timeout', '10');
    expect(waited).toMatchObject({ code: 3, out: expect.stringMatching(/session [0-9a-f-]{36}, .*: ended \(.+\)/) });
    expect(await semi('end')).toMatchObject({ code: 0, out: 'this program drives no session\n' });
  });

  it('prints a line the shell wrote in pieces as one line, and lines of only whitespace', async () => {
    sh();
    // Chunks apart by more than the quiet period: output entries of their own.
    createList('split', 'printf "out-4"; sleep 0.5; printf "2\\n"; sleep 0.5; printf "\\n"; sleep 0.5; printf "   "; sleep 0.5; printf "\\nend\\n"');
    await semi('start', 'split', '--on', 'sh');
    await semi('confirm', refIn((await semi('wait', '--timeout', '10')).out));
    const done = await semi('wait', '--timeout', '10');
    expect(done.code).toBe(3);
    expect(done.out).toMatch(/^out-42\n\n {3}\nend$/m);
    expect((await semi('log', '--tail', '100')).out).toMatch(/^out-42\n\n {3}\nend$/m);
  });

  it('prints all its output when what reads it is slow', async () => {
    sh();
    // About 2 MB of output, more than a pipe holds.
    createList('chatty', 'i=0; while [ $i -lt 20000 ]; do echo line-$i-..........................................................................................; i=$((i+1)); done');
    await semi('start', 'chatty', '--on', 'sh');
    await semi('confirm', refIn((await semi('wait', '--timeout', '10')).out));
    await expect.poll(async () => (await current()).run.phase, { timeout: 30_000 }).toBe('completed');

    const out = await new Promise<string>((resolve) => {
      execFile('/bin/sh', ['-c', `"${process.execPath}" "${CLI}" wait --timeout 10 | (sleep 1; cat)`], {
        env: { ...process.env, SEMI_AUTOMATTY_URL: proxy.url, XDG_STATE_HOME: state }, maxBuffer: 64 << 20,
      }, (_err, stdout) => resolve(stdout));
    });
    expect(out).toContain('line-19999-');
    expect(out.trimEnd().split('\n').at(-1)).toMatch(/^session [0-9a-f-]{36}, driven by this program, running "chatty": completed$/);
  }, 60_000);

  it('reads a session a page drives, and does not drive it', async () => {
    const page = await SessionClient.connect(app.wsUrl);
    try {
      page.send({ type: 'connect', connection: sh() });
      await page.next('connected');
      page.start('echo seen-$((3*3))');
      await page.next('prompt-confirm');

      // Someone else's decision: told once.
      const read = await semi('wait', '--timeout', '10');
      expect(read.code).toBe(2);
      expect(read.out).toContain('driven by a page');
      expect((await semi('wait', '--timeout', '1')).code).toBe(124);
      expect(await semi('confirm', refIn(read.out.split('\n').at(-2)!))).toMatchObject({ code: 1, out: expect.stringContaining('does not drive') });
      expect(await semi('start', '1')).toMatchObject({ code: 1, out: expect.stringContaining('driven by a page') });
    } finally {
      await page.close();
    }
  });
});
