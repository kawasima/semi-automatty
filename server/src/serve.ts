import http from 'http';
import type { ServerConfig } from './config.js';
import { createApp } from './server.js';
import { setupWebSocket } from './ws-handler.js';
import { SessionHub } from './session-hub.js';
import { initDB } from './db.js';

/** Starts the application. Imports native modules: load it after the runtime check. */
export function serve(config: ServerConfig): void {
  initDB(config.dataDir);

  const hub = new SessionHub();
  const app = createApp({ clientDistDir: config.clientDistDir, hub });
  const httpServer = http.createServer(app);

  setupWebSocket(httpServer, hub);

  httpServer.listen(config.port, config.host, () => {
    const address = httpServer.address();
    const port = typeof address === 'object' && address ? address.port : config.port;
    console.log(`semi-automatty server listening on http://${config.host}:${port}`);
  });
}
