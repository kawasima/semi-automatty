import type { ParsedCommand, SessionState, LogEntry, CommandOutcome, PromptKind } from './types.js';

// One WebSocket per browser page, at /ws/session. Text frames carry the JSON
// messages below; binary frames carry terminal data (shell output from the
// server, keystrokes from the client).
//
// A session has one driver. The browser page that opened it drives it over
// its socket: control and terminal traffic share that socket and end
// together. A program drives one through the HTTP API (/api/sessions) instead.
// Any other page may watch the session (`watch`): it is shown what the
// driver is shown, answers no decision, and may stop as the driver may
// (`abort`, `interrupt`, `end-session`). Secrets, and the decisions that
// rest on them, are a person's: while a program drives, a password the run
// asks for, the secret its connection needs and the trust of a host key are
// answered by a page that watches; the HTTP API refuses them. Pages and
// programs are told apart by the way they connect, so this holds for a
// program that keeps to the HTTP API: any process of the same user may open
// this socket as a page.
//
// The client names what it wants by id; the server loads the connection and
// the command list itself. Nothing the server runs or connects with comes
// from a message, except the secrets the operator types.

/** Who drives a session: the page that opened it, or a program through the HTTP API. */
export type Driver = 'browser' | 'program';

/**
 * Identifies one question the server asked: a decision of the run (an
 * approval, a password, how a command ended) or a question of the connection
 * (a host key, a secret). The server numbers them in one sequence across
 * all its sessions, so a step names one question of one session. Every
 * answer names the step it answers: an answer to a step that is no longer
 * pending is rejected, so one action can never act on a later question, nor
 * on another session's.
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
  /** Trusts the host key that `step` (prompt-host-key) asked about. */
  | { type: 'trust-host-key'; step: StepId }
  /**
   * Answers no to the question `step` of the connection attempt (the host
   * key, or the secret). The attempt ends. Refused once that question is no
   * longer asked, so a dialog left open on another page cannot end the
   * session that the answer opened.
   */
  | { type: 'decline'; step: StepId }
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
  /** Abort Run: the run types nothing more. A command already running goes on. */
  | { type: 'abort' }
  /** Stop Command: Ctrl-C to the command that runs. The run observes what follows. */
  | { type: 'interrupt' }
  /** End Session: closes the shell; the session ends for whoever drives it too. */
  | { type: 'end-session' }
  | { type: 'resize'; cols: number; rows: number }
  /**
   * Watches the current session. Answered with `watching` and what has
   * happened in it, then everything that happens next.
   */
  | { type: 'watch' }
  /** From a page that watches: the secret a program's connection asked for in `step` (prompt-secret). */
  | { type: 'give-secret'; step: StepId; secret: string };

// Server -> Client
export type ServerMessage =
  | { type: 'state-update'; state: SessionState }
  | { type: 'log'; entry: LogEntry }
  /**
   * The SSH host presented a key other than the one trusted for this
   * connection (`known` is null on the first connection). The connection
   * waits for `trust-host-key` or `decline`. Trust is stored for `host`
   * only: if the connection was given another address or deleted meanwhile,
   * the attempt ends instead.
   */
  | { type: 'prompt-host-key'; step: StepId; host: string; fingerprint: string; known: string | null }
  | { type: 'prompt-confirm'; step: StepId; command: ParsedCommand; comments: string[] }
  /**
   * The running command asked for a password; `command` is the password line
   * (*****) that answers it, and `asker` the command the password goes to:
   * the person who types it is shown what receives it. `skip` sends nothing
   * and keeps watching the command, which may still wait for input.
   */
  | { type: 'prompt-password'; step: StepId; command: ParsedCommand; asker: ParsedCommand; comments: string[] }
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
   * A decision the run asked for no longer applies: what it was about
   * changed (the password prompt went away, the prompt returned), or an
   * operation made it moot (Abort Run, Stop Command). An answer to `step` is
   * rejected from now on. A question still open when the session ends is
   * over with it (`disconnected`).
   */
  | { type: 'decision-withdrawn'; step: StepId; reason: string }
  | { type: 'command-complete'; index: number; outcome: CommandOutcome }
  /** `exitStatusesChecked`: whether the exit status of every command that ran was observed. */
  | { type: 'session-complete'; exitStatusesChecked: boolean }
  | { type: 'error'; message: string }
  /**
   * The connection a program opened needs the SSH password, or the private
   * key's passphrase, and waits for a page that watches to give it.
   */
  | { type: 'prompt-secret'; step: StepId; what: 'password' | 'passphrase'; connection: string }
  /**
   * This socket now watches the session `driver` drives, `connected` or
   * still connecting. What happened so far follows: the log, the run's state
   * (the list it runs among it), the terminal, and the question it waits
   * for, if any.
   */
  | { type: 'watching'; session: SessionId; driver: Driver; connected: boolean }
  | { type: 'connected' }
  /**
   * A page answered question `step` of the connection attempt
   * (prompt-secret, prompt-host-key): the other pages that were asked stop
   * asking.
   */
  | { type: 'question-answered'; step: StepId }
  /** The session, or the attempt to open one, is over (including a failed connect). */
  | { type: 'disconnected'; reason: string };

