export interface ConnectionConfig {
  type: 'ssh' | 'local';
  promptPattern?: string;
  // SSH
  host?: string;
  port?: number;
  username?: string;
  authMethod?: 'password' | 'privateKey';
  password?: string;
  privateKey?: string;
  passphrase?: string;
  // Local shell
  shellPath?: string;
  workingDir?: string;
  // Display
  terminalSkin?: string;
}

/** @deprecated Use ConnectionConfig instead */
export type SSHConnectionConfig = ConnectionConfig;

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
 * How a command's end was established. Prompt detection only shows that the
 * shell accepts input again; the command's exit status is not observed.
 */
export type CommandOutcome =
  | { result: 'completed'; basis: 'prompt-returned' }
  | { result: 'completed' | 'failed'; basis: 'operator' };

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

export interface SavedConnection {
  id: number;
  name: string;
  connectionType: 'ssh' | 'local';
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'privateKey';
  privateKey?: string;
  promptPattern?: string;
  shellPath?: string;
  workingDir?: string;
  terminalSkin?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SavedConnectionSummary {
  id: number;
  name: string;
  connectionType: 'ssh' | 'local';
  host: string;
  username: string;
}
