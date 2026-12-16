import { WebSocketServer, WebSocket } from 'ws';
import type { Server } from 'http';
import type { IncomingMessage } from 'http';
import type { ClientMessage, ServerMessage } from '../../shared/protocol.js';
import type { ShellProvider } from './shell-provider.js';
import { SSHManager } from './ssh-manager.js';
import { LocalShell } from './local-shell.js';
import { CommandOrchestrator } from './command-orchestrator.js';
import { Logger } from './logger.js';
import type { Session } from './session-store.js';

const TERMINAL_BACKLOG_LIMIT = 256 * 1024;

export function setupWebSocket(httpServer: Server): void {
  const terminalWss = new WebSocketServer({ noServer: true });
  const controlWss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', (req: IncomingMessage, socket, head) => {
    const url = new URL(req.url!, `http://${req.headers.host}`);

    if (url.pathname === '/ws/terminal') {
      terminalWss.handleUpgrade(req, socket, head, (ws) => {
        terminalWss.emit('connection', ws, req);
      });
    } else if (url.pathname === '/ws/control') {
      controlWss.handleUpgrade(req, socket, head, (ws) => {
        controlWss.emit('connection', ws, req);
      });
    } else {
      socket.destroy();
    }
  });

  // Single-session state. A session belongs to the control socket that
  // created it: only that socket can drive it, and it ends when that socket
  // closes, when its shell exits, or when a new session replaces it.
  let session: Session | null = null;

  /**
   * Sends shell output to the session's terminal, or keeps it until a
   * terminal attaches (the browser connects its terminal socket only after
   * `connected`, by which time the shell has usually printed something).
   */
  const sendToTerminal = (s: Session, data: Buffer): void => {
    if (s.terminalWs?.readyState === WebSocket.OPEN) {
      s.terminalWs.send(data);
      return;
    }
    s.terminalBacklog.push(data);
    let size = s.terminalBacklog.reduce((n, b) => n + b.length, 0);
    while (size > TERMINAL_BACKLOG_LIMIT && s.terminalBacklog.length > 1) {
      size -= s.terminalBacklog.shift()!.length;
    }
  };

  /** Ends `s` if it is still the current session. Returns whether it was. */
  const endSession = (s: Session): boolean => {
    if (session !== s) return false;
    session = null;
    s.orchestrator.dispose();
    s.shell.disconnect();
    return true;
  };

  controlWss.on('connection', (ws: WebSocket) => {
    console.log('[control] Client connected');

    const sendControl = (msg: ServerMessage) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(msg));
      }
    };

    /** The current session, if this socket owns it. */
    const ownSession = (): Session | null => (session?.controlWs === ws ? session : null);

    ws.on('message', async (raw) => {
      let msg: ClientMessage;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        sendControl({ type: 'error', message: 'Invalid JSON' });
        return;
      }

      if (msg.type !== 'connect' && msg.type !== 'disconnect' && session && !ownSession()) {
        sendControl({ type: 'error', message: 'Session is owned by another client' });
        return;
      }

      switch (msg.type) {
        case 'connect': {
          // Only one shell at a time: replace whatever is running.
          if (session) {
            console.log('[shell] Replacing the current session');
            endSession(session);
          }

          // Set once the session exists; callbacks of a shell that has since
          // been replaced must not touch the session that replaced it.
          let owned: Session | null = null;
          try {
            const logger = new Logger((entry) => {
              sendControl({ type: 'log', entry });
            });

            // Output that arrives before the session exists (an SSH banner,
            // the first prompt) is kept and handed over once it does:
            // dropping it would hide the prompt and stall the first command.
            const early: Buffer[] = [];

            const onData = (data: Buffer) => {
              if (owned && session !== owned) return;
              if (owned) {
                sendToTerminal(owned, data);
              } else {
                early.push(data);
              }
              const text = data.toString('utf-8');
              // Log terminal output (strip ANSI/VT escape sequences)
              const clean = text
                .replace(/\x1b\[[0-9;?>=]*[a-zA-Z~]/g, '') // CSI sequences (incl. private modes like \x1b[>4;1m)
                .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // OSC sequences
                .replace(/\x1b[()][0-9A-B]/g, '')          // character set selection
                .replace(/\x1b[>=<#]/g, '')                 // keypad/ANSI mode
                .replace(/\x1b\x1b/g, '')                  // double ESC
                .replace(/\x1b./g, '')                      // any remaining 2-byte ESC sequences
                .replace(/[\x00-\x08\x0e-\x1f\x7f]/g, '')  // control chars (keep \t \n \r)
                .replace(/\r\n/g, '\n')                     // normalize line endings
                .replace(/\r/g, '');
              if (clean.trim()) {
                logger.log('output', clean);
              }
              // Also feed to orchestrator for prompt detection
              owned?.orchestrator.onShellData(text);
            };

            const onClose = (reason: string) => {
              console.log(`[shell] Connection closed: ${reason}`);
              if (!owned || !endSession(owned)) return;
              logger.log('warn', reason);
              sendControl({ type: 'disconnected' });
            };

            const onError = (err: Error) => {
              console.error('[shell] Error:', err);
              if (owned && session !== owned) return;
              sendControl({ type: 'error', message: err.message });
            };

            const cols = 80;
            const rows = 24;
            let shell: ShellProvider;

            if (msg.config.type === 'local') {
              const localShell = new LocalShell(onData, onClose, onError);
              localShell.start(msg.config.shellPath, msg.config.workingDir, cols, rows);
              shell = localShell;
              logger.log('info', `Local shell started`);
            } else {
              const sshManager = new SSHManager(onData, onClose, onError);
              await sshManager.connect(msg.config, cols, rows);
              shell = sshManager;
              logger.log('info', `Connected to ${msg.config.host}:${msg.config.port} as ${msg.config.username}`);
            }

            if (ws.readyState !== WebSocket.OPEN) {
              // The client went away while the connection was being set up.
              shell.disconnect();
              break;
            }

            const orchestrator = new CommandOrchestrator(
              shell,
              sendControl,
              logger,
              { promptPattern: msg.config.promptPattern },
            );

            owned = {
              id: crypto.randomUUID(),
              shell,
              orchestrator,
              logger,
              terminalWs: null,
              terminalBacklog: [],
              controlWs: ws,
            };
            if (session) endSession(session); // a concurrent connect finished first
            session = owned;
            for (const data of early.splice(0)) {
              sendToTerminal(owned, data);
              orchestrator.onShellData(data.toString('utf-8'));
            }

            sendControl({ type: 'connected' });
          } catch (err: any) {
            console.error('[shell] Connection failed:', err);
            sendControl({ type: 'error', message: `Connection failed: ${err.message || err}` });
          }
          break;
        }

        case 'disconnect': {
          const own = ownSession();
          if (own) {
            endSession(own);
            sendControl({ type: 'disconnected' });
          }
          break;
        }

        case 'upload-commands': {
          if (session) {
            session.orchestrator.loadCommands(msg.commands);
          } else {
            sendControl({ type: 'error', message: 'Not connected' });
          }
          break;
        }

        case 'start': {
          if (session) {
            session.orchestrator.start();
          }
          break;
        }

        case 'confirm': {
          if (session) {
            session.orchestrator.confirm();
          }
          break;
        }

        case 'confirm-with-password': {
          if (session) {
            session.orchestrator.confirmPassword(msg.password);
          }
          break;
        }

        case 'skip': {
          if (session) {
            session.orchestrator.skip();
          }
          break;
        }

        case 'abort': {
          if (session) {
            session.orchestrator.abort();
          }
          break;
        }

        case 'manual-complete': {
          if (session) {
            session.orchestrator.manualComplete();
          }
          break;
        }
      }
    });

    ws.on('close', () => {
      console.log('[control] Client disconnected');
      // Nobody can confirm or abort any more; do not leave the shell running
      // with a command typed into it.
      const own = ownSession();
      if (own) endSession(own);
    });
  });

  terminalWss.on('connection', (ws: WebSocket) => {
    console.log('[terminal] Client connected');

    // A terminal socket serves the session that exists when it connects and
    // nothing after it: keystrokes must never reach a later session.
    const bound = session;
    if (!bound) {
      ws.close(1008, 'No active session');
      return;
    }
    bound.terminalWs = ws;
    for (const data of bound.terminalBacklog.splice(0)) {
      ws.send(data);
    }

    ws.on('message', (data) => {
      if (session !== bound) return;

      // Check if it's a JSON resize message
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'resize' && msg.cols && msg.rows) {
          bound.shell.resize(msg.cols, msg.rows);
          return;
        }
      } catch {
        // Not JSON, treat as terminal input
      }

      // Let orchestrator observe terminal input for Enter detection
      bound.orchestrator.onTerminalInput(data.toString());

      // Forward raw input to shell
      bound.shell.write(data as Buffer);
    });

    ws.on('close', () => {
      console.log('[terminal] Client disconnected');
      if (bound.terminalWs === ws) {
        bound.terminalWs = null;
      }
    });
  });
}
