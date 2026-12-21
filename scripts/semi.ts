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
// The server is SEMI_AUTOMATTY_URL, or http://127.0.0.1:$PORT (3000). This
// program names itself to it with a secret identity, made once and kept in a
// file only its user can read. The server records which identity opened each
// session; which sessions are this program's, and which of them it opened
// last, are the server's answer, never worked out here. A decision is named
// by its session and its step (<session>:<step>), so an answer meant for one
// session never acts on another.
//
// What this program has done with a session is kept between its runs, in a
// folder per session, as marks that are only ever added: the last event a
// wait printed (seq-N), the last question a wait reported as someone else's
// (asked-N), that it was told of the session's end (told), that it opened the
// session (opened). A value is the largest mark of its kind, so two runs that
// overlap never take one back. A question is reported by the one run that
// creates its asked-N mark: creating it is the claim, and fails for the other.

import fs from 'fs';
import os from 'os';
import path from 'path';
import { randomBytes } from 'crypto';
import type { ProgramSession, Question, SessionEvents, SessionList, SessionView } from '../shared/protocol.ts';
import type { CommandListSummary, SavedConnectionSummary, SessionState } from '../shared/types.ts';
import { LineJoiner, linesOf, type LogLine } from '../shared/transcript.ts';

const USAGE = `usage: semi <command>

  lists                         the saved command lists
  connections                   the saved connections
  start <list> [--on <conn>]    open a session on <conn> (id or name; local shell if none)
                                and run <list> (id or name), driven by this program
  status                        the session, and what it waits for
  wait [--timeout <seconds>]    wait until something happens that asks for an answer
                                or ends the run; print what was logged meanwhile, then
                                the status. It follows the session this program opened
                                last, or else the session there is
  log [--tail <n>]              the last <n> log lines of that session (default 40)
  confirm <session>:<step>      run the command the decision asks about
  skip <session>:<step>         skip it
  resolve <session>:<step> completed|failed
                                how a command whose end was not seen, or that did not
                                exit 0, ended: failed stops the run
  abort                         Abort Run in the session this program drives: type nothing
                                more (a running command goes on); while connecting, cancel
                                the attempt, which ends the session
  interrupt                     Stop Command: send Ctrl-C to the command that runs
  end                           End Session: close the shell of the session this program drives

status and wait print each decision as <session>:<step>, the name to answer it by.

wait exits 0 when the session waits for a decision this program makes, 2 when
it is asked of someone else (a person: a password, a secret, a host key; or the
driver, for a session this program does not drive), 3 when the run is over or
the session has ended, and 124 when none of that happened within the timeout
(default 300 s). What the session waits for is read from the session as it is,
not from the events printed. A question for someone else is reported once: by
the first wait that finds it asked. A decision this program makes is reported
by every wait until it is made.
Every command exits 1 when the server cannot be reached or refuses the request.`;

class Failure extends Error {}

const server = process.env.SEMI_AUTOMATTY_URL ?? `http://127.0.0.1:${process.env.PORT ?? '3000'}`;
const stateDir = path.join(
  // XDG: unset or empty means the default.
  process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'),
  'semi-automatty',
  new URL(server).host.replace(/[^A-Za-z0-9.-]/g, '_'),
);
const sessionsDir = path.join(stateDir, 'sessions');
const identityFile = path.join(stateDir, 'identity');

function code(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException).code;
}

/**
 * This program's identity: made by the first run that needs it and read by
 * every run after. Two first runs at once agree on one: each offers its own,
 * and the first to be linked in place is the one both read.
 */
function identity(): string {
  try {
    return fs.readFileSync(identityFile, 'utf-8').trim();
  } catch (err) {
    if (code(err) !== 'ENOENT') throw err;
  }
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const offered = `${identityFile}.${process.pid}.tmp`;
  fs.writeFileSync(offered, randomBytes(24).toString('hex'), { mode: 0o600 });
  try {
    fs.linkSync(offered, identityFile);
  } catch (err) {
    if (code(err) !== 'EEXIST') throw err;
  } finally {
    fs.rmSync(offered, { force: true });
  }
  return fs.readFileSync(identityFile, 'utf-8').trim();
}

const folder = (session: string) => path.join(sessionsDir, session);

/** The largest `kind` mark of `session`, or 0 for none. */
function valueOf(session: string, kind: 'seq' | 'asked'): number {
  let names: string[];
  try {
    names = fs.readdirSync(folder(session));
  } catch {
    return 0;
  }
  let largest = 0;
  for (const name of names) {
    const m = /^(seq|asked)-(\d+)$/.exec(name);
    if (m && m[1] === kind) largest = Math.max(largest, Number(m[2]));
  }
  return largest;
}

