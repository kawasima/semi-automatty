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
  | 'completed'
  | 'skipped'
  | 'failed';

export interface CommandState {
  command: ParsedCommand;
  status: CommandStatus;
}

export type SessionPhase =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'loaded'
  | 'running'
  | 'completed'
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
