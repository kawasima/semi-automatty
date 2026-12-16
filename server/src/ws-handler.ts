import { WebSocketServer, WebSocket, type RawData } from 'ws';
import type { Server, IncomingMessage } from 'http';
import type { ClientMessage, ServerMessage } from '../../shared/protocol.js';
import type { ConnectionConfig } from '../../shared/types.js';
import type { ShellProvider } from './shell-provider.js';
import { SSHManager } from './ssh-manager.js';
import { LocalShell } from './local-shell.js';
import { CommandOrchestrator } from './command-orchestrator.js';
import { PromptDetector } from './prompt-detector.js';
import { Logger } from './logger.js';

// One shell session at a time, driven by one WebSocket (/ws/session).
//
// The session slot is in exactly one of three states. A connection attempt
// occupies the slot from the moment it is requested, so it can be cancelled
// (disconnect, the socket closing, or a newer connect) and an attempt that
// finishes after being superseded is discarded instead of becoming current.
//
// The socket that requested the session owns it: only that socket can drive
// it, terminal data travels on the same socket, and the session ends when the
// socket closes. Every resource of a session is acquired as one step: if any
// part fails, what was already acquired is released.

interface Session {
  shell: ShellProvider;
  orchestrator: CommandOrchestrator;
  logger: Logger;
}

type Slot =
  | { kind: 'none' }
  | { kind: 'connecting'; owner: WebSocket; cancel: AbortController }
  | { kind: 'open'; owner: WebSocket; session: Session };

const COLS = 80;
const ROWS = 24;

