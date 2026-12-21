import { execFileSync } from 'child_process';
import { expect } from '@playwright/test';
import { test, gate, awaitingApproval, createList, createLocalConnection, runList, confirmCommand, confirmBar, commandItem, logList, recordTerminalInput } from './support/app.js';

// Shell output is computed (e.g. $((40+2))), so finding "ok-42" in the log
// proves the command ran, not merely that its text was typed.
const COMMANDS = ['# step one', 'echo ok-$((40+2))', '# step two', 'echo skipped-$((1+1))'].join('\n');

test('OK approves a command and Skip skips one', async ({ page, request }) => {
  const connection = await createLocalConnection(request);
  const list = await createList(request, COMMANDS);
  await runList(page, list, connection);

  await awaitingApproval(page, '$ echo ok-$((40+2))');
  await expect(page.locator('#confirm-comments')).toHaveText('step one');
  await page.click('#btn-confirm');
  await expect(commandItem(page, 'echo ok-')).toHaveClass(/status-completed/);
  await expect(logList(page)).toContainText('ok-42');

  await awaitingApproval(page, '$ echo skipped-$((1+1))');
  await page.click('#btn-skip');
  await expect(commandItem(page, 'echo skipped-')).toHaveClass(/status-skipped/);
  await expect(page.locator('#btn-finish')).toBeVisible();
  await expect(logList(page)).toContainText('=== Run finished (not every exit status was checked) ===');
  await expect(commandItem(page, 'echo ok-').locator('.cmd-outcome')).toHaveText('prompt returned');
  await expect(commandItem(page, 'echo skipped-').locator('.cmd-outcome')).toHaveText('skipped');
  await expect(logList(page)).not.toContainText('skipped-2');
});

test('a command that exits other than 0 stops the run until the operator decides', async ({ page, request }) => {
  // zsh reports exit statuses everywhere the tests run; the bash of macOS (3.2) does not.
  const connection = await createLocalConnection(request, execFileSync('/usr/bin/which', ['zsh'], { encoding: 'utf-8' }).trim());
  const list = await createList(request, ['#!require-exit-status', 'echo ok-$((40+2))', 'sh -c "exit 3"', 'echo never-$((1+1))'].join('\n'));
  await runList(page, list, connection);

  await awaitingApproval(page, '$ echo ok-$((40+2))');
  await page.click('#btn-confirm');
  await expect(commandItem(page, 'echo ok-').locator('.cmd-outcome')).toHaveText('exit 0');

  await awaitingApproval(page, '$ sh -c "exit 3"');
  await page.click('#btn-confirm');
  await expect(page.locator('#unresolved-message')).toHaveText('The command exited with status 3. Carry on with the next command, or stop the run?');
  await expect(commandItem(page, 'sh -c')).toHaveClass(/status-exit-reported/);
  await expect(page.locator('#btn-mark-failed')).toBeEnabled();
  await page.click('#btn-mark-failed');
  await expect(commandItem(page, 'sh -c').locator('.cmd-outcome')).toHaveText('exit 3, marked failed');
  await expect(page.locator('#btn-finish')).toBeVisible();
  await expect(logList(page)).not.toContainText('never-2');
});

test('Enter approves a command and S skips one', async ({ page, request }) => {
  // The terminal has focus after a confirmation. A shortcut must not also be
  // sent to the shell as terminal input, or the late "\r" runs the next
  // command and an "s" is typed in front of it.
  const terminalInput = recordTerminalInput(page);
  const connection = await createLocalConnection(request);
  const list = await createList(request, COMMANDS);
  await runList(page, list, connection);

  await awaitingApproval(page, '$ echo ok-$((40+2))');
  await page.keyboard.press('Enter');
  await expect(commandItem(page, 'echo ok-')).toHaveClass(/status-completed/);
  await expect(logList(page)).toContainText('ok-42');

  await awaitingApproval(page, '$ echo skipped-$((1+1))');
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
  await expect(logList(page)).toContainText('Run aborted by the operator');
  await expect(logList(page)).not.toContainText('ok-42');
});

