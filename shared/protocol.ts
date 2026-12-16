import type { ConnectionConfig, ParsedCommand, SessionState, LogEntry, CommandOutcome } from './types.js';

// One WebSocket per browser session, at /ws/session. Text frames carry the
// JSON messages below; binary frames carry terminal data (shell output from
// the server, keystrokes from the client). Control and terminal traffic share
// one socket, so they share one owner and end together.

/**
 * Identifies one decision the server asked for (an approval, a password, or
 * how to resolve a command whose end was not observed). Every answer names
 * the step it answers: an answer to a step that is no longer pending is
 * rejected, so one operator action can never act on a later step.
 */
export type StepId = number;

// Client -> Server
export type ClientMessage =
  | { type: 'connect'; config: ConnectionConfig }
  | { type: 'disconnect' }
  /** Loads the commands and starts the run. Valid once, after `connected`. */
  | { type: 'start'; commands: string }
  | { type: 'confirm'; step: StepId }
  | { type: 'confirm-with-password'; step: StepId; password: string }
  | { type: 'skip'; step: StepId }
  /** The operator's decision for a step whose end the server could not observe. */
  | { type: 'resolve'; step: StepId; result: 'completed' | 'failed' }
  | { type: 'abort' }
  | { type: 'resize'; cols: number; rows: number };

// Server -> Client
export type ServerMessage =
  | { type: 'state-update'; state: SessionState }
  | { type: 'log'; entry: LogEntry }
  | { type: 'prompt-confirm'; step: StepId; command: ParsedCommand; comments: string[] }
  | { type: 'prompt-password'; step: StepId; command: ParsedCommand; comments: string[] }
  /**
   * No shell prompt was seen within the timeout. `index` is the command
   * that may still be running, or null while waiting for the first prompt.
   * The run waits for the operator (or for the prompt, if it still appears).
   */
  | { type: 'prompt-unresolved'; step: StepId; index: number | null; waitedMs: number }
  | { type: 'command-complete'; index: number; outcome: CommandOutcome }
  | { type: 'session-complete' }
  | { type: 'error'; message: string }
  | { type: 'connected' }
  | { type: 'disconnected'; reason: string };
