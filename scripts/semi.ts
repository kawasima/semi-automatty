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
// The server is SEMI_AUTOMATTY_URL, or http://127.0.0.1:$PORT (3000). Between
// two runs of this command, files only its user can read keep, for each
// session, the token that names this program its driver (drives/<session>)
// and the last event `wait` printed (cursors/<session>). Each file is one
// session's and is named by it: what one run of this command does to a
// session's files never touches another session's.

import fs from 'fs';
import os from 'os';
import path from 'path';
import type { CurrentSession, ProgramSession, SessionEvents, SessionView } from '../shared/protocol.ts';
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
                                the status. It follows the session this program drives,
                                or else the session there is
  log [--tail <n>]              the last <n> log lines of that session (default 40)
  confirm <step>                run the command step <step> asks about
  skip <step>                   skip it
  resolve <step> completed|failed
                                how a command whose end was not seen, or that did not
                                exit 0, ended: failed stops the run
  abort                         Abort Run: type nothing more (a running command goes on);
                                while connecting, cancel the attempt, which ends the session
  interrupt                     Stop Command: send Ctrl-C to the command that runs
  end                           End Session: close the shell of the session this program drives

wait exits 0 when the session waits for a decision this program makes, 2 when
it is asked of someone else (a person: a password, a secret, a host key; or the
driver, for a session this program does not drive), 3 when the run is over or
the session has ended, and 124 when none of that happened within the timeout
(default 300 s). A question is reported by the wait that reads it being asked:
the next wait goes on from there. A decision this program makes is reported by
every wait until it is made.
Every command exits 1 when the server cannot be reached or refuses the request.`;

class Failure extends Error {}

const server = process.env.SEMI_AUTOMATTY_URL ?? `http://127.0.0.1:${process.env.PORT ?? '3000'}`;
const stateDir = path.join(
  // XDG: unset or empty means the default.
  process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'),
  'semi-automatty',
  new URL(server).host.replace(/[^A-Za-z0-9.-]/g, '_'),
);
const drivesDir = path.join(stateDir, 'drives');
const cursorsDir = path.join(stateDir, 'cursors');

/** A session this program drives, as `start` kept it. */
interface Drive {
  session: string;
  token: string;
  /** When it was opened (ms): the newest is the one followed. */
  opened: number;
}

