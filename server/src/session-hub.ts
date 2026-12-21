import { randomUUID, timingSafeEqual } from 'crypto';
import { WebSocket } from 'ws';
// ssh2 is CommonJS, and Node finds no named export `utils` in it.
import ssh2 from 'ssh2';
import type { ClientMessage, ConnectionQuestion, CurrentSession, ProgramSession, Question, ServerMessage, SessionEvent, SessionEvents, SessionId, SessionList, SessionView, StepId } from '../../shared/protocol.js';
import type { SessionState } from '../../shared/types.js';
import type { ShellProvider } from './shell-provider.js';
import { SSHManager } from './ssh-manager.js';
import { LocalShell } from './local-shell.js';
import { CommandOrchestrator, listRefusal, type Refusal } from './command-orchestrator.js';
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
// that opened it through the HTTP API, known by the identity it sends. A
// program names the session it acts on, and is refused unless it opened it.
// Every question asked, in any session, gets the next number of one
// sequence (nextStep), and is answered by that number.
// A page's session ends when its socket closes, since nobody could confirm or
// abort any more. A program's does not end with any connection: the program
// ends it, a page replaces it or ends it, the shell exits, or the attempt to
// connect ends (it fails, a page that watches aborts it, or a person declines
// what it asks). Nothing runs while nobody answers: every command waits for
// its approval.
//
// Any page may watch the session. It is shown what the driver is shown. Like
// the driver, it may abort the run (Abort Run), send Ctrl-C to the command
// that runs (Stop Command) and close the shell (End Session). What rests on a
// secret is a person's to answer: a password the run asks for, the secret a
// connection needs, and the trust of a host key. While a page drives, that
// page answers them; while a program drives, a page that watches does, and
// the HTTP API refuses them.
//
// Each session keeps what happened in it (a Journal), and outlives the slot:
// a program reads why its session ended after another began. A reader gets
// the events after the last it read together with the session's state as of
// the last of them, in one answer. The state itself (`state-update`) is never
// kept: it is there to be read whole.

/**
 * Who asks: a page by its socket, or a program by its identity, a secret it
 * keeps and sends with every request (X-Semi-Automatty-Driver).
 */
export type Actor = { kind: 'page'; ws: WebSocket } | { kind: 'program'; identity: string };

type DriverRef = { kind: 'browser'; ws: WebSocket } | { kind: 'program'; identity: string };

interface Shell {
  shell: ShellProvider;
  orchestrator: CommandOrchestrator;
}

/** What a connection attempt waits for from a person: a question numbered as the session numbers decisions. */
type Wait = { step: StepId } & (
  | { kind: 'host-key'; host: string; fingerprint: string; known: string | null; trust: () => void }
  | { kind: 'secret'; what: 'password' | 'passphrase'; connection: string; give: (secret: string) => void }
);

type Slot =
  | { kind: 'none' }
  | { kind: 'connecting'; session: Session; cancel: AbortController; wait: Wait | null }
  | { kind: 'open'; session: Session; shell: Shell };

export class Refused extends Error {}
/** The session asked for is not kept: never opened here, evicted, or opened before the server restarted. */
export class NoSuchSession extends Error {}

const COLS = 80;
const ROWS = 24;
/** Events a session keeps, by count and by their size as JSON: the oldest go first. */
const MAX_EVENTS = 20_000;
const MAX_EVENT_BYTES = 16 << 20;
/** Sessions kept, the current one among them: the oldest go first. */
const MAX_SESSIONS = 8;
/** Terminal output kept for a page that comes later: the oldest goes first. */
const MAX_SCREEN_BYTES = 1 << 20;

/** One session, from the request that opened it until it is no longer kept. */
class Session {
  readonly id: SessionId = randomUUID();
  /** Why it ended and how its run was then, once it has. */
  end: { reason: string; run: SessionState | null } | null = null;
  private readonly events: SessionEvent[] = [];
  private readonly sizes: number[] = [];
  private bytes = 0;
  private last = 0;

  constructor(readonly driver: DriverRef, private readonly maxEvents: number) {}

  keep(message: ServerMessage): void {
    const size = Buffer.byteLength(JSON.stringify(message));
    this.events.push({ seq: ++this.last, message });
    this.sizes.push(size);
    this.bytes += size;
    while (this.events.length > 1 && (this.events.length > this.maxEvents || this.bytes > MAX_EVENT_BYTES)) {
      this.events.shift();
      this.bytes -= this.sizes.shift()!;
    }
  }

