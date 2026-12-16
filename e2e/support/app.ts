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

/** Turns on hand gesture approval and waits until the recognizer runs. */
export async function enableHand(page: Page): Promise<void> {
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
  cameraPage: async ({ playwright, cameraVideo, baseURL }, use) => {
    const browser = await playwright.chromium.launch({ args: fakeCamera(cameraVideo) });
    try {
      const context = await browser.newContext({ baseURL });
      await use(await context.newPage());
    } finally {
      await browser.close();
    }
  },
});
