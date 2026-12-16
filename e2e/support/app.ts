import os from 'os';
import { test as base, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { videoPath, type GestureVideo } from './fake-video.js';

let seq = 0;
const unique = (prefix: string) => `${prefix}-${Date.now()}-${seq++}`;

export interface Named {
  id: number;
  name: string;
}

/** A saved local connection using /bin/sh, so prompt detection does not depend on the developer's shell. */
export async function createLocalConnection(request: APIRequestContext): Promise<Named> {
  const res = await request.post('/api/connections', {
    data: { name: unique('sh'), connectionType: 'local', shellPath: '/bin/sh', workingDir: os.tmpdir() },
  });
  expect(res.status()).toBe(201);
  return res.json();
}

export async function createSshConnection(
  request: APIRequestContext,
  target: { port: number; username: string },
): Promise<Named> {
  const res = await request.post('/api/connections', {
    data: {
      name: unique('ssh'),
      connectionType: 'ssh',
      host: '127.0.0.1',
      port: target.port,
      username: target.username,
      authMethod: 'password',
    },
  });
  expect(res.status()).toBe(201);
  return res.json();
}

export async function createList(request: APIRequestContext, content: string): Promise<Named> {
  const res = await request.post('/api/command-lists', { data: { name: unique('list'), content } });
  expect(res.status()).toBe(201);
  return res.json();
}

/** Opens a command list and runs it on a saved connection. */
export async function runList(page: Page, list: Named, connection: Named): Promise<void> {
  await page.goto('/');
  await page.locator('.list-info', { hasText: list.name }).click();
  await page.click('#btn-run');
  await expect(page.locator('#connection-select-dialog')).toHaveAttribute('open', '');
  await page.locator('.connection-info', { hasText: connection.name }).click();
}

export const confirmBar = (page: Page): Locator => page.locator('#confirm-bar');
export const confirmCommand = (page: Page): Locator => page.locator('#confirm-command');
export const logList = (page: Page): Locator => page.locator('#log-list');
export const commandItem = (page: Page, text: string): Locator =>
  page.locator('#command-list .cmd-item', { hasText: text });

/**
 * Records keystrokes the page sends to the shell (binary frames on the
 * session socket). Call before the page connects.
 */
export function recordTerminalInput(page: Page): string[] {
  const input: string[] = [];
  page.on('websocket', (ws) => {
    if (!new URL(ws.url()).pathname.endsWith('/ws/session')) return;
    ws.on('framesent', (frame) => {
      if (typeof frame.payload !== 'string') input.push(frame.payload.toString('utf-8'));
    });
  });
  return input;
}

/** Turns on hand gesture approval (recording what it recognizes) and waits until the recognizer runs. */
export async function enableHand(page: Page): Promise<void> {
  await recordGestures(page);
  const toggle = page.locator('#btn-hand-toggle');
  await toggle.click();
  // Loads the Wasm runtime and model, then opens the camera.
  await expect(toggle).toHaveCSS('opacity', '1', { timeout: 60_000 });
}

/** Chromium flags that replace the camera with a generated gesture video. */
export function fakeCamera(video: GestureVideo): string[] {
  return [
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
    `--use-file-for-fake-video-capture=${videoPath(video)}`,
  ];
}

/**
 * `test` with a `cameraPage`: a page in its own browser whose camera plays
 * `cameraVideo`. The camera is chosen per browser launch, so each test gets
 * a fresh browser instead of the shared one.
 */
export const cameraTest = base.extend<{ cameraVideo: GestureVideo; cameraPage: Page }>({
  cameraVideo: ['thumbCycle', { option: true }],
  cameraPage: async ({ playwright, cameraVideo, baseURL }, use, testInfo) => {
    const browser = await playwright.chromium.launch({ args: fakeCamera(cameraVideo) });
    try {
      const context = await browser.newContext({ baseURL });
      const page = await context.newPage();
      // The app must not contact any other origin (MediaPipe has usage
      // logging; the page's CSP blocks it). Record what the page tried.
      const blocked: string[] = [];
      page.on('console', (msg) => {
        if (/Content Security Policy/.test(msg.text())) blocked.push(msg.text());
      });
      page.on('request', (req) => {
        const url = new URL(req.url());
        if (url.protocol.startsWith('http') && url.origin !== new URL(baseURL!).origin) blocked.push(req.url());
      });
      await use(page);
      expect(blocked.filter((b) => !/Content Security Policy/.test(b)), 'requests to other origins').toEqual([]);
      // Report what the recognizer saw, so a failure can be told apart:
      // no frames, slow frames, or frames classified differently.
      const record = await recordedGestures(page).catch(() => null);
      if (record) {
        await testInfo.attach('recognized-gestures', { body: JSON.stringify(record, null, 2), contentType: 'application/json' });
        if (testInfo.status !== testInfo.expectedStatus) console.log(`[${cameraVideo}] recognized: ${JSON.stringify(record)}`);
      }
    } finally {
      await browser.close();
    }
  },
});

export interface GestureRecord {
  /** Frames per recognized category ("None" when no hand was found). */
  counts: Record<string, number>;
  frames: number;
  medianGapMs: number | null;
  maxGapMs: number | null;
}

/**
 * Starts recording what the gesture recognizer reports for each processed
 * frame (exposed on the Hand button as data-gesture). Call before enableHand.
 */
export async function recordGestures(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __gestures: Array<[number, string]> };
    w.__gestures = [];
    const button = document.getElementById('btn-hand-toggle')!;
    new MutationObserver(() => {
      w.__gestures.push([performance.now(), button.dataset.gesture ?? '']);
    }).observe(button, { attributes: true, attributeFilter: ['data-gesture'] });
  });
}

export async function recordedGestures(page: Page): Promise<GestureRecord> {
  return page.evaluate(() => {
    const g = (window as unknown as { __gestures?: Array<[number, string]> }).__gestures ?? [];
    const counts: Record<string, number> = {};
    for (const [, c] of g) counts[c] = (counts[c] ?? 0) + 1;
    const gaps = g.slice(1).map(([t], i) => Math.round(t - g[i][0])).sort((a, b) => a - b);
    return {
      counts,
      frames: g.length,
      medianGapMs: gaps.length ? gaps[Math.floor(gaps.length / 2)] : null,
      maxGapMs: gaps.length ? gaps[gaps.length - 1] : null,
    };
  });
}
