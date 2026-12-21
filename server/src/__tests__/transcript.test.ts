import { describe, it, expect } from 'vitest';
import { LineJoiner, linesOf } from '../../../shared/transcript.js';
import type { LogEntry } from '../../../shared/types.js';

// The log as lines, as the page's log pane, the downloaded log and
// scripts/semi show it, from output kept in the chunks it was read in.

const out = (message: string): LogEntry => ({ timestamp: 't', level: 'output', message });
const info = (message: string): LogEntry => ({ timestamp: 't', level: 'info', message });
const texts = (entries: LogEntry[]) => linesOf(entries).map((l) => `${l.level}:${l.text}`);

describe('the log as lines', () => {
  it('joins a line the output wrote in pieces', () => {
    expect(texts([out('out-4'), out('2\n')])).toEqual(['output:out-42']);
  });

  it('keeps a chunk of only a line ending: it ends the open line, or is an empty line', () => {
    expect(texts([out('a'), out('\n'), out('\n'), out('b\n')])).toEqual(['output:a', 'output:', 'output:b']);
  });

  it('keeps a chunk of only spaces as part of its line', () => {
    expect(texts([out('   '), out('\n'), out('x\n')])).toEqual(['output:   ', 'output:x']);
  });

  it('puts any other entry on a line of its own, ending the open line of output', () => {
    expect(texts([out('half'), info('Executing'), out('rest\n')])).toEqual(['output:half', 'info:Executing', 'output:rest']);
  });

  it('says which line goes on, for a reader that shows lines as they come', () => {
    const joiner = new LineJoiner();
    const first = joiner.push(out('ab'));
    expect(joiner.open).toBe(true);
    const next = joiner.push(out('c\nd'));
    expect(next.continued).toBe(first.added[0]);
    expect(next.continued?.text).toBe('abc');
    expect(next.added.map((l) => l.text)).toEqual(['d']);
    expect(joiner.push(out('\n')).continued?.text).toBe('d');
    expect(joiner.open).toBe(false);
  });
});
