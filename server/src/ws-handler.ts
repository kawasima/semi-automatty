import { WebSocketServer, WebSocket, type RawData } from 'ws';
import type { Server, IncomingMessage } from 'http';
import type { ClientMessage, ServerMessage } from '../../shared/protocol.js';
import type { ShellProvider } from './shell-provider.js';
import { SSHManager } from './ssh-manager.js';
import { LocalShell } from './local-shell.js';
import { CommandOrchestrator } from './command-orchestrator.js';
import { PromptDetector } from './prompt-detector.js';
import { ExitStatusReader } from './exit-status.js';
import { Logger } from './logger.js';
import { getConnection, getList, setHostKey } from './db.js';
import { clientMessage, isOwnOrigin } from './input.js';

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
//
// A client names the saved connection and command list; what is connected to
// and run comes from the database. An SSH host key that is not the one
// trusted for the connection is shown to the operator, and the connection
// waits until it is trusted (and saved) or the attempt is cancelled.

interface Session {
  shell: ShellProvider;
  orchestrator: CommandOrchestrator;
  logger: Logger;
}

type Slot =
  | { kind: 'none' }
  | {
      kind: 'connecting';
      owner: WebSocket;
      cancel: AbortController;
      /** A host key the operator was asked about; `trust` continues the handshake. */
      hostKey: { fingerprint: string; trust: () => void } | null;
    }
  | { kind: 'open'; owner: WebSocket; session: Session };

const COLS = 80;
const ROWS = 24;
/** Control messages and keystrokes are small; a paste is the largest. */
const MAX_MESSAGE_BYTES = 64 * 1024;

export function setupWebSocket(httpServer: Server, options: { promptTimeoutMs?: number } = {}): void {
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

  const connect = async (owner: WebSocket, msg: Extract<ClientMessage, { type: 'connect' }>): Promise<void> => {
    // Only one shell at a time: a new request replaces the current one.
    if (slot.kind !== 'none') {
      console.log('[session] Replacing the current session');
      release('Replaced by a new connection', slot.owner !== owner);
    }
    const cancel = new AbortController();
    const attempt: Extract<Slot, { kind: 'connecting' }> = { kind: 'connecting', owner, cancel, hostKey: null };
    slot = attempt;

    let session: Session | null = null;
    /** Whether this attempt, or the session it became, is still current. */
    const current = () => slot === attempt || (slot.kind === 'open' && slot.session === session);

    const logger = new Logger((entry) => {
      if (current()) send(owner, { type: 'log', entry });
    });
    let detector: PromptDetector | null = null;
    let shell: ShellProvider | null = null;
    /** Set once a shell that reports exit statuses has started. */
    let exitStatus: ExitStatusReader | null = null;
    /** Why the attempt was refused, when the reason is ours and not the SSH library's. */
    let refused: string | null = null;

    try {
      const saved = msg.connection === 'local' ? null : getConnection(msg.connection);
      if (msg.connection !== 'local' && !saved) throw new Error('No such connection');
      // Validates the prompt pattern before anything is opened.
      detector = new PromptDetector(saved?.promptPattern);
      const prompt = detector;

      const onData = (data: Buffer) => {
        if (!current()) return;
        // Terminal data goes out from the first byte: the browser's
        // terminal exists before it asks to connect.
        if (owner.readyState === WebSocket.OPEN) owner.send(data, { binary: true });
        const text = data.toString('utf-8');
        const clean = cleanForLog(text);
        if (clean.trim()) logger.log('output', clean);
        exitStatus?.push(text);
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

      if (!saved || saved.connectionType === 'local') {
        const local = new LocalShell(onData, onClose, onError);
        shell = local;
        local.start(saved?.shellPath, saved?.workingDir, COLS, ROWS);
        // Assigned before any output arrives: node-pty delivers it on a later turn.
        const nonce = local.exitStatusNonce;
        if (nonce) exitStatus = new ExitStatusReader(nonce);
      } else {
        const ssh = new SSHManager(onData, onClose, onError);
        shell = ssh;
        const known = saved.hostKey ?? null;
        const verifyHostKey = (fingerprint: string): Promise<boolean> => {
          if (fingerprint === known) return Promise.resolve(true);
          return new Promise((resolve) => {
            attempt.hostKey = {
              fingerprint,
              trust: () => {
                if (!setHostKey(saved, fingerprint)) {
                  refused = `${saved.host}:${saved.port} is no longer this connection's address (edited or deleted while the host key awaited a decision); connect again`;
                  resolve(false);
                  return;
                }
                logger.log('info', `Trusted host key ${fingerprint} for ${saved.host}:${saved.port}`);
                resolve(true);
              },
            };
            cancel.signal.addEventListener('abort', () => resolve(false), { once: true });
            logger.log('warn', known ? `Host key changed: was ${known}, now ${fingerprint}` : `Unknown host key ${fingerprint}`);
            send(owner, { type: 'prompt-host-key', host: `${saved.host}:${saved.port}`, fingerprint, known });
          });
        };
        const password = saved.authMethod === 'password' ? msg.secret : undefined;
        const passphrase = saved.authMethod === 'privateKey' ? msg.secret : undefined;
        await ssh.connect({ ...saved, password, passphrase }, verifyHostKey, COLS, ROWS, cancel.signal);
      }
      if (slot !== attempt) throw new Error('Connection cancelled');

      session = {
        shell,
        orchestrator: new CommandOrchestrator(shell, detector, (out) => current() && send(owner, out), logger, {
          promptTimeoutMs: options.promptTimeoutMs,
          exitStatus,
        }),
        logger,
      };
      slot = { kind: 'open', owner, session };
      logger.log('info', !saved || saved.connectionType === 'local'
        ? 'Local shell started'
        : `Connected to ${saved.host}:${saved.port} as ${saved.username}`);
      send(owner, { type: 'connected' });
    } catch (err) {
      shell?.disconnect();
      detector?.dispose();
      const message = refused ?? ((err as Error).message || String(err));
      if (slot === attempt) {
        slot = { kind: 'none' };
        console.error('[session] Connection failed:', message);
        // The attempt is over: the owner's session ends here, as it would
        // after a disconnect.
        send(owner, { type: 'disconnected', reason: `Connection failed: ${message}` });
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

      // A malformed or unexpected message is answered, never thrown: an
      // exception here would end the server and every session with it.
      try {
        handle(clientMessage(raw.toString()));
      } catch (err) {
        send(ws, { type: 'error', message: (err as Error).message });
      }
    });

    const handle = (msg: ClientMessage): void => {
      if (msg.type === 'connect') {
        void connect(ws, msg);
        return;
      }
      if (msg.type === 'disconnect') {
        if (owned()) {
          release('Disconnected by the client', false);
          send(ws, { type: 'disconnected', reason: 'Disconnected by the client' });
        }
        return;
      }
      if (msg.type === 'trust-host-key') {
        const s = owned();
        if (s?.kind !== 'connecting' || s.hostKey?.fingerprint !== msg.fingerprint) {
          throw new Error('No such host key is awaiting a decision');
        }
        s.hostKey.trust();
        s.hostKey = null;
        return;
      }

      const session = ownSession();
      if (!session) {
        throw new Error(slot.kind === 'none' || slot.owner === ws ? 'Not connected' : 'Session is owned by another client');
      }
      const { orchestrator, shell } = session;
      switch (msg.type) {
        case 'start': {
          const list = getList(msg.listId);
          if (!list) throw new Error('No such command list');
          orchestrator.start(list.content);
          break;
        }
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
          shell.resize(msg.cols, msg.rows);
          break;
      }
    };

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
