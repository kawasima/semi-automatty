import type { LogEntry } from './types.js';

// The log as lines. A shell's output reaches the log in the chunks it was read
// in, cut anywhere in a line; it is kept that way, and every reader of the log
// (the page's log pane, the downloaded log, scripts/semi) joins it into lines
// here. A line of output may span chunks; any other entry is a line of its own.
//
// Only type imports: scripts/semi runs this file as Node strips its types.

export interface LogLine {
  /** When the line began. */
  timestamp: string;
  level: LogEntry['level'];
  text: string;
}

export class LineJoiner {
  private last: LogLine | null = null;
  /** Whether the last line is output that has not ended yet. */
  private openLine = false;

  /**
   * Adds `entry`. `continued` is the last line, made longer, when the entry
   * goes on with a line of output that had not ended; `added` are the lines
   * it begins. The last of them may still be open (see `open`).
   */
  push(entry: LogEntry): { continued: LogLine | null; added: LogLine[] } {
    if (entry.level !== 'output') {
      this.openLine = false;
      this.last = { timestamp: entry.timestamp, level: entry.level, text: entry.message };
      return { continued: null, added: [this.last] };
    }
    if (entry.message === '') return { continued: null, added: [] };
    const parts = entry.message.split('\n');
    // A chunk that ends a line leaves an empty last part: no line has begun after it.
    const ended = parts.at(-1) === '';
    if (ended) parts.pop();
    // "\n" alone is [""] here: it ends the open line, or is an empty line of its own.
    let continued: LogLine | null = null;
    const added: LogLine[] = [];
    for (const [i, text] of parts.entries()) {
      if (i === 0 && this.openLine && this.last) {
        this.last.text += text;
        continued = this.last;
      } else {
        this.last = { timestamp: entry.timestamp, level: 'output', text };
        added.push(this.last);
      }
    }
    this.openLine = !ended;
    return { continued, added };
  }

  /** The reader wrote a line of its own: output that follows begins a new line. */
  endLine(): void {
    this.openLine = false;
  }

  /** Whether the last line is output that has not ended: more of it may come. */
  get open(): boolean {
    return this.openLine;
  }
}

/** Every line of `entries`. */
export function linesOf(entries: LogEntry[]): LogLine[] {
  const joiner = new LineJoiner();
  const lines: LogLine[] = [];
  for (const entry of entries) lines.push(...joiner.push(entry).added);
  return lines;
}
