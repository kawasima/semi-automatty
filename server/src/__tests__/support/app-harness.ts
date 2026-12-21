import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { WebSocket } from 'ws';
import type { ClientMessage, ServerMessage } from '../../../../shared/protocol.js';
import { createApp } from '../../server.js';
import { setupWebSocket } from '../../ws-handler.js';
import { SessionHub } from '../../session-hub.js';
import { initDB, closeDB, createConnection, createList } from '../../db.js';
import type { ConnectionInput } from '../../../../shared/types.js';

/** The application server on an ephemeral port with a throwaway data dir. */
export interface AppHarness {
  baseUrl: string;
  wsUrl: string;
  close(): Promise<void>;
}

/**
 * `promptTimeoutMs` shortens the wait before the operator is asked (default
 * 30 s). The output must be quiet for `quietMs` before a prompt is taken
 * (default 20 ms here: a test shell prints a few bytes at once).
 */
/** Starts the app; on `port` to stand for a restart of one that listened there. */
export async function startApp(options: { promptTimeoutMs?: number; quietMs?: number; maxEvents?: number; maxSessions?: number; port?: number } = {}): Promise<AppHarness> {
  const { port: wanted = 0, ...hubOptions } = options;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'semi-automatty-it-'));
  initDB(dataDir);
  const hub = new SessionHub({ quietMs: 20, ...hubOptions });
  const server = http.createServer(createApp({ clientDistDir: dataDir, hub }));
  setupWebSocket(server, hub);
  await new Promise<void>((resolve) => server.listen(wanted, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}`,
    close: async () => {
      hub.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      closeDB();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** Saves a connection, as the connection dialog does; returns its id. */
export function saveConnection(input: Partial<ConnectionInput> & Pick<ConnectionInput, 'connectionType'>): number {
  return createConnection({
    name: 'test', host: '', port: 0, username: '', authMethod: 'password', ...input,
  }).id;
}

/** Saves a command list; returns its id. */
export function saveList(content: string): number {
  return createList('test', content).id;
}

function opened(ws: WebSocket): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
}

/**
 * A browser stand-in on the session socket. It records every server message,
 * so a test can wait for the next message of a given type and also inspect
 * the full history, and it collects the terminal output (binary frames).
 */
export class SessionClient {
  readonly messages: ServerMessage[] = [];
  output = '';
  /** Answers every host key question with "trust", like an operator who checked it. */
  trustHostKeys = true;
  private cursor = 0;
  private waiters: Array<() => void> = [];

  private constructor(private ws: WebSocket) {
    ws.on('message', (raw: Buffer, isBinary: boolean) => {
      if (isBinary) {
        const data = raw.toString('utf-8');
        this.output += data;
        // As the browser's terminal does: a shell such as fish 4 asks what the
        // terminal is (primary device attributes) and waits for the answer.
        if (/\x1b\[0?c/.test(data)) this.type('\x1b[?62;22c');
        return;
      }
      const msg = JSON.parse(raw.toString()) as ServerMessage;
      this.messages.push(msg);
      if (msg.type === 'prompt-host-key' && this.trustHostKeys) {
        this.send({ type: 'trust-host-key', step: msg.step });
      }
      for (const w of this.waiters.splice(0)) w();
    });
  }

  static async connect(wsUrl: string, headers: Record<string, string> = {}): Promise<SessionClient> {
    // Listen before the socket opens: a frame can arrive in the same chunk
    // as the handshake response and would be lost otherwise.
    const client = new SessionClient(new WebSocket(`${wsUrl}/ws/session`, { headers }));
    await opened(client.ws);
    return client;
  }

  send(msg: ClientMessage): void {
    this.ws.send(JSON.stringify(msg));
  }

  /** Sends a text frame as is, for messages the protocol does not allow. */
  sendRaw(text: string): void {
    this.ws.send(text);
  }

  /** Saves `commands` as a list and starts the run with it. */
  start(commands: string): void {
    this.send({ type: 'start', listId: saveList(commands) });
  }

  /** Keystrokes, as the browser's terminal sends them. */
  type(data: string): void {
    this.ws.send(Buffer.from(data, 'utf-8'), { binary: true });
  }

  /**
   * Resolves with the next message of `type` (matching `where`) after the
   * previous match.
   * Fails fast on a server `error` message unless that is what is awaited.
   */
  async next<T extends ServerMessage['type']>(
    type: T,
    where: (msg: Extract<ServerMessage, { type: T }>) => boolean = () => true,
    timeoutMs = 10_000,
  ): Promise<Extract<ServerMessage, { type: T }>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      while (this.cursor < this.messages.length) {
        const msg = this.messages[this.cursor++];
        if (msg.type === type && where(msg as Extract<ServerMessage, { type: T }>)) {
          return msg as Extract<ServerMessage, { type: T }>;
        }
        if (msg.type === 'error') throw new Error(`server error while waiting for ${type}: ${msg.message}`);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const seen = this.messages.map((m) => m.type).join(', ');
        throw new Error(`timed out waiting for ${type}; received: ${seen}; terminal output ends ${JSON.stringify(this.output.slice(-400))}`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  /** Message types received so far. */
  types(): string[] {
    return this.messages.map((m) => m.type);
  }

  /** All terminal output the server logged so far, joined. */
  loggedOutput(): string {
    return this.messages
      .filter((m): m is Extract<ServerMessage, { type: 'log' }> => m.type === 'log' && m.entry.level === 'output')
      .map((m) => m.entry.message)
      .join('');
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (this.ws.readyState === WebSocket.CLOSED) return resolve();
      this.ws.once('close', () => resolve());
      this.ws.close();
    });
  }
}
