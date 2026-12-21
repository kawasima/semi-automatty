import type { IncomingMessage } from 'http';
import type { ClientMessage } from '../../shared/protocol.js';
import type { ConnectionInput } from '../../shared/types.js';

// Everything that arrives from outside the process passes through here before
// it is used: the request's origin, REST bodies and WebSocket messages. Each
// parser returns a value of the declared type or throws InvalidInput, so the
// code behind it never sees a malformed value, and the callers turn
// InvalidInput into one answer (400, or an `error` message) instead of each
// guarding its own fields.

export class InvalidInput extends Error {}

type Fields = Record<string, unknown>;

function object(value: unknown, what: string): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new InvalidInput(`${what} must be an object`);
  return value as Fields;
}

function string(o: Fields, key: string, opts: { optional?: false; nonEmpty?: boolean; max?: number }): string;
function string(o: Fields, key: string, opts: { optional: true; max?: number }): string | undefined;
function string(o: Fields, key: string, opts: { optional?: boolean; nonEmpty?: boolean; max?: number }): string | undefined {
  const v = o[key];
  if (v === undefined || v === null || v === '') {
    if (opts.optional) return undefined;
    if (v === '' && !opts.nonEmpty) return '';
    throw new InvalidInput(`${key} is required`);
  }
  if (typeof v !== 'string') throw new InvalidInput(`${key} must be a string`);
  if (v.length > (opts.max ?? 1024)) throw new InvalidInput(`${key} is too long`);
  return v;
}

function integer(o: Fields, key: string, min: number, max: number): number {
  const v = o[key];
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw new InvalidInput(`${key} must be an integer from ${min} to ${max}`);
  }
  return v;
}

function oneOf<T extends string>(o: Fields, key: string, values: readonly T[]): T {
  const v = o[key];
  if (!values.includes(v as T)) throw new InvalidInput(`${key} must be one of ${values.join(', ')}`);
  return v as T;
}

/** A row id from a URL or a message. */
export function id(value: unknown): number {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return integer({ id: n }, 'id', 1, Number.MAX_SAFE_INTEGER);
}

export function listInput(body: unknown): { name: string; content: string } {
  const o = object(body, 'body');
  return { name: string(o, 'name', { nonEmpty: true }), content: string(o, 'content', { optional: true, max: 1 << 20 }) ?? '' };
}

export function copyInput(body: unknown): { name: string } {
  return { name: string(object(body, 'body'), 'name', { nonEmpty: true }) };
}

export function connectionInput(body: unknown): ConnectionInput {
  const o = object(body, 'body');
  const common = {
    name: string(o, 'name', { nonEmpty: true }),
    promptPattern: string(o, 'promptPattern', { optional: true }),
    terminalSkin: string(o, 'terminalSkin', { optional: true }),
  };
  if (oneOf(o, 'connectionType', ['ssh', 'local'] as const) === 'local') {
    return {
      ...common,
      connectionType: 'local',
      host: '',
      port: 0,
      username: '',
      authMethod: 'password',
      shellPath: string(o, 'shellPath', { optional: true }),
      workingDir: string(o, 'workingDir', { optional: true }),
    };
  }
  const authMethod = oneOf(o, 'authMethod', ['password', 'privateKey'] as const);
  return {
    ...common,
    connectionType: 'ssh',
    host: string(o, 'host', { nonEmpty: true }),
    port: integer(o, 'port', 1, 65535),
    username: string(o, 'username', { nonEmpty: true }),
    authMethod,
    privateKey: authMethod === 'privateKey' ? string(o, 'privateKey', { optional: true, max: 64 * 1024 }) : undefined,
  };
}