/** Adds the mark `name` to `session`'s folder. */
function mark(session: string, name: string): void {
  fs.mkdirSync(folder(session), { recursive: true, mode: 0o700 });
  fs.closeSync(fs.openSync(path.join(folder(session), name), 'a', 0o600));
}

/** Records `seq` as the last event printed of `session`; the value read is the largest recorded. */
function recordSeq(session: string, seq: number): void {
  mark(session, `seq-${seq}`);
  // A smaller mark says nothing the larger does not.
  for (const name of fs.readdirSync(folder(session))) {
    const m = /^seq-(\d+)$/.exec(name);
    if (m && Number(m[1]) < seq) fs.rmSync(path.join(folder(session), name), { force: true });
  }
}

/**
 * Claims the report of question `step` of `session`: true for the one run
 * that creates its mark. The marks stay while the session's folder does.
 */
function claimAsked(session: string, step: number): boolean {
  fs.mkdirSync(folder(session), { recursive: true, mode: 0o700 });
  try {
    fs.closeSync(fs.openSync(path.join(folder(session), `asked-${step}`), 'wx', 0o600));
    return true;
  } catch (err) {
    if (code(err) === 'EEXIST') return false;
    throw err;
  }
}

/** The sessions this program keeps marks for. */
function markedSessions(): string[] {
  try {
    return fs.readdirSync(sessionsDir);
  } catch {
    return [];
  }
}

function has(session: string, name: 'told' | 'opened'): boolean {
  return fs.existsSync(path.join(folder(session), name));
}

/** The server keeps no such session. */
class Gone extends Failure {}
/** The server answered, and refused the request. */
class Refused extends Failure {}

