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

    // If the hand is enabled while the thumb is up, the first approval waits
    // for the video to lower it, up to one loop (9.5 s).
    await enableHand(page);
    await expect(commandItem(page, 'echo first-')).toHaveClass(/status-completed/, { timeout: 30_000 });
    await expect(confirmCommand(page)).toHaveText('$ echo second-$((2+2))');

    // The thumb stays up. Wait until the recognizer has seen it in many more
    // frames (counted, not timed, because the frame rate differs by machine):
    // the second command must still be waiting.
    const before = (await recordedGestures(page)).counts;
    await expect
      .poll(async () => (await recordedGestures(page)).counts.Thumb_Up ?? 0, { timeout: 15_000 })
      .toBeGreaterThanOrEqual((before.Thumb_Up ?? 0) + 10);
    const after = (await recordedGestures(page)).counts;
    expect(after.None ?? 0, 'the video must not have lowered the hand in between').toBe(before.None ?? 0);
    await expect(commandItem(page, 'echo second-')).toHaveClass(/status-confirming/, { timeout: 0 });
    await expect(logList(page)).not.toContainText('second-4', { timeout: 0 });
  });
});

test.describe('a camera that was refused once', () => {
  test.use({ cameraVideo: 'thumbCycle' });

  test('can be enabled again and then approves', async ({ cameraPage: page, request }) => {
    // The first getUserMedia call is refused, as when the user denies the
    // permission prompt; later calls reach the fake camera.
    await page.addInitScript(() => {
      const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      let refused = false;
      navigator.mediaDevices.getUserMedia = (constraints) => {
        if (!refused) {
          refused = true;
          return Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));
        }
        return original(constraints);
      };
    });
    await startOneCommand(page, request, 'echo retry-$((6*7))');

    const toggle = page.locator('#btn-hand-toggle');
    await toggle.click();
    await expect(logList(page)).toContainText('Hand gestures unavailable: Permission denied');
    await expect(toggle).toHaveCSS('opacity', '0.4');
    await expect(toggle).toBeEnabled();

    await enableHand(page);
    await expect(commandItem(page, 'echo retry-')).toHaveClass(/status-completed/, { timeout: 20_000 });
    await expect(logList(page)).toContainText('retry-42');
  });
});

test.describe('MediaPipe usage logging', () => {
  test.use({ cameraVideo: 'thumbHeld' });

  test('cannot reach another origin', async ({ cameraPage: page, request }) => {
    await startOneCommand(page, request, 'echo csp');
    await enableHand(page);
    // The endpoint MediaPipe Tasks posts its metrics to.
    const result = await page.evaluate(() =>
      fetch('https://odml.pa.googleapis.com/v1/log', { method: 'POST' }).then(() => 'sent', (err) => `blocked: ${err}`),
    );
    expect(result).toMatch(/^blocked/);
  });
});
