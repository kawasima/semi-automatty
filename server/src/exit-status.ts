import { STATUS_OSC } from './shell-integration.js';

/**
 * Reads the exit statuses a shell reports (see shell-integration.ts) from its
 * output, for one session's nonce. A report without that nonce is not the
 * shell's and is ignored.
 *
 * Only the latest report since `reset` counts. The shell writes it just
 * before its prompt, so once the prompt is back, the latest report is the
 * status of the command that ended.
 */
export class ExitStatusReader {
  private readonly pattern: RegExp;
  /** Output since the last report, kept so a report split across chunks is read whole. */
  private pending = '';
  private status: number | null = null;

  constructor(nonce: string) {
    if (!/^[0-9a-f]+$/.test(nonce)) throw new Error('A nonce is hexadecimal');
    this.pattern = new RegExp(`\\x1b\\]${STATUS_OSC};${nonce};(\\d{1,3})(?:\\x07|\\x1b\\\\)`, 'g');
  }

  push(data: string): void {
    const text = this.pending + data;
    let end = -1;
    for (const match of text.matchAll(this.pattern)) {
      this.status = Number(match[1]);
      end = match.index + match[0].length;
    }
    // A report is short: what could still be the start of one is enough to keep.
    this.pending = (end === -1 ? text : text.slice(end)).slice(-REPORT_MAX);
  }

  /** Forgets what was reported: only what the shell reports next counts. */
  reset(): void {
    this.pending = '';
    this.status = null;
  }

  /** The status reported last since `reset`, or null if none was. */
  latest(): number | null {
    return this.status;
  }
}

/** Longer than any report: OSC number, a 32-digit nonce, three digits, separators. */
const REPORT_MAX = 64;