test('a held Enter approves one command, not the next', async ({ page, request }) => {
  const terminalInput = recordTerminalInput(page);
  const connection = await createLocalConnection(request);
  const list = await createList(request, ['echo first-$((1+1))', 'echo second-$((2+2))'].join('\n'));
  await runList(page, list, connection);

  await awaitingApproval(page, '$ echo first-$((1+1))');
  await page.keyboard.down('Enter');
  await expect(commandItem(page, 'echo first-')).toHaveClass(/status-completed/);
  await awaitingApproval(page, '$ echo second-$((2+2))');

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
  // The first command kills its own shell, once the test lets it.
  const kill = gate();
  const first = `(while [ ! -e ${kill.path} ]; do sleep 0.01; done; kill -9 $$) &`;
  const list = await createList(request, [first, 'echo orphan-$((3+3))'].join('\n'));
  await runList(page, list, connection);

  await awaitingApproval(page, `$ ${first}`);
  await page.keyboard.press('Enter');
  await awaitingApproval(page, '$ echo orphan-$((3+3))');
  kill.open();
  await expect(logList(page)).toContainText('Session ended: Shell exited by signal 9');
  await expect(confirmBar(page)).toBeHidden();
  await expect(page.locator('#btn-finish')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(logList(page)).not.toContainText('orphan-6');
});

test('a second press right after an approval does not approve the next command', async ({ page, request }) => {
  const connection = await createLocalConnection(request);
  const list = await createList(request, ['echo first-$((1+1))', 'echo second-$((2+2))'].join('\n'));
  await runList(page, list, connection);

  await awaitingApproval(page, '$ echo first-$((1+1))');
  await page.keyboard.press('Enter');
  // The next command appears within a fraction of a second; a quick second
  // press (a double tap) was meant for the first one.
  await expect(confirmCommand(page)).toHaveText('$ echo second-$((2+2))');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(500);
  await expect(commandItem(page, 'echo second-')).toHaveClass(/status-confirming/);

  await awaitingApproval(page, '$ echo second-$((2+2))');
  await page.keyboard.press('Enter');
  await expect(commandItem(page, 'echo second-')).toHaveClass(/status-completed/);
});

test('a second click right after Skip does not skip the next command', async ({ page, request }) => {
  const connection = await createLocalConnection(request);
  const list = await createList(request, ['echo a', 'echo b', 'echo c'].join('\n'));
  await runList(page, list, connection);

  await awaitingApproval(page, '$ echo a');
  await page.click('#btn-skip');
  // Skip shows the next command at once; a second click meant for the first
  // lands on it (force: as a person's click would, enabled or not).
  await expect(confirmCommand(page)).toHaveText('$ echo b');
  await page.click('#btn-skip', { force: true });
  await page.waitForTimeout(500);
  await expect(commandItem(page, 'echo b')).toHaveClass(/status-confirming/);
  await expect(commandItem(page, 'echo a')).toHaveClass(/status-skipped/);
});

test('a refused password leaves the question on screen, to be answered again', async ({ page, request }) => {
  // The first password the page sends is refused, as the server refuses one
  // that output followed: the question stands.
  let refused = false;
  await page.routeWebSocket(/\/ws\/session$/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      if (!refused && typeof message === 'string' && JSON.parse(message).type === 'confirm-with-password') {
        refused = true;
        ws.send(JSON.stringify({ type: 'error', message: 'Did not send the password: the command printed more after asking for it' }));
        return;
      }
      server.send(message);
    });
  });
  const connection = await createLocalConnection(request);
  const asks = 'stty -echo; printf "Password: "; read p; stty echo; echo; echo length-${#p}';
  const list = await createList(request, [asks, '*****'].join('\n'));
  await runList(page, list, connection);
  await awaitingApproval(page, `$ ${asks}`);
  await page.click('#btn-confirm');

  await expect(page.locator('#password-field')).toBeVisible();
  await expect(page.locator('#btn-confirm')).toBeEnabled();
  await page.fill('#password-field', 'first');
  await page.click('#btn-confirm');
  await expect(logList(page)).toContainText('Did not send the password');
  await expect(page.locator('#password-field')).toBeVisible();
  await expect(page.locator('#password-field')).toHaveValue('');
  await expect(page.locator('#btn-confirm')).toBeEnabled();

  await page.fill('#password-field', 'second');
  await page.click('#btn-confirm');
  await expect(logList(page)).toContainText('length-6');
  await expect(page.locator('#password-field')).toBeHidden();
});

test('a password request the command stopped making closes, and the password is not sent', async ({ page, request }) => {
  const connection = await createLocalConnection(request);
  // Asks, and gives up without reading once the test lets it.
  const giveUp = gate();
  const asking = `printf 'Password: '; while [ ! -e ${giveUp.path} ]; do sleep 0.01; done; echo; echo gave-up`;
  const list = await createList(request, [asking, '*****', 'echo next'].join('\n'));
  await runList(page, list, connection);

  await awaitingApproval(page, `$ ${asking}`);
  await page.click('#btn-confirm');
  await expect(page.locator('#password-field')).toBeVisible();
  await page.fill('#password-field', 'hunter2');
  giveUp.open();
  await expect(logList(page)).toContainText('Decision withdrawn: the command is no longer asking for the password');
  await expect(page.locator('#password-field')).toBeHidden();
  await expect(page.locator('#password-field')).toHaveValue('');
  await awaitingApproval(page, '$ echo next');
  await expect(commandItem(page, '*****').locator('.cmd-outcome')).toHaveText('not sent');
});
