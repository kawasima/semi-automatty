import { describe, it, expect } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { fileURLToPath } from 'url';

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
