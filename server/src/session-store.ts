import type { WebSocket } from 'ws';
import type { ShellProvider } from './shell-provider.js';
import { CommandOrchestrator } from './command-orchestrator.js';
import { Logger } from './logger.js';

export interface Session {
  id: string;
  shell: ShellProvider;
  orchestrator: CommandOrchestrator;
  logger: Logger;
  terminalWs: WebSocket | null;
  /** Shell output produced while no terminal socket was attached. */
  terminalBacklog: Buffer[];
  controlWs: WebSocket | null;
}

const sessions = new Map<string, Session>();

export function getSession(id: string): Session | undefined {
  return sessions.get(id);
}

export function setSession(id: string, session: Session): void {
  sessions.set(id, session);
}

export function deleteSession(id: string): void {
  const session = sessions.get(id);
  if (session) {
    session.shell.disconnect();
    sessions.delete(id);
  }
}

export function getOrCreateSessionId(): string {
  // v1: single session
  if (sessions.size > 0) {
    return sessions.keys().next().value!;
  }
  return crypto.randomUUID();
}
