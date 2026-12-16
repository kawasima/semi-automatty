import { test, expect } from '@playwright/test';
import { createList, createLocalConnection, runList, confirmCommand, confirmBar, commandItem, logList, recordTerminalInput } from './support/app.js';

// Shell output is computed (e.g. $((40+2))), so finding "ok-42" in the log
// proves the command ran, not merely that its text was typed.
const COMMANDS = ['# step one', 'echo ok-$((40+2))', '# step two', 'echo skipped-$((1+1))'].join('\n');

test('OK approves a command and Skip skips one', async ({ page, request }) => {
  const connection = await createLocalConnection(request);
  const list = await createList(request, COMMANDS);
  await runList(page, list, connection);

  await expect(confirmCommand(page)).toHaveText('$ echo ok-$((40+2))');
  await expect(page.locator('#confirm-comments')).toHaveText('step one');
  await page.click('#btn-confirm');
  await expect(commandItem(page, 'echo ok-')).toHaveClass(/status-completed/);
  await expect(logList(page)).toContainText('ok-42');

  await expect(confirmCommand(page)).toHaveText('$ echo skipped-$((1+1))');
  await page.click('#btn-skip');
  await expect(commandItem(page, 'echo skipped-')).toHaveClass(/status-skipped/);
  await expect(page.locator('#btn-finish')).toBeVisible();
  await expect(logList(page)).toContainText('=== Migration completed ===');
  await expect(logList(page)).not.toContainText('skipped-2');
});

test('Enter approves a command and S skips one', async ({ page, request }) => {
  // The terminal has focus after a confirmation. A shortcut must not also be
  // sent to the shell as terminal input, or the late "\r" runs the next
  // command and an "s" is typed in front of it.
  const terminalInput = recordTerminalInput(page);
  const connection = await createLocalConnection(request);
  const list = await createList(request, COMMANDS);
  await runList(page, list, connection);

  await expect(confirmCommand(page)).toHaveText('$ echo ok-$((40+2))');
  await page.keyboard.press('Enter');
  await expect(commandItem(page, 'echo ok-')).toHaveClass(/status-completed/);
  await expect(logList(page)).toContainText('ok-42');

  await expect(confirmCommand(page)).toHaveText('$ echo skipped-$((1+1))');
  await page.keyboard.press('s');
  await expect(commandItem(page, 'echo skipped-')).toHaveClass(/status-skipped/);
  await expect(page.locator('#btn-finish')).toBeVisible();
  await expect(logList(page)).not.toContainText('skipped-2');
  expect(terminalInput).toEqual([]);
});

test('Abort stops before the command runs', async ({ page, request }) => {
  const connection = await createLocalConnection(request);
  const list = await createList(request, COMMANDS);
  await runList(page, list, connection);

  await expect(confirmCommand(page)).toHaveText('$ echo ok-$((40+2))');
  page.once('dialog', (dialog) => dialog.accept());
  await page.click('#btn-abort');
  await expect(page.locator('#btn-finish')).toBeVisible();
  await expect(logList(page)).toContainText('Migration aborted by user');
  await expect(logList(page)).not.toContainText('ok-42');
});

test('a held Enter approves one command, not the next', async ({ page, request }) => {
  const terminalInput = recordTerminalInput(page);
  const connection = await createLocalConnection(request);
  const list = await createList(request, ['echo first-$((1+1))', 'echo second-$((2+2))'].join('\n'));
  await runList(page, list, connection);

  await expect(confirmCommand(page)).toHaveText('$ echo first-$((1+1))');
  await page.keyboard.down('Enter');
  await expect(commandItem(page, 'echo first-')).toHaveClass(/status-completed/);
  await expect(confirmCommand(page)).toHaveText('$ echo second-$((2+2))');

  // Still held: further keydowns are auto-repeats of the same press.
  for (let i = 0; i < 5; i++) await page.keyboard.down('Enter');
  await page.waitForTimeout(500);
  await expect(commandItem(page, 'echo second-')).toHaveClass(/status-confirming/);
  await expect(logList(page)).not.toContainText('second-4');

  // A new press is a new approval.
  await page.keyboard.up('Enter');
  await page.keyboard.press('Enter');
  await expect(commandItem(page, 'echo second-')).toHaveClass(/status-completed/);
  await expect(logList(page)).toContainText('second-4');
  expect(terminalInput).toEqual([]);
});

test('a session that ends while a command awaits approval leaves nothing to approve', async ({ page, request }) => {
  const connection = await createLocalConnection(request);
  // The first command kills its own shell shortly after returning.
  const list = await createList(request, ['(sleep 1; kill -9 $$) &', 'echo orphan-$((3+3))'].join('\n'));
  await runList(page, list, connection);

  await expect(confirmCommand(page)).toHaveText('$ (sleep 1; kill -9 $$) &');
  await page.keyboard.press('Enter');
  await expect(confirmCommand(page)).toHaveText('$ echo orphan-$((3+3))');
  await expect(logList(page)).toContainText('Session ended: Shell exited by signal 9');
  await expect(confirmBar(page)).toBeHidden();
  await expect(page.locator('#btn-finish')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(logList(page)).not.toContainText('orphan-6');
});
