import { Client as SSHClient, type ClientChannel } from 'ssh2';
import type { SSHConnectionConfig } from '../../shared/types.js';
import type { ShellProvider } from './shell-provider.js';

export class SSHManager implements ShellProvider {
  private client: SSHClient;
  private shell: ClientChannel | null = null;

  constructor(
    private onData: (data: Buffer) => void,
    private onClose: (reason: string) => void,
    private onError: (err: Error) => void,
  ) {
    this.client = new SSHClient();
  }

  async connect(config: SSHConnectionConfig, cols = 80, rows = 24): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let exitReason = 'SSH channel closed';

      // An interactive session sends small packets (typed commands, single
      // keystrokes). With Nagle's algorithm each one may wait for the ACK of
      // the previous packet, which the peer delays (up to ~200 ms on Linux).
      // OpenSSH disables it for interactive sessions too.
      this.client.on('connect', () => this.client.setNoDelay(true));

      this.client.on('ready', () => {
        this.client.shell(
          { term: 'xterm-256color', cols, rows },
          (err, stream) => {
            if (err) {
              settled = true;
              return reject(err);
            }
            this.shell = stream;
            stream.on('data', (data: Buffer) => this.onData(data));
            stream.on('exit', (code: number | null, signal?: string) => {
              exitReason = signal ? `Remote shell exited by signal ${signal}` : `Remote shell exited with code ${code}`;
            });
            stream.on('close', () => {
              this.shell = null;
              this.onClose(exitReason);
            });
            stream.stderr.on('data', (data: Buffer) => this.onData(data));
            settled = true;
            resolve();
          },
        );
      });

      this.client.on('error', (err: Error & { level?: string }) => {
        const detail = err.message || err.level || String(err);
        const enriched = new Error(`SSH: ${detail}`);
        if (!settled) {
          settled = true;
          reject(enriched);
        } else {
          this.onError(enriched);
        }
      });

      const connectConfig: Record<string, unknown> = {
        host: config.host,
        port: config.port,
        username: config.username,
      };

      if (config.authMethod === 'password') {
        connectConfig.password = config.password;
      } else if (config.authMethod === 'privateKey') {
        connectConfig.privateKey = config.privateKey;
        if (config.passphrase) {
          connectConfig.passphrase = config.passphrase;
        }
      }

      console.log(`[ssh] Connecting to ${config.host}:${config.port} as ${config.username} (auth: ${config.authMethod})`);
      this.client.connect(connectConfig);
    });
  }

  write(data: string | Buffer): void {
    this.shell?.write(data);
  }

  sendCommand(command: string): void {
    this.shell?.write(command + '\n');
  }

  typeCommand(command: string): void {
    this.shell?.write(command);
  }

  resize(cols: number, rows: number): void {
    this.shell?.setWindow(rows, cols, 0, 0);
  }

  disconnect(): void {
    this.shell?.close();
    this.client.end();
    this.shell = null;
  }

  get isConnected(): boolean {
    return this.shell !== null;
  }
}
