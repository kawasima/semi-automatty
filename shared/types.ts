export interface ParsedCommand {
  lineNumber: number;
  /** A directive (`#!name`) says how the list is run; `content` is its name. */
  type: 'command' | 'comment' | 'password' | 'directive' | 'empty';
  raw: string;
  content: string;
}

/**
 * The directives a list may give. `require-exit-status`: run the list only
 * on a connection whose shell reports exit statuses.
 */
export const DIRECTIVES = ['require-exit-status'] as const;
export type Directive = (typeof DIRECTIVES)[number];

export type CommandStatus =
  | 'pending'
  | 'confirming'
  | 'executing'
  /** Running, but its end was not observed within the timeout. */
  | 'unresolved'
  /** Ended with an exit status other than 0, or with none reported; the operator decides. */
  | 'exit-reported'
  | 'completed'
  | 'skipped'
  | 'failed';

/**
 * How a command's end was established.
 *
 * - `exit-status`: the shell reported that it exited 0.
 * - `shell-prompt`: the prompt returned, in a run that does not check exit
 *   statuses. This does not say whether it succeeded.
 * - `operator`: the operator decided. `exitStatus` is what the shell reported
 *   when the operator was asked: a status other than 0, or null for a prompt
 *   that came back without a report. It is absent when no prompt was seen.
 */
export type CommandOutcome =
  | { result: 'completed'; basis: 'exit-status'; exitStatus: 0 }
  | { result: 'completed'; basis: 'shell-prompt' }
  | { result: 'completed' | 'failed'; basis: 'operator'; exitStatus?: number | null };

/**
 * What a running command is expected to show next: the shell prompt, or,
 * while one of its password lines is unanswered, a password prompt.
 */
export type PromptKind = 'shell-prompt' | 'password-prompt';

export interface CommandState {
  command: ParsedCommand;
  status: CommandStatus;
  outcome?: CommandOutcome;
}

export type SessionPhase =
  /** Connected; the run has not started. */
  | 'ready'
  | 'running'
  /** Every command was handled. */
  | 'completed'
  /** The operator marked a command as failed; nothing after it runs. */
  | 'failed'
  | 'aborted';

export interface SessionState {
  phase: SessionPhase;
  /** The name of the command list the run loaded, or null before it loaded one. */
  list: string | null;
  commands: CommandState[];
  currentCommandIndex: number;
  accumulatedComments: string[];
  /** The step of the decision the run waits for, or null when it waits for none. */
  pendingStep: number | null;
}

export interface LogEntry {
  timestamp: string;
  level: 'info' | 'warn' | 'error' | 'command' | 'output';
  message: string;
}

export interface CommandList {
  id: number;
  name: string;
  content: string;
  createdAt: string;
  updatedAt: string;
}

export interface CommandListSummary {
  id: number;
  name: string;
  updatedAt: string;
}

/** A connection as the operator edits it. Secrets are write-only. */
export interface ConnectionInput {
  name: string;
  connectionType: 'ssh' | 'local';
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'privateKey';
  /** Omitted on update: the stored key is kept. */
  privateKey?: string;
  promptPattern?: string;
  shellPath?: string;
  workingDir?: string;
  terminalSkin?: string;
}

/**
 * A saved connection as the API returns it. The private key never leaves
 * the server: the client only learns whether one is stored.
 */
export interface SavedConnection extends Omit<ConnectionInput, 'privateKey'> {
  id: number;
  hasPrivateKey: boolean;
  createdAt: string;
  updatedAt: string;
}

export type SavedConnectionSummary = Pick<
  SavedConnection,
  'id' | 'name' | 'connectionType' | 'host' | 'username' | 'authMethod' | 'terminalSkin'
>;
