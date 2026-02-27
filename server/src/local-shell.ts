import { spawn, type IPty } from 'node-pty';
import type { ShellProvider } from './shell-provider.js';

export class LocalShell implements ShellProvider {
  private pty: IPty | null = null;

  constructor(
    private onData: (data: Buffer) => void,
    private onClose: () => void,
    private onError: (err: Error) => void,
  ) {}

  start(shell?: string, cwd?: string, cols = 80, rows = 24): void {
    const shellPath = shell || process.env.SHELL || '/bin/bash';
    const workDir = cwd || process.env.HOME || '/';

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

    this.pty.onExit(() => {
      this.pty = null;
      this.onClose();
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
