import type { ConnectionConfig, ParsedCommand, SessionState, LogEntry } from './types.js';

// Client -> Server (control channel)
export type ClientMessage =
  | { type: 'connect'; config: ConnectionConfig }
  | { type: 'disconnect' }
  | { type: 'upload-commands'; commands: string }
  | { type: 'start' }
  | { type: 'confirm' }
  | { type: 'confirm-with-password'; password: string }
  | { type: 'skip' }
  | { type: 'abort' }
  | { type: 'manual-complete' };

// Server -> Client (control channel)
export type ServerMessage =
  | { type: 'state-update'; state: SessionState }
  | { type: 'log'; entry: LogEntry }
  | { type: 'prompt-confirm'; command: ParsedCommand; comments: string[] }
  | { type: 'prompt-password'; command: ParsedCommand; comments: string[] }
  | { type: 'command-complete'; index: number; success: boolean }
  | { type: 'session-complete' }
  | { type: 'error'; message: string }
  | { type: 'connected' }
  | { type: 'disconnected' };
