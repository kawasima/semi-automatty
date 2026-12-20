import { describe, it, expect } from 'vitest';
import { TerminalStream, type Piece } from '../terminal-stream.js';

/** What `chunks` read in order come to: the text joined, and every OSC string. */
function read(chunks: Buffer[]): { text: string; osc: string[] } {
  const stream = new TerminalStream();
  const pieces: Piece[] = chunks.flatMap((c) => stream.push(c));
  return {
    text: pieces.flatMap((p) => (p.kind === 'text' ? [p.text] : [])).join(''),
    osc: pieces.flatMap((p) => (p.kind === 'osc' ? [p.payload] : [])),
  };
}

/** `bytes` cut at every pair of positions, so each piece of it is met split in two and in three. */
function everyCut(bytes: Buffer): Buffer[][] {
  const cuts: Buffer[][] = [[bytes]];
  for (let i = 1; i < bytes.length; i++) {
    for (let j = i; j < bytes.length; j++) {
      cuts.push([bytes.subarray(0, i), bytes.subarray(i, j), bytes.subarray(j)]);
    }
  }
  return cuts;
}

describe('TerminalStream', () => {
  // Each kind of sequence a shell writes, characters of two, three and four
  // bytes, and bytes that are not UTF-8: one that begins no character, and a
  // lead byte that no continuation byte follows.
  const SAMPLE = Buffer.concat([
    Buffer.from(
      'é\x1b[1;32mgrün\x1b[0m\r\n' +
        '\x1b]0;title\x07\x1b]6973;ab;-12\x1b\\' +
        '\x1b(B\x1b=\x1bP1$r\x1b\\日本\x1b[?2004h',
    ),
    Buffer.from([0xff, 0xe0, 0x41]),
    Buffer.from('😀$ '),
  ]);
  const EXPECTED = { text: 'égrün\r\n日本\ufffd\ufffdA😀$ ', osc: ['0;title', '6973;ab;-12'] };

  it('separates the text from the OSC strings and drops the other sequences', () => {
    expect(read([SAMPLE])).toEqual(EXPECTED);
  });

  it('reads the same wherever the output is cut', () => {
    for (const chunks of everyCut(SAMPLE)) expect(read(chunks)).toEqual(EXPECTED);
  });

  it('drops C0 controls other than tab, line feed and carriage return', () => {
    expect(read([Buffer.from('a\x07b\x08c\td\x7f\n')]).text).toBe('abc\td\n');
  });

  it('ends an OSC string at the 8-bit ST and drops the 8-bit CSI', () => {
    expect(read([Buffer.from('\u009d6973;ab;0\u009c\u009b31mx')])).toEqual({ text: 'x', osc: ['6973;ab;0'] });
  });

  it('drops an OSC string cancelled by CAN, and one cut short by another sequence', () => {
    expect(read([Buffer.from('\x1b]6973;ab;0\x18a\x1b]6973;ab;1\x1b[mb')])).toEqual({ text: 'ab', osc: [] });
  });

  it('consumes an OSC string longer than any it keeps, and keeps reading after it', () => {
    const long = `\x1b]8;;${'x'.repeat(10_000)}\x07`;
    expect(read([Buffer.from(`${long}a\x1b]6973;ab;0\x07`)])).toEqual({ text: 'a', osc: ['6973;ab;0'] });
  });
});

describe('TerminalStream.unfinished', () => {
  /** Whether the stream holds something unfinished after each of `chunks`. */
  const after = (...chunks: (string | number[])[]) => {
    const stream = new TerminalStream();
    return chunks.map((c) => {
      stream.push(Buffer.from(c));
      return stream.unfinished;
    });
  };
  const SMILE = [...Buffer.from('😀')];

  it('is set inside an escape sequence or an OSC string, and cleared at its end', () => {
    expect(after('$ \x1b', '[', 'K')).toEqual([true, true, false]);
    expect(after('\x1b]0;t', '\x1b', '\\')).toEqual([true, true, false]);
  });

  it('is set inside a character, however its bytes are cut', () => {
    expect(after(SMILE.slice(0, 1), SMILE.slice(1, 2), SMILE.slice(2))).toEqual([true, true, false]);
    expect(after(SMILE.slice(0, 3), SMILE.slice(3))).toEqual([true, false]);
    expect(after([...Buffer.from('é')].slice(0, 1), [...Buffer.from('é')].slice(1))).toEqual([true, false]);
  });

  it('is clear after bytes that begin no character, which decode to U+FFFD at once', () => {
    for (const byte of [0xff, 0xf8, 0xf5, 0xc0, 0x80]) expect(after([byte])).toEqual([false]);
    expect(after([0xe0], 'A')).toEqual([true, false]);
  });

  it('is clear between pieces', () => {
    expect(after('$ ', '\x1b[0m', '日本')).toEqual([false, false, false]);
  });
});