/** Writes `file` whole or not at all: a reader never sees half of it. */
function writeWhole(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, text, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

function readDrives(): Drive[] {
  let names: string[];
  try {
    names = fs.readdirSync(drivesDir).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const drives: Drive[] = [];
  for (const name of names) {
    try {
      drives.push(JSON.parse(fs.readFileSync(path.join(drivesDir, name), 'utf-8')) as Drive);
    } catch {
      // Removed since it was listed.
    }
  }
  return drives.sort((a, b) => a.opened - b.opened);
}

function driveOf(session: string): Drive | undefined {
  return readDrives().find((d) => d.session === session);
}

/** The session this program drove has ended and it was told: its files go. */
function forget(session: string): void {
  fs.rmSync(path.join(drivesDir, `${session}.json`), { force: true });
  fs.rmSync(path.join(cursorsDir, session), { force: true });
}

function readCursor(session: string): number {
  try {
    const n = Number(fs.readFileSync(path.join(cursorsDir, session), 'utf-8'));
    return Number.isSafeInteger(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

function writeCursor(session: string, seq: number): void {
  writeWhole(path.join(cursorsDir, session), String(seq));
}

/**
 * Removes the cursors of sessions this program neither drives nor follows
 * now (`current`): one left by a wait on a session that has gone since.
 * A file another run is still writing (.tmp) is left to it.
 */
function prune(current: string | null): void {
  const keep = new Set(readDrives().map((d) => d.session));
  if (current) keep.add(current);
  let names: string[];
  try {
    names = fs.readdirSync(cursorsDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!keep.has(name) && !name.endsWith('.tmp')) fs.rmSync(path.join(cursorsDir, name), { force: true });
  }
}

/**
 * Says how each session this program drove, other than `current`, ended,
 * and forgets it: this program is told, and follows none of them again.
 */
async function tellEnded(current: string | null): Promise<void> {
  for (const drive of readDrives()) {
    if (drive.session === current) continue;
    try {
      const s = (await events(drive.session, Number.MAX_SAFE_INTEGER, 0, drive.token)).session;
      // Not ended: it is the session the slot holds, opened since `current` was read.
      if (s.phase !== 'ended') continue;
      console.log(describe(s));
    } catch (err) {
      if (!(err instanceof Gone)) throw err;
      console.log(`session ${drive.session}, which this program drove: no longer kept (the server restarted, or it ended long ago)`);
    }
    forget(drive.session);
  }
}

/** The server keeps no such session. */
class Gone extends Failure {}
/** The server answered, and refused the request. */
class Refused extends Failure {}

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
    const message = detail ?? `${method} ${route}: ${res.status} ${res.statusText}`;
    throw res.status === 404 ? new Gone(message) : res.status === 409 ? new Refused(message) : new Failure(message);
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

/** The events of `session` after `after`, and the session as of the last of them. */
function events(session: string, after: number, waitSeconds: number, token?: string): Promise<SessionEvents> {
  return request<SessionEvents>('GET', `/api/sessions/${session}/events?after=${after}&wait=${waitSeconds}`, undefined, token);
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
  const head = `session ${s.id}, driven by ${s.driver === 'browser' ? 'a page' : s.yours ? 'this program' : 'a program'}` +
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

/** Whether the run is over: nothing more will be asked of anyone. */
function over(s: SessionView): boolean {
  return s.phase === 'ended' || (s.run !== null && s.run.phase !== 'running' && s.run.phase !== 'ready');
}

/** Whether this program, driving `s`, is to decide what it waits for. */
function decides(s: SessionView): boolean {
  return s.yours && s.pending !== null && s.pending.type !== 'prompt-password';
}

const ASKS = new Set(['prompt-confirm', 'prompt-password', 'prompt-unresolved', 'prompt-exit-status', 'prompt-host-key', 'prompt-secret']);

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

function step(value: string | undefined): number {
  if (!value || !/^\d+$/.test(value)) throw new Failure('give the step number status or wait printed');
  return Number(value);
}

/**
 * The session a reading command follows: the newest this program drives and
 * has not been told the end of, or else the session there is now.
 */
async function followed(): Promise<{ session: string; token?: string } | null> {
  const drive = readDrives().at(-1);
  if (drive) return { session: drive.session, token: drive.token };
  const { session } = await request<CurrentSession>('GET', '/api/session');
  return session && { session: session.id };
}

/** The session this program drives now: the one in the slot, if a file of this program names it. */
async function driving(): Promise<Drive> {
  const { session } = await request<CurrentSession>('GET', '/api/session');
  const drive = session && driveOf(session.id);
  if (!drive) throw new Failure('This program drives no session: open one with start');
  return drive;
}

async function main(argv: string[]): Promise<number> {
  const args = [...argv];
  const command = args.shift();
  const answer = async (msg: object) => {
    const drive = await driving();
    console.log(describe(await request<SessionView>('POST', '/api/session/answer', msg, drive.token)));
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
      // A session this program drove and has not been told the end of is
      // told now: the new one is the only one it follows from here.
      const { session: now } = await request<CurrentSession>('GET', '/api/session');
      await tellEnded(now?.id ?? null);
      prune(now?.id ?? null);
      const opened = await request<ProgramSession>('POST', '/api/session', { connection, list: list.id });
      const drive: Drive = { session: opened.session, token: opened.token, opened: Date.now() };
      writeWhole(path.join(drivesDir, `${opened.session}.json`), JSON.stringify(drive));
      console.log(`session ${opened.session}: opened to run "${list.name}". Follow it with: semi wait`);
      return 0;
    }
    case 'status': {
      // With the token of the session this program opened last, the server says whether it is that one.
      const { session } = await request<CurrentSession>('GET', '/api/session', undefined, readDrives().at(-1)?.token);
      await tellEnded(session?.id ?? null);
      prune(session?.id ?? null);
      console.log(session ? describe(session) : 'no session');
      return 0;
    }
    case 'wait': {
      const timeout = Number(flag(args, '--timeout') ?? '300');
      if (!(timeout > 0)) throw new Failure('--timeout must be a number of seconds');
      const deadline = Date.now() + timeout * 1000;
      const target = await followed();
      prune(target?.session ?? null);
      if (!target) {
        console.log('no session');
        return 3;
      }
      const { session: id, token } = target;
      let cursor = readCursor(id);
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
          read = await events(id, cursor, first ? 0 : Math.max(1, Math.min(60, Math.ceil(left / 1000))), token);
        } catch (err) {
          if (!(err instanceof Gone)) throw err;
          say(`session ${id}: no longer kept (the server restarted, or it ended long ago)`);
          forget(id);
          return 3;
        }
        if (read.from > cursor + 1) say(`[warn] events ${cursor + 1} to ${read.from - 1} are no longer kept`);
        let asked = false;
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
          if (ASKS.has(e.message.type)) asked = true;
        }
        cursor = read.seq;
        writeCursor(id, cursor);
        const s = read.session;
        if (s.phase === 'ended') {
          say(describe(s));
          // Told: the files of a session that ended go.
          forget(id);
          return 3;
        }
        // A decision this program makes is reported until it is made; a
        // question for someone else, once: by the wait that read it asked.
        const someoneElse = s.pending !== null || s.waitingFor !== null;
        const result = over(s) ? 3 : decides(s) ? 0 : asked && someoneElse ? 2 : null;
        if (result !== null || deadline - Date.now() <= 0) {
          say(describe(s));
          return result ?? 124;
        }
      }
    }
    case 'log': {
      const given = flag(args, '--tail') ?? '40';
      if (!/^\d+$/.test(given)) throw new Failure('--tail must be a number of lines');
      const tail = Number(given);
      const target = await followed();
      if (!target) {
        console.log('no session');
        return 0;
      }
      const read = await events(target.session, 0, 0, target.token);
      const lines = linesOf(read.events.flatMap((e) => (e.message.type === 'log' ? [e.message.entry] : [])));
      const shown = lines.map(text);
      if (read.session.ended) shown.push(`[ended] ${read.session.ended}`);
      if (tail > 0 && shown.length > 0) console.log(shown.slice(-tail).join('\n'));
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
    case 'interrupt':
      await answer({ type: 'interrupt' });
      return 0;
    case 'end': {
      // The newest session this program opened: only it can still be open.
      const drive = readDrives().at(-1);
      if (!drive) {
        // Nothing to end is not a failure.
        console.log('this program drives no session');
        return 0;
      }
      const read = () => events(drive.session, Number.MAX_SAFE_INTEGER, 0, drive.token).then((e) => e.session);
      try {
        let s = await read();
        if (s.phase !== 'ended') {
          try {
            await request('DELETE', '/api/session', undefined, drive.token);
          } catch (err) {
            // It may have ended since it was read: what it says next is why.
            if (!(err instanceof Refused)) throw err;
          }
          s = await read();
        }
        console.log(describe(s));
      } catch (err) {
        if (!(err instanceof Gone)) throw err;
        console.log(`session ${drive.session}: no longer kept (the server restarted, or it ended long ago)`);
      }
      forget(drive.session);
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
