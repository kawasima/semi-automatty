import { describe, it, expect } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { fileURLToPath } from 'url';
import fs from 'fs';
import os from 'os';
import path from 'path';

// The check runs under two loaders: node after `npm ci` and at `npm start`
// (compiled), tsx at `npm run dev`. They import CommonJS packages
// differently, so it is run under both.
const script = fileURLToPath(new URL('../runtime-check.ts', import.meta.url));
const run = promisify(execFile);

describe('runtime check', () => {
  it.each([
    ['node', [script]],
    ['tsx', ['--import', 'tsx', script]],
  ])('passes under %s', async (_loader, args) => {
    const { stdout } = await run(process.execPath, args, { timeout: 30_000 });
    expect(stdout).toContain('Runtime check passed');
  });
});

describe('server startup', () => {
  it('reports a native module that does not load, instead of crashing on it', async () => {
    const entry = fileURLToPath(new URL('../index.ts', import.meta.url));
    const breakNative = fileURLToPath(new URL('./support/break-native.mjs', import.meta.url));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'semi-automatty-start-'));
    try {
      const failure = await run(process.execPath, ['--import', 'tsx', '--import', breakNative, entry], {
        timeout: 30_000,
        env: { ...process.env, PORT: '0', SEMI_AUTOMATTY_DATA_DIR: dataDir },
      }).then(() => null, (err: { code: number; stderr: string }) => err);
      expect(failure?.code).toBe(1);
      expect(failure?.stderr).toContain('Runtime check failed');
      expect(failure?.stderr).toContain('node-pty: Error: simulated');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
