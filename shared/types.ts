export interface ParsedCommand {
  lineNumber: number;
  type: 'command' | 'comment' | 'password' | 'empty';
  raw: string;
  content: string;
}

export type CommandStatus =
  | 'pending'
  | 'confirming'
  | 'executing'
  /** Running, but its end was not observed within the timeout. */
  | 'unresolved'
  | 'completed'
  | 'skipped'
  | 'failed';

/**
 * How a command's end was established: the shell prompt returned, or the
 * operator said so. Neither says whether it succeeded: the exit status is
 * not observed.
 */
export type CommandOutcome =
  | { result: 'completed'; basis: 'shell-prompt' }
  | { result: 'completed' | 'failed'; basis: 'operator' };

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
  commands: CommandState[];
  currentCommandIndex: number;
  accumulatedComments: string[];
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
