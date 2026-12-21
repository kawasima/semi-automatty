#!/usr/bin/env node
// semi: reads the session of a running semi-automatty, and drives one it opens.
//
// A program (an AI agent among them) runs a command list with it as a person
// does on the page: it is shown each command typed on the line and approves
// it, skips it, or decides how a command that did not exit 0 ended. A
// password, the secret a connection needs and the trust of a host key are a
// person's: the page that watches the session answers them, and `wait` says
// when the session waits for that person.
//
// Without a session of its own it only reads: `status`, `wait` and `log` read
// whatever session there is, a person's too.
//
// The server is SEMI_AUTOMATTY_URL, or http://127.0.0.1:$PORT (3000). What a
// program needs between two runs of this command (the token that names it the
// driver, and the last message it has read) is kept in a file only its user
// can read, one per server.

import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Messages, SessionStatus } from '../shared/protocol.js';
import type { CommandListSummary, LogEntry, SavedConnectionSummary, SessionState } from '../shared/types.js';

const USAGE = `usage: semi <command>

  lists                         the saved command lists
  connections                   the saved connections
  start <list> [--on <conn>]    open a session on <conn> (id or name; local shell if none)
                                and run <list> (id or name), driven by this program
  status                        the session, and what it waits for
  wait [--timeout <seconds>]    wait until the session waits for a decision or a person,
                                or ends; print what was logged meanwhile, then the status.
                                It follows the session this program drives, or else the
                                session there is when it starts
  log [--tail <n>]              the last <n> log lines of the session (default 40)
  confirm <step>                run the command step <step> asks about
  skip <step>                   skip it
  resolve <step> completed|failed
                                how a command whose end was not seen, or that did not
                                exit 0, ended: failed stops the run
  abort                         stop the run; while connecting, the attempt, which ends
                                the session
  end                           end the session this program drives

wait exits 0 when the session waits for its driver's decision, 2 when it waits
for a person (a password, a secret, a host key), 3 when it has ended or the run
is over, and 124 when nothing of that came within the timeout (default 300 s).
A wait that is someone else's to answer (a person's, or a decision of a session
this program does not drive) is reported once: the next wait waits through it.
Every command exits 1 when the server cannot be reached or refuses the request.`;

/** What this program keeps between runs, for one server. */
interface Kept {
  /** The run of the server the rest was kept for: ids and numbers start again with another. */
  server?: string;
  token?: string;
  session?: number;
  /** The last message `wait` printed. */
  cursor?: number;
  /** The wait for someone else `wait` last reported (waitKey): the next wait waits through it. */
  told?: string;
}

class Failure extends Error {}

const server = process.env.SEMI_AUTOMATTY_URL ?? `http://127.0.0.1:${process.env.PORT ?? '3000'}`;
const keptFile = path.join(
  // XDG: unset or empty means the default.
  process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'),
  'semi-automatty',
  `driver-${new URL(server).host.replace(/[^A-Za-z0-9.-]/g, '_')}.json`,
);

function readKept(): Kept {
  try {
    return JSON.parse(fs.readFileSync(keptFile, 'utf-8')) as Kept;
  } catch {
    return {};
  }
}

