import { expect } from '@playwright/test';
import { startTestSshServer, type TestSshServer } from '../server/src/__tests__/support/test-ssh-server.js';
import { test, createList, createSshConnection, runList, confirmBar, confirmCommand, commandItem, logList, trustHostKey } from './support/app.js';

// SSH through the UI: saved connection, password dialog, PTY, confirm, output.
// The SSH server runs in the test process and the application connects to it.

let sshd: TestSshServer;

test.beforeEach(async () => {
  sshd = await startTestSshServer();
});

test.afterEach(async () => {
  await sshd.close();
});

test('runs a command over SSH after password entry and host key confirmation', async ({ page, request }) => {
  const connection = await createSshConnection(request, sshd);
  const list = await createList(request, ['# remote', 'echo remote-$((40+2))'].join('\n'));
  await runList(page, list, connection);

  await expect(page.locator('#password-dialog')).toHaveAttribute('open', '');
  await page.fill('#connect-password', sshd.password);
  await page.press('#connect-password', 'Enter');
  await expect(page.locator('#password-dialog')).not.toHaveAttribute('open', '');
  await expect(page.locator('#connect-password')).toHaveValue('');
  expect(await trustHostKey(page)).toMatch(new RegExp(`^First connection to 127\\.0\\.0\\.1:${sshd.port}\\.[\\s\\S]*SHA256:`));

  await expect(confirmCommand(page)).toHaveText('$ echo remote-$((40+2))');
  expect(sshd.events).toContain('auth:password:ok');
  await page.click('#btn-confirm');
  await expect(commandItem(page, 'echo remote-')).toHaveClass(/status-completed/);
  await expect(logList(page)).toContainText('remote-42');
  await expect(page.locator('#btn-finish')).toBeVisible();
});

test('connects once with the password entered after an earlier dialog was dismissed', async ({ page, request }) => {
  const connection = await createSshConnection(request, sshd);
  const list = await createList(request, 'echo once');
  const sockets: string[] = [];
  page.on('websocket', (ws) => sockets.push(ws.url()));

  await runList(page, list, connection);
  await page.fill('#connect-password', 'typed-then-abandoned');
  await page.keyboard.press('Escape');
  await expect(page.locator('#password-dialog')).not.toHaveAttribute('open', '');
  await expect(page.locator('#connect-password')).toHaveValue('');

  await page.click('#btn-run');
  await page.locator('.connection-info', { hasText: connection.name }).click();
  await page.fill('#connect-password', sshd.password);
  await page.click('#btn-submit-password');
  await trustHostKey(page);
  await expect(confirmCommand(page)).toHaveText('$ echo once');
  expect(sockets).toHaveLength(1);
  expect(sshd.events.filter((e) => e.startsWith('auth:password'))).toEqual(['auth:password:ok']);
});

test('ends the session on a wrong password, and connects on the next try', async ({ page, request }) => {
  const connection = await createSshConnection(request, sshd);
  const list = await createList(request, 'echo retried');
  await runList(page, list, connection);

  await page.fill('#connect-password', 'wrong');
  await page.click('#btn-submit-password');
  // Trusted before authentication: the next try is not asked again.
  await trustHostKey(page);
  await expect(logList(page)).toContainText('Session ended: Connection failed: SSH: ');
  expect(sshd.events).toContain('auth:password:rejected');
  expect(sshd.events).not.toContain('shell');

  await page.click('#btn-finish');
  await page.click('#btn-run');
  await page.locator('.connection-info', { hasText: connection.name }).click();
  await page.fill('#connect-password', sshd.password);
  await page.click('#btn-submit-password');
  await expect(confirmCommand(page)).toHaveText('$ echo retried');
});

test('Abort while connecting cancels the connection; the run never starts', async ({ page, request }) => {
  const slow = await startTestSshServer({ holdAuth: true });
  try {
    const connection = await createSshConnection(request, slow);
    const list = await createList(request, 'echo never-$((1+1))');
    await runList(page, list, connection);
    await page.fill('#connect-password', slow.password);
    await page.click('#btn-submit-password');
    // Authentication is never answered: Abort lands inside it, once the host
    // key is trusted.
    await trustHostKey(page);
    await expect(logList(page)).toContainText('Trusted host key');
    await expect.poll(() => slow.events).toContain('auth:held');
    page.once('dialog', (dialog) => void dialog.accept());
    await page.click('#btn-abort');
    await expect(logList(page)).toContainText('Session ended: Connection cancelled');
    await expect(page.locator('#btn-finish')).toBeVisible();

    await expect.poll(() => slow.events).toContain('connection:closed');
    expect(slow.events).not.toContain('shell');
    await expect(confirmBar(page)).toBeHidden();
  } finally {
    await slow.close();
  }
});
