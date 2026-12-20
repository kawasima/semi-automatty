import type { PromptKind } from '../../shared/types.js';

// Decides whether the shell is waiting for input, from its output.
//
// The answer is only as good as text matching can be: a prompt is a line the
// shell prints, and a command can print the same text. Two rules keep the
// guess tied to the current state of the shell:
//
// - Only the end of the output counts. A prompt printed earlier says nothing
//   about now; the last non-empty line must be the prompt.
// - Nothing is decided while output is still arriving. The check runs once the
//   output has been quiet for `quietMs`, so a line that merely looks like a
//   prompt in the middle of a burst is not taken for one.
//
// The same detector serves the first prompt after connecting, the prompt
// that ends each command, and the password prompt a command shows before a
// password step.

const DEFAULT_PATTERN = /[$#>%]\s*$/;
/** sudo, su, ssh, passwd and the like: "Password:", "[sudo] password for x:", "x@y's password:". */
const PASSWORD_PATTERN = /(password|passphrase|パスワード)[^\n]*[:：]\s*$/i;
const DEFAULT_QUIET_MS = 100;
/** Enough for the last lines of output; earlier output is irrelevant. */
const TAIL_LIMIT = 4096;

export class PromptDetector {
  private readonly pattern: RegExp;
  private tail = '';
  private quietTimer: ReturnType<typeof setTimeout> | null = null;
  private quiet = true;
  private unfinished = false;
  /** Called each time output goes quiet. */
  onQuiet: (() => void) | null = null;

  /** Throws for an invalid pattern, before any resource is acquired. */
  constructor(pattern?: string, private readonly quietMs = DEFAULT_QUIET_MS) {
    try {
      this.pattern = pattern ? new RegExp(pattern) : DEFAULT_PATTERN;
    } catch (err) {
      throw new Error(`Invalid prompt pattern ${JSON.stringify(pattern)}: ${(err as Error).message}`);
    }
  }

  /**
   * A chunk of output arrived: `text` is what it showed (see
   * TerminalStream), possibly nothing, and `unfinished` says whether it ended
   * inside an escape sequence or a character. Any chunk restarts the quiet
   * period, whether it showed text or only moved the cursor; and output that
   * ended unfinished is not at a prompt, however quiet it is.
   */
  output(text: string, unfinished = false): void {
    this.tail = (this.tail + text).slice(-TAIL_LIMIT);
    this.unfinished = unfinished;
    this.quiet = false;
    if (this.quietTimer) clearTimeout(this.quietTimer);
    this.quietTimer = setTimeout(() => {
      this.quietTimer = null;
      this.quiet = true;
      this.onQuiet?.();
    }, this.quietMs);
  }

  /** Forgets the output so far: only what the shell prints next counts. */
  reset(): void {
    this.tail = '';
  }

  /** True when output is quiet and ends with a prompt of this kind. */
  atPrompt(kind: PromptKind = 'shell-prompt'): boolean {
    const pattern = kind === 'shell-prompt' ? this.pattern : PASSWORD_PATTERN;
    return this.quiet && !this.unfinished && endsWithPrompt(this.tail, pattern);
  }

  dispose(): void {
    if (this.quietTimer) clearTimeout(this.quietTimer);
    this.quietTimer = null;
    this.onQuiet = null;
  }
}

/**
 * Whether the last non-empty line matches the prompt pattern. A line can
 * consist of several \r-separated segments: shells like fish draw a
 * right-prompt or status marker over the same line, so any segment of that
 * last line may be the prompt.
 */
export function endsWithPrompt(text: string, pattern: RegExp): boolean {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const segments = lines[i].split('\r').map((s) => s.trim()).filter((s) => s.length > 0);
    if (segments.length === 0) continue;
    return segments.some((s) => pattern.test(s));
  }
  return false;
}
