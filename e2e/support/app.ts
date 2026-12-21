import fs from 'fs';
import os from 'os';
import path from 'path';
import { test as playwrightTest, expect, type APIRequestContext, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { videoPath, type GestureVideo } from './fake-video.js';

/**
 * Runs the page as if this machine had no network beyond the app's server:
 * every request to another origin is aborted. Returns what went wrong: such
 * requests, and Content-Security-Policy violations other than MediaPipe's
 * usage logging (which the CSP is there to block). A violation means the CSP
 * blocks something the page needs.
 */
async function closedNetwork(context: BrowserContext, page: Page, baseURL: string): Promise<string[]> {
  const own = new URL(baseURL).origin;
  const problems: string[] = [];
  await context.route((url) => url.protocol.startsWith('http') && url.origin !== own, (route) => {
    problems.push(`request to another origin: ${route.request().url()}`);
    return route.abort('internetdisconnected');
  });
  page.on('console', (msg) => {
    if (/Content Security Policy/.test(msg.text()) && !/odml\.pa\.googleapis\.com/.test(msg.text())) {
      problems.push(`CSP violation: ${msg.text()}`);
    }
  });
  return problems;
}

/** Every E2E page runs on a closed network and must not trip the CSP. */
export const test = playwrightTest.extend({
  page: async ({ context, page, baseURL }, use) => {
    const problems = await closedNetwork(context, page, baseURL!);
    await use(page);
    expect(problems, 'requests to other origins and CSP violations').toEqual([]);
  },
});

let seq = 0;
const unique = (prefix: string) => `${prefix}-${Date.now()}-${seq++}`;

export interface Named {
  id: number;
  name: string;
}

/**
 * A saved local connection, by default on /bin/sh, so prompt detection does
 * not depend on the developer's shell. /bin/sh reports no exit statuses;
 * /bin/bash does.
 */
/**
 * A path a shell command can wait on (`while [ ! -e PATH ]; do sleep 0.01; done`)
 * until the test calls `open`: the test decides when the command goes on.
 */
const gates: string[] = [];
process.on('exit', () => {
  for (const dir of gates) fs.rmSync(dir, { recursive: true, force: true });
});

export function gate(): { path: string; open(): void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'semi-automatty-e2e-gate-'));
  gates.push(dir);
  const file = path.join(dir, 'open');
  return { path: file, open: () => fs.writeFileSync(file, '') };
}

export async function createLocalConnection(request: APIRequestContext, shellPath = '/bin/sh'): Promise<Named> {
  const res = await request.post('/api/connections', {
    data: { name: unique(path.basename(shellPath)), connectionType: 'local', shellPath, workingDir: os.tmpdir() },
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

/** Trusts the host key the page asks about; returns what it asked. */
export async function trustHostKey(page: Page): Promise<string> {
  await expect(page.locator('#host-key-dialog')).toHaveAttribute('open', '');
  const asked = await page.locator('#host-key-text').innerText();
  await page.click('#btn-trust-host-key');
  await expect(page.locator('#host-key-dialog')).not.toHaveAttribute('open', '');
  return asked;
}

export const confirmBar = (page: Page): Locator => page.locator('#confirm-bar');
export const confirmCommand = (page: Page): Locator => page.locator('#confirm-command');

/**
 * Waits until `command` awaits approval and can be answered: a decision
 * takes answers only after it has been on screen briefly, which the enabled
 * OK button shows.
 */
export async function awaitingApproval(page: Page, command: string): Promise<void> {
  await expect(confirmCommand(page)).toHaveText(command);
  await expect(page.locator('#btn-confirm')).toBeEnabled();
}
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
export const cameraTest = test.extend<{ cameraVideo: GestureVideo; cameraPage: Page }>({
  cameraVideo: ['thumbCycle', { option: true }],
  cameraPage: async ({ playwright, cameraVideo, baseURL }, use, testInfo) => {
    const browser = await playwright.chromium.launch({ args: fakeCamera(cameraVideo) });
    try {
      const context = await browser.newContext({ baseURL });
      const page = await context.newPage();
      // Recognition must work from start to approval without any other
      // origin (MediaPipe has usage logging; the page's CSP blocks it).
      const problems = await closedNetwork(context, page, baseURL!);
      await use(page);
      expect(problems, 'requests to other origins and CSP violations').toEqual([]);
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
