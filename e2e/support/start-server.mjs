// Starts the production server for E2E tests exactly as users do
// (`npm start`), but with its own temporary data directory, so tests never
// read or write the developer's data/semi-automatty.db.
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'semi-automatty-e2e-'));
const child = spawn('npm', ['start', '-w', 'server'], {
  stdio: 'inherit',
  env: { ...process.env, SEMI_AUTOMATTY_DATA_DIR: dataDir },
});

const cleanup = () => fs.rmSync(dataDir, { recursive: true, force: true });

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => child.kill(signal));
}
child.on('exit', (code, signal) => {
  cleanup();
  process.exit(code ?? (signal ? 0 : 1));
});
