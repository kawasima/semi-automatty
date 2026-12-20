import type { ParsedCommand, SessionState, LogEntry, CommandOutcome, PromptKind } from './types.js';

// One WebSocket per browser session, at /ws/session. Text frames carry the
// JSON messages below; binary frames carry terminal data (shell output from
// the server, keystrokes from the client). Control and terminal traffic share
// one socket, so they share one owner and end together.
//
// The client names what it wants by id; the server loads the connection and
// the command list itself. Nothing the server runs or connects with comes
// from a message, except the secrets the operator types.

/**
 * Identifies one decision the server asked for (an approval, a password, or
 * how to resolve a command whose end was not observed). Every answer names
 * the step it answers: an answer to a step that is no longer pending is
 * rejected, so one operator action can never act on a later step.
 */
export type StepId = number;

// Client -> Server
export type ClientMessage =
  /**
   * `connection` is a saved connection's id, or 'local' for the default
   * local shell. `secret` is the SSH password, or the private key's
   * passphrase.
   */
  | { type: 'connect'; connection: number | 'local'; secret?: string }
  /** Trusts the host key the server asked about; the fingerprint names it. */
  | { type: 'trust-host-key'; fingerprint: string }
  | { type: 'disconnect' }
  /** Loads the saved command list and starts the run. Valid once, after `connected`. */
  | { type: 'start'; listId: number }
  | { type: 'confirm'; step: StepId }
  | { type: 'confirm-with-password'; step: StepId; password: string }
  | { type: 'skip'; step: StepId }
  /**
   * The operator's decision for a step whose end the server could not
   * observe, or whose exit status was not 0 (prompt-exit-status).
   */
  | { type: 'resolve'; step: StepId; result: 'completed' | 'failed' }
  | { type: 'abort' }
  | { type: 'resize'; cols: number; rows: number };

// Server -> Client
export type ServerMessage =
  | { type: 'state-update'; state: SessionState }
  | { type: 'log'; entry: LogEntry }
  /**
   * The SSH host presented a key other than the one trusted for this
   * connection (`known` is null on the first connection). The connection
   * waits for `trust-host-key` or `disconnect`. Trust is stored for `host`
   * only: if the connection was given another address or deleted meanwhile,
   * the attempt ends instead.
   */
  | { type: 'prompt-host-key'; host: string; fingerprint: string; known: string | null }
  | { type: 'prompt-confirm'; step: StepId; command: ParsedCommand; comments: string[] }
  /**
   * The running command asked for a password; `command` is the password line
   * (*****) that answers it. `skip` sends nothing and keeps watching the
   * command, which may still wait for input.
   */
  | { type: 'prompt-password'; step: StepId; command: ParsedCommand; comments: string[] }
  /**
   * The expected prompt was not seen within the timeout. `index` is the
   * command that may still be running, or null while waiting for the first
   * prompt. The run waits for the operator (or for the prompt, if it still
   * appears).
   */
  | { type: 'prompt-unresolved'; step: StepId; index: number | null; expecting: PromptKind; waitedMs: number }
  /**
   * Command `index` ended, and the shell reported an exit status other than
   * 0 (or, as null, reported none). Nothing runs until the operator answers
   * with `resolve`: completed carries on, failed stops the run.
   */
  | { type: 'prompt-exit-status'; step: StepId; index: number; exitStatus: number | null }
  /**
   * A decision the server asked for no longer applies: what it was about
   * changed (the password prompt went away, the prompt returned). An answer
   * to `step` is rejected from now on.
   */
  | { type: 'decision-withdrawn'; step: StepId; reason: string }
  | { type: 'command-complete'; index: number; outcome: CommandOutcome }
  /** `exitStatusesChecked`: whether the exit status of every command that ran was observed. */
  | { type: 'session-complete'; exitStatusesChecked: boolean }
  | { type: 'error'; message: string }
  | { type: 'connected' }
  /** The session, or the attempt to open one, is over (including a failed connect). */
  | { type: 'disconnected'; reason: string };
