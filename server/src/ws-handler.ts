import { WebSocketServer, WebSocket, type RawData } from 'ws';
import type { Server, IncomingMessage } from 'http';
import type { ServerMessage } from '../../shared/protocol.js';
import type { SessionHub } from './session-hub.js';
import { clientMessage, isOwnOrigin } from './input.js';

// The /ws/session socket of each page. A page drives the session it opens
// (`connect`), or watches the current one (`watch`); SessionHub decides what
// each may do. JSON control messages travel as text frames, terminal data as
// binary frames.

/** Control messages and keystrokes are small; a paste is the largest. */
const MAX_MESSAGE_BYTES = 64 * 1024;

export function setupWebSocket(httpServer: Server, hub: SessionHub): void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });

  httpServer.on('upgrade', (req: IncomingMessage, socket, head) => {
    if (req.url?.split('?')[0] !== '/ws/session') {
      socket.destroy();
      return;
    }
    // A page from another site must not drive a shell (see isOwnOrigin).
    if (!isOwnOrigin(req)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws: WebSocket) => {
    console.log('[session] Client connected');

    ws.on('message', (raw: RawData, isBinary: boolean) => {
      if (isBinary) {
        // Keystrokes. Only the driver's reach the shell, and none while a
        // typed command awaits approval: what runs must be what was approved.
        hub.keysFromPage(ws, toBuffer(raw));
        return;
      }
      // A malformed or refused message is answered, never thrown: an
      // exception here would end the server and every session with it.
      try {
        hub.fromPage(ws, clientMessage(raw.toString()));
      } catch (err) {
        send(ws, { type: 'error', message: (err as Error).message });
      }
    });

    ws.on('error', (err) => {
      console.error('[session] Socket error:', err.message);
    });

    ws.on('close', () => {
      console.log('[session] Client disconnected');
      hub.pageClosed(ws);
    });
  });
}

function send(ws: WebSocket, msg: ServerMessage): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function toBuffer(raw: RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return Buffer.from(raw);
}
