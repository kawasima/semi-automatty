import { test, expect } from '@playwright/test';
import { startTestSshServer, type TestSshServer } from '../server/src/__tests__/support/test-ssh-server.js';
import { createList, createSshConnection, runList, confirmCommand, commandItem, logList } from './support/app.js';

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
  const questions: string[] = [];
  page.on('dialog', (dialog) => {
    questions.push(dialog.message());
    void dialog.accept();
  });
  await runList(page, list, connection);

  await expect(page.locator('#password-dialog')).toHaveAttribute('open', '');
  await page.fill('#connect-password', sshd.password);
  await page.press('#connect-password', 'Enter');
  await expect(page.locator('#password-dialog')).not.toHaveAttribute('open', '');
  await expect(page.locator('#connect-password')).toHaveValue('');

  await expect(confirmCommand(page)).toHaveText('$ echo remote-$((40+2))');
  expect(sshd.events).toContain('auth:password:ok');
  await page.click('#btn-confirm');
  await expect(commandItem(page, 'echo remote-')).toHaveClass(/status-completed/);
  await expect(logList(page)).toContainText('remote-42');
  await expect(page.locator('#btn-finish')).toBeVisible();
  expect(questions).toEqual([expect.stringMatching(/^First connection to this host\.[\s\S]*SHA256:/)]);
});

test('connects once with the password entered after an earlier dialog was dismissed', async ({ page, request }) => {
  const connection = await createSshConnection(request, sshd);
  const list = await createList(request, 'echo once');
  page.on('dialog', (dialog) => void dialog.accept());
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
  await expect(confirmCommand(page)).toHaveText('$ echo once');
  expect(sockets).toHaveLength(1);
  expect(sshd.events.filter((e) => e.startsWith('auth:password'))).toEqual(['auth:password:ok']);
});

test('shows an error for a wrong password', async ({ page, request }) => {
  const connection = await createSshConnection(request, sshd);
  const list = await createList(request, 'echo never');
  await runList(page, list, connection);

  page.on('dialog', (dialog) => void dialog.accept());
  await page.fill('#connect-password', 'wrong');
  await page.click('#btn-submit-password');
  await expect(logList(page)).toContainText('Connection failed: SSH: ');
  expect(sshd.events).toContain('auth:password:rejected');
  expect(sshd.events).not.toContain('shell');
});
