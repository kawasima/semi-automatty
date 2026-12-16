import { chromium } from '@playwright/test';
import { spawn, type ChildProcess } from 'child_process';
import { mkdirSync } from 'fs';
import { resolve } from 'path';

// Captures the README screenshots against the production build, served by
// its own server with a throwaway data directory (the same launcher as the
// E2E tests), so seeding never touches the developer's database.
// Run `npm run build` first.
const PORT = Number(process.env.SCREENSHOT_PORT ?? 4320);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const API_URL = BASE_URL;
const OUT_DIR = resolve(import.meta.dirname, '../docs/screenshots');

async function startServer(): Promise<ChildProcess> {
  const server = spawn('node', [resolve(import.meta.dirname, '../e2e/support/start-server.mjs')], {
    // The local shell is /bin/sh with a fixed prompt, so the screenshots do
    // not show the developer's shell, user name or host name.
    env: { ...process.env, PORT: String(PORT), SHELL: '/bin/sh', PS1: '$ ', ENV: '' },
    stdio: 'inherit',
  });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${BASE_URL}/api/health`)).ok) return server;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  server.kill('SIGTERM');
  throw new Error(`server did not start on ${BASE_URL}`);
}

interface CommandList {
  id: number;
  name: string;
  content: string;
}

interface Connection {
  id: number;
  name: string;
}

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`API ${method} ${path}: ${res.status}`);
  if (res.status === 204) return undefined as T;
  return res.json() as T;
}

async function main(): Promise<void> {
  mkdirSync(OUT_DIR, { recursive: true });
  const server = await startServer();
  try {
    await capture();
  } finally {
    server.kill('SIGTERM');
  }
}

async function capture(): Promise<void> {

  // --- Seed test data ---
  const list1 = await api<CommandList>('POST', '/api/command-lists', {
    name: 'DB Migration - production',
    content: [
      '# Stop application',
      'systemctl stop myapp',
      '',
      '# Run database migration',
      'cd /opt/myapp && ./migrate.sh',
      '',
      '# Verify migration',
      'psql -U myapp -d production -c "SELECT version FROM schema_info;"',
      '',
      '# Restart application',
      'systemctl start myapp',
      'systemctl status myapp',
    ].join('\n'),
  });

  const list2 = await api<CommandList>('POST', '/api/command-lists', {
    name: 'Server Setup - staging',
    content: [
      '# Install dependencies',
      'apt-get update && apt-get install -y nginx postgresql',
      '',
      '# Configure nginx',
      'cp /opt/config/nginx.conf /etc/nginx/sites-available/myapp',
      'ln -sf /etc/nginx/sites-available/myapp /etc/nginx/sites-enabled/',
      'nginx -t',
      'systemctl reload nginx',
    ].join('\n'),
  });

  const conn = await api<Connection>('POST', '/api/connections', {
    name: 'production-server',
    connectionType: 'ssh',
    host: '192.168.1.100',
    port: 22,
    username: 'deploy',
    authMethod: 'password',
  });

  const localConn = await api<Connection>('POST', '/api/connections', {
    name: 'Local Shell',
    connectionType: 'local',
  });

  console.log('Test data created');

  // --- Launch browser ---
  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();

  const screenshot = async (name: string) => {
    const path = `${OUT_DIR}/${name}.png`;
    await page.screenshot({ path });
    console.log(`  Captured: ${path}`);
  };

  try {
    // 1. List screen
    console.log('1. Capturing list screen...');
    await page.goto(BASE_URL);
    await page.waitForSelector('.lists-panel-row');
    await screenshot('01-list-screen');

    // 2. Detail screen (command preview)
    console.log('2. Capturing detail screen...');
    await page.locator('.list-info', { hasText: 'DB Migration' }).click();
    await page.waitForSelector('#detail-command-list .cmd-item');
    await screenshot('02-detail-screen');

    // 3. Edit screen
    console.log('3. Capturing edit screen...');
    await page.click('#btn-edit-list');
    await page.waitForSelector('#detail-editor:not(.hidden)');
    await screenshot('03-edit-screen');

    // Exit edit mode and go back to detail
    await page.click('#btn-cancel-edit');
    await page.waitForSelector('#detail-command-list:not(.hidden)');

    // 4. Connection select dialog
    console.log('4. Capturing connection select dialog...');
    await page.click('#btn-run');
    await page.waitForSelector('#connection-select-dialog[open]');
    await screenshot('04-connection-select-dialog');

    // 5. Connection edit dialog
    console.log('5. Capturing connection edit dialog...');
    await page.click('#btn-new-connection');
    await page.waitForSelector('#connection-edit-dialog[open]');
    await screenshot('05-connection-edit-dialog');

    // Close the edit dialog
    await page.click('#btn-cancel-conn-edit');
    await page.waitForSelector('#connection-select-dialog[open]');

    // 6. Execution screen (local shell)
    console.log('6. Capturing execution screen...');
    await page.click('#btn-local-shell');
    await page.waitForSelector('#execution-screen:not(.hidden)');
    // Wait for the confirm bar to appear (shell prompt detected + first command typed)
    await page.waitForSelector('#confirm-bar:not(.hidden)', { timeout: 15000 });
    // The buttons are enabled once the decision takes answers (ANSWER_DELAY_MS).
    await page.waitForSelector('#btn-confirm:enabled');
    await screenshot('06-execution-screen');

    // Finish execution to clean up
    // The session might still be running; abort first
    try {
      page.once('dialog', (d) => d.accept());
      await page.click('#btn-abort');
      await page.waitForSelector('#btn-finish:not(.hidden)', { timeout: 3000 });
      await page.click('#btn-finish');
    } catch {
      // If abort/finish fails, that's ok for screenshots
    }

    console.log('\nAll screenshots captured in docs/screenshots/');
  } finally {
    // The seeded data lives in the server's temporary data directory.
    await browser.close();
  }
}

main().catch((err) => {
  console.error('Error:', err);
  process.exit(1);
});
