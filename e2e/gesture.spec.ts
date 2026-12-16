import { expect, type Page } from '@playwright/test';
import {
  cameraTest as test, createList, createLocalConnection, runList, confirmCommand, commandItem, logList, enableHand,
} from './support/app.js';

// A thumbs-up approves the command on screen, so these tests check both that
// a deliberate thumbs-up does approve and that nothing else does. The camera
// is a generated video of real hands (see support/fake-video.ts).

async function startOneCommand(page: Page, request: Parameters<typeof createList>[0], command: string) {
  const connection = await createLocalConnection(request);
  const list = await createList(request, command);
  await runList(page, list, connection);
  await expect(confirmCommand(page)).toHaveText(`$ ${command}`);
}

test.describe('a thumbs-up after lowering the hand', () => {
  test.use({ cameraVideo: 'thumbCycle' });

  test('approves the command', async ({ cameraPage: page, request }) => {
    await startOneCommand(page, request, 'echo thumb-$((6*7))');
    await enableHand(page);
    await expect(commandItem(page, 'echo thumb-')).toHaveClass(/status-completed/);
    await expect(logList(page)).toContainText('thumb-42');
  });
});

test.describe('a thumbs-up that was already raised', () => {
  test.use({ cameraVideo: 'thumbHeld' });

  test('does not approve', async ({ cameraPage: page, request }) => {
    await startOneCommand(page, request, 'echo held-$((6*7))');
    await enableHand(page);
    await page.waitForTimeout(6_000);
    await expect(commandItem(page, 'echo held-')).toHaveClass(/status-confirming/);
    await expect(logList(page)).not.toContainText('held-42');
  });
});

test.describe('fist, victory and pointing up', () => {
  test.use({ cameraVideo: 'otherShapes' });

  test('do not approve', async ({ cameraPage: page, request }) => {
    await startOneCommand(page, request, 'echo shapes-$((6*7))');
    await enableHand(page);
    // One full loop of the video (9 s) plus margin.
    await page.waitForTimeout(11_000);
    await expect(commandItem(page, 'echo shapes-')).toHaveClass(/status-confirming/);
    await expect(logList(page)).not.toContainText('shapes-42');
  });
});

test.describe('a thumbs-up kept raised', () => {
  test.use({ cameraVideo: 'thumbLong' });

  test('approves only the command it was raised for', async ({ cameraPage: page, request }) => {
    const connection = await createLocalConnection(request);
    const list = await createList(request, ['echo first-$((1+1))', 'echo second-$((2+2))'].join('\n'));
    await runList(page, list, connection);
    await expect(confirmCommand(page)).toHaveText('$ echo first-$((1+1))');

    await enableHand(page);
    await expect(commandItem(page, 'echo first-')).toHaveClass(/status-completed/);
    await expect(confirmCommand(page)).toHaveText('$ echo second-$((2+2))');

    // The thumb stays up for about 8 s of the video: the second command
    // must not be approved by it.
    await page.waitForTimeout(4_000);
    await expect(commandItem(page, 'echo second-')).toHaveClass(/status-confirming/);
    await expect(logList(page)).not.toContainText('second-4');

    // When the video loops the hand is lowered and raised again, which is a
    // new deliberate gesture.
    await expect(commandItem(page, 'echo second-')).toHaveClass(/status-completed/, { timeout: 20_000 });
    await expect(logList(page)).toContainText('second-4');
  });
});
