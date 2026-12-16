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

test('runs a command over SSH after password entry', async ({ page, request }) => {
  const connection = await createSshConnection(request, sshd);
  const list = await createList(request, ['# remote', 'echo remote-$((40+2))'].join('\n'));
  await runList(page, list, connection);

  await expect(page.locator('#password-dialog')).toHaveAttribute('open', '');
  await page.fill('#connect-password', sshd.password);
  await page.click('#btn-submit-password');

  await expect(confirmCommand(page)).toHaveText('$ echo remote-$((40+2))');
  expect(sshd.events).toContain('auth:password:ok');
  await page.click('#btn-confirm');
  await expect(commandItem(page, 'echo remote-')).toHaveClass(/status-completed/);
  await expect(logList(page)).toContainText('remote-42');
  await expect(page.locator('#btn-finish')).toBeVisible();
});

test('shows an error for a wrong password', async ({ page, request }) => {
  const connection = await createSshConnection(request, sshd);
  const list = await createList(request, 'echo never');
  await runList(page, list, connection);

  await page.fill('#connect-password', 'wrong');
  await page.click('#btn-submit-password');
  await expect(logList(page)).toContainText('Connection failed: SSH: ');
  expect(sshd.events).toContain('auth:password:rejected');
  expect(sshd.events).not.toContain('shell');
});
