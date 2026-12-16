import { test, expect } from '@playwright/test';
import { createList, createLocalConnection, runList, confirmCommand, commandItem, logList } from './support/app.js';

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
  const terminalInput: string[] = [];
  page.on('websocket', (ws) => {
    if (new URL(ws.url()).pathname.endsWith('/terminal')) {
      ws.on('framesent', (frame) => {
        const text = String(frame.payload);
        if (!text.startsWith('{')) terminalInput.push(text);
      });
    }
  });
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
