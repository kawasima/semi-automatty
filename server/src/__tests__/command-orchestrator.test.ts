import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CommandOrchestrator } from '../command-orchestrator.js';
import { PromptDetector } from '../prompt-detector.js';
import type { ShellProvider } from '../shell-provider.js';
import type { ServerMessage } from '../../../shared/protocol.js';
import { Logger } from '../logger.js';

const QUIET_MS = 100;
const TIMEOUT_MS = 30_000;

const CLEAR_LINE = '\x05\x15';

/** A shell that records what the run writes to it, sorted by intent. */
function createMockShell() {
  const write = vi.fn<(data: string | Buffer) => void>();
  const writes = () => write.mock.calls.map(([d]) => String(d));
  return {
    write,
    resize: vi.fn(),
    disconnect: vi.fn(),
    /** Commands typed for review, each on a line cleared first. */
    typed: () => writes().filter((w) => w.startsWith(CLEAR_LINE) && w.length > CLEAR_LINE.length).map((w) => w.slice(CLEAR_LINE.length)),
    /** Lines sent with Enter: '' approves a typed command, anything else is a password. */
    sent: () => writes().filter((w) => w.endsWith('\n')).map((w) => w.slice(0, -1)),
    /** How often the line was cleared without typing (skip, abort). */
    cleared: () => writes().filter((w) => w === CLEAR_LINE).length,
  } satisfies ShellProvider & Record<string, unknown>;
}

function setup(promptPattern?: string) {
  const shell = createMockShell();
  const detector = new PromptDetector(promptPattern, QUIET_MS);
  const messages: ServerMessage[] = [];
  const orchestrator = new CommandOrchestrator(shell, detector, (m) => messages.push(m), new Logger(), {
    promptTimeoutMs: TIMEOUT_MS,
  });
  /** Shell output, followed by the quiet period that lets it be judged. */
  const output = (text: string) => {
    detector.push(text);
    vi.advanceTimersByTime(QUIET_MS);
  };
  const of = <T extends ServerMessage['type']>(type: T) =>
    messages.filter((m): m is Extract<ServerMessage, { type: T }> => m.type === type);
  const lastState = () => of('state-update').at(-1)!.state;
  return { orchestrator, shell, detector, messages, output, of, lastState };
}

/** Starts `commands` and answers the first prompt. */
function started(commands: string, promptPattern?: string) {
  const t = setup(promptPattern);
  t.orchestrator.start(commands);
  t.output('$ ');
  return t;
}