export function setupWebSocket(httpServer: Server): void {
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', (req: IncomingMessage, socket, head) => {
    const url = new URL(req.url!, `http://${req.headers.host}`);
    if (url.pathname !== '/ws/session') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  let slot: Slot = { kind: 'none' };

  const send = (ws: WebSocket, msg: ServerMessage): void => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };

  /**
   * Empties the slot, cancelling an attempt or closing a session. The old
   * owner is told why, unless it is the one asking (it knows).
   */
  const release = (reason: string, notifyOwner: boolean): void => {
    const current = slot;
    slot = { kind: 'none' };
    if (current.kind === 'connecting') {
      current.cancel.abort();
    } else if (current.kind === 'open') {
      current.session.orchestrator.dispose();
      current.session.shell.disconnect();
    }
    if (notifyOwner && current.kind !== 'none') send(current.owner, { type: 'disconnected', reason });
  };

  const connect = async (owner: WebSocket, config: ConnectionConfig): Promise<void> => {
    // Only one shell at a time: a new request replaces the current one.
    if (slot.kind !== 'none') {
      console.log('[session] Replacing the current session');
      release('Replaced by a new connection', slot.owner !== owner);
    }
    const cancel = new AbortController();
    const attempt: Slot = { kind: 'connecting', owner, cancel };
    slot = attempt;

    let session: Session | null = null;
    /** Whether this attempt, or the session it became, is still current. */
    const current = () => slot === attempt || (slot.kind === 'open' && slot.session === session);

    const logger = new Logger((entry) => {
      if (current()) send(owner, { type: 'log', entry });
    });
    let detector: PromptDetector | null = null;
    let shell: ShellProvider | null = null;

    try {
      // Validates the prompt pattern before anything is opened.
      detector = new PromptDetector(config.promptPattern);
      const prompt = detector;

      const onData = (data: Buffer) => {
        if (!current()) return;
        // Terminal data goes out from the first byte: the browser's
        // terminal exists before it asks to connect.
        if (owner.readyState === WebSocket.OPEN) owner.send(data, { binary: true });
        const text = data.toString('utf-8');
        const clean = cleanForLog(text);
        if (clean.trim()) logger.log('output', clean);
        prompt.push(text);
      };
      const onClose = (reason: string) => {
        console.log(`[shell] Connection closed: ${reason}`);
        if (slot.kind !== 'open' || slot.session !== session) return;
        logger.log('warn', reason);
        release(reason, true);
      };
      const onError = (err: Error) => {
        console.error('[shell] Error:', err);
        if (current()) send(owner, { type: 'error', message: err.message });
      };

      if (config.type === 'local') {
        const local = new LocalShell(onData, onClose, onError);
        shell = local;
        local.start(config.shellPath, config.workingDir, COLS, ROWS);
      } else {
        const ssh = new SSHManager(onData, onClose, onError);
        shell = ssh;
        await ssh.connect(config, COLS, ROWS, cancel.signal);
      }
      if (slot !== attempt) throw new Error('Connection cancelled');

      session = {
        shell,
        orchestrator: new CommandOrchestrator(shell, detector, (msg) => current() && send(owner, msg), logger),
        logger,
      };
      slot = { kind: 'open', owner, session };
      logger.log('info', config.type === 'local'
        ? 'Local shell started'
        : `Connected to ${config.host}:${config.port} as ${config.username}`);
      send(owner, { type: 'connected' });
    } catch (err) {
      shell?.disconnect();
      detector?.dispose();
      const message = (err as Error).message || String(err);
      if (slot === attempt) {
        slot = { kind: 'none' };
        console.error('[session] Connection failed:', message);
        send(owner, { type: 'error', message: `Connection failed: ${message}` });
      } else {
        // Cancelled or superseded: whoever did that has already been told.
        console.log(`[session] Connection attempt discarded: ${message}`);
      }
    }
  };

  wss.on('connection', (ws: WebSocket) => {
    console.log('[session] Client connected');

    const owned = (): Slot | null => (slot.kind !== 'none' && slot.owner === ws ? slot : null);
    const ownSession = (): Session | null => {
      const s = owned();
      return s?.kind === 'open' ? s.session : null;
    };

    ws.on('message', (raw: RawData, isBinary: boolean) => {
      if (isBinary) {
        // Keystrokes. Only the owner's reach the shell, and none while a
        // typed command awaits approval: what runs must be what was approved.
        const session = ownSession();
        if (session?.orchestrator.acceptsTerminalInput()) session.shell.write(toBuffer(raw));
        return;
      }

      let msg: ClientMessage;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        send(ws, { type: 'error', message: 'Invalid JSON' });
        return;
      }

      if (msg.type === 'connect') {
        void connect(ws, msg.config);
        return;
      }
      if (msg.type === 'disconnect') {
        if (owned()) {
          release('Disconnected by the client', false);
          send(ws, { type: 'disconnected', reason: 'Disconnected by the client' });
        }
        return;
      }

      const session = ownSession();
      if (!session) {
        send(ws, {
          type: 'error',
          message: slot.kind === 'none' || slot.owner === ws ? 'Not connected' : 'Session is owned by another client',
        });
        return;
      }
      const { orchestrator, shell } = session;
      switch (msg.type) {
        case 'start':
          orchestrator.start(msg.commands);
          break;
        case 'confirm':
          orchestrator.confirm(msg.step);
          break;
        case 'confirm-with-password':
          orchestrator.confirmPassword(msg.step, msg.password);
          break;
        case 'skip':
          orchestrator.skip(msg.step);
          break;
        case 'resolve':
          orchestrator.resolve(msg.step, msg.result);
          break;
        case 'abort':
          orchestrator.abort();
          break;
        case 'resize':
          if (Number.isInteger(msg.cols) && Number.isInteger(msg.rows) && msg.cols > 0 && msg.rows > 0) {
            shell.resize(msg.cols, msg.rows);
          }
          break;
        default:
          send(ws, { type: 'error', message: `Unknown message type: ${(msg as { type: string }).type}` });
      }
    });

    ws.on('error', (err) => {
      console.error('[session] Socket error:', err.message);
    });

    ws.on('close', () => {
      console.log('[session] Client disconnected');
      // Nobody can confirm or abort any more; do not leave the shell running
      // with a command typed into it, nor a connection attempt pending.
      if (owned()) release('Client disconnected', false);
    });
  });
}

function toBuffer(raw: RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return Buffer.from(raw);
}

/** Terminal output as plain text for the log (ANSI/VT sequences removed). */
function cleanForLog(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?>=]*[a-zA-Z~]/g, '') // CSI sequences (incl. private modes like \x1b[>4;1m)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // OSC sequences
    .replace(/\x1b[()][0-9A-B]/g, '') // character set selection
    .replace(/\x1b[>=<#]/g, '') // keypad/ANSI mode
    .replace(/\x1b\x1b/g, '') // double ESC
    .replace(/\x1b./g, '') // any remaining 2-byte ESC sequences
    .replace(/[\x00-\x08\x0e-\x1f\x7f]/g, '') // control chars (keep \t \n \r)
    .replace(/\r\n/g, '\n') // normalize line endings
    .replace(/\r/g, '');
}
