import { createHash } from 'crypto';
import { Client as SSHClient, type ClientChannel, type ConnectConfig } from 'ssh2';
import type { ShellProvider } from './shell-provider.js';

export interface SshTarget {
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'privateKey';
  password?: string;
  privateKey?: string;
  passphrase?: string;
}

/**
 * Decides whether to trust the host key with this fingerprint. ssh2 accepts
 * any host key unless told otherwise, which hands the password to whoever
 * answers on the address.
 */
export type HostKeyVerifier = (fingerprint: string) => Promise<boolean>;

/**
 * Keepalive for sessions that sit idle while the operator reads a command:
 * without it a NAT or firewall can drop the connection silently, and the
 * next keystroke is lost. A dead peer is detected after about one minute.
 */
const KEEPALIVE_INTERVAL_MS = 15_000;
const KEEPALIVE_COUNT_MAX = 4;

/**
 * ssh2's handshake timeout runs until authentication succeeds, which includes
 * the time the operator takes to decide about an unknown host key. Its
 * default (20 s) is too short for reading a fingerprint.
 */
const READY_TIMEOUT_MS = 120_000;

/** The host key's fingerprint in OpenSSH's format (`ssh-keygen -lf`). */
export function fingerprint(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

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

  /**
   * Resolves once an interactive shell is open. Rejects if authentication or
   * the connection fails, if the connection closes first, or when `signal`
   * aborts; in every rejected case the connection is closed.
   */
  async connect(config: SshTarget, verifyHostKey: HostKeyVerifier, cols = 80, rows = 24, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let exitReason = 'SSH channel closed';

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        this.client.end();
        reject(err);
      };
      const onAbort = () => fail(new Error('Connection cancelled'));
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });

      // An interactive session sends small packets (typed commands, single
      // keystrokes). With Nagle's algorithm each one may wait for the ACK of
      // the previous packet, which the peer delays (up to ~200 ms on Linux).
      // OpenSSH disables it for interactive sessions too.
      this.client.on('connect', () => this.client.setNoDelay(true));

      this.client.on('ready', () => {
        this.client.shell(
          { term: 'xterm-256color', cols, rows },
          (err, stream) => {
            if (err) return fail(err);
            if (settled) {
              // Cancelled while the channel was opening.
              stream.close();
              return;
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
            signal?.removeEventListener('abort', onAbort);
            resolve();
          },
        );
      });

      this.client.on('error', (err: Error & { level?: string }) => {
        const enriched = new Error(`SSH: ${err.message || err.level || String(err)}`);
        if (!settled) fail(enriched);
        else this.onError(enriched);
      });

      // The server can close the connection without an error, e.g. after
      // too many authentication attempts.
      this.client.on('close', () => fail(new Error('SSH: connection closed before a shell was opened')));

      const connectConfig: ConnectConfig = {
        host: config.host,
        port: config.port,
        username: config.username,
        keepaliveInterval: KEEPALIVE_INTERVAL_MS,
        keepaliveCountMax: KEEPALIVE_COUNT_MAX,
        readyTimeout: READY_TIMEOUT_MS,
        hostVerifier: (key: Buffer, verify: (valid: boolean) => void) => {
          verifyHostKey(fingerprint(key)).then(verify, () => verify(false));
        },
        ...(config.authMethod === 'password'
          ? { password: config.password }
          : { privateKey: config.privateKey, passphrase: config.passphrase }),
      };

      console.log(`[ssh] Connecting to ${config.host}:${config.port} as ${config.username} (auth: ${config.authMethod})`);
      try {
        this.client.connect(connectConfig);
      } catch (err) {
        // ssh2 throws synchronously for an unparseable key.
        fail(err as Error);
      }
    });
  }

  write(data: string | Buffer): void {
    this.shell?.write(data);
  }

  resize(cols: number, rows: number): void {
    this.shell?.setWindow(rows, cols, 0, 0);
  }

  disconnect(): void {
    this.shell?.close();
    this.client.end();
    this.shell = null;
  }
}