describe('CommandOrchestrator', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  describe('waiting for the first prompt', () => {
    it('starts commands once the prompt is shown and output is quiet', () => {
      const { orchestrator, shell, detector, of } = setup();
      orchestrator.start('echo hello');
      expect(orchestrator.currentPhase).toBe('running');
      detector.push('$ ');
      expect(shell.typed()).toEqual([]); // still arriving
      vi.advanceTimersByTime(QUIET_MS);
      expect(shell.typed()).toContain('echo hello');
      expect(of('prompt-confirm')).toHaveLength(1);
    });

    it('does not take a prompt-like line for the prompt while more output follows', () => {
      const { orchestrator, shell, detector } = setup();
      orchestrator.start('echo hello');
      detector.push('$ ');
      vi.advanceTimersByTime(QUIET_MS - 10);
      detector.push('Last login: today\n');
      vi.advanceTimersByTime(QUIET_MS);
      expect(shell.typed()).toEqual([]);
    });

    it('uses a prompt that was printed before start', () => {
      const { orchestrator, shell, output } = setup();
      output('Welcome\r\n$ ');
      orchestrator.start('echo hello');
      expect(shell.typed()).toContain('echo hello');
    });

    it('ignores a prompt that is no longer the end of the output', () => {
      const { orchestrator, shell, output } = setup();
      output('$ \r\nThis system will reboot in 5 minutes\r\n');
      orchestrator.start('echo hello');
      vi.advanceTimersByTime(QUIET_MS);
      expect(shell.typed()).toEqual([]);
    });

    it('starts only once, however often output goes quiet', () => {
      const { orchestrator, shell, output } = setup();
      orchestrator.start('echo hello');
      output('$ ');
      output('');
      vi.advanceTimersByTime(TIMEOUT_MS);
      expect(shell.typed()).toHaveLength(1);
    });

    it('rejects a second start', () => {
      const { orchestrator, shell, output, of } = started('echo hello');
      orchestrator.start('echo other');
      output('$ ');
      expect(of('error').at(-1)?.message).toBe('The run has already started');
      expect(shell.typed()).toHaveLength(1);
    });

    it('asks the operator, instead of typing, when no prompt appears in time', () => {
      const { orchestrator, shell, of } = setup();
      orchestrator.start('echo hello');
      vi.advanceTimersByTime(TIMEOUT_MS);
      expect(shell.typed()).toEqual([]);
      const [unresolved] = of('prompt-unresolved');
      expect(unresolved).toMatchObject({ index: null, expecting: 'shell-prompt', waitedMs: TIMEOUT_MS });

      orchestrator.resolve(unresolved.step, 'completed');
      expect(shell.typed()).toContain('echo hello');
    });

    it('still starts if the prompt appears after the timeout', () => {
      const { orchestrator, shell, output } = setup();
      orchestrator.start('echo hello');
      vi.advanceTimersByTime(TIMEOUT_MS);
      output('$ ');
      expect(shell.typed()).toContain('echo hello');
    });

    it('stops the run when the operator gives up on the first prompt', () => {
      const { orchestrator, shell, of } = setup();
      orchestrator.start('echo hello');
      vi.advanceTimersByTime(TIMEOUT_MS);
      orchestrator.resolve(of('prompt-unresolved')[0].step, 'failed');
      expect(orchestrator.currentPhase).toBe('failed');
      expect(shell.typed()).toEqual([]);
    });
  });

  describe('prompt recognition', () => {
    it.each([
      ['CSI colors', '\x1b[32muser@host\x1b[0m:\x1b[34m~\x1b[0m$ '],
      ['an OSC title', '\x1b]0;user@host:~\x07user@host:~$ '],
      ['private mode CSI', '\x1b[?2004huser@host:~$ '],
      ['a fish right-prompt drawn with \\r', 'kawasima@host ~> \r                              (base)\n'],
      ['OSC 133 markers', '\x1b]133;A\x07kawasima@host ~> \x1b]133;B\x07'],
    ])('recognizes a prompt with %s', (_name, prompt) => {
      const { orchestrator, output, of } = setup();
      orchestrator.start('echo hello');
      output(prompt);
      expect(of('prompt-confirm')).toHaveLength(1);
    });

    it('uses a custom pattern', () => {
      const { orchestrator, output, of } = setup('mysql>\\s*$');
      orchestrator.start('SELECT 1;');
      output('$ ');
      expect(of('prompt-confirm')).toHaveLength(0);
      output('mysql> ');
      expect(of('prompt-confirm')).toHaveLength(1);
    });

    it('rejects an invalid pattern before anything starts', () => {
      expect(() => new PromptDetector('(')).toThrow(/Invalid prompt pattern/);
    });
  });

  describe('approval', () => {
    it('collects comments and skips empty lines', () => {
      const { of } = started('# section\n\necho hello');
      expect(of('prompt-confirm')[0]).toMatchObject({ command: { content: 'echo hello' }, comments: ['section'] });
    });

    it('runs the command approved for its step', () => {
      const { orchestrator, shell, of, lastState } = started('echo hello');
      orchestrator.confirm(of('prompt-confirm')[0].step);
      expect(shell.sent()).toEqual(['']);
      expect(lastState().commands[0].status).toBe('executing');
    });

    it('rejects an answer for another step and does nothing', () => {
      const { orchestrator, shell, of } = started('echo hello');
      const step = of('prompt-confirm')[0].step;
      orchestrator.confirm(step + 1);
      expect(shell.sent()).toEqual([]);
      expect(of('error').at(-1)?.message).toMatch(new RegExp(`step ${step} is pending`));
    });

    it('accepts one approval per step: a repeated answer cannot approve the next command', () => {
      const { orchestrator, shell, output, of } = started('echo one\necho two');
      const first = of('prompt-confirm')[0].step;
      orchestrator.confirm(first);
      output('one\r\n$ ');
      expect(of('prompt-confirm')).toHaveLength(2);
      orchestrator.confirm(first); // late duplicate (second click, key repeat, gesture)
      expect(shell.sent()).toHaveLength(1);
      expect(of('error')).toHaveLength(1);
    });

    it('rejects skip while a command is running', () => {
      const { orchestrator, shell, of } = started('echo one\necho two');
      const step = of('prompt-confirm')[0].step;
      orchestrator.confirm(step);
      orchestrator.skip(step);
      expect(shell.cleared()).toBe(0);
      expect(shell.typed()).toHaveLength(1);
    });

    it('skip clears the typed command and moves on', () => {
      const { orchestrator, shell, of, lastState } = started('echo one\necho two');
      orchestrator.skip(of('prompt-confirm')[0].step);
      expect(shell.cleared()).toBe(1);
      expect(shell.typed().at(-1)).toBe('echo two');
      expect(lastState().commands[0].status).toBe('skipped');
    });

    it('blocks terminal input only while a typed command awaits approval', () => {
      const { orchestrator, output, of } = setup();
      expect(orchestrator.acceptsTerminalInput()).toBe(true);
      orchestrator.start('echo hello');
      output('$ ');
      expect(orchestrator.acceptsTerminalInput()).toBe(false);
      orchestrator.confirm(of('prompt-confirm')[0].step);
      expect(orchestrator.acceptsTerminalInput()).toBe(true);
    });
  });

  describe('end of a command', () => {
    it('completes when the prompt returns, without claiming an exit status', () => {
      const { orchestrator, output, of, lastState } = started('echo hello');
      orchestrator.confirm(of('prompt-confirm')[0].step);
      output('hello\r\n$ ');
      expect(of('command-complete')[0]).toEqual({
        type: 'command-complete',
        index: 0,
        outcome: { result: 'completed', basis: 'shell-prompt' },
      });
      expect(lastState().phase).toBe('completed');
      expect(of('session-complete')).toHaveLength(1);
    });

    it('does not take the prompt shown before Enter for the end of the command', () => {
      const { orchestrator, of } = started('sleep 100');
      orchestrator.confirm(of('prompt-confirm')[0].step);
      vi.advanceTimersByTime(QUIET_MS * 5);
      expect(of('command-complete')).toHaveLength(0);
    });

    it('does not type the next command when the end was not observed', () => {
      const { orchestrator, shell, of, lastState } = started('sleep 100\necho next');
      orchestrator.confirm(of('prompt-confirm')[0].step);
      vi.advanceTimersByTime(TIMEOUT_MS);
      expect(of('prompt-unresolved')[0]).toMatchObject({ index: 0 });
      expect(lastState().commands[0].status).toBe('unresolved');
      expect(shell.typed()).toHaveLength(1);
      expect(orchestrator.acceptsTerminalInput()).toBe(true);
    });

    it('records the operator as the basis when they mark it completed', () => {
      const { orchestrator, shell, of } = started('sleep 100\necho next');
      orchestrator.confirm(of('prompt-confirm')[0].step);
      vi.advanceTimersByTime(TIMEOUT_MS);
      orchestrator.resolve(of('prompt-unresolved')[0].step, 'completed');
      expect(of('command-complete')[0].outcome).toEqual({ result: 'completed', basis: 'operator' });
      expect(shell.typed().at(-1)).toBe('echo next');
    });

    it('stops the run when the operator marks it failed', () => {
      const { orchestrator, shell, of, lastState } = started('false-ish\necho next');
      orchestrator.confirm(of('prompt-confirm')[0].step);
      vi.advanceTimersByTime(TIMEOUT_MS);
      orchestrator.resolve(of('prompt-unresolved')[0].step, 'failed');
      expect(lastState().phase).toBe('failed');
      expect(lastState().commands[0]).toMatchObject({ status: 'failed', outcome: { result: 'failed', basis: 'operator' } });
      expect(shell.typed()).toHaveLength(1);
    });

    it('completes by prompt if it returns after the timeout, and rejects the stale decision', () => {
      const { orchestrator, output, of } = started('sleep 40');
      orchestrator.confirm(of('prompt-confirm')[0].step);
      vi.advanceTimersByTime(TIMEOUT_MS);
      output('$ ');
      expect(of('command-complete')[0].outcome.basis).toBe('shell-prompt');
      orchestrator.resolve(of('prompt-unresolved')[0].step, 'failed');
      expect(orchestrator.currentPhase).toBe('completed');
    });
  });

  describe('a password line is input to the command before it', () => {
    const LIST = 'sudo true\n# the sudo password\n*****\necho after';
    const asked = (t: ReturnType<typeof started>) => {
      t.orchestrator.confirm(t.of('prompt-confirm')[0].step);
      t.output('[sudo] password for operator: ');
      return t.of('prompt-password')[0];
    };

    it('asks when the running command shows a password prompt, then watches the same command', () => {
      const t = started(LIST);
      const prompt = asked(t);
      expect(prompt).toMatchObject({ command: { lineNumber: 3 }, comments: ['the sudo password'] });
      expect(t.of('command-complete')).toHaveLength(0);
      expect(t.lastState().commands[0].status).toBe('executing');
      expect(t.orchestrator.acceptsTerminalInput()).toBe(false);

      t.orchestrator.confirm(prompt.step); // the command path cannot answer it
      expect(t.shell.sent()).toEqual(['']);
      t.orchestrator.confirmPassword(prompt.step, 'secret');
      expect(t.shell.sent()).toEqual(['', 'secret']);
      expect(t.of('command-complete')).toHaveLength(0);

      t.output('\r\n$ ');
      expect(t.of('command-complete')[0]).toMatchObject({ index: 0, outcome: { result: 'completed', basis: 'shell-prompt' } });
      expect(t.lastState().commands.map((c) => c.status)).toEqual(['completed', 'pending', 'completed', 'confirming']);
      expect(t.shell.typed().at(-1)).toBe('echo after');
    });

    it('does not take the earlier password prompt for a second one', () => {
      const t = started('su -c true\n*****\n*****');
      t.orchestrator.confirmPassword(asked(t).step, 'one');
      vi.advanceTimersByTime(QUIET_MS * 3);
      expect(t.of('prompt-password')).toHaveLength(1);
      t.output('\r\nSorry, try again.\r\nPassword: ');
      t.orchestrator.confirmPassword(t.of('prompt-password')[1].step, 'two');
      expect(t.shell.sent()).toEqual(['', 'one', 'two']);
    });

    it('skips the password lines of a command that ends without asking', () => {
      const t = started(LIST);
      t.orchestrator.confirm(t.of('prompt-confirm')[0].step);
      t.output('\r\n$ ');
      expect(t.of('prompt-password')).toHaveLength(0);
      expect(t.lastState().commands[2].status).toBe('skipped');
      expect(t.shell.sent()).toEqual(['']);
      expect(t.shell.typed().at(-1)).toBe('echo after');
    });

    describe('when the command stops asking before the password is answered', () => {
      it('withdraws the request and goes on with the command once the prompt returns', () => {
        const t = started(LIST);
        const prompt = asked(t);
        t.output('\r\nsudo: timed out reading password\r\n$ ');
        expect(t.of('decision-withdrawn')).toEqual([expect.objectContaining({ step: prompt.step })]);
        expect(t.of('command-complete')[0]).toMatchObject({ index: 0, outcome: { basis: 'shell-prompt' } });
        expect(t.lastState().commands[2].status).toBe('skipped');

        t.orchestrator.confirmPassword(prompt.step, 'secret');
        expect(t.shell.sent()).toEqual(['']);
        expect(t.of('error').at(-1)!.message).toMatch(new RegExp(`step ${prompt.step}`));
        expect(t.shell.typed().at(-1)).toBe('echo after');
      });

      it('withdraws the request while the command is still printing, and asks again if it asks again', () => {
        const t = started(LIST);
        const first = asked(t);
        t.output('\r\nSorry, try again.\r\n');
        expect(t.of('decision-withdrawn')).toHaveLength(1);
        expect(t.orchestrator.acceptsTerminalInput()).toBe(true);
        expect(t.lastState().commands[2].status).toBe('pending');
        t.output('[sudo] password for operator: ');
        const second = t.of('prompt-password')[1];
        expect(second.step).not.toBe(first.step);
        t.orchestrator.confirmPassword(first.step, 'stale');
        t.orchestrator.confirmPassword(second.step, 'secret');
        expect(t.shell.sent()).toEqual(['', 'secret']);
      });

      it('does not send an answer that arrives after new output, before it went quiet', () => {
        const t = started(LIST);
        const prompt = asked(t);
        t.shell.write.mockClear();
        t.detector.push('\r\nsudo: timed out reading password\r\n$ '); // not quiet yet
        t.orchestrator.confirmPassword(prompt.step, 'secret');
        expect(t.shell.sent()).toEqual([]);
        expect(t.of('decision-withdrawn')).toHaveLength(1);
        vi.advanceTimersByTime(QUIET_MS);
        expect(t.of('command-complete')[0].index).toBe(0);
        expect(t.shell.sent()).toEqual([]);
      });
    });

    it('skipping the password sends nothing and keeps watching the command', () => {
      const t = started(LIST);
      t.orchestrator.skip(asked(t).step);
      expect(t.shell.sent()).toEqual(['']);
      expect(t.of('prompt-confirm')).toHaveLength(1);
      expect(t.orchestrator.acceptsTerminalInput()).toBe(true);
      vi.advanceTimersByTime(QUIET_MS * 3); // the old password prompt is still the last line
      expect(t.of('command-complete')).toHaveLength(0);
      t.output('typed by hand\r\n$ ');
      expect(t.of('command-complete')[0].index).toBe(0);
      expect(t.shell.typed().at(-1)).toBe('echo after');
    });

    it('skipping the command skips its password lines', () => {
      const t = started(LIST);
      t.orchestrator.skip(t.of('prompt-confirm')[0].step);
      expect(t.lastState().commands.map((c) => c.status)).toEqual(['skipped', 'pending', 'skipped', 'confirming']);
      expect(t.of('prompt-password')).toHaveLength(0);
    });

    it('asks the operator when neither prompt appears, and still asks for a late password prompt', () => {
      const t = started(LIST);
      t.orchestrator.confirm(t.of('prompt-confirm')[0].step);
      vi.advanceTimersByTime(TIMEOUT_MS);
      expect(t.of('prompt-unresolved')[0]).toMatchObject({ index: 0, expecting: 'password-prompt' });
      t.output('Password: ');
      expect(t.of('prompt-password')).toHaveLength(1);
    });

    it('refuses a password line with no command above it', () => {
      const t = setup();
      t.orchestrator.start('# first\n*****\necho x');
      expect(t.orchestrator.currentPhase).toBe('failed');
      expect(t.of('error')[0].message).toBe('Line 2: ***** must follow the command that asks for the password');
      t.output('$ ');
      expect(t.shell.typed()).toEqual([]);
    });
  });

  it('types each command on a cleared line, so earlier keystrokes cannot join it', () => {
    const { shell } = started('echo hello');
    expect(shell.write).toHaveBeenCalledWith('\x05\x15echo hello');
  });

  describe('abort and dispose', () => {
    it('clears the typed command and accepts nothing afterwards', () => {
      const { orchestrator, shell, output, of } = started('echo hello');
      const step = of('prompt-confirm')[0].step;
      orchestrator.abort();
      expect(shell.cleared()).toBe(1);
      expect(orchestrator.currentPhase).toBe('aborted');
      orchestrator.confirm(step);
      output('$ ');
      expect(shell.sent()).toEqual([]);
    });

    it('stops its timers', () => {
      const { orchestrator, messages } = setup();
      orchestrator.start('echo hello');
      orchestrator.dispose();
      const count = messages.length;
      vi.advanceTimersByTime(TIMEOUT_MS * 2);
      expect(messages).toHaveLength(count);
    });
  });
});
