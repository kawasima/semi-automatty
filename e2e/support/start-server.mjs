// Starts the production server for E2E tests exactly as users do
// (`npm start`), but with its own temporary data directory, so tests never
// read or write the developer's data/semi-automatty.db. A local zsh reads
// startup files of the tests' own (ZDOTDIR), not the developer's.
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'semi-automatty-e2e-'));
const zdotdir = path.join(dataDir, 'zsh');
fs.mkdirSync(zdotdir);
// Debian's /etc/zsh/zshrc runs compinit, which on a CI runner asks whether to
// use group-writable directories; and zsh offers to write a .zshrc when there is none.
fs.writeFileSync(path.join(zdotdir, '.zshenv'), 'skip_global_compinit=1\n');
fs.writeFileSync(path.join(zdotdir, '.zshrc'), 'PS1="%# "\n');
const child = spawn('npm', ['start', '-w', 'server'], {
  stdio: 'inherit',
  env: { ...process.env, SEMI_AUTOMATTY_DATA_DIR: dataDir, ZDOTDIR: zdotdir },
});

const cleanup = () => fs.rmSync(dataDir, { recursive: true, force: true });

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => child.kill(signal));
}
child.on('exit', (code, signal) => {
  cleanup();
  process.exit(code ?? (signal ? 0 : 1));
});
