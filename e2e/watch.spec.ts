import { expect, type APIRequestContext, type Page, type WebSocketRoute } from '@playwright/test';
import { test, createList, createLocalConnection, createSshConnection, runList, awaitingApproval, confirmBar, confirmCommand, commandItem, logList, type Named } from './support/app.js';
import { startTestSshServer } from '../server/src/__tests__/support/test-ssh-server.js';
import type { SessionEvents, SessionView } from '../shared/protocol.js';

// A page that watches a session: one a program drives, and one another page
// drives. It is shown each decision, answers only a password while a program
// drives, and may abort the run, stop the command that runs, or end the
// session.

const COMMANDS = ['# step one', 'echo ok-$((40+2))', 'echo two-$((1+1))'].join('\n');
const SECRET = 'typed-by-a-person';

/** A program on the HTTP API, as scripts/semi is. */
class Program {
  private token = '';
  private session = '';

  constructor(private readonly request: APIRequestContext) {}

  async start(connection: Named, list: Named): Promise<void> {
    const res = await this.request.post('/api/session', { data: { connection: connection.id, list: list.id } });
    expect(res.status()).toBe(201);
    ({ token: this.token, session: this.session } = await res.json());
  }

  private async events(after: number): Promise<SessionEvents> {
    return (await this.request.get(`/api/sessions/${this.session}/events?after=${after}`)).json();
  }

  async status(): Promise<SessionView> {
    return (await this.events(Number.MAX_SAFE_INTEGER)).session;
  }

  /** The step of the decision the run waits for, once it waits for one. */
  async pendingStep(type: 'prompt-confirm' | 'prompt-password'): Promise<number> {
    let step = 0;
    await expect.poll(async () => {
      const pending = (await this.status()).pending;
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
    return JSON.stringify((await this.events(0)).events);
  }

  async end(): Promise<void> {
    await this.request.delete('/api/session', { headers: { 'X-Semi-Automatty-Driver': this.token } });
  }
}

async function watch(page: Page): Promise<void> {
  await page.goto('/');
  await watchFromLists(page, 'A program is running');
}

/** Watches from the lists screen the page is on, without loading it again. */
async function watchFromLists(page: Page, banner: string): Promise<void> {
  await expect(page.locator('#session-banner')).toContainText(banner);
  await page.click('#btn-watch');
}

/** Clicks `button` and accepts the confirmation it asks for. */
async function clickConfirmed(page: Page, button: string): Promise<void> {
  page.once('dialog', (dialog) => dialog.accept());
  await page.click(button);
}

test('a page watches a run a program drives, and may abort it', async ({ page, request }) => {
  const program = new Program(request);
  await program.start(await createLocalConnection(request), await createList(request, COMMANDS));
  try {
    const first = await program.pendingStep('prompt-confirm');
    await watch(page);

    await expect(confirmCommand(page)).toHaveText('$ echo ok-$((40+2))');
    await expect(confirmBar(page).locator('.decision-owner')).toHaveText('The program that drives this run decides. You may abort the run, stop the command, or end the session.');
    await expect(page.locator('#btn-confirm')).toBeHidden();

    expect(await program.answer({ type: 'confirm', step: first })).toBe(200);
    await expect(logList(page)).toContainText('ok-42');
    await expect(commandItem(page, 'echo ok-')).toHaveClass(/status-completed/);
    await expect(confirmCommand(page)).toHaveText('$ echo two-$((1+1))');

    await clickConfirmed(page, '#btn-abort');
    await expect.poll(async () => (await program.status()).run?.phase).toBe('aborted');
    await expect(confirmBar(page)).toBeHidden();
    // The shell is still open: the session may still be ended.
    expect((await program.status()).phase).toBe('open');
    await expect(page.locator('#btn-end-session')).toBeVisible();
  } finally {
    await program.end();
  }
});

test('a page that watches stops the command that runs, then ends the session', async ({ page, request }) => {
  const program = new Program(request);
  await program.start(await createLocalConnection(request), await createList(request, 'sleep 30 && echo never-$((2+2))\necho next'));
  try {
    await watch(page);
    expect(await program.answer({ type: 'confirm', step: await program.pendingStep('prompt-confirm') })).toBe(200);
    await expect(commandItem(page, 'sleep 30')).toHaveClass(/status-executing/);

    await clickConfirmed(page, '#btn-stop-command');
    await expect(logList(page)).toContainText('Sent Ctrl-C to the running command (line 1)');
    await expect(commandItem(page, 'sleep 30')).not.toHaveClass(/status-executing/);
    await expect(logList(page)).not.toContainText('never-4');

    await clickConfirmed(page, '#btn-end-session');
    await expect(logList(page)).toContainText('Session ended: Ended by a person who watched it');
    await expect.poll(async () => (await program.status()).phase).toBe('ended');
    await expect(page.locator('#btn-finish')).toBeVisible();
    await expect(page.locator('#btn-stop-command')).toBeHidden();
    await expect(page.locator('#btn-end-session')).toBeHidden();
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

test('a page that watches the next session is shown nothing of the last, and the socket\'s end closes what it asked', async ({ page, request }) => {
  const sshd = await startTestSshServer();
  let socket: WebSocketRoute | null = null;
  await page.routeWebSocket(/\/ws\/session$/, (ws) => {
    socket = ws;
    ws.connectToServer();
  });
  const first = new Program(request);
  await first.start(await createLocalConnection(request), await createList(request, COMMANDS));
  const second = new Program(request);
  try {
    await first.pendingStep('prompt-confirm');
    await watch(page);
    await expect(commandItem(page, 'echo ok-')).toBeVisible();
    await first.end();
    await expect(logList(page)).toContainText('Session ended');
    await page.click('#btn-finish');

    // The next session connects over SSH: nothing of its run exists yet,
    // and it asks the page that watches for the connection's password.
    await second.start(await createSshConnection(request, sshd), await createList(request, 'echo remote'));
    // The same page, not loaded again: what it showed of the last session is still in it.
    await watchFromLists(page, 'A program is connecting');
    await expect(page.locator('#password-dialog')).toHaveAttribute('open', '');
    await expect(page.locator('#command-list .cmd-item')).toHaveCount(0);
    await expect(logList(page)).not.toContainText('ok-42');
    await expect(logList(page)).not.toContainText('Session ended');

    // The socket closes with the question open: the dialog goes with it.
    await expect.poll(() => socket).not.toBeNull();
    await socket!.close();
    await expect(logList(page)).toContainText('Session ended: Connection to the server closed');
    await expect(page.locator('#password-dialog')).not.toHaveAttribute('open', '');
  } finally {
    await second.end();
    await first.end();
    await sshd.close();
  }
});
