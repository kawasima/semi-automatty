import http from 'http';
import type { ServerConfig } from './config.js';
import { createApp } from './server.js';
import { setupWebSocket } from './ws-handler.js';
import { initDB } from './db.js';

/** Starts the application. Imports native modules: load it after the runtime check. */
export function serve(config: ServerConfig): void {
  initDB(config.dataDir);

  const app = createApp({ clientDistDir: config.clientDistDir, host: config.host });
  const httpServer = http.createServer(app);

  setupWebSocket(httpServer, { host: config.host });

  httpServer.listen(config.port, config.host, () => {
    const address = httpServer.address();
    const port = typeof address === 'object' && address ? address.port : config.port;
    console.log(`semi-automatty server listening on http://${config.host}:${port}`);
  });
}
