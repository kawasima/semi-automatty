import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { fileURLToPath } from 'url';
import { startApp, SessionClient, saveConnection, type AppHarness } from './support/app-harness.js';
import { createList } from '../db.js';

// scripts/semi as an agent runs it: one process per command, against a
// running server, keeping what it needs between them.

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../scripts/semi.ts');

let app: AppHarness;
let state: string;

beforeEach(async () => {
  app = await startApp();
  state = fs.mkdtempSync(path.join(os.tmpdir(), 'semi-state-'));
});

afterEach(async () => {
  await app.close();
  fs.rmSync(state, { recursive: true, force: true });
});

function semi(...args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], {
      env: { ...process.env, SEMI_AUTOMATTY_URL: app.baseUrl, XDG_STATE_HOME: state },
    }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: stdout + stderr });
    });
  });
}

const stepIn = (out: string) => Number(/waits for step (\d+)/.exec(out)?.[1]);

describe('semi', () => {
  it('runs a list: start, wait, confirm, skip, end', async () => {
    saveConnection({ name: 'sh', connectionType: 'local', shellPath: '/bin/sh', workingDir: os.tmpdir() });
    createList('two steps', ['# first', 'echo out-$((20+22))', 'echo then-$((1+1))'].join('\n'));

    expect(await semi('start', 'two steps', '--on', 'sh')).toMatchObject({ code: 0 });
    const first = await semi('wait', '--timeout', '10');
    expect(first.code).toBe(0);
    expect(first.out).toContain('line 2: echo out-$((20+22))');
    expect(first.out).toContain('  # first');

    expect((await semi('confirm', String(stepIn(first.out)))).code).toBe(0);
    const second = await semi('wait', '--timeout', '10');
    expect(second).toMatchObject({ code: 0 });
    expect(second.out).toContain('out-42');
    expect(second.out).toContain('line 3: echo then-$((1+1))');

    await semi('skip', String(stepIn(second.out)));
    const over = await semi('wait', '--timeout', '10');
    expect(over.code).toBe(3);
    expect(over.out).toContain('completed');
    expect(await semi('end')).toMatchObject({ code: 0, out: 'ended\n' });
  });

  it('says when the session waits for a person, and may not skip the password', async () => {
    saveConnection({ name: 'sh', connectionType: 'local', shellPath: '/bin/sh', workingDir: os.tmpdir() });
    createList('asks', ['stty -echo; printf "Password: "; read p; stty echo; echo', '*****'].join('\n'));
    await semi('start', 'asks', '--on', 'sh');
    await semi('confirm', String(stepIn((await semi('wait', '--timeout', '10')).out)));

    const asked = await semi('wait', '--timeout', '10');
    expect(asked.code).toBe(2);
    expect(asked.out).toContain('waits for a person on a page that watches it: the password line 2');
    expect(asked.out).toContain('for line 1: stty -echo');
    const refused = await semi('skip', /\(step (\d+)\)/.exec(asked.out)![1]);
    expect(refused).toMatchObject({ code: 1, out: expect.stringContaining('a person\'s to give') });
    // Told once: the next wait waits for the person, here until its timeout.
    const started = Date.now();
    expect((await semi('wait', '--timeout', '2')).code).toBe(124);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1500);
  });

  it('gives up waiting at its timeout while a command runs', async () => {
    saveConnection({ name: 'sh', connectionType: 'local', shellPath: '/bin/sh', workingDir: os.tmpdir() });
    createList('slow', 'sleep 5');
    await semi('start', 'slow', '--on', 'sh');
    await semi('confirm', String(stepIn((await semi('wait', '--timeout', '10')).out)));
    const waited = await semi('wait', '--timeout', '1');
    expect(waited.code).toBe(124);
    expect(waited.out).toContain(': running');
    await semi('abort');
  });

  it('says why its session ended once a page has taken the shell', async () => {
    const connection = saveConnection({ name: 'sh', connectionType: 'local', shellPath: '/bin/sh', workingDir: os.tmpdir() });
    createList('mine', 'echo mine');
    await semi('start', 'mine', '--on', 'sh');
    await semi('wait', '--timeout', '10');

    const page = await SessionClient.connect(app.wsUrl);
    try {
      page.send({ type: 'connect', connection });
      await page.next('connected');
      page.start('echo theirs');
      await page.next('prompt-confirm');

      const waited = await semi('wait', '--timeout', '10');
      expect(waited.code).toBe(3);
      expect(waited.out).toContain('ended (Replaced by a new connection)');
      expect(waited.out).toContain('now: session');
      expect(await semi('confirm', '1')).toMatchObject({ code: 1, out: expect.stringContaining('drives no session') });
      // The page's session is read from its first message.
      const next = await semi('wait', '--timeout', '10');
      expect(next.out).toContain('[info] Local shell started');
      expect(next.out).toContain('[command] Typed: echo theirs');
    } finally {
      await page.close();
    }
  });

  it('says its session is gone after the server restarted, and drives none of the new ones', async () => {
    saveConnection({ name: 'sh', connectionType: 'local', shellPath: '/bin/sh', workingDir: os.tmpdir() });
    createList('mine', 'echo mine');
    await semi('start', 'mine', '--on', 'sh');
    await semi('wait', '--timeout', '10');

    const port = Number(new URL(app.baseUrl).port);
    await app.close();
    app = await startApp({ port });
    // The new server numbers its first session 1 too, and is driven by someone else.
    const page = await SessionClient.connect(app.wsUrl);
    try {
      page.send({ type: 'connect', connection: saveConnection({ connectionType: 'local', shellPath: '/bin/sh', workingDir: os.tmpdir() }) });
      await page.next('connected');
      page.start('echo theirs');
      await page.next('prompt-confirm');

      expect(await semi('wait', '--timeout', '10')).toMatchObject({ code: 3, out: expect.stringContaining('ended (the server restarted)') });
      expect(await semi('confirm', '1')).toMatchObject({ code: 1, out: expect.stringContaining('drives no session') });
    } finally {
      await page.close();
    }
  });

  it('ends a session that already ended without an error, waited for or not', async () => {
    saveConnection({ name: 'sh', connectionType: 'local', shellPath: '/bin/sh', workingDir: os.tmpdir() });
    createList('exits', 'exit');
    await semi('start', 'exits', '--on', 'sh');
    await semi('confirm', String(stepIn((await semi('wait', '--timeout', '10')).out)));
    await expect.poll(async () => (await fetch(`${app.baseUrl}/api/session`).then((r) => r.json())).session.phase).toBe('ended');
    expect(await semi('end')).toMatchObject({ code: 0, out: expect.stringContaining('had already ended') });

    await semi('start', 'exits', '--on', 'sh');
    await semi('confirm', String(stepIn((await semi('wait', '--timeout', '10')).out)));
    const waited = await semi('wait', '--timeout', '10');
    expect(waited).toMatchObject({ code: 3, out: expect.stringMatching(/session \d+: ended \(.+\)/) });
    expect(await semi('end')).toMatchObject({ code: 0, out: 'this program drives no session\n' });
  });

  it('prints a line the shell wrote in two pieces as one line', async () => {
    saveConnection({ name: 'sh', connectionType: 'local', shellPath: '/bin/sh', workingDir: os.tmpdir() });
    // Two chunks, apart by more than the quiet period: two output entries.
    createList('split', 'printf "out-4"; sleep 0.5; printf "2\\n"');
    await semi('start', 'split', '--on', 'sh');
    await semi('confirm', String(stepIn((await semi('wait', '--timeout', '10')).out)));
    const done = await semi('wait', '--timeout', '10');
    expect(done.code).toBe(3);
    expect(done.out).toMatch(/^out-42$/m);
    expect((await semi('log', '--tail', '100')).out).toMatch(/^out-42$/m);
  });

  it('prints all its output when what reads it is slow', async () => {
    saveConnection({ name: 'sh', connectionType: 'local', shellPath: '/bin/sh', workingDir: os.tmpdir() });
    // About 2 MB of output, more than a pipe holds.
    createList('chatty', 'i=0; while [ $i -lt 20000 ]; do echo line-$i-..........................................................................................; i=$((i+1)); done');
    await semi('start', 'chatty', '--on', 'sh');
    await semi('confirm', String(stepIn((await semi('wait', '--timeout', '10')).out)));
    await expect.poll(async () => (await fetch(`${app.baseUrl}/api/session`).then((r) => r.json())).session.run.phase, { timeout: 30_000 }).toBe('completed');

    const out = await new Promise<string>((resolve) => {
      execFile('/bin/sh', ['-c', `"${process.execPath}" "${CLI}" wait --timeout 10 | (sleep 1; cat)`], {
        env: { ...process.env, SEMI_AUTOMATTY_URL: app.baseUrl, XDG_STATE_HOME: state }, maxBuffer: 64 << 20,
      }, (_err, stdout) => resolve(stdout));
    });
    expect(out).toContain('line-19999-');
    expect(out.trimEnd().split('\n').at(-1)).toMatch(/^session \d+, driven by this program, running "chatty": completed$/);
  }, 60_000);

  it('reads a session a page drives, and does not drive it', async () => {
    const page = await SessionClient.connect(app.wsUrl);
    try {
      page.send({ type: 'connect', connection: saveConnection({ connectionType: 'local', shellPath: '/bin/sh', workingDir: os.tmpdir() }) });
      await page.next('connected');
      page.start('echo seen-$((3*3))');
      await page.next('prompt-confirm');

      const read = await semi('wait', '--timeout', '10');
      expect(read.code).toBe(0);
      expect(read.out).toContain('driven by a page');
      expect(await semi('confirm', String(stepIn(read.out)))).toMatchObject({ code: 1, out: expect.stringContaining('drives no session') });
      expect(await semi('start', '1')).toMatchObject({ code: 1, out: expect.stringContaining('driven by a page') });
    } finally {
      await page.close();
    }
  });
});