/** Parses one text frame from the session socket. */
export function clientMessage(text: string): ClientMessage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new InvalidInput('Invalid JSON');
  }
  const o = object(parsed, 'message');
  const step = () => integer(o, 'step', 1, Number.MAX_SAFE_INTEGER);
  const type = o.type;
  switch (type) {
    case 'connect':
      return {
        type,
        connection: o.connection === 'local' ? 'local' : id(o.connection),
        secret: string(o, 'secret', { optional: true }),
      };
    case 'trust-host-key':
    case 'decline':
      return { type, step: step() };
    case 'start':
      return { type, listId: id(o.listId) };
    case 'confirm':
    case 'skip':
      return { type, step: step() };
    case 'confirm-with-password':
      return { type, step: step(), password: string(o, 'password', {}) };
    case 'resolve':
      return { type, step: step(), result: oneOf(o, 'result', ['completed', 'failed'] as const) };
    case 'resize':
      return { type, cols: integer(o, 'cols', 1, 1000), rows: integer(o, 'rows', 1, 1000) };
    case 'give-secret':
      return { type, step: step(), secret: string(o, 'secret', {}) };
    case 'disconnect':
    case 'abort':
    case 'interrupt':
    case 'end-session':
    case 'watch':
      return { type };
    default:
      throw new InvalidInput(`Unknown message type: ${String(type)}`);
  }
}

/** POST /api/sessions: the connection to open and the list to run on it. */
export function programStartInput(body: unknown): { connection: number | 'local'; list: number } {
  const o = object(body, 'body');
  return { connection: o.connection === 'local' ? 'local' : id(o.connection), list: id(o.list) };
}

/**
 * A program's identity (X-Semi-Automatty-Driver): a secret long enough that
 * another process cannot guess it.
 */
export function programIdentity(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9A-Za-z_-]{32,256}$/.test(value)) {
    throw new InvalidInput('X-Semi-Automatty-Driver must be 32 to 256 letters, digits, - or _');
  }
  return value;
}

/**
 * POST /api/sessions/:id/answer: what a program may send, as the page sends
 * it. A program ends its session with DELETE /api/sessions/:id.
 */
export function programAnswerInput(body: unknown): Extract<ClientMessage, { type: 'confirm' | 'confirm-with-password' | 'skip' | 'resolve' | 'abort' | 'interrupt' }> {
  const msg = clientMessage(JSON.stringify(object(body, 'body')));
  switch (msg.type) {
    case 'confirm':
    case 'confirm-with-password':
    case 'skip':
    case 'resolve':
    case 'abort':
    case 'interrupt':
      return msg;
    default:
      throw new InvalidInput(`A program cannot send ${msg.type}`);
  }
}

/** A session id, as the server makes them (a UUID). */
export function sessionId(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)) {
    throw new InvalidInput('Not a session id');
  }
  return value;
}

/** GET /api/sessions/:id/events: after which event, and how long to wait for one (at most a minute). */
export function eventsQuery(query: Record<string, unknown>): { after: number; waitMs: number } {
  const n = (key: string, max: number) => {
    const v = query[key];
    if (v === undefined) return 0;
    if (typeof v !== 'string' || !/^\d+$/.test(v)) throw new InvalidInput(`${key} must be a whole number`);
    return integer({ [key]: Number(v) }, key, 0, max);
  };
  return { after: n('after', Number.MAX_SAFE_INTEGER), waitMs: n('wait', 60) * 1000 };
}

/** Host names the server answers to: it listens on loopback only (see config.ts). */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Whether a request comes from this application's own page. The server is
 * for the browser on this machine, and a browser lets any site send requests
 * to localhost, so two headers are checked on every request (HTTP and the
 * WebSocket upgrade):
 *
 * - Host must name this machine's loopback interface. A DNS-rebinding page
 *   reaches the server under its own host name.
 * - Origin, when present, must be the server's own origin. Browsers send it
 *   on every cross-site request and on every WebSocket handshake, so a page
 *   from another site cannot use the API or open a session. Requests without
 *   it come from programs, not from another site's page.
 */
export function isOwnOrigin(req: IncomingMessage): boolean {
  const host = req.headers.host;
  if (!host) return false;
  let hostname: string;
  try {
    hostname = new URL(`http://${host}`).hostname;
  } catch {
    return false;
  }
  if (!LOOPBACK.has(hostname)) return false;
  const origin = req.headers.origin;
  return origin === undefined || origin === `http://${host}`;
}