  /** The number of the last event. */
  get seq(): number {
    return this.last;
  }

  /** The number of the oldest event kept. */
  get from(): number {
    return this.events[0]?.seq ?? this.last + 1;
  }

  after(seq: number): SessionEvent[] {
    return this.events.filter((e) => e.seq > seq);
  }

  drivenBy(identity: string): boolean {
    return this.driver.kind === 'program' && identity !== '' && sameSecret(this.driver.identity, identity);
  }
}

export class SessionHub {
  private slot: Slot = { kind: 'none' };
  /** The sessions kept, oldest first; the current one is the last. */
  private sessions: Session[] = [];
  private screen: Buffer[] = [];
  private screenBytes = 0;
  private readonly watchers = new Set<WebSocket>();
  private readonly waiters = new Set<() => void>();
  private closed = false;
  private lastStep: StepId = 0;
  /**
   * Numbers the next question asked in any session, its connection's and
   * its run's alike: a step names one question, and answers nothing in
   * another session.
   */
  private readonly nextStep = (): StepId => ++this.lastStep;

  constructor(private readonly options: { promptTimeoutMs?: number; quietMs?: number; maxEvents?: number; maxSessions?: number } = {}) {}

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
        if (s.kind === 'open' && this.drives(actor)) s.shell.shell.resize(msg.cols, msg.rows);
        return;
      }
      case 'start': {
        const s = this.slot;
        if (!this.drives(actor)) throw new Refused(this.notDriving(actor));
        if (s.kind !== 'open') throw new Refused(s.kind === 'none' ? 'Not connected' : 'Not connected yet');
        const list = getList(msg.listId);
        if (!list) throw new Refused('No such command list');
        refuse(s.shell.orchestrator.start(list.content, list.name));
        return;
      }
      default:
        this.answer(actor, msg);
    }
  }

  /** Keystrokes from a page: only the driver's reach the shell. */
  keysFromPage(ws: WebSocket, data: Buffer): void {
    const s = this.slot;
    if (s.kind === 'open' && this.drives({ kind: 'page', ws })) s.shell.orchestrator.terminalInput(data);
  }

  /** A page's socket closed. */
  pageClosed(ws: WebSocket): void {
    this.watchers.delete(ws);
    // Nobody can confirm or abort any more; do not leave the shell running
    // with a command typed into it, nor a connection attempt pending.
    if (this.slot.kind !== 'none' && this.slot.session.driver.kind === 'browser' && this.slot.session.driver.ws === ws) {
      this.release('Client disconnected', false);
    }
  }

  // --- Programs ---

  /**
   * Opens a session that a program drives, and starts `listId` on it once it
   * is connected. Refused while any session is open: a program never takes
   * the shell from anyone. Refused too for what is wrong whatever the shell:
   * the list's text, the connection's prompt pattern, a list that requires
   * exit statuses on a connection that cannot report them.
   */
  startForProgram(identity: string, connection: number | 'local', listId: number): ProgramSession {
    if (this.slot.kind !== 'none') {
      throw new Refused(`A session is open, driven by ${this.slot.session.driver.kind === 'browser' ? 'a page' : 'a program'}: it has to end first`);
    }
    const list = getList(listId);
    if (!list) throw new Refused('No such command list');
    const saved = connection === 'local' ? null : getConnection(connection);
    if (connection !== 'local' && !saved) throw new Refused('No such connection');
    const commands = parseCommandList(list.content);
    refuse(listRefusal(commands));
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
    const session = this.connect({ kind: 'program', identity }, connection, undefined, list);
    return { session: session.id };
  }

  /**
   * An answer, a stop or the end, from the program `identity` names, for
   * session `id`: refused unless that program drives that session and it is
   * still open. What it answers is named by step within that session, so an
   * answer meant for one session never acts on another. Returns the session
   * as it is then.
   */
  fromProgram(identity: string, id: SessionId, msg: Extract<ClientMessage, { type: 'confirm' | 'confirm-with-password' | 'skip' | 'resolve' | 'abort' | 'interrupt' | 'disconnect' }>): SessionView {
    const session = this.kept(id);
    if (!session.drivenBy(identity)) throw new Refused(`This program does not drive session ${id}`);
    if (session.end) throw new Refused(`Session ${id} has ended: ${session.end.reason}`);
    // Not ended: it is the one in the slot.
    if (msg.type === 'disconnect') {
      this.release('Ended by the program that drove it', false);
    } else {
      this.answer({ kind: 'program', identity }, msg);
    }
    return this.view(session, identity);
  }

  /** The session in the slot, as it is now. */
  current(identity = ''): CurrentSession {
    return { session: this.slot.kind === 'none' ? null : this.view(this.slot.session, identity) };
  }

  /** Every session kept, in the order they were opened, as each is now. */
  list(identity = ''): SessionList {
    return { sessions: this.sessions.map((s) => this.view(s, identity)) };
  }

  private kept(id: SessionId): Session {
    const session = this.sessions.find((s) => s.id === id);
    if (!session) throw new NoSuchSession(`No session ${id} is kept: it ended long ago, or before the server restarted`);
    return session;
  }

  /**
   * The events of session `id` after `after`, waiting up to `waitMs` for one
   * if there is none yet and the session has not ended, with the session as
   * of the last of them: both are read at one moment.
   */
  async events(id: SessionId, after: number, waitMs: number, identity = '', signal?: AbortSignal): Promise<SessionEvents> {
    const session = this.kept(id);
    const deadline = Date.now() + waitMs;
    // Woken by any session's event or end: waits on until this one has one.
    while (session.seq <= after && !session.end && Date.now() < deadline && !signal?.aborted && !this.closed) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.waiters.delete(done);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, deadline - Date.now());
        this.waiters.add(done);
        signal?.addEventListener('abort', done, { once: true });
      });
    }
    return { session: this.view(session, identity), seq: session.seq, from: session.from, events: session.after(after) };
  }

  /** Ends the session there is and the waits on events: the server stops. */
  close(): void {
    this.closed = true;
    this.release('The server stopped', true);
    this.wake();
  }

  // --- Answers ---

  /** A decision, a password, a stop or the end, from whoever may give it. */
  private answer(actor: Actor, msg: ClientMessage): void {
    const s = this.slot;
    if (msg.type === 'trust-host-key' || msg.type === 'give-secret' || msg.type === 'decline') {
      const w = s.kind === 'connecting' ? s.wait : null;
      if (!w || w.step !== msg.step || !this.isPerson(actor)) throw new Refused(`Question ${msg.step} is not awaiting your answer`);
      if (msg.type === 'decline') {
        this.release(w.kind === 'host-key' ? 'Connection cancelled: the host key was not trusted' : 'Connection cancelled: the secret was not given', true);
        return;
      }
      if (msg.type === 'trust-host-key' ? w.kind !== 'host-key' : w.kind !== 'secret') {
        throw new Refused(`Question ${msg.step} asks for ${w.kind === 'host-key' ? 'trust in a host key' : 'a secret'}`);
      }
      if (s.kind === 'connecting') s.wait = null;
      this.deliver({ type: 'question-answered', step: w.step });
      if (w.kind === 'host-key') w.trust();
      else if (msg.type === 'give-secret') w.give(msg.secret);
      return;
    }
    if (msg.type === 'abort' || msg.type === 'interrupt' || msg.type === 'end-session') {
      // A person who watches may stop what a driver does, as the driver may.
      if (!this.drives(actor) && !this.watches(actor)) throw new Refused(this.notDriving(actor));
      if (msg.type === 'end-session') {
        if (s.kind === 'none') throw new Refused('Not connected');
        this.release(this.drives(actor) ? 'Ended by the page that drove it' : 'Ended by a person who watched it', true);
      } else if (s.kind === 'connecting') {
        if (msg.type === 'interrupt') throw new Refused('Not connected yet: no command runs');
        this.release('Connection cancelled', true);
      } else if (s.kind === 'open') {
        if (msg.type === 'abort') s.shell.orchestrator.abort();
        else refuse(s.shell.orchestrator.interrupt());
      }
      return;
    }
    if (s.kind !== 'open') throw new Refused(s.kind === 'none' ? 'Not connected' : 'Not connected yet');
    const { orchestrator } = s.shell;
    const password = (step: StepId) => {
      const pending = orchestrator.pendingDecision();
      return pending?.type === 'prompt-password' && pending.step === step;
    };
    switch (msg.type) {
      case 'confirm-with-password':
        if (!this.isPerson(actor)) throw new Refused(this.notPerson(actor));
        refuse(orchestrator.confirmPassword(msg.step, msg.password));
        return;
      case 'skip':
        if (password(msg.step) ? !this.isPerson(actor) : !this.drives(actor)) {
          throw new Refused(password(msg.step) ? this.notPerson(actor) : this.notDriving(actor));
        }
        refuse(orchestrator.skip(msg.step));
        return;
      case 'confirm':
        if (!this.drives(actor)) throw new Refused(this.notDriving(actor));
        refuse(orchestrator.confirm(msg.step));
        return;
      case 'resolve':
        if (!this.drives(actor)) throw new Refused(this.notDriving(actor));
        refuse(orchestrator.resolve(msg.step, msg.result));
        return;
      default:
        throw new Refused(`Unexpected message: ${msg.type}`);
    }
  }

  private drives(actor: Actor): boolean {
    const s = this.slot;
    if (s.kind === 'none') return false;
    const driver = s.session.driver;
    if (actor.kind === 'page') return driver.kind === 'browser' && driver.ws === actor.ws;
    return s.session.drivenBy(actor.identity);
  }

  private watches(actor: Actor): boolean {
    return actor.kind === 'page' && this.watchers.has(actor.ws);
  }

  /** Whether `actor` is the person who answers what rests on a secret. */
  private isPerson(actor: Actor): boolean {
    const s = this.slot;
    if (s.kind === 'none') return false;
    return s.session.driver.kind === 'browser' ? this.drives(actor) : this.watches(actor);
  }

  private notDriving(actor: Actor): string {
    const s = this.slot;
    if (s.kind === 'none') return 'Not connected';
    return s.session.driver.kind === 'program'
      ? 'A program drives this session: a page that watches it may stop it or end it, or give a secret'
      : 'Session is owned by another client';
  }

  private notPerson(actor: Actor): string {
    return actor.kind === 'program'
      ? 'A password is a person\'s to give: it is answered on a page that watches this session'
      : 'The page that drives this session answers its passwords';
  }

  // --- Reading ---

  /** `session` as it is now, for the program `identity` names. */
  private view(session: Session, identity: string): SessionView {
    const s = this.slot;
    const live = s.kind !== 'none' && s.session === session ? s : null;
    const snapshot = live?.kind === 'open' ? live.shell.orchestrator.snapshot() : session.end?.run ?? null;
    return {
      id: session.id,
      driver: session.driver.kind,
      phase: live ? live.kind : 'ended',
      // A run that loaded no list is none.
      run: snapshot && snapshot.phase !== 'ready' ? snapshot : null,
      pending: live ? this.pending(live) : null,
      ended: session.end?.reason ?? null,
      yours: session.drivenBy(identity),
    };
  }

  /** The question the session in the slot waits on, as it was asked. */
  private pending(s: Exclude<Slot, { kind: 'none' }>): Question | null {
    if (s.kind === 'open') return s.shell.orchestrator.pendingDecision();
    return s.wait && question(s.wait);
  }

  private watch(ws: WebSocket): void {
    const s = this.slot;
    if (s.kind === 'none') throw new Refused('No session to watch');
    if (this.drives({ kind: 'page', ws })) throw new Refused('This page drives the session');
    this.watchers.add(ws);
    send(ws, { type: 'watching', session: s.session.id, driver: s.session.driver.kind, connected: s.kind === 'open' });
    // What happened so far, as the driver was shown it: the log, the run's
    // state, the terminal, then what the session waits for now.
    for (const e of s.session.after(0)) {
      if (e.message.type === 'log' || e.message.type === 'session-complete') send(ws, e.message);
    }
    if (s.kind === 'open') send(ws, { type: 'state-update', state: s.shell.orchestrator.snapshot() });
    if (ws.readyState === WebSocket.OPEN) {
      for (const chunk of this.screen) ws.send(chunk, { binary: true });
    }
    const pending = this.pending(s);
    if (pending) send(ws, pending);
  }

  // --- Delivery ---

  /**
   * Hands `msg` of the current session to the driver's page and the pages
   * that watch, and keeps it as an event, unless it is the state itself.
   */
  private deliver(msg: ServerMessage): void {
    const s = this.slot;
    if (s.kind === 'none') return;
    if (s.session.driver.kind === 'browser') send(s.session.driver.ws, msg);
    for (const ws of this.watchers) send(ws, msg);
    if (msg.type !== 'state-update') {
      s.session.keep(msg);
      this.wake();
    }
  }

  private deliverOutput(data: Buffer): void {
    const s = this.slot;
    if (s.kind !== 'none' && s.session.driver.kind === 'browser' && s.session.driver.ws.readyState === WebSocket.OPEN) {
      s.session.driver.ws.send(data, { binary: true });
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

  private wake(): void {
    for (const wake of [...this.waiters]) wake();
  }

  // --- Sessions ---

  /** A page asks for the shell: whatever session there is ends. */
  private replace(ws: WebSocket): void {
    if (this.slot.kind === 'none') return;
    console.log('[session] Replacing the current session');
    const driver = this.slot.session.driver;
    this.release('Replaced by a new connection', !(driver.kind === 'browser' && driver.ws === ws));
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
    if (current.kind === 'connecting') {
      current.cancel.abort();
    } else {
      current.shell.orchestrator.dispose();
      current.shell.shell.disconnect();
    }
    const { session } = current;
    // Taken once disposed: a run the session's end cut short reads as aborted.
    const run = current.kind === 'open' ? current.shell.orchestrator.snapshot() : null;
    session.end = { reason, run: run && run.phase !== 'ready' ? run : null };
    const msg: ServerMessage = { type: 'disconnected', reason };
    if (tellDriver && session.driver.kind === 'browser') send(session.driver.ws, msg);
    for (const ws of this.watchers) send(ws, msg);
    this.watchers.clear();
    session.keep(msg);
    this.wake();
  }

  /** Opens a session for `driver`; it occupies the slot at once and is returned. */
  private connect(driver: DriverRef, connection: number | 'local', secret: string | undefined, list: { name: string; content: string } | null): Session {
    const session = new Session(driver, this.options.maxEvents ?? MAX_EVENTS);
    this.sessions.push(session);
    const kept = this.options.maxSessions ?? MAX_SESSIONS;
    if (this.sessions.length > kept) this.sessions.splice(0, this.sessions.length - kept);
    const attempt: Extract<Slot, { kind: 'connecting' }> = { kind: 'connecting', session, cancel: new AbortController(), wait: null };
    this.slot = attempt;
    this.screen = [];
    this.screenBytes = 0;
    void this.open(attempt, connection, secret, list);
    return session;
  }

  private async open(attempt: Extract<Slot, { kind: 'connecting' }>, connection: number | 'local', secret: string | undefined, list: { name: string; content: string } | null): Promise<void> {
    const { session, cancel } = attempt;
    const driver = session.driver;
    let opened: Shell | null = null;
    /** Whether this attempt, or the session it became, is still current. */
    const current = () => this.slot === attempt || (this.slot.kind === 'open' && this.slot.shell === opened);
    const deliver = (msg: ServerMessage) => {
      if (current()) this.deliver(msg);
    };
    /** Asks a person, and waits for the answer or the end of the attempt. */
    const ask = (wait: DistributiveOmit<Wait, 'step'>) => {
      const numbered = { ...wait, step: this.nextStep() } as Wait;
      attempt.wait = numbered;
      deliver(question(numbered));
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
        // Kept as it came, whitespace too: readers join chunks into lines
        // (shared/transcript.ts), and a chunk of only "\n" ends one.
        const logged = forLog(shown);
        if (logged !== '') logger.log('output', logged);
        prompt.output(shown, output.unfinished);
      };
      const onClose = (reason: string) => {
        console.log(`[shell] Connection closed: ${reason}`);
        if (this.slot.kind !== 'open' || this.slot.shell !== opened) return;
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
        nextStep: this.nextStep,
      });
      opened = { shell, orchestrator };
      this.slot = { kind: 'open', session, shell: opened };
      logger.log('info', !saved || saved.connectionType === 'local'
        ? 'Local shell started'
        : `Connected to ${saved.host}:${saved.port} as ${saved.username}`);
      deliver({ type: 'connected' });
      // A program's list: a run just opened takes it (what only the shell
      // decides fails the run, and the log says why).
      if (list) orchestrator.start(list.content, list.name);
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

/** Throws `refusal` to whoever asked, if there is one. */
function refuse(refusal: Refusal): void {
  if (refusal !== null) throw new Refused(refusal);
}

/** The question a connection attempt puts to a person. */
function question(wait: Wait): ConnectionQuestion {
  return wait.kind === 'host-key'
    ? { type: 'prompt-host-key', step: wait.step, host: wait.host, fingerprint: wait.fingerprint, known: wait.known }
    : { type: 'prompt-secret', step: wait.step, what: wait.what, connection: wait.connection };
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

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

function sameSecret(a: string, b: string): boolean {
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