function writeKept(kept: Kept): void {
  fs.mkdirSync(path.dirname(keptFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(keptFile, JSON.stringify(kept), { mode: 0o600 });
}

async function request<T>(method: string, route: string, body?: unknown, token?: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${server}${route}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Semi-Automatty-Driver': token } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (err) {
    throw new Failure(`semi-automatty does not answer at ${server}: ${(err as Error).message}`);
  }
  if (!res.ok) {
    const detail = await res.json().then((b: { error?: string }) => b.error, () => undefined);
    throw new Failure(detail ?? `${method} ${route}: ${res.status} ${res.statusText}`);
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

/** A saved list or connection, by id or by exact name. */
function pick<T extends { id: number; name: string }>(items: T[], given: string, what: string): T {
  const byId = /^\d+$/.test(given) ? items.find((i) => i.id === Number(given)) : undefined;
  const byName = items.filter((i) => i.name === given);
  if (byId) return byId;
  if (byName.length === 1) return byName[0];
  throw new Failure(byName.length > 1 ? `${byName.length} ${what}s are named ${given}: give its id` : `No ${what} ${given}`);
}

function lineOf(run: SessionState | null, index: number | null): string {
  if (index === null || !run) return 'the shell';
  const c = run.commands[index]?.command;
  return c ? `line ${c.lineNumber}: ${c.content}` : `command ${index}`;
}

/** The status, as a few lines. */
function describe(status: SessionStatus): string {
  const s = status.session;
  if (!s) return 'no session';
  const mine = status.yours;
  const head = `session ${s.id}, driven by ${s.driver === 'browser' ? 'a page' : mine ? 'this program' : 'a program'}` +
    (s.list ? `, running "${s.list}"` : '');
  if (s.phase === 'ended') return `${head}: ended (${s.ended})${s.run ? `, the run ${s.run.phase}` : ''}`;
  // A program's session asks a person on a page that watches it; a page's, the page.
  const person = s.driver === 'program' ? 'a person on a page that watches it' : 'the page that drives it';
  if (s.phase === 'connecting') {
    const w = s.waitingFor;
    if (!w) return `${head}: connecting`;
    return `${head}: connecting, waits for ${person} to ` +
      (w.kind === 'secret' ? `give the ${w.what}` : `trust the host key of ${w.host} (${w.fingerprint})`);
  }
  const lines = [`${head}: ${s.run?.phase ?? 'connected'}`];
  const p = s.pending;
  if (p?.type === 'prompt-confirm') {
    lines.push(`waits for step ${p.step}: confirm or skip line ${p.command.lineNumber}: ${p.command.content}`);
    for (const c of p.comments) lines.push(`  # ${c}`);
  } else if (p?.type === 'prompt-password') {
    lines.push(`waits for ${person}: the password line ${p.command.lineNumber} (step ${p.step}), for line ${p.asker.lineNumber}: ${p.asker.content}`);
  } else if (p?.type === 'prompt-exit-status') {
    lines.push(`waits for step ${p.step}: ${lineOf(s.run, p.index)} ` +
      `${p.exitStatus === null ? 'returned to the prompt without an exit status' : `exited with ${p.exitStatus}`}: resolve completed or failed`);
  } else if (p?.type === 'prompt-unresolved') {
    lines.push(`waits for step ${p.step}: no ${p.expecting === 'password-prompt' ? 'password or shell prompt' : 'prompt'} ` +
      `within ${p.waitedMs / 1000} s after ${lineOf(s.run, p.index)}: it may still run. resolve completed or failed`);
  }
  return lines.join('\n');
}

/** What `wait` reports: 0 a decision for the driver, 2 a person, 3 over, null nothing yet. */
function settled(status: SessionStatus): 0 | 2 | 3 | null {
  const s = status.session;
  if (!s || s.phase === 'ended') return 3;
  if (s.phase === 'connecting') return s.waitingFor ? 2 : null;
  if (s.run && s.run.phase !== 'running' && s.run.phase !== 'ready') return 3;
  if (!s.pending) return null;
  return s.pending.type === 'prompt-password' ? 2 : 0;
}

/** Names what the session waits for now: the same wait has the same name. */
function waitKey(status: SessionStatus): string | undefined {
  const s = status.session;
  if (!s) return undefined;
  if (s.phase === 'connecting' && s.waitingFor) {
    return `${status.server}:${s.id}:${s.waitingFor.kind === 'host-key' ? s.waitingFor.fingerprint : s.waitingFor.what}`;
  }
  return s.pending ? `${status.server}:${s.id}:step ${s.pending.step}` : undefined;
}

/**
 * Log entries as text. Output comes in the chunks the shell's output was cut
 * into, anywhere in a line, and is written as it came; a line of ours starts
 * on a line of its own.
 */
class Transcript {
  /** Whether what was written so far ends a line. */
  private atLineStart = true;

  private readonly write: (text: string) => void;

  // A plain field: Node runs this file by stripping types, without parameter properties.
  constructor(write: (text: string) => void = (text) => process.stdout.write(text)) {
    this.write = write;
  }

  private put(text: string): void {
    if (text === '') return;
    this.write(text);
    this.atLineStart = text.endsWith('\n');
  }

  line(text: string): void {
    this.put(`${this.atLineStart ? '' : '\n'}${text}\n`);
  }

  entry(entry: LogEntry): void {
    if (entry.level === 'output') this.put(entry.message);
    else this.line(`[${entry.level}] ${entry.message}`);
  }

  /** Ends a line output left open. */
  end(): void {
    if (!this.atLineStart) this.put('\n');
  }
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const value = args[i + 1];
  if (value === undefined) throw new Failure(`${name} needs a value`);
  args.splice(i, 2);
  return value;
}

function step(value: string | undefined): number {
  if (!value || !/^\d+$/.test(value)) throw new Failure('give the step number status or wait printed');
  return Number(value);
}

async function main(argv: string[]): Promise<number> {
  const args = [...argv];
  const command = args.shift();
  let kept = readKept();
  /**
   * The status, and what this program kept, as of this run of the server.
   * Kept for another run, the token and the cursor name nothing here: they
   * are dropped, whatever the command, and the session this program drove
   * is said to have ended (`lost`).
   */
  const now = async (): Promise<{ status: SessionStatus; lost: number | null }> => {
    const status = await request<SessionStatus>('GET', '/api/session', undefined, kept.token);
    if (kept.server === undefined || kept.server === status.server) return { status, lost: null };
    const lost = kept.session ?? null;
    if (lost !== null) console.log(`session ${lost}: ended (the server restarted)`);
    kept = { server: status.server, cursor: 0 };
    writeKept(kept);
    return { status, lost };
  };
  const answer = async (msg: object) => {
    await now();
    if (!kept.token) throw new Failure('This program drives no session: open one with start');
    console.log(describe(await request<SessionStatus>('POST', '/api/session/answer', msg, kept.token)));
  };

  switch (command) {
    case 'lists':
      for (const l of await request<CommandListSummary[]>('GET', '/api/command-lists')) console.log(`${l.id}\t${l.name}`);
      return 0;
    case 'connections':
      for (const c of await request<SavedConnectionSummary[]>('GET', '/api/connections')) {
        console.log(`${c.id}\t${c.name}\t${c.connectionType === 'local' ? 'local' : `${c.username}@${c.host}`}`);
      }
      return 0;
    case 'start': {
      const on = flag(args, '--on');
      if (args.length !== 1) throw new Failure(USAGE);
      const list = pick(await request<CommandListSummary[]>('GET', '/api/command-lists'), args[0], 'command list');
      const connection = on === undefined ? 'local' : pick(await request<SavedConnectionSummary[]>('GET', '/api/connections'), on, 'connection').id;
      const before = (await now()).status;
      const opened = await request<{ token: string; session: number; server: string }>('POST', '/api/session', { connection, list: list.id });
      writeKept({ server: opened.server, token: opened.token, session: opened.session, cursor: before.seq });
      console.log(`session ${opened.session}: opened to run "${list.name}". Follow it with: semi wait`);
      return 0;
    }
    case 'status': {
      const { status } = await now();
      // The session this program drove, when the status is now another's.
      if (kept.session !== undefined && status.session?.id !== kept.session) {
        console.log(`session ${kept.session}, which this program drove: ended (semi wait says why)`);
      }
      console.log(describe(status));
      return 0;
    }
    case 'wait': {
      const timeout = Number(flag(args, '--timeout') ?? '300');
      if (!(timeout > 0)) throw new Failure('--timeout must be a number of seconds');
      const deadline = Date.now() + timeout * 1000;
      const { status: first, lost } = await now();
      if (lost !== null) return 3;
      // The session this program drives, even once another has replaced it;
      // without one, the session there is now.
      const followed = kept.session ?? first.session?.id;
      if (followed === undefined) {
        console.log('no session');
        return 3;
      }
      const server = first.server;
      let cursor = kept.server === server ? kept.cursor ?? 0 : 0;
      let ended: string | null = null;
      const out = new Transcript();
      /**
       * Prints what the followed session logged after the cursor; false if
       * the server is another. Stops at the followed session's end, so the
       * session after it is read from its first message.
       */
      const take = async (): Promise<boolean> => {
        if (ended !== null) return true;
        const read = await request<Messages>('GET', `/api/session/messages?after=${cursor}`);
        if (read.server !== server) return false;
        if (read.from > cursor + 1) out.line(`[warn] messages ${cursor + 1} to ${read.from - 1} are no longer kept`);
        for (const e of read.entries) {
          cursor = e.seq;
          if (e.session !== followed) continue;
          if (e.message.type === 'log') out.entry(e.message.entry);
          if (e.message.type === 'error') out.line(`[error] ${e.message.message}`);
          if (e.message.type === 'disconnected') {
            ended = e.message.reason;
            break;
          }
        }
        writeKept({ ...readKept(), server, cursor });
        return true;
      };
      /** Ends the open line of output, then prints `text`. */
      const say = (text: string) => {
        out.end();
        console.log(text);
      };
      for (;;) {
        // The messages first, then the status: a decision asked after the
        // messages were read is in the status, or wakes the long poll below.
        if (!(await take())) {
          writeKept({ cursor: 0 });
          say(`session ${followed}: ended (the server restarted)`);
          return 3;
        }
        const status = await request<SessionStatus>('GET', '/api/session', undefined, kept.token);
        const s = status.session;
        if (status.server !== server) {
          writeKept({ server: status.server, cursor: 0 });
          say(`session ${followed}: ended (the server restarted)`);
          return 3;
        }
        // What was logged before the status was read: all of it is printed
        // before what the status says, and why the session ended if it has.
        if (status.seq > cursor) await take();
        if (s?.id !== followed || s.phase === 'ended') {
          // The program drives nothing now: the next wait follows the session there is.
          if (kept.session === followed) writeKept({ server, cursor });
          const reason = ended ?? (s?.id === followed ? s.ended : null);
          say(`session ${followed}: ended${reason === null ? '' : ` (${reason})`}` +
            (s?.id === followed && s.run ? `, the run ${s.run.phase}` : ''));
          if (s && s.id !== followed) console.log(`now: ${describe(status)}`);
          return 3;
        }
        const verdict = settled(status);
        // A wait that is not this program's to answer is reported once; the
        // next wait waits through it, until the person or the driver answers.
        const key = waitKey(status);
        const result = verdict !== null && verdict !== 3 && !(verdict === 0 && status.yours) && key === readKept().told ? null : verdict;
        const left = deadline - Date.now();
        if (result !== null || left <= 0) {
          if (result === 2 || (result === 0 && !status.yours)) writeKept({ ...readKept(), told: key });
          say(describe(status));
          return result ?? 124;
        }
        await request('GET', `/api/session/messages?after=${cursor}&wait=${Math.max(1, Math.min(60, Math.ceil(left / 1000)))}`);
      }
    }
    case 'log': {
      const given = flag(args, '--tail') ?? '40';
      if (!/^\d+$/.test(given)) throw new Failure('--tail must be a number of lines');
      const tail = Number(given);
      const { status } = await now();
      const followed = kept.session ?? status.session?.id;
      const { entries } = await request<Messages>('GET', '/api/session/messages?after=0');
      let text = '';
      const log = new Transcript((t) => {
        text += t;
      });
      for (const e of entries) {
        if (e.session !== followed) continue;
        if (e.message.type === 'log') log.entry(e.message.entry);
        if (e.message.type === 'disconnected') log.line(`[ended] ${e.message.reason}`);
      }
      log.end();
      // Lines as printed: output joined across the chunks it came in.
      const lines = text.split('\n').slice(0, -1);
      if (tail > 0 && lines.length > 0) console.log(lines.slice(-tail).join('\n'));
      return 0;
    }
    case 'confirm':
      await answer({ type: 'confirm', step: step(args[0]) });
      return 0;
    case 'skip':
      await answer({ type: 'skip', step: step(args[0]) });
      return 0;
    case 'resolve': {
      const result = args[1];
      if (result !== 'completed' && result !== 'failed') throw new Failure('resolve <step> completed|failed');
      await answer({ type: 'resolve', step: step(args[0]), result });
      return 0;
    }
    case 'abort':
      await answer({ type: 'abort' });
      return 0;
    case 'end': {
      const { status } = await now();
      // Nothing to end is not a failure: wait drops a session it saw end.
      if (!kept.token) {
        console.log('this program drives no session');
        return 0;
      }
      // A session that ended by itself (its shell exited, its connection failed) has nothing to end.
      let open = status.yours && status.session?.phase !== 'ended';
      if (open) {
        try {
          await request('DELETE', '/api/session', undefined, kept.token);
        } catch (err) {
          // It may have ended since the status was read.
          const after = await request<SessionStatus>('GET', '/api/session', undefined, kept.token);
          if (after.yours && after.session?.phase !== 'ended') throw err;
          open = false;
        }
      }
      writeKept({ server: kept.server, cursor: kept.cursor });
      console.log(open ? 'ended' : `session ${kept.session} had already ended`);
      return 0;
    }
    default:
      console.error(USAGE);
      return command === undefined || command === 'help' || command === '--help' ? 0 : 1;
  }
}

// The exit code is set, and Node exits once stdout is written out: a pipe
// written asynchronously (macOS) loses what process.exit() leaves queued.
main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(err instanceof Failure ? err.message : err);
    process.exitCode = 1;
  },
);
