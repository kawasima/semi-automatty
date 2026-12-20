import os from 'os';
import { timingSafeEqual } from 'crypto';
import ssh2, { type AuthContext, type Connection, type PseudoTtyInfo } from 'ssh2';
import pty, { type IPty } from 'node-pty';

const { Server, utils } = ssh2;

/**
 * A real SSH server running in-process, for integration tests.
 *
 * It speaks the SSH protocol through ssh2's server implementation and serves
 * interactive shells on a real PTY (node-pty), so a client sees the same
 * sequence as against sshd: authentication, PTY request, shell, output and
 * close. No external sshd or container is needed.
 */
export interface TestSshServer {
  port: number;
  username: string;
  password: string;
  /**
   * OpenSSH-format private key accepted for publickey authentication
   * (unless `authorizedKey` was given).
   */
  clientPrivateKey: string;
  /** Protocol-level events, in order: auth results, pty, shell, close. */
  events: string[];
  close(): Promise<void>;
}

/**
 * ssh2's own ed25519 generator occasionally (about 1 in 500) emits a private
 * key that neither ssh2 nor OpenSSH can parse. Keys made by ssh-keygen are
 * not affected, so this only concerns test fixtures: validate and retry.
 */
function generateEd25519(): { private: string; public: string } {
  for (let attempt = 0; attempt < 10; attempt++) {
    const pair = utils.generateKeyPairSync('ed25519');
    if (!(utils.parseKey(pair.private) instanceof Error)) return pair;
  }
  throw new Error('could not generate a valid ed25519 key pair');
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export async function startTestSshServer(
  options: {
    username?: string;
    password?: string;
    authorizedKey?: string;
    /**
     * Written the moment the shell channel opens, before the shell itself
     * prints anything, like an SSH banner or a shell that prompts at once
     * (dash on Linux). The shell then runs with an empty PS1.
     */
    greeting?: string;
    /**
     * Leaves every authentication request unanswered (event `auth:held`), to
     * keep a client mid-connect for as long as the test needs.
     */
    holdAuth?: boolean;
  } = {},
): Promise<TestSshServer> {
  const username = options.username ?? 'tester';
  const password = options.password ?? 'correct-horse';
  const hostKey = generateEd25519();
  const clientKey = generateEd25519();
  const allowedKey = utils.parseKey(options.authorizedKey ?? clientKey.public);
  if (allowedKey instanceof Error) throw allowedKey;
  const allowedPub = allowedKey.getPublicSSH();

  const events: string[] = [];
  const terms = new Set<IPty>();
  const clients = new Set<Connection>();

  const server = new Server({ hostKeys: [hostKey.private] }, (client) => {
    clients.add(client);
    // Like sshd for interactive sessions; see SSHManager. ssh2 implements
    // setNoDelay on server connections, but @types/ssh2 does not declare it.
    (client as unknown as { setNoDelay(noDelay: boolean): void }).setNoDelay(true);
    client.on('close', () => {
      clients.delete(client);
      events.push('connection:closed');
    });
    client.on('authentication', (ctx: AuthContext) => {
      if (options.holdAuth) events.push('auth:held');
      else authenticate(ctx);
    });
    const authenticate = (ctx: AuthContext) => {
      if (!safeEqual(ctx.username, username)) {
        events.push(`auth:${ctx.method}:rejected`);
        return ctx.reject();
      }
      if (ctx.method === 'password') {
        if (safeEqual(ctx.password, password)) {
          events.push('auth:password:ok');
          return ctx.accept();
        }
        events.push('auth:password:rejected');
        return ctx.reject();
      }
      if (ctx.method === 'publickey') {
        const sameKey =
          ctx.key.algo === allowedKey.type && Buffer.compare(ctx.key.data, allowedPub) === 0;
        if (!sameKey) {
          events.push('auth:publickey:rejected');
          return ctx.reject();
        }
        // First round only asks whether the key is acceptable; the second
        // round carries a signature that must verify.
        if (ctx.signature) {
          if (allowedKey.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) !== true) {
            events.push('auth:publickey:bad-signature');
            return ctx.reject();
          }
          events.push('auth:publickey:ok');
        }
        return ctx.accept();
      }
      return ctx.reject(['password', 'publickey']);
    };

    client.on('ready', () => {
      client.on('session', (acceptSession) => {
        const session = acceptSession();
        let ptyInfo: PseudoTtyInfo | null = null;
        let term: IPty | null = null;

        session.on('pty', (accept, _reject, info) => {
          ptyInfo = info;
          events.push(`pty:${info.term}:${info.cols}x${info.rows}`);
          accept?.();
        });

        session.on('window-change', (accept, _reject, info) => {
          term?.resize(info.cols, info.rows);
          accept?.();
        });

        session.on('shell', (accept) => {
          const stream = accept();
          events.push('shell');
          if (options.greeting !== undefined) stream.write(options.greeting);
          term = pty.spawn('/bin/sh', [], {
            name: ptyInfo?.term ?? 'xterm',
            cols: ptyInfo?.cols ?? 80,
            rows: ptyInfo?.rows ?? 24,
            cwd: os.tmpdir(),
            env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: os.tmpdir(), PS1: options.greeting !== undefined ? '' : '$ ', TERM: ptyInfo?.term ?? 'xterm' },
          });
          terms.add(term);
          const t = term;
          t.onData((d) => stream.write(d));
          // Input can still arrive after the shell exited; writing it to a
          // closed PTY fails with EIO.
          stream.on('data', (d: Buffer) => {
            if (terms.has(t)) t.write(d.toString('utf-8'));
          });
          t.onExit(({ exitCode }) => {
            terms.delete(t);
            stream.exit(exitCode);
            stream.end();
          });
          stream.on('close', () => {
            events.push('shell:closed');
            if (terms.has(t)) {
              terms.delete(t);
              t.kill();
            }
          });
        });
      });
    });

    client.on('error', () => {
      // Client resets after disconnect are expected.
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (typeof address !== 'object' || !address) throw new Error('SSH test server has no address');

  return {
    port: address.port,
    username,
    password,
    clientPrivateKey: clientKey.private,
    events,
    close: () =>
      new Promise<void>((resolve) => {
        for (const t of terms) t.kill();
        terms.clear();
        for (const c of clients) c.end();
        server.close(() => resolve());
      }),
  };
}
