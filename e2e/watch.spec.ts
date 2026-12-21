import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { test, createList, createLocalConnection, runList, awaitingApproval, confirmBar, confirmCommand, commandItem, logList, type Named } from './support/app.js';
import type { Entry, SessionStatus } from '../shared/protocol.js';

// A page that watches a session: one a program drives, and one another page
// drives. It is shown each decision, answers only a password while a program
// drives, and may abort the run.

const COMMANDS = ['# step one', 'echo ok-$((40+2))', 'echo two-$((1+1))'].join('\n');
const SECRET = 'typed-by-a-person';

/** A program on the HTTP API, as scripts/semi is. */
class Program {
  private token = '';

  constructor(private readonly request: APIRequestContext) {}

  async start(connection: Named, list: Named): Promise<void> {
    const res = await this.request.post('/api/session', { data: { connection: connection.id, list: list.id } });
    expect(res.status()).toBe(201);
    this.token = (await res.json()).token;
  }

  async status(): Promise<SessionStatus> {
    return (await this.request.get('/api/session')).json();
  }

  /** The step of the decision the run waits for, once it waits for one. */
  async pendingStep(type: 'prompt-confirm' | 'prompt-password'): Promise<number> {
    let step = 0;
    await expect.poll(async () => {
      const pending = (await this.status()).session?.pending;
      step = pending?.type === type ? pending.step : 0;
      return step;
    }).toBeGreaterThan(0);
    return step;
  }

  async answer(data: object): Promise<number> {
    const res = await this.request.post('/api/session/answer', { data, headers: { 'X-Semi-Automatty-Driver': this.token } });
    return res.status();
  }

  async said(): Promise<string> {
    const { entries } = await (await this.request.get('/api/session/messages?after=0')).json() as { entries: Entry[] };
    return JSON.stringify(entries);
  }

  async end(): Promise<void> {
    await this.request.delete('/api/session', { headers: { 'X-Semi-Automatty-Driver': this.token } });
  }
}

async function watch(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.locator('#session-banner')).toContainText('A program is running');
  await page.click('#btn-watch');
}

test('a page watches a run a program drives, and may abort it', async ({ page, request }) => {
  const program = new Program(request);
  await program.start(await createLocalConnection(request), await createList(request, COMMANDS));
  try {
    const first = await program.pendingStep('prompt-confirm');
    await watch(page);

    await expect(confirmCommand(page)).toHaveText('$ echo ok-$((40+2))');
    await expect(confirmBar(page).locator('.decision-owner')).toHaveText('The program that drives this run decides. You may abort it.');
    await expect(page.locator('#btn-confirm')).toBeHidden();

    expect(await program.answer({ type: 'confirm', step: first })).toBe(200);
    await expect(logList(page)).toContainText('ok-42');
    await expect(commandItem(page, 'echo ok-')).toHaveClass(/status-completed/);
    await expect(confirmCommand(page)).toHaveText('$ echo two-$((1+1))');

    page.once('dialog', (dialog) => dialog.accept());
    await page.click('#btn-abort');
    await expect.poll(async () => (await program.status()).session?.run?.phase).toBe('aborted');
    await expect(confirmBar(page)).toBeHidden();
  } finally {
    await program.end();
  }
});

test('a page that watches gives the password a program cannot', async ({ page, request }) => {
  const program = new Program(request);
  const asks = ['stty -echo; printf "Password: "; read p; stty echo; echo; echo length-${#p}', '*****'].join('\n');
  await program.start(await createLocalConnection(request), await createList(request, asks));
  try {
    const command = await program.pendingStep('prompt-confirm');
    await watch(page);
    await expect(page.locator('#btn-confirm')).toBeHidden();
    expect(await program.answer({ type: 'confirm', step: command })).toBe(200);

    await expect(page.locator('#password-field')).toBeVisible();
    // The person sees what receives the password: a command the program chose.
    await expect(confirmCommand(page)).toHaveText('Password for: $ stty -echo; printf "Password: "; read p; stty echo; echo; echo length-${#p}');
    await expect(page.locator('#btn-confirm')).toBeEnabled();
    expect(await program.answer({ type: 'confirm-with-password', step: await program.pendingStep('prompt-password'), password: 'guessed' })).toBe(409);
    await page.fill('#password-field', SECRET);
    await page.click('#btn-confirm');

    await expect(logList(page)).toContainText(`length-${SECRET.length}`);
    expect(await program.said()).not.toContain(SECRET);
  } finally {
    await program.end();
  }
});

test('a page watches a run another page drives, and is shown no button to answer it', async ({ page, browser, request }) => {
  const list = await createList(request, COMMANDS);
  await runList(page, list, await createLocalConnection(request));
  await awaitingApproval(page, '$ echo ok-$((40+2))');

  const other = await browser.newPage();
  try {
    await other.goto('/');
    await expect(other.locator('#session-banner')).toContainText(`Another page is running "${list.name}"`);
    await other.click('#btn-watch');
    await expect(other.locator('#header-title')).toHaveText(`Watching "${list.name}", driven by another page`);
    await expect(confirmCommand(other)).toHaveText('$ echo ok-$((40+2))');
    await expect(other.locator('#btn-confirm')).toBeHidden();

    await page.click('#btn-confirm');
    await expect(logList(other)).toContainText('ok-42');
    await expect(confirmCommand(other)).toHaveText('$ echo two-$((1+1))');

    await page.close();
    await expect(logList(other)).toContainText('Session ended: Client disconnected');
  } finally {
    await other.close();
  }
});
