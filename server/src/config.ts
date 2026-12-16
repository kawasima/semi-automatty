import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// Every filesystem location and network setting the server uses is resolved
// here, and nowhere else.
//
// Locations are anchored to the server package root (found by its
// package.json), not to this file's directory: this file runs from
// server/src under tsx and from server/dist/server/src after `tsc`, so a
// fixed relative path from __dirname resolves differently in each.

const SERVER_PACKAGE_NAME = 'semi-automatty-server';

function findServerPackageRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as { name?: string };
      if (pkg.name === SERVER_PACKAGE_NAME) return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error(`Cannot locate the ${SERVER_PACKAGE_NAME} package root from ${fileURLToPath(import.meta.url)}`);
    }
    dir = parent;
  }
}

export interface ServerConfig {
  host: string;
  port: number;
  /** Directory holding the SQLite database (may contain SSH private keys). */
  dataDir: string;
  /** Built client served as static files. */
  clientDistDir: string;
}

/**
 * The server has no user authentication: whoever reaches it can run commands
 * on the shells it opens. Its only boundary is that it listens on this
 * machine's loopback interface, so HOST may name nothing else.
 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const repoRoot = path.dirname(findServerPackageRoot());
  // Digits only: parseInt would accept "3000abc" or "3e3".
  const rawPort = env.PORT ?? '3000';
  const port = /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : NaN;
  if (!(port >= 0 && port <= 65535)) {
    throw new Error(`Invalid PORT: ${env.PORT}`);
  }
  const host = env.HOST ?? '127.0.0.1';
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`Invalid HOST: ${host}. The server has no user authentication and listens only on loopback (${[...LOOPBACK_HOSTS].join(', ')})`);
  }
  return {
    host,
    port,
    dataDir: path.resolve(env.SEMI_AUTOMATTY_DATA_DIR ?? path.join(repoRoot, 'data')),
    clientDistDir: path.resolve(env.SEMI_AUTOMATTY_CLIENT_DIST ?? path.join(repoRoot, 'client', 'dist')),
  };
}