/** A prompt that asks the operator for a decision of the run. */
export type Decision = Extract<ServerMessage, { type: 'prompt-confirm' | 'prompt-password' | 'prompt-unresolved' | 'prompt-exit-status' }>;

/** A prompt that asks a person to answer for the connection. */
export type ConnectionQuestion = Extract<ServerMessage, { type: 'prompt-host-key' | 'prompt-secret' }>;

/** Any question a session waits on: at most one at a time. */
export type Question = Decision | ConnectionQuestion;

// HTTP, at /api/session and /api/sessions: what a program reads, and how it
// drives a session it opened. Pages read the current session too, to offer
// it for watching.
//
// A program names itself with a secret identity it keeps and sends with
// every request (X-Semi-Automatty-Driver). The server records which identity
// opened each session: the program asks the server which sessions are its
// own and which of them it opened last, and never works it out from what it
// kept itself. It drives a session by naming it (/api/sessions/:id/...), so
// an answer meant for one session cannot act on another.
//
// A session keeps what happened in it as events, numbered from 1: every
// message above except `state-update`, which is the state itself and is
// never kept. A reader asks for the events after the last it read, and gets
// them with the session's state as of the last of them, in one answer: what
// it reports from the state never comes from a time other than the events it
// has read. Session ids are unique across runs of the server: an id a
// restarted server does not know is a session that is gone.

/** Names a session, across runs of the server. */
export type SessionId = string;

/** A session, as of a point the answer that carries it names. */
export interface SessionView {
  id: SessionId;
  driver: Driver;
  phase: 'connecting' | 'open' | 'ended';
  /** The run, once a list was loaded (its name among it): as it ended, for a session that has. */
  run: SessionState | null;
  /**
   * The question the session waits on, as it was asked. A password, a
   * secret and a host key are a person's to answer.
   */
  pending: Question | null;
  /** Why it ended, once it has. */
  ended: string | null;
  /** Whether the identity the request carries (X-Semi-Automatty-Driver) opened it. */
  yours: boolean;
}

/** One thing that happened in a session: its `seq`-th. */
export interface SessionEvent {
  seq: number;
  message: ServerMessage;
}

/** GET /api/sessions/:id/events?after=N&wait=S */
export interface SessionEvents {
  /** The session, as of the last event below (as of `after`, when there is none). */
  session: SessionView;
  /** The number of the last event so far: ask for the events after it next. */
  seq: number;
  /** The number of the oldest event kept: those before it are gone. */
  from: number;
  events: SessionEvent[];
}

/** GET /api/session: the session in the slot now, if any. */
export interface CurrentSession {
  session: SessionView | null;
}

/** GET /api/sessions: every session kept, in the order they were opened. */
export interface SessionList {
  sessions: SessionView[];
}

/** POST /api/sessions: the session opened for the identity the request carries. */
export interface ProgramSession {
  session: SessionId;
}
