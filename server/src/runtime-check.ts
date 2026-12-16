// Verifies that the native modules the server depends on actually work in
// this environment. A successful `npm install` does not guarantee this: a
// prebuilt binary can be missing, built for another ABI, or lack its execute
// bit, and the failure would otherwise only appear when a user opens a shell.
//
// Runs in two places:
//   - after `npm install` / `npm ci` (root postinstall), so a broken install
//     fails immediately;
//   - at server startup, so a broken runtime never accepts a session.
//
// This file is executed directly by Node's type stripping in postinstall, so
// it must use erasable TypeScript syntax only and must not import local files.

// The native modules are imported inside the checks: a binary that fails to
// load throws at import time, and a top-level import would bypass the
// diagnostics below.

export interface RuntimeCheckFailure {
  module: string;
  error: string;
}

async function checkSqlite(): Promise<void> {
  const { default: Database } = await import('better-sqlite3');
  const db = new Database(':memory:');
  try {
    const row = db.prepare('SELECT 1 AS ok').get() as { ok: number };
    if (row.ok !== 1) throw new Error(`unexpected result: ${JSON.stringify(row)}`);
  } finally {
    db.close();
  }
}

async function checkPty(timeoutMs: number): Promise<void> {
  // A named import: node-pty is CommonJS, and tsx (npm run dev) gives its
  // namespace no `default`, unlike node.
  const { spawn } = await import('node-pty');
  return new Promise((resolve, reject) => {
    // Spawning the current Node binary avoids depending on any shell.
    const term = spawn(process.execPath, ['-e', 'process.stdout.write("pty-ok")'], {
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd: process.cwd(),
      env: {},
    });
    let output = '';
    const timer = setTimeout(() => {
      term.kill();
      reject(new Error(`no exit within ${timeoutMs}ms (output: ${JSON.stringify(output)})`));
    }, timeoutMs);
    term.onData((d) => {
      output += d;
    });
    term.onExit(({ exitCode }) => {
      clearTimeout(timer);
      if (exitCode === 0 && output.includes('pty-ok')) resolve();
      else reject(new Error(`exit code ${exitCode}, output: ${JSON.stringify(output)}`));
    });
  });
}

export async function runRuntimeCheck(): Promise<RuntimeCheckFailure[]> {
  const failures: RuntimeCheckFailure[] = [];
  try {
    await checkSqlite();
  } catch (err) {
    failures.push({ module: 'better-sqlite3', error: String(err) });
  }
  try {
    await checkPty(5000);
  } catch (err) {
    failures.push({ module: 'node-pty', error: String(err) });
  }
  return failures;
}

export function formatRuntimeCheckFailures(failures: RuntimeCheckFailure[]): string {
  return [
    'Runtime check failed: native modules do not work in this environment.',
    ...failures.map((f) => `  - ${f.module}: ${f.error}`),
    `  Node.js ${process.version} (${process.platform}-${process.arch}, ABI ${process.versions.modules})`,
    '  Check that the Node.js version matches "engines" in package.json, then reinstall with `npm ci`.',
  ].join('\n');
}

if (import.meta.main) {
  const failures = await runRuntimeCheck();
  if (failures.length > 0) {
    console.error(formatRuntimeCheckFailures(failures));
    process.exit(1);
  }
  console.log('Runtime check passed: better-sqlite3 and node-pty work.');
}
