import { expect, type APIRequestContext, type Page } from '@playwright/test';
import {
  cameraTest as test, createList, createLocalConnection, runList, confirmCommand, commandItem, logList, enableHand,
  recordedGestures,
} from './support/app.js';

// A thumbs-up approves the command on screen, so these tests check both that
// a deliberate thumbs-up does approve and that nothing else does. The camera
// is a generated video of real hands (see support/fake-video.ts).
//
// A test that expects no approval would also pass if recognition did not
// work at all, so those tests first require evidence that the recognizer saw
// the shapes in the video.

async function startOneCommand(page: Page, request: APIRequestContext, command: string): Promise<void> {
  const connection = await createLocalConnection(request);
  const list = await createList(request, command);
  await runList(page, list, connection);
  await expect(confirmCommand(page)).toHaveText(`$ ${command}`);
}

/** Waits until each category has been recognized in at least `frames` frames. */
async function expectRecognized(page: Page, categories: string[], frames = 3): Promise<void> {
  await expect
    .poll(async () => {
      const { counts } = await recordedGestures(page);
      return categories.filter((c) => (counts[c] ?? 0) < frames);
    }, { message: `recognizer should report ${categories.join(', ')}`, timeout: 20_000 })
    .toEqual([]);
}

test.describe('a thumbs-up after lowering the hand', () => {
  test.use({ cameraVideo: 'thumbCycle' });

  test('approves the command', async ({ cameraPage: page, request }) => {
    await startOneCommand(page, request, 'echo thumb-$((6*7))');
    await enableHand(page);
    await expect(commandItem(page, 'echo thumb-')).toHaveClass(/status-completed/, { timeout: 20_000 });
    await expect(logList(page)).toContainText('thumb-42');
  });
});

test.describe('a thumbs-up that was already raised', () => {
  test.use({ cameraVideo: 'thumbHeld' });

  test('does not approve', async ({ cameraPage: page, request }) => {
    await startOneCommand(page, request, 'echo held-$((6*7))');
    await enableHand(page);
    await expectRecognized(page, ['Thumb_Up'], 20);
    await expect(commandItem(page, 'echo held-')).toHaveClass(/status-confirming/);
    await expect(logList(page)).not.toContainText('held-42');
  });
});

test.describe('fist, victory and pointing up', () => {
  test.use({ cameraVideo: 'otherShapes' });

  test('do not approve', async ({ cameraPage: page, request }) => {
    await startOneCommand(page, request, 'echo shapes-$((6*7))');
    await enableHand(page);
    await expectRecognized(page, ['Closed_Fist', 'Victory', 'Pointing_Up']);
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
    await expect(commandItem(page, 'echo first-')).toHaveClass(/status-completed/, { timeout: 20_000 });
    await expect(confirmCommand(page)).toHaveText('$ echo second-$((2+2))');

    // The thumb stays up for about 8 s of the video: the second command
    // must not be approved by it, although the thumb keeps being recognized.
    const before = (await recordedGestures(page)).counts.Thumb_Up ?? 0;
    await page.waitForTimeout(4_000);
    expect((await recordedGestures(page)).counts.Thumb_Up ?? 0).toBeGreaterThan(before + 10);
    await expect(commandItem(page, 'echo second-')).toHaveClass(/status-confirming/);
    await expect(logList(page)).not.toContainText('second-4');

    // When the video loops the hand is lowered and raised again, which is a
    // new deliberate gesture.
    await expect(commandItem(page, 'echo second-')).toHaveClass(/status-completed/, { timeout: 20_000 });
    await expect(logList(page)).toContainText('second-4');
  });
});
