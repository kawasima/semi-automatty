import { STATUS_OSC } from './shell-integration.js';

/**
 * Reads the exit statuses a shell reports (see shell-integration.ts), from
 * the OSC strings of its output (see TerminalStream), for one session's
 * nonce. A report without that nonce is not the shell's and is ignored.
 *
 * Only the latest report since `reset` counts. The shell writes it just
 * before its prompt, so once the prompt is back, the latest report is the
 * status of the command that ended. Whoever presses Enter resets it: a report
 * from before says nothing about what the shell does after.
 */
export class ExitStatusReader {
  private readonly prefix: string;
  private status: number | null = null;

  constructor(nonce: string) {
    this.prefix = `${STATUS_OSC};${nonce};`;
  }

  /** The text of one OSC string. */
  push(payload: string): void {
    if (!payload.startsWith(this.prefix)) return;
    const status = parseStatus(payload.slice(this.prefix.length));
    if (status !== null) this.status = status;
  }

  /** Forgets what was reported: only what the shell reports next counts. */
  reset(): void {
    this.status = null;
  }

  /** The status reported last since `reset`, or null if none was. */
  latest(): number | null {
    return this.status;
  }
}

/**
 * A status as the hooks write it: a decimal integer. bash and fish give 0 to
 * 255; zsh gives whatever a function returned, a C int, which can be negative
 * or larger. Every value of a 32-bit int is read; text that is not one is not
 * a report of ours.
 */
export function parseStatus(text: string): number | null {
  if (!/^-?\d{1,10}$/.test(text)) return null;
  const n = Number(text);
  return n >= -(2 ** 31) && n < 2 ** 31 ? n : null;
}