async function request<T>(method: string, route: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${server}${route}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Semi-Automatty-Driver': identity() },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (err) {
    throw new Failure(`semi-automatty does not answer at ${server}: ${(err as Error).message}`);
  }
  if (!res.ok) {
    const detail = await res.json().then((b: { error?: string }) => b.error, () => undefined);
    const message = detail ?? `${method} ${route}: ${res.status} ${res.statusText}`;
    throw res.status === 404 ? new Gone(message) : res.status === 409 ? new Refused(message) : new Failure(message);
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

/**
 * Every session the server keeps, in the order they were opened, and the one
 * the reading commands follow (see followed). The one way a command learns
 * which sessions there are: what this program kept is held to the server's
 * answer first, whichever command asks. It is told, once, how each session
 * it opened ended, other than the one followed (which the command shows), or
 * that the server no longer keeps it; marks of sessions gone are forgotten.
 */
async function track(): Promise<{ all: SessionView[]; target: SessionView | null }> {
  // Read before the server is asked: a session marked since is not taken for one it forgot.
  const names = markedSessions();
  const all = (await request<SessionList>('GET', '/api/sessions')).sessions;
  const target = followed(all);
  tellEnded(names, all, target?.id ?? null);
  return { all, target };
}

/** The events of `session` after `after`, and the session as of the last of them. */
function events(session: string, after: number, waitSeconds: number): Promise<SessionEvents> {
  return request<SessionEvents>('GET', `/api/sessions/${session}/events?after=${after}&wait=${waitSeconds}`);
}

/**
 * The session the reading commands follow: the one this program opened last,
 * until it is told that session's end; or else the session there is now.
 */
function followed(all: SessionView[]): SessionView | null {
  const newest = all.filter((s) => s.yours).at(-1);
  if (newest && !(newest.phase === 'ended' && has(newest.id, 'told'))) return newest;
  return all.find((s) => s.phase !== 'ended') ?? null;
}

/** The session this program drives now, if any: at most one session is open. */
function driving(all: SessionView[]): SessionView | null {
  return all.find((s) => s.yours && s.phase !== 'ended') ?? null;
}

/** Prints `s`; once printed ended, this program was told of the end of a session it opened. */
function show(s: SessionView): void {
  console.log(describe(s));
  if (s.yours && s.phase === 'ended') mark(s.id, 'told');
}

const goneLine = (session: string) => `session ${session}, which this program opened: no longer kept (the server restarted, or it ended long ago)`;

/** See track. */
function tellEnded(names: string[], all: SessionView[], except: string | null): void {
  for (const s of all) {
    if (s.yours && s.phase === 'ended' && s.id !== except && !has(s.id, 'told')) show(s);
  }
  for (const name of names) {
    const s = all.find((x) => x.id === name);
    // A session this program opened keeps its marks while the server keeps it;
    // what this program read of anyone else's, while that session is open.
    if (s && (s.yours || s.phase !== 'ended')) continue;
    if (!s && has(name, 'opened') && !has(name, 'told')) console.log(goneLine(name));
    fs.rmSync(folder(name), { recursive: true, force: true });
  }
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

/** The session, as a few lines. */
function describe(s: SessionView): string {
  const list = s.run?.list;
  const head = `session ${s.id}, driven by ${s.driver === 'browser' ? 'a page' : s.yours ? 'this program' : 'a program'}` +
    (list ? `, running "${list}"` : '');
  if (s.phase === 'ended') return `${head}: ended (${s.ended})${s.run ? `, the run ${s.run.phase}` : ''}`;
  // A program's session asks a person on a page that watches it; a page's, the page.
  const person = s.driver === 'program' ? 'a person on a page that watches it' : 'the page that drives it';
  const p = s.pending;
  const ref = p && `${s.id}:${p.step}`;
  if (s.phase === 'connecting') {
    if (p?.type === 'prompt-secret') return `${head}: connecting, waits for ${person} to give the ${p.what} (${ref})`;
    if (p?.type === 'prompt-host-key') return `${head}: connecting, waits for ${person} to trust the host key of ${p.host} (${p.fingerprint}) (${ref})`;
    return `${head}: connecting`;
  }
  const lines = [`${head}: ${s.run?.phase ?? 'connected'}`];
  if (p?.type === 'prompt-confirm') {
    lines.push(`waits for ${ref}: confirm or skip line ${p.command.lineNumber}: ${p.command.content}`);
    for (const c of p.comments) lines.push(`  # ${c}`);
  } else if (p?.type === 'prompt-password') {
    lines.push(`waits for ${person}: the password line ${p.command.lineNumber} (${ref}), for line ${p.asker.lineNumber}: ${p.asker.content}`);
  } else if (p?.type === 'prompt-exit-status') {
    lines.push(`waits for ${ref}: ${lineOf(s.run, p.index)} ` +
      `${p.exitStatus === null ? 'returned to the prompt without an exit status' : `exited with ${p.exitStatus}`}: resolve completed or failed`);
  } else if (p?.type === 'prompt-unresolved') {
    lines.push(`waits for ${ref}: no ${p.expecting === 'password-prompt' ? 'password or shell prompt' : 'prompt'} ` +
      `within ${p.waitedMs / 1000} s after ${lineOf(s.run, p.index)}: it may still run. resolve completed or failed`);
  }
  return lines.join('\n');
}

/** Whether the run is over: nothing more will be asked of anyone. */
function over(s: SessionView): boolean {
  return s.phase === 'ended' || (s.run !== null && s.run.phase !== 'running' && s.run.phase !== 'ready');
}

/** Whether a program may answer `q`: what rests on a secret is a person's. */
function programAnswers(q: Question): boolean {
  return q.type === 'prompt-confirm' || q.type === 'prompt-unresolved' || q.type === 'prompt-exit-status';
}

/** A log line as printed. */
function text(line: LogLine): string {
  return line.level === 'output' ? line.text : `[${line.level}] ${line.text}`;
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const value = args[i + 1];
  if (value === undefined) throw new Failure(`${name} needs a value`);
  args.splice(i, 2);
  return value;
}

/** A decision as status and wait print it: <session>:<step>. */
function decision(value: string | undefined): { session: string; step: number } {
  const m = value === undefined ? null : /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(\d+)$/.exec(value);
  if (!m) throw new Failure('give the decision as status or wait printed it: <session>:<step>');
  return { session: m[1], step: Number(m[2]) };
}

async function main(argv: string[]): Promise<number> {
  const args = [...argv];
  const command = args.shift();
  const answer = async (session: string, msg: object) => {
    console.log(describe(await request<SessionView>('POST', `/api/sessions/${session}/answer`, msg)));
  };
  const stop = async (msg: object) => {
    const s = driving((await track()).all);
    if (!s) throw new Failure('This program drives no session: open one with start');
    await answer(s.id, msg);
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
      // A session this program opened and has not been told the end of is
      // told now: the new one is the one it follows from here.
      const { target } = await track();
      if (target?.yours && target.phase === 'ended') show(target);
      const opened = await request<ProgramSession>('POST', '/api/sessions', { connection, list: list.id });
      mark(opened.session, 'opened');
      console.log(`session ${opened.session}: opened to run "${list.name}". Follow it with: semi wait`);
      return 0;
    }
    case 'status': {
      const { target } = await track();
      if (target) show(target);
      else console.log('no session');
      return 0;
    }
    case 'wait': {
      const timeout = Number(flag(args, '--timeout') ?? '300');
      if (!(timeout > 0)) throw new Failure('--timeout must be a number of seconds');
      const deadline = Date.now() + timeout * 1000;
      const { target } = await track();
      if (!target) {
        console.log('no session');
        return 3;
      }
      const id = target.id;
      let cursor = valueOf(id, 'seq');
      const joiner = new LineJoiner();
      const write = (s: string) => process.stdout.write(s);
      /** Ends the line output left open, then prints `line`. */
      const say = (line: string) => {
        if (joiner.open) write('\n');
        joiner.endLine();
        console.log(line);
      };
      for (let first = true; ; first = false) {
        const left = deadline - Date.now();
        let read: SessionEvents;
        try {
          read = await events(id, cursor, first ? 0 : Math.max(1, Math.min(60, Math.ceil(left / 1000))));
        } catch (err) {
          if (!(err instanceof Gone)) throw err;
          say(target.yours ? goneLine(id) : `session ${id}: no longer kept (the server restarted, or it ended long ago)`);
          fs.rmSync(folder(id), { recursive: true, force: true });
          return 3;
        }
        if (read.from > cursor + 1) say(`[warn] events ${cursor + 1} to ${read.from - 1} are no longer kept`);
        for (const e of read.events) {
          if (e.message.type === 'log') {
            const entry = e.message.entry;
            const open = joiner.open;
            const { added } = joiner.push(entry);
            // Output is written as it came, so a line goes on where the last
            // chunk left it; any other entry is a line of its own.
            if (entry.level === 'output') write(entry.message);
            else write(`${open ? '\n' : ''}${text(added[0])}\n`);
          } else if (e.message.type === 'error') {
            say(`[error] ${e.message.message}`);
          }
        }
        cursor = read.seq;
        recordSeq(id, cursor);
        // What the session waits for is read from the session as of the
        // events printed: an event no longer kept takes nothing away from it.
        const s = read.session;
        const p = s.pending;
        let result: number | null = null;
        if (over(s)) {
          result = 3;
        } else if (p && s.yours && programAnswers(p)) {
          // Reported by every wait until it is made.
          result = 0;
        } else if (p && p.step > valueOf(id, 'asked') && claimAsked(id, p.step)) {
          // Someone else's: reported once, by the run that claims it.
          result = 2;
        }
        if (result !== null || deadline - Date.now() <= 0) {
          if (joiner.open) write('\n');
          joiner.endLine();
          show(s);
          return result ?? 124;
        }
      }
    }
    case 'log': {
      const given = flag(args, '--tail') ?? '40';
      if (!/^\d+$/.test(given)) throw new Failure('--tail must be a number of lines');
      const tail = Number(given);
      const { target } = await track();
      if (!target) {
        console.log('no session');
        return 0;
      }
      const read = await events(target.id, 0, 0);
      const lines = linesOf(read.events.flatMap((e) => (e.message.type === 'log' ? [e.message.entry] : [])));
      const shown = lines.map(text);
      if (read.session.ended) shown.push(`[ended] ${read.session.ended}`);
      if (tail > 0 && shown.length > 0) console.log(shown.slice(-tail).join('\n'));
      return 0;
    }
    case 'confirm': {
      const { session, step } = decision(args[0]);
      await answer(session, { type: 'confirm', step });
      return 0;
    }
    case 'skip': {
      const { session, step } = decision(args[0]);
      await answer(session, { type: 'skip', step });
      return 0;
    }
    case 'resolve': {
      const { session, step } = decision(args[0]);
      const result = args[1];
      if (result !== 'completed' && result !== 'failed') throw new Failure('resolve <session>:<step> completed|failed');
      await answer(session, { type: 'resolve', step, result });
      return 0;
    }
    case 'abort':
      await stop({ type: 'abort' });
      return 0;
    case 'interrupt':
      await stop({ type: 'interrupt' });
      return 0;
    case 'end': {
      const { all, target } = await track();
      const open = driving(all);
      if (open) {
        try {
          await request('DELETE', `/api/sessions/${open.id}`);
        } catch (err) {
          // It may have ended since it was read: what it says next is why.
          if (!(err instanceof Refused)) throw err;
        }
        show((await events(open.id, Number.MAX_SAFE_INTEGER, 0)).session);
        return 0;
      }
      // The one it follows, if it ended before this program was told, is told now.
      if (target?.yours && target.phase === 'ended') {
        show(target);
        return 0;
      }
      // Nothing to end is not a failure.
      console.log('this program drives no session');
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
  (exitCode) => {
    process.exitCode = exitCode;
  },
  (err: unknown) => {
    console.error(err instanceof Failure ? err.message : err);
    process.exitCode = 1;
  },
);
