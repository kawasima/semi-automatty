import fs from 'fs';
import { spawn, type IPty } from 'node-pty';
import type { ShellProvider } from './shell-provider.js';

export class LocalShell implements ShellProvider {
  private pty: IPty | null = null;

  constructor(
    private onData: (data: Buffer) => void,
    private onClose: (reason: string) => void,
    private onError: (err: Error) => void,
  ) {}

  start(shell?: string, cwd?: string, cols = 80, rows = 24): void {
    const shellPath = shell || process.env.SHELL || '/bin/bash';
    const workDir = cwd || process.env.HOME || '/';

    // Validate before spawning: depending on the node-pty version a missing
    // executable either throws or yields a process that exits at once, and
    // the latter would look like a session that silently disconnects.
    // X_OK alone also accepts a directory (searchable means "executable").
    let executable = false;
    try {
      fs.accessSync(shellPath, fs.constants.X_OK);
      executable = fs.statSync(shellPath).isFile();
    } catch {
      executable = false;
    }
    if (!executable) throw new Error(`Shell is not an executable file: ${shellPath}`);
    if (!fs.statSync(workDir, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`Working directory does not exist: ${workDir}`);
    }

    console.log(`[local-shell] Spawning ${shellPath} in ${workDir}`);

    this.pty = spawn(shellPath, [], {
      name: 'xterm-256color',
      cols,
      rows,
      cwd: workDir,
    });

    this.pty.onData((data: string) => {
      this.onData(Buffer.from(data, 'utf-8'));
    });

    this.pty.onExit(({ exitCode, signal }) => {
      this.pty = null;
      this.onClose(signal ? `Shell exited by signal ${signal}` : `Shell exited with code ${exitCode}`);
    });
  }

  write(data: string | Buffer): void {
    this.pty?.write(typeof data === 'string' ? data : data.toString('utf-8'));
  }

  sendCommand(command: string): void {
    this.pty?.write(command + '\n');
  }

  typeCommand(command: string): void {
    this.pty?.write(command);
  }

  resize(cols: number, rows: number): void {
    this.pty?.resize(cols, rows);
  }

  disconnect(): void {
    if (this.pty) {
      this.pty.kill();
      this.pty = null;
    }
  }

  get isConnected(): boolean {
    return this.pty !== null;
  }
}
