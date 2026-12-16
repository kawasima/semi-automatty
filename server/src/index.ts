import http from 'http';
import { loadConfig } from './config.js';
import { createApp } from './server.js';
import { setupWebSocket } from './ws-handler.js';
import { initDB } from './db.js';
import { runRuntimeCheck, formatRuntimeCheckFailures } from './runtime-check.js';

const config = loadConfig();

const failures = await runRuntimeCheck();
if (failures.length > 0) {
  console.error(formatRuntimeCheckFailures(failures));
  process.exit(1);
}

initDB(config.dataDir);

const app = createApp({ clientDistDir: config.clientDistDir, host: config.host });
const httpServer = http.createServer(app);

setupWebSocket(httpServer, { host: config.host });

httpServer.listen(config.port, config.host, () => {
  const address = httpServer.address();
  const port = typeof address === 'object' && address ? address.port : config.port;
  console.log(`semi-automatty server listening on http://${config.host}:${port}`);
});
