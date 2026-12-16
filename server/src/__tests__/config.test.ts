import { describe, it, expect } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { loadConfig } from '../config.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('loadConfig', () => {
  it('anchors default locations to the repository root', () => {
    const config = loadConfig({});
    expect(config.dataDir).toBe(path.join(repoRoot, 'data'));
    expect(config.clientDistDir).toBe(path.join(repoRoot, 'client', 'dist'));
    expect(config.host).toBe('127.0.0.1');
    expect(config.port).toBe(3000);
  });

  it('takes locations and port from the environment', () => {
    const config = loadConfig({
      SEMI_AUTOMATTY_DATA_DIR: '/tmp/sa-data',
      SEMI_AUTOMATTY_CLIENT_DIST: '/tmp/sa-client',
      PORT: '0',
      HOST: '::1',
    });
    expect(config).toEqual({
      host: '::1',
      port: 0,
      dataDir: '/tmp/sa-data',
      clientDistDir: '/tmp/sa-client',
    });
  });

  it.each(['0.0.0.0', '192.168.1.10', '::', 'example.com', ''])('refuses HOST=%j: there is no user authentication', (host) => {
    expect(() => loadConfig({ HOST: host })).toThrow(/Invalid HOST.*no user authentication/);
  });

  it.each(['abc', '3000abc', '3e3', '-1', '65536', '', ' 3000'])('rejects PORT=%j', (port) => {
    expect(() => loadConfig({ PORT: port })).toThrow(/Invalid PORT/);
  });
});
