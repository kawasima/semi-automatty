import http from 'http';
import { createApp } from './server.js';
import { setupWebSocket } from './ws-handler.js';
import { initDB } from './db.js';

const PORT = parseInt(process.env.PORT ?? '3000', 10);
const HOST = process.env.HOST ?? '127.0.0.1';

initDB();

const app = createApp();
const httpServer = http.createServer(app);

setupWebSocket(httpServer);

httpServer.listen(PORT, HOST, () => {
  console.log(`semi-automatty server listening on http://${HOST}:${PORT}`);
});
