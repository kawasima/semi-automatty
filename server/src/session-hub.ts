import { randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import { WebSocket } from 'ws';
// ssh2 is CommonJS, and Node finds no named export `utils` in it.
import ssh2 from 'ssh2';
import type { ClientMessage, Driver, Entry, Messages, ServerMessage, SessionStatus, StepId } from '../../shared/protocol.js';
import type { SessionState } from '../../shared/types.js';
import type { ShellProvider } from './shell-provider.js';
import { SSHManager } from './ssh-manager.js';
import { LocalShell } from './local-shell.js';
import { CommandOrchestrator, listRefusal } from './command-orchestrator.js';
import { parseCommandList } from '../../shared/command-parser.js';
import { PromptDetector } from './prompt-detector.js';
import { ExitStatusReader } from './exit-status.js';
import { TerminalStream } from './terminal-stream.js';
import { Logger } from './logger.js';
import { getConnection, getList, setHostKey, type StoredConnection } from './db.js';

// The one shell session, who drives it, and who watches it.
//
// The session slot is in exactly one of three states. A connection attempt
// occupies the slot from the moment it is requested, so it can be cancelled
// and an attempt that finishes after being superseded is discarded instead
// of becoming current. Every resource of a session is acquired as one step:
// if any part fails, what was already acquired is released.
//
// A session has one driver: the page whose socket opened it, or a program
// that opened it through the HTTP API and names it by the token it was given.
// A page's session ends when its socket closes, since nobody could confirm or
// abort any more. A program's does not end with any connection: the program
// ends it, a page replaces it, the shell exits, or the attempt to connect
// ends (it fails, a page that watches aborts it, or a person declines what it
// asks). Nothing runs while nobody answers: every command waits for its
// approval.
//
// Any page may watch the session. It is shown what the driver is shown and
// may abort: the run, or the attempt to connect. What rests on a secret is a
// person's to answer: a password the run asks for, the secret a connection
// needs, and the trust of a host key. While a page drives, that page answers
// them; while a program drives, a page that watches does, and the HTTP API
// refuses them.
//
// What happened is kept, so a page or a program that comes later reads it:
// every message, numbered across sessions and marked with its session (the
// newest of them, up to MAX_ENTRIES and MAX_KEPT_BYTES), and the current
// session's recent terminal output. A program reads why its session ended
// even after another began, while that message is kept.

/** Who asks: a page by its socket, or a program by its token. */
export type Actor = { kind: 'page'; ws: WebSocket } | { kind: 'program'; token: string };

type DriverRef = { kind: 'browser'; ws: WebSocket } | { kind: 'program'; token: string };

interface Session {
  shell: ShellProvider;
  orchestrator: CommandOrchestrator;
}

/** What a connection attempt waits for from a person. */
type Wait =
  | { kind: 'host-key'; host: string; fingerprint: string; known: string | null; trust: () => void }
  | { kind: 'secret'; what: 'password' | 'passphrase'; connection: string; give: (secret: string) => void };

interface Common {
  id: number;
  driver: DriverRef;
  /** The command list's name, once one is started. */
  list: string | null;
}

type Slot =
  | { kind: 'none' }
  | (Common & { kind: 'connecting'; cancel: AbortController; wait: Wait | null })
  | (Common & { kind: 'open'; session: Session });

export class Refused extends Error {}

const COLS = 80;
const ROWS = 24;
/** Messages kept, by count and by their size as JSON: the oldest go first. */
const MAX_ENTRIES = 20_000;
const MAX_KEPT_BYTES = 16 << 20;
/** Terminal output kept for a page that comes later: the oldest goes first. */
const MAX_SCREEN_BYTES = 1 << 20;

export class SessionHub {
  private slot: Slot = { kind: 'none' };
  /** Names this run of the server: session ids and message numbers start again with the next. */
  private readonly server = randomUUID();
  private lastId = 0;
  private seq = 0;
  private entries: Entry[] = [];
  /** The size of each kept message as JSON, in the order of `entries`. */
  private sizes: number[] = [];
  private keptBytes = 0;
  private screen: Buffer[] = [];
  private screenBytes = 0;
  private readonly watchers = new Set<WebSocket>();
  private readonly waiters = new Set<() => void>();
  /** The session that ended last, as it was when it ended. */
  private ended: { id: number; driver: Driver; token: string | null; list: string | null; reason: string; run: SessionState | null } | null = null;
  /** The actor whose request is being handled: refusals of it go to it alone. */
  private acting: { actor: Actor; refusals: string[] } | null = null;

  constructor(private readonly options: { promptTimeoutMs?: number; quietMs?: number } = {}) {}

  // --- Pages ---

  /** A text frame from a page's socket. Throws what it refuses. */
  fromPage(ws: WebSocket, msg: ClientMessage): void {
    const actor: Actor = { kind: 'page', ws };
    switch (msg.type) {
      case 'connect':
        // A person may always take the shell: a page replaces any session.
        this.replace(ws);
        void this.connect({ kind: 'browser', ws }, msg.connection, msg.secret, null);
        return;
      case 'watch':
        this.watch(ws);
        return;
      case 'disconnect':
        if (this.drives(actor)) {
          this.release('Disconnected by the client', false);
          send(ws, { type: 'disconnected', reason: 'Disconnected by the client' });
        } else {
          this.watchers.delete(ws);
        }
        return;
      case 'resize': {
        const s = this.slot;
        if (s.kind === 'open' && this.drives(actor)) s.session.shell.resize(msg.cols, msg.rows);
        return;
      }
      case 'start': {
        const s = this.slot;
        if (!this.drives(actor)) throw new Refused(this.notDriving(actor));
        if (s.kind !== 'open') throw new Refused(s.kind === 'none' ? 'Not connected' : 'Not connected yet');
        const list = getList(msg.listId);
        if (!list) throw new Refused('No such command list');
        // Named once the run has loaded it, even to fail on it. A start the
        // run refused at once (a run started or aborted before) names nothing.
        const fresh = s.session.orchestrator.snapshot().phase === 'ready';
        try {
          this.act(actor, () => s.session.orchestrator.start(list.content));
        } finally {
          if (fresh && s.session.orchestrator.snapshot().phase !== 'ready') s.list = list.name;
        }
        return;
      }
      default:
        this.answer(actor, msg);
    }
  }

  /** Keystrokes from a page: only the driver's reach the shell. */
  keysFromPage(ws: WebSocket, data: Buffer): void {
    const s = this.slot;
    if (s.kind === 'open' && this.drives({ kind: 'page', ws })) s.session.orchestrator.terminalInput(data);
  }

  /** A page's socket closed. */
  pageClosed(ws: WebSocket): void {
    this.watchers.delete(ws);
    // Nobody can confirm or abort any more; do not leave the shell running
    // with a command typed into it, nor a connection attempt pending.
    if (this.slot.kind !== 'none' && this.slot.driver.kind === 'browser' && this.slot.driver.ws === ws) {
      this.release('Client disconnected', false);
    }
  }

  // --- Programs ---

  /**
   * Opens a session that a program drives, and starts `listId` on it once it
   * is connected. Refused while any session is open: a program never takes
   * the shell from anyone. Returns the token that names its driver.
   */
  startForProgram(connection: number | 'local', listId: number): { token: string; session: number; server: string } {
    if (this.slot.kind !== 'none') {
      throw new Refused(`A session is open, driven by ${this.slot.driver.kind === 'browser' ? 'a page' : 'a program'}: it has to end first`);
    }
    const list = getList(listId);
    if (!list) throw new Refused('No such command list');
    const saved = connection === 'local' ? null : getConnection(connection);
    if (connection !== 'local' && !saved) throw new Refused('No such connection');
    // What can be refused before anything is opened is refused to the request:
    // the list's text, and the connection's prompt pattern.
    const commands = parseCommandList(list.content);
    const refusal = listRefusal(commands);
    if (refusal) throw new Refused(refusal);
    // Only a local shell is started with the hook that reports exit statuses.
    const required = commands.find((c) => c.type === 'directive' && c.content === 'require-exit-status');
    if (required && saved?.connectionType === 'ssh') {
      throw new Refused(`Line ${required.lineNumber}: this list requires exit statuses, and an SSH connection does not report them`);
    }
    try {
      new PromptDetector(saved?.promptPattern);
    } catch (err) {
      throw new Refused((err as Error).message);
    }
    const token = randomBytes(24).toString('hex');
    void this.connect({ kind: 'program', token }, connection, undefined, list);
    return { token, session: this.lastId, server: this.server };
  }

  /** An answer, an abort or the end, from the program `token` names. */
  fromProgram(token: string, msg: Extract<ClientMessage, { type: 'confirm' | 'confirm-with-password' | 'skip' | 'resolve' | 'abort' | 'disconnect' }>): void {
    const actor: Actor = { kind: 'program', token };
    if (!this.drives(actor)) throw new Refused(this.notDriving(actor));
    if (msg.type === 'disconnect') {
      this.release('Ended by the program that drove it', false);
      return;
    }
    this.answer(actor, msg);
  }

  status(token = ''): SessionStatus {
    const s = this.slot;
    if (s.kind === 'none') {
      const e = this.ended;
      return {
        server: this.server,
        seq: this.seq,
        yours: e?.token != null && token !== '' && sameToken(e.token, token),
        session: e && { id: e.id, driver: e.driver, list: e.list, phase: 'ended', waitingFor: null, run: e.run, pending: null, ended: e.reason },
      };
    }
    const w = s.kind === 'connecting' ? s.wait : null;
    return {
      server: this.server,
      seq: this.seq,
      yours: token !== '' && this.drivenBy(token),
      session: {
        id: s.id,
        driver: s.driver.kind,
        list: s.list,
        phase: s.kind,
        waitingFor: w && (w.kind === 'host-key' ? { kind: 'host-key', host: w.host, fingerprint: w.fingerprint } : { kind: 'secret', what: w.what }),
        run: s.kind === 'open' ? s.session.orchestrator.snapshot() : null,
        pending: s.kind === 'open' ? s.session.orchestrator.pendingDecision() : null,
        ended: null,
      },
    };
  }

  /**
   * The messages after `after`, waiting up to `waitMs` for one if there is
   * none yet. Messages older than those kept are gone: `from` says where
   * what is returned starts.
   */
  async messagesAfter(after: number, waitMs: number, signal?: AbortSignal): Promise<Messages> {
    if (this.seq <= after && waitMs > 0 && !signal?.aborted) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.waiters.delete(done);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, waitMs);
        this.waiters.add(done);
        signal?.addEventListener('abort', done, { once: true });
      });
    }
    const entries = this.entries.filter((e) => e.seq > after);
    return { server: this.server, seq: this.seq, from: this.entries[0]?.seq ?? this.seq + 1, entries };
  }

  /** Ends the session there is and the waits on messages: the server stops. */
  close(): void {
    this.release('The server stopped', true);
    for (const wake of [...this.waiters]) wake();
  }

  /** Whether `token` names the driver of the session. */
  drivenBy(token: string): boolean {
    return this.drives({ kind: 'program', token });
  }

  // --- Answers ---

  /** A decision, a password or an abort, from whoever may give it. */
  private answer(actor: Actor, msg: ClientMessage): void {
    const s = this.slot;
    if (msg.type === 'trust-host-key' || msg.type === 'give-secret' || msg.type === 'decline') {
      const w = s.kind === 'connecting' ? s.wait : null;
      if (!w || !this.isPerson(actor)) throw new Refused('No such question is awaiting your answer');
      if (msg.type === 'decline') {
        const asked = w.kind === 'host-key' ? w.fingerprint : null;
        if (asked !== msg.fingerprint) throw new Refused('No such question is awaiting your answer');
        this.release(w.kind === 'host-key' ? 'Connection cancelled: the host key was not trusted' : 'Connection cancelled: the secret was not given', true);
      } else if (msg.type === 'trust-host-key') {
        if (w.kind !== 'host-key' || w.fingerprint !== msg.fingerprint) throw new Refused('No such host key is awaiting a decision');
        if (s.kind === 'connecting') s.wait = null;
        this.deliver({ type: 'question-answered' });
        w.trust();
      } else {
        if (w.kind !== 'secret') throw new Refused('No secret is awaited');
        if (s.kind === 'connecting') s.wait = null;
        this.deliver({ type: 'question-answered' });
        w.give(msg.secret);
      }
      return;
    }
    if (msg.type === 'abort') {
      if (!this.drives(actor) && !this.watches(actor)) throw new Refused(this.notDriving(actor));
      if (s.kind === 'connecting') {
        this.release('Connection cancelled', true);
      } else if (s.kind === 'open') {
        this.act(actor, () => s.session.orchestrator.abort());
      }
      return;
    }
    if (s.kind !== 'open') throw new Refused(s.kind === 'none' ? 'Not connected' : 'Not connected yet');
    const { orchestrator } = s.session;
    const password = (step: StepId) => {
      const pending = orchestrator.pendingDecision();
      return pending?.type === 'prompt-password' && pending.step === step;
    };
    switch (msg.type) {
      case 'confirm-with-password':
        if (!this.isPerson(actor)) throw new Refused(this.notPerson(actor));
        this.act(actor, () => orchestrator.confirmPassword(msg.step, msg.password));
        return;
      case 'skip':
        if (password(msg.step) ? !this.isPerson(actor) : !this.drives(actor)) {
          throw new Refused(password(msg.step) ? this.notPerson(actor) : this.notDriving(actor));
        }
        this.act(actor, () => orchestrator.skip(msg.step));
        return;
      case 'confirm':
        if (!this.drives(actor)) throw new Refused(this.notDriving(actor));
        this.act(actor, () => orchestrator.confirm(msg.step));
        return;
      case 'resolve':
        if (!this.drives(actor)) throw new Refused(this.notDriving(actor));
        this.act(actor, () => orchestrator.resolve(msg.step, msg.result));
        return;
      default:
        throw new Refused(`Unexpected message: ${msg.type}`);
    }
  }

  /**
   * Runs `operation` for `actor`. What the run refuses while doing it is the
   * actor's: it is thrown to the actor, and neither shown to others nor kept.
   */
  private act(actor: Actor, operation: () => void): void {
    const acting = { actor, refusals: [] as string[] };
    this.acting = acting;
    try {
      operation();
    } finally {
      this.acting = null;
    }
    if (acting.refusals.length > 0) throw new Refused(acting.refusals.join('; '));
  }

  private drives(actor: Actor): boolean {
    const s = this.slot;
    if (s.kind === 'none') return false;
    if (actor.kind === 'page') return s.driver.kind === 'browser' && s.driver.ws === actor.ws;
    return s.driver.kind === 'program' && sameToken(s.driver.token, actor.token);
  }

  private watches(actor: Actor): boolean {
    return actor.kind === 'page' && this.watchers.has(actor.ws);
  }

  /** Whether `actor` is the person who answers what rests on a secret. */
  private isPerson(actor: Actor): boolean {
    const s = this.slot;
    if (s.kind === 'none') return false;
    return s.driver.kind === 'browser' ? this.drives(actor) : this.watches(actor);
  }

  private notDriving(actor: Actor): string {
    const s = this.slot;
    if (s.kind === 'none') return 'Not connected';
    if (actor.kind === 'program') return 'This session is not the one this program drives';
    return s.driver.kind === 'program' ? 'A program drives this session: a page that watches it may only abort it, or give a secret' : 'Session is owned by another client';
  }

  private notPerson(actor: Actor): string {
    return actor.kind === 'program'
      ? 'A password is a person\'s to give: it is answered on a page that watches this session'
      : 'The page that drives this session answers its passwords';
  }

  // --- Watching ---

  private watch(ws: WebSocket): void {
    const s = this.slot;
    if (s.kind === 'none') throw new Refused('No session to watch');
    if (this.drives({ kind: 'page', ws })) throw new Refused('This page drives the session');
    this.watchers.add(ws);
    send(ws, { type: 'watching', session: s.id, driver: s.driver.kind, list: s.list ?? '', connected: s.kind === 'open' });
    // What happened so far, as the driver was shown it: the log, the run's
    // state, the terminal, then what the session waits for now.
    for (const e of this.entries) {
      if (e.session === s.id && (e.message.type === 'log' || e.message.type === 'session-complete')) send(ws, e.message);
    }
    if (s.kind === 'open' && s.list !== null) send(ws, { type: 'state-update', state: s.session.orchestrator.snapshot() });
    if (ws.readyState === WebSocket.OPEN) {
      for (const chunk of this.screen) ws.send(chunk, { binary: true });
    }
    if (s.kind === 'open') {
      const pending = s.session.orchestrator.pendingDecision();
      if (pending) send(ws, pending);
    } else if (s.wait) {
      send(ws, waitMessage(s.wait));
    }
  }

  // --- Delivery ---

  /**
   * Hands `msg` of the current session to whoever reads it: the driver's
   * page, the pages that watch, and the kept messages. A refusal of an
   * actor's request goes to that actor alone.
   */
  private deliver(msg: ServerMessage): void {
    const s = this.slot;
    if (msg.type === 'error' && this.acting) {
      this.acting.refusals.push(msg.message);
      return;
    }
    if (s.kind !== 'none' && s.driver.kind === 'browser') send(s.driver.ws, msg);
    for (const ws of this.watchers) send(ws, msg);
    if (s.kind !== 'none') this.keep(s.id, msg);
  }

  private deliverOutput(data: Buffer): void {
    const s = this.slot;
    if (s.kind !== 'none' && s.driver.kind === 'browser' && s.driver.ws.readyState === WebSocket.OPEN) {
      s.driver.ws.send(data, { binary: true });
    }
    for (const ws of this.watchers) {
      if (ws.readyState === WebSocket.OPEN) ws.send(data, { binary: true });
    }
    this.screen.push(data);
    this.screenBytes += data.length;
    while (this.screenBytes > MAX_SCREEN_BYTES && this.screen.length > 1) {
      this.screenBytes -= this.screen.shift()!.length;
    }
  }

  private keep(session: number, message: ServerMessage): void {
    const bytes = Buffer.byteLength(JSON.stringify(message));
    this.entries.push({ seq: ++this.seq, session, message });
    this.sizes.push(bytes);
    this.keptBytes += bytes;
    while (this.entries.length > 1 && (this.entries.length > MAX_ENTRIES || this.keptBytes > MAX_KEPT_BYTES)) {
      this.entries.shift();
      this.keptBytes -= this.sizes.shift()!;
    }
    for (const wake of [...this.waiters]) wake();
  }

  // --- Sessions ---

  /** A page asks for the shell: whatever session there is ends. */
  private replace(ws: WebSocket): void {
    if (this.slot.kind === 'none') return;
    console.log('[session] Replacing the current session');
    const own = this.slot.driver.kind === 'browser' && this.slot.driver.ws === ws;
    this.release('Replaced by a new connection', !own);
  }

  /**
   * Empties the slot, cancelling an attempt or closing a session. Whoever
   * reads the session is told why; the driver's page only if `tellDriver`
   * (a page that asked knows). The pages that watched stop watching.
   */
  private release(reason: string, tellDriver: boolean): void {
    const current = this.slot;
    if (current.kind === 'none') return;
    this.slot = { kind: 'none' };
    // A run that never started is no run: the session ended with none.
    const started = current.kind === 'open' && current.session.orchestrator.snapshot().phase !== 'ready';
    if (current.kind === 'connecting') {
      current.cancel.abort();
    } else {
      current.session.orchestrator.dispose();
      current.session.shell.disconnect();
    }
    // Taken once disposed: a run the session's end cut short reads as aborted.
    const run = current.kind === 'open' && started ? current.session.orchestrator.snapshot() : null;
    const msg: ServerMessage = { type: 'disconnected', reason };
    if (tellDriver && current.driver.kind === 'browser') send(current.driver.ws, msg);
    for (const ws of this.watchers) send(ws, msg);
    this.watchers.clear();
    this.keep(current.id, msg);
    this.ended = { id: current.id, driver: current.driver.kind, token: current.driver.kind === 'program' ? current.driver.token : null, list: current.list, reason, run };
  }

  private async connect(driver: DriverRef, connection: number | 'local', secret: string | undefined, list: { name: string; content: string } | null): Promise<void> {
    const cancel = new AbortController();
    const id = ++this.lastId;
    const attempt: Extract<Slot, { kind: 'connecting' }> = { kind: 'connecting', id, driver, list: null, cancel, wait: null };
    this.slot = attempt;
    this.screen = [];
    this.screenBytes = 0;
    this.ended = null;

    let session: Session | null = null;
    /** Whether this attempt, or the session it became, is still current. */
    const current = () => this.slot === attempt || (this.slot.kind === 'open' && this.slot.session === session);
    const deliver = (msg: ServerMessage) => {
      if (current()) this.deliver(msg);
    };
    /** Asks a person, and waits for the answer or the end of the attempt. */
    const ask = (wait: Wait) => {
      attempt.wait = wait;
      deliver(waitMessage(wait));
    };

    const logger = new Logger((entry) => deliver({ type: 'log', entry }));
    let detector: PromptDetector | null = null;
    let shell: ShellProvider | null = null;
    /** Set once a shell that reports exit statuses has started. */
    let exitStatus: ExitStatusReader | null = null;
    /** Why the attempt was refused, when the reason is ours and not the SSH library's. */
    let refused: string | null = null;

    try {
      const saved = connection === 'local' ? null : getConnection(connection);
      if (connection !== 'local' && !saved) throw new Error('No such connection');
      // Validates the prompt pattern before anything is opened.
      detector = new PromptDetector(saved?.promptPattern, this.options.quietMs);
      const prompt = detector;
      // The one reader of the shell's output: chunks are cut anywhere, and
      // only a reader that keeps what a chunk left unfinished reads them right.
      const output = new TerminalStream();

      const onData = (data: Buffer) => {
        if (!current()) return;
        // Terminal data goes out from the first byte: the browser's
        // terminal exists before it asks to connect.
        this.deliverOutput(data);
        let shown = '';
        for (const piece of output.push(data)) {
          if (piece.kind === 'osc') exitStatus?.push(piece.payload);
          else shown += piece.text;
        }
        const logged = forLog(shown);
        if (logged.trim()) logger.log('output', logged);
        prompt.output(shown, output.unfinished);
      };
      const onClose = (reason: string) => {
        console.log(`[shell] Connection closed: ${reason}`);
        if (this.slot.kind !== 'open' || this.slot.session !== session) return;
        logger.log('warn', reason);
        this.release(reason, true);
      };
      const onError = (err: Error) => {
        console.error('[shell] Error:', err);
        deliver({ type: 'error', message: err.message });
      };

      if (!saved || saved.connectionType === 'local') {
        const local = new LocalShell(onData, onClose, onError);
        shell = local;
        local.start(saved?.shellPath, saved?.workingDir, COLS, ROWS);
        // Assigned before any output arrives: node-pty delivers it on a later turn.
        const nonce = local.exitStatusNonce;
        if (nonce) exitStatus = new ExitStatusReader(nonce);
      } else {
        const ssh = new SSHManager(onData, onClose, onError);
        shell = ssh;
        const address = `${saved.host}:${saved.port}`;
        const needs = driver.kind === 'program' ? secretNeeded(saved) : null;
        const given = needs
          ? await new Promise<string>((resolve, reject) => {
              ask({ kind: 'secret', what: needs, connection: `${saved.username}@${address}`, give: resolve });
              cancel.signal.addEventListener('abort', () => reject(new Error('Connection cancelled')), { once: true });
            })
          : secret;
        const known = saved.hostKey ?? null;
        const verifyHostKey = (fingerprint: string): Promise<boolean> => {
          if (fingerprint === known) return Promise.resolve(true);
          return new Promise((resolve) => {
            cancel.signal.addEventListener('abort', () => resolve(false), { once: true });
            logger.log('warn', known ? `Host key changed: was ${known}, now ${fingerprint}` : `Unknown host key ${fingerprint}`);
            ask({
              kind: 'host-key',
              host: address,
              fingerprint,
              known,
              trust: () => {
                if (!setHostKey(saved, fingerprint)) {
                  refused = `${address} is no longer this connection's address (edited or deleted while the host key awaited a decision); connect again`;
                  resolve(false);
                  return;
                }
                logger.log('info', `Trusted host key ${fingerprint} for ${address}`);
                resolve(true);
              },
            });
          });
        };
        const password = saved.authMethod === 'password' ? given : undefined;
        const passphrase = saved.authMethod === 'privateKey' ? given : undefined;
        await ssh.connect({ ...saved, password, passphrase }, verifyHostKey, COLS, ROWS, cancel.signal);
      }
      if (this.slot !== attempt) throw new Error('Connection cancelled');

      const orchestrator = new CommandOrchestrator(shell, detector, deliver, logger, {
        promptTimeoutMs: this.options.promptTimeoutMs,
        exitStatus,
      });
      session = { shell, orchestrator };
      this.slot = { kind: 'open', id, driver, list: attempt.list, session };
      logger.log('info', !saved || saved.connectionType === 'local'
        ? 'Local shell started'
        : `Connected to ${saved.host}:${saved.port} as ${saved.username}`);
      deliver({ type: 'connected' });
      if (list && driver.kind === 'program') {
        // The POST was answered before the shell was there. What only the
        // shell decides (a list that requires exit statuses it does not
        // report) fails the run: the run logs why, and no refusal goes out.
        try {
          this.act({ kind: 'program', token: driver.token }, () => orchestrator.start(list.content));
        } catch (err) {
          if (!(err instanceof Refused)) throw err;
        }
        // Named, as a page's run is, once the run has loaded it.
        if (this.slot.kind === 'open' && this.slot.session === session && orchestrator.snapshot().phase !== 'ready') {
          this.slot.list = list.name;
        }
      }
    } catch (err) {
      shell?.disconnect();
      detector?.dispose();
      const message = refused ?? ((err as Error).message || String(err));
      if (this.slot === attempt) {
        console.error('[session] Connection failed:', message);
        // The attempt is over: the driver's session ends here, as it would
        // after a disconnect.
        this.release(`Connection failed: ${message}`, true);
      } else {
        // Cancelled or superseded: whoever did that has already been told.
        console.log(`[session] Connection attempt discarded: ${message}`);
      }
    }
  }
}

/** The question a connection attempt puts to a person. */
function waitMessage(wait: Wait): ServerMessage {
  return wait.kind === 'host-key'
    ? { type: 'prompt-host-key', host: wait.host, fingerprint: wait.fingerprint, known: wait.known }
    : { type: 'prompt-secret', what: wait.what, connection: wait.connection };
}

/**
 * The secret a saved SSH connection needs a person to give: its password, or
 * the passphrase of a key that cannot be read without one.
 */
function secretNeeded(saved: StoredConnection): 'password' | 'passphrase' | null {
  if (saved.authMethod === 'password') return 'password';
  if (!saved.privateKey) return null;
  // ssh2 names the passphrase when that is what it lacks; a key it cannot
  // read at all fails the connection, and no passphrase would help.
  const parsed = ssh2.utils.parseKey(saved.privateKey);
  return parsed instanceof Error && /passphrase/i.test(parsed.message) ? 'passphrase' : null;
}

function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function send(ws: WebSocket, msg: ServerMessage): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

/** Text the terminal showed (see TerminalStream), with line endings as the log keeps them. */
function forLog(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '');
}
