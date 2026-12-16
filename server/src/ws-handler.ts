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

  // Single-session state
  let session: Session | null = null;

  controlWss.on('connection', (ws: WebSocket) => {
    console.log('[control] Client connected');

    const sendControl = (msg: ServerMessage) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(msg));
      }
    };

    ws.on('message', async (raw) => {
      let msg: ClientMessage;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        sendControl({ type: 'error', message: 'Invalid JSON' });
        return;
      }

      switch (msg.type) {
        case 'connect': {
          try {
            const logger = new Logger((entry) => {
              sendControl({ type: 'log', entry });
            });

            const onData = (data: Buffer) => {
              // Forward shell output to terminal WebSocket
              if (session?.terminalWs?.readyState === WebSocket.OPEN) {
                session.terminalWs.send(data);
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
              session?.orchestrator.onShellData(text);
            };

            const onClose = (reason: string) => {
              console.log(`[shell] Connection closed: ${reason}`);
              logger.log('warn', reason);
              sendControl({ type: 'disconnected' });
              session = null;
            };

            const onError = (err: Error) => {
              console.error('[shell] Error:', err);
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

            const orchestrator = new CommandOrchestrator(
              shell,
              sendControl,
              logger,
              { promptPattern: msg.config.promptPattern },
            );

            session = {
              id: crypto.randomUUID(),
              shell,
              orchestrator,
              logger,
              terminalWs: null,
              controlWs: ws,
            };

            sendControl({ type: 'connected' });
          } catch (err: any) {
            console.error('[shell] Connection failed:', err);
            sendControl({ type: 'error', message: `Connection failed: ${err.message || err}` });
          }
          break;
        }

        case 'disconnect': {
          if (session) {
            session.shell.disconnect();
            session = null;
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
    });
  });

  terminalWss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
    console.log('[terminal] Client connected');

    if (session) {
      session.terminalWs = ws;
    }

    ws.on('message', (data) => {
      if (!session) return;

      // Check if it's a JSON resize message
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'resize' && msg.cols && msg.rows) {
          session.shell.resize(msg.cols, msg.rows);
          return;
        }
      } catch {
        // Not JSON, treat as terminal input
      }

      // Let orchestrator observe terminal input for Enter detection
      session.orchestrator.onTerminalInput(data.toString());

      // Forward raw input to shell
      session.shell.write(data as Buffer);
    });

    ws.on('close', () => {
      console.log('[terminal] Client disconnected');
      if (session) {
        session.terminalWs = null;
      }
    });
  });
}
