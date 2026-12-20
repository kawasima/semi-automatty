// Reads a shell's output, as a terminal does, into the text it shows and the
// OSC strings it carries.
//
// The output arrives in chunks cut anywhere: inside a UTF-8 character, inside
// an escape sequence, inside an OSC string. What a chunk ends in the middle
// of is kept until the next one completes it, so a reader of the text never
// sees half a character or half a sequence, and an OSC string is handed over
// whole or not at all. The bytes of a character a chunk ends inside of are
// held here, and only here: what is held is what is unfinished. Bytes that
// cannot begin a character are not held; decoding gives U+FFFD for them.
//
// Escape sequences other than OSC strings (cursor movement, colours, modes,
// DCS and the like) are consumed and dropped: they change how the text is
// drawn, and the readers here read only the text. C0 controls other than tab,
// line feed and carriage return are dropped as well.

export type Piece = { kind: 'text'; text: string } | { kind: 'osc'; payload: string };

type State =
  | 'ground'
  /** After ESC. */
  | 'escape'
  /** After ESC and an intermediate byte, as in ESC ( B. */
  | 'escape-intermediate'
  | 'csi'
  | 'osc'
  /** An ESC inside an OSC string: ST if a backslash follows. */
  | 'osc-escape'
  /** DCS, SOS, PM or APC: a string ended by ST, dropped whole. */
  | 'string'
  | 'string-escape';

const ESC = '\x1b';
const BEL = '\x07';
/** CAN and SUB cancel the sequence in progress. */
const CANCEL = new Set(['\x18', '\x1a']);
/**
 * Longer than any OSC a reader here asks for. A longer one (a terminal title,
 * a hyperlink, an image) is still consumed to its end, but not kept.
 */
const OSC_MAX = 4096;

export class TerminalStream {
  private state: State = 'ground';
  private osc = '';
  private oscTooLong = false;
  /** The first bytes of a character the output so far ends inside of. */
  private heldBytes: Buffer = Buffer.alloc(0);

  /** Whether the output so far ends inside an escape sequence or a character. */
  get unfinished(): boolean {
    return this.state !== 'ground' || this.heldBytes.length > 0;
  }

  /** The pieces `data` completes, in the order the terminal would meet them. */
  push(data: Buffer): Piece[] {
    const pieces: Piece[] = [];
    let text = '';
    const flushText = () => {
      if (text) pieces.push({ kind: 'text', text });
      text = '';
    };
    const bytes = this.heldBytes.length > 0 ? Buffer.concat([this.heldBytes, data]) : data;
    const end = bytes.length - unfinishedCharLength(bytes);
    this.heldBytes = Buffer.from(bytes.subarray(end));
    for (const ch of bytes.toString('utf8', 0, end)) {
      switch (this.state) {
        case 'ground':
          if (ch === ESC) this.state = 'escape';
          else if (ch === '\x9b') this.state = 'csi';
          else if (ch === '\x9d') this.startOsc();
          else if (ch === '\x90' || ch === '\x98' || ch === '\x9e' || ch === '\x9f') this.state = 'string';
          else if (shown(ch)) text += ch;
          break;
        case 'escape':
          this.escape(ch);
          break;
        case 'escape-intermediate':
          if (ch === ESC) this.state = 'escape';
          else if (CANCEL.has(ch) || (ch >= '\x30' && ch <= '\x7e')) this.state = 'ground';
          break;
        case 'csi':
          if (ch === ESC) this.state = 'escape';
          else if (CANCEL.has(ch) || (ch >= '\x40' && ch <= '\x7e')) this.state = 'ground';
          break;
        case 'osc':
          if (ch === BEL || ch === '\x9c') {
            flushText();
            this.endOsc(pieces);
          } else if (ch === ESC) {
            this.state = 'osc-escape';
          } else if (CANCEL.has(ch)) {
            this.state = 'ground';
          } else if (this.osc.length < OSC_MAX) {
            this.osc += ch;
          } else {
            this.oscTooLong = true;
          }
          break;
        case 'osc-escape':
          if (ch === '\\') {
            flushText();
            this.endOsc(pieces);
          } else {
            // ESC that is not the start of ST ends the string unfinished, and starts a sequence of its own.
            this.escape(ch);
          }
          break;
        case 'string':
          if (ch === ESC) this.state = 'string-escape';
          else if (ch === '\x9c' || CANCEL.has(ch)) this.state = 'ground';
          break;
        case 'string-escape':
          if (ch === '\\') this.state = 'ground';
          else this.escape(ch);
          break;
      }
    }
    flushText();
    return pieces;
  }

  /** `ch` follows an ESC. */
  private escape(ch: string): void {
    if (ch === '[') this.state = 'csi';
    else if (ch === ']') this.startOsc();
    else if (ch === 'P' || ch === 'X' || ch === '^' || ch === '_') this.state = 'string';
    else if (ch === ESC) this.state = 'escape';
    else if (ch >= '\x20' && ch <= '\x2f') this.state = 'escape-intermediate';
    else if (CANCEL.has(ch) || (ch >= '\x30' && ch <= '\x7e')) this.state = 'ground';
    // Any other control is executed inside the sequence, and the sequence goes on.
    else this.state = 'escape';
  }

  private startOsc(): void {
    this.state = 'osc';
    this.osc = '';
    this.oscTooLong = false;
  }

  private endOsc(pieces: Piece[]): void {
    if (!this.oscTooLong) pieces.push({ kind: 'osc', payload: this.osc });
    this.state = 'ground';
    this.osc = '';
  }
}

/** Whether a character outside a sequence is part of the text. */
function shown(ch: string): boolean {
  if (ch === '\t' || ch === '\n' || ch === '\r') return true;
  const code = ch.codePointAt(0)!;
  return !(code < 0x20 || code === 0x7f || (code >= 0x80 && code < 0xa0));
}

/**
 * How many bytes at the end of `bytes` begin a UTF-8 character that is not
 * complete yet: a lead byte (C2-F4) followed by fewer continuation bytes than
 * it calls for. 0 when the bytes end with a complete character, or with
 * bytes no character continues from.
 */
function unfinishedCharLength(bytes: Buffer): number {
  for (let back = 1; back <= Math.min(3, bytes.length); back++) {
    const byte = bytes[bytes.length - back];
    if (byte >= 0x80 && byte <= 0xbf) continue; // a continuation byte: the lead is further back
    const need = byte >= 0xc2 && byte <= 0xdf ? 2 : byte >= 0xe0 && byte <= 0xef ? 3 : byte >= 0xf0 && byte <= 0xf4 ? 4 : 0;
    return back < need ? back : 0;
  }
  return 0;
}
