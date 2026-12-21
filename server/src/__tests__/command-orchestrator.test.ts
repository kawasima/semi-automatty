import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CommandOrchestrator } from '../command-orchestrator.js';
import { PromptDetector } from '../prompt-detector.js';
import type { ShellProvider } from '../shell-provider.js';
import type { ServerMessage } from '../../../shared/protocol.js';
import { Logger } from '../logger.js';
import { ExitStatusReader } from '../exit-status.js';
import { STATUS_OSC } from '../shell-integration.js';
import { TerminalStream } from '../terminal-stream.js';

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

function setup(promptPattern?: string, exitStatus: ExitStatusReader | null = null) {
  const shell = createMockShell();
  const detector = new PromptDetector(promptPattern, QUIET_MS);
  const messages: ServerMessage[] = [];
  const orchestrator = new CommandOrchestrator(shell, detector, (m) => messages.push(m), new Logger((entry) => messages.push({ type: 'log', entry })), {
    promptTimeoutMs: TIMEOUT_MS,
    exitStatus,
  });
  const stream = new TerminalStream();
  /** Shell output, read as the session reads it, followed by the quiet period that lets it be judged. */
  const output = (text: string) => {
    let shown = '';
    for (const piece of stream.push(Buffer.from(text))) {
      if (piece.kind === 'osc') exitStatus?.push(piece.payload);
      else shown += piece.text;
    }
    detector.output(shown, stream.unfinished);
    vi.advanceTimersByTime(QUIET_MS);
  };
  const of = <T extends ServerMessage['type']>(type: T) =>
    messages.filter((m): m is Extract<ServerMessage, { type: T }> => m.type === type);
  const lastState = () => of('state-update').at(-1)!.state;
  return { orchestrator, shell, detector, messages, output, of, lastState };
}

/** What the log says at level error: why a run failed. */
function errorLogs(of: ReturnType<typeof setup>['of']): string[] {
  return of('log').filter((m) => m.entry.level === 'error').map((m) => m.entry.message);
}

/** Starts `commands` and answers the first prompt. */
function started(commands: string, promptPattern?: string) {
  const t = setup(promptPattern);
  t.orchestrator.start(commands, 'list');
  t.output('$ ');
  return t;
}

describe('CommandOrchestrator', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  describe('waiting for the first prompt', () => {
    it('starts commands once the prompt is shown and output is quiet', () => {
      const { orchestrator, shell, detector, of } = setup();
      orchestrator.start('echo hello', 'hello');
      expect(orchestrator.currentPhase).toBe('running');
      detector.output('$ ');
      expect(shell.typed()).toEqual([]); // still arriving
      vi.advanceTimersByTime(QUIET_MS);
      expect(shell.typed()).toContain('echo hello');
      expect(of('prompt-confirm')).toHaveLength(1);
    });

    it('counts output that only moves the cursor as output, not as quiet', () => {
      const { orchestrator, shell, detector } = setup();
      orchestrator.start('echo hello', 'hello');
      detector.output('$ ');
      vi.advanceTimersByTime(QUIET_MS - 10);
      detector.output('');
      vi.advanceTimersByTime(QUIET_MS - 10);
      expect(shell.typed()).toEqual([]);
      vi.advanceTimersByTime(10);
      expect(shell.typed()).toEqual(['echo hello']);
    });

    it('does not take a prompt for one while the output ends inside a sequence', () => {
      const { orchestrator, shell, output } = setup();
      orchestrator.start('echo hello', 'hello');
      output('$ \x1b[');
      expect(shell.typed()).toEqual([]);
      output('K');
      expect(shell.typed()).toEqual(['echo hello']);
    });

    it('does not take a prompt from before the operator pressed Enter', () => {
      const { orchestrator, shell, output } = setup();
      output('$ ');
      orchestrator.terminalInput(Buffer.from('make\r'));
      orchestrator.start('echo hello', 'hello');
      expect(shell.typed()).toEqual([]);
      output('make\r\nbuilding\r\n$ ');
      expect(shell.typed()).toEqual(['echo hello']);
    });

    it('does not take a prompt-like line for the prompt while more output follows', () => {
      const { orchestrator, shell, detector } = setup();
      orchestrator.start('echo hello', 'hello');
      detector.output('$ ');
      vi.advanceTimersByTime(QUIET_MS - 10);
      detector.output('Last login: today\n');
      vi.advanceTimersByTime(QUIET_MS);
      expect(shell.typed()).toEqual([]);
    });

    it('uses a prompt that was printed before start', () => {
      const { orchestrator, shell, output } = setup();
      output('Welcome\r\n$ ');
      orchestrator.start('echo hello', 'hello');
      expect(shell.typed()).toContain('echo hello');
    });

    it('ignores a prompt that is no longer the end of the output', () => {
      const { orchestrator, shell, output } = setup();
      output('$ \r\nThis system will reboot in 5 minutes\r\n');
      orchestrator.start('echo hello', 'hello');
      vi.advanceTimersByTime(QUIET_MS);
      expect(shell.typed()).toEqual([]);
    });

    it('starts only once, however often output goes quiet', () => {
      const { orchestrator, shell, output } = setup();
      orchestrator.start('echo hello', 'hello');
      output('$ ');
      output('');
      vi.advanceTimersByTime(TIMEOUT_MS);
      expect(shell.typed()).toHaveLength(1);
    });

    it('rejects a second start', () => {
      const { orchestrator, shell, output, messages } = started('echo hello');
      const before = messages.length;
      expect(orchestrator.start('echo other', 'other')).toBe('The run has already started');
      // A refusal is the answer to whoever asked: nothing is broadcast or logged.
      expect(messages).toHaveLength(before);
      output('$ ');
      expect(shell.typed()).toHaveLength(1);
    });

    it('asks the operator, instead of typing, when no prompt appears in time', () => {
      const { orchestrator, shell, of } = setup();
      orchestrator.start('echo hello', 'hello');
      vi.advanceTimersByTime(TIMEOUT_MS);
      expect(shell.typed()).toEqual([]);
      const [unresolved] = of('prompt-unresolved');
      expect(unresolved).toMatchObject({ index: null, expecting: 'shell-prompt', waitedMs: TIMEOUT_MS });

      orchestrator.resolve(unresolved.step, 'completed');
      expect(shell.typed()).toContain('echo hello');
    });

    it('still starts if the prompt appears after the timeout', () => {
      const { orchestrator, shell, output } = setup();
      orchestrator.start('echo hello', 'hello');
      vi.advanceTimersByTime(TIMEOUT_MS);
      output('$ ');
      expect(shell.typed()).toContain('echo hello');
    });

    it('stops the run when the operator gives up on the first prompt', () => {
      const { orchestrator, shell, of } = setup();
      orchestrator.start('echo hello', 'hello');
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
      orchestrator.start('echo hello', 'hello');
      output(prompt);
      expect(of('prompt-confirm')).toHaveLength(1);
    });

    it('uses a custom pattern', () => {
      const { orchestrator, output, of } = setup('mysql>\\s*$');
      orchestrator.start('SELECT 1;', 'list');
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
      const { orchestrator, shell, of, messages } = started('echo hello');
      const step = of('prompt-confirm')[0].step;
      const before = messages.length;
      expect(orchestrator.confirm(step + 1)).toMatch(new RegExp(`step ${step} is pending`));
      expect(shell.sent()).toEqual([]);
      expect(messages).toHaveLength(before);
    });

    it('accepts one approval per step: a repeated answer cannot approve the next command', () => {
      const { orchestrator, shell, output, of } = started('echo one\necho two');
      const first = of('prompt-confirm')[0].step;
      orchestrator.confirm(first);
      output('one\r\n$ ');
      expect(of('prompt-confirm')).toHaveLength(2);
      // A late duplicate (second click, key repeat, gesture).
      expect(orchestrator.confirm(first)).toMatch(/is pending/);
      expect(shell.sent()).toHaveLength(1);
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
      orchestrator.start('echo hello', 'hello');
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

  describe('on a shell that reports exit statuses', () => {
    const NONCE = 'abcdef0123456789abcdef0123456789';
    /** What the shell prints when a command ends: its report, then the prompt. */
    const exited = (status: number) => `\x1b]${STATUS_OSC};${NONCE};${status}\x07$ `;
    const reporting = (commands: string) => {
      const t = setup(undefined, new ExitStatusReader(NONCE));
      t.orchestrator.start(commands, 'list');
      t.output(exited(0));
      return t;
    };

    it('completes a command that exited 0, and says so', () => {
      const { orchestrator, output, of } = reporting('true');
      orchestrator.confirm(of('prompt-confirm')[0].step);
      output(exited(0));
      expect(of('command-complete')[0].outcome).toEqual({ result: 'completed', basis: 'exit-status', exitStatus: 0 });
      expect(of('session-complete')[0]).toMatchObject({ exitStatusesChecked: true });
    });

    it('stops before the next command when one exits otherwise, and asks the operator', () => {
      const { orchestrator, shell, output, of, lastState } = reporting('false\necho next');
      orchestrator.confirm(of('prompt-confirm')[0].step);
      output(exited(1));
      expect(of('prompt-exit-status')[0]).toMatchObject({ index: 0, exitStatus: 1 });
      expect(lastState().commands[0].status).toBe('exit-reported');
      expect(of('command-complete')).toHaveLength(0);
      expect(shell.typed()).toEqual(['false']);
      expect(orchestrator.acceptsTerminalInput()).toBe(false);
    });

    it('stops the run when the operator says it failed', () => {
      const { orchestrator, shell, output, of, lastState } = reporting('false\necho next');
      orchestrator.confirm(of('prompt-confirm')[0].step);
      output(exited(1));
      orchestrator.resolve(of('prompt-exit-status')[0].step, 'failed');
      expect(lastState().phase).toBe('failed');
      expect(lastState().commands[0].outcome).toEqual({ result: 'failed', basis: 'operator', exitStatus: 1 });
      expect(shell.typed()).toEqual(['false']);
    });

    it('carries on when the operator says so, recording the status it exited with', () => {
      const { orchestrator, shell, output, of } = reporting('grep x none\necho next');
      orchestrator.confirm(of('prompt-confirm')[0].step);
      output(exited(1));
      orchestrator.resolve(of('prompt-exit-status')[0].step, 'completed');
      expect(of('command-complete')[0].outcome).toEqual({ result: 'completed', basis: 'operator', exitStatus: 1 });
      expect(shell.typed()).toEqual(['grep x none', 'echo next']);
    });

    it('asks the operator when the prompt returns without a report', () => {
      const { orchestrator, output, of } = reporting('exec sh');
      orchestrator.confirm(of('prompt-confirm')[0].step);
      output('$ ');
      expect(of('prompt-exit-status')[0]).toMatchObject({ index: 0, exitStatus: null });
    });

    it('does not take the report from before Enter for the command', () => {
      const { orchestrator, output, of } = reporting('false');
      // The report of the first prompt is behind; what this command exits with is not.
      orchestrator.confirm(of('prompt-confirm')[0].step);
      output('$ ');
      expect(of('prompt-exit-status')[0]).toMatchObject({ exitStatus: null });
    });

    it('asks about the status of a command that ends after the timeout', () => {
      const { orchestrator, output, of } = reporting('sleep 40; false');
      orchestrator.confirm(of('prompt-confirm')[0].step);
      vi.advanceTimersByTime(TIMEOUT_MS);
      const unresolved = of('prompt-unresolved')[0];
      output(exited(1));
      expect(of('decision-withdrawn')[0]).toMatchObject({ step: unresolved.step });
      expect(of('prompt-exit-status')[0]).toMatchObject({ exitStatus: 1 });
      orchestrator.resolve(unresolved.step, 'completed');
      expect(orchestrator.currentPhase).toBe('running');
    });

    it('runs a list that requires exit statuses', () => {
      const { orchestrator, of } = reporting('#!require-exit-status\n# step\ntrue');
      expect(of('prompt-confirm')[0]).toMatchObject({ comments: ['step'] });
      expect(orchestrator.currentPhase).toBe('running');
    });

    it('reads statuses outside 0 to 255, as zsh gives them', () => {
      const { orchestrator, output, of } = reporting('f\ng');
      orchestrator.confirm(of('prompt-confirm')[0].step);
      output(exited(-1));
      expect(of('prompt-exit-status')[0]).toMatchObject({ exitStatus: -1 });
      orchestrator.resolve(of('prompt-exit-status')[0].step, 'completed');
      orchestrator.confirm(of('prompt-confirm')[1].step);
      output(exited(1000));
      expect(of('prompt-exit-status')[1]).toMatchObject({ exitStatus: 1000 });
    });

    it('says the run did not check every status when the operator decided one without a report', () => {
      const { orchestrator, output, of } = reporting('sleep 100');
      orchestrator.confirm(of('prompt-confirm')[0].step);
      vi.advanceTimersByTime(TIMEOUT_MS);
      orchestrator.resolve(of('prompt-unresolved')[0].step, 'completed');
      expect(of('session-complete')[0]).toMatchObject({ exitStatusesChecked: false });
      output(exited(0));
    });
  });

  describe('on a shell set up to report exit statuses that does not', () => {
    const NONCE = 'abcdef0123456789abcdef0123456789';
    const report = (status: number) => `\x1b]${STATUS_OSC};${NONCE};${status}\x07`;

    it('does not check them when no report came before the first prompt', () => {
      const t = setup(undefined, new ExitStatusReader(NONCE));
      t.orchestrator.start('false\necho next', 'list');
      t.output('$ ');
      t.orchestrator.confirm(t.of('prompt-confirm')[0].step);
      t.output('$ ');
      expect(t.of('command-complete')[0].outcome).toEqual({ result: 'completed', basis: 'shell-prompt' });
      expect(t.of('prompt-exit-status')).toHaveLength(0);
    });

    it('refuses a list that requires them, having typed nothing', () => {
      const t = setup(undefined, new ExitStatusReader(NONCE));
      t.orchestrator.start('#!require-exit-status\ntrue', 'list');
      expect(t.orchestrator.currentPhase).toBe('running');
      t.output('$ ');
      // The run fails, and the log says why, for everyone.
      expect(t.of('log').filter((m) => m.entry.level === 'error').map((m) => m.entry.message))
        .toEqual([expect.stringMatching(/^Line 1: this list requires exit statuses, and the shell did not report/)]);
      expect(t.orchestrator.currentPhase).toBe('failed');
      expect(t.shell.typed()).toEqual([]);
    });

    it('does not take a report from before the operator pressed Enter for the prompt after it', () => {
      const t = setup(undefined, new ExitStatusReader(NONCE));
      // The shell reported; then the operator ran something (exec sh) whose prompt reports nothing.
      t.output(`${report(0)}$ `);
      t.orchestrator.terminalInput(Buffer.from('exec sh\r'));
      t.orchestrator.start('#!require-exit-status\ntrue', 'list');
      t.output('exec sh\r\n$ ');
      expect(t.of('log').some((m) => m.entry.level === 'error' && /requires exit statuses/.test(m.entry.message))).toBe(true);
      expect(t.orchestrator.currentPhase).toBe('failed');
      expect(t.shell.typed()).toEqual([]);
    });

    it('checks them when the shell reported after the operator last pressed Enter', () => {
      const t = setup(undefined, new ExitStatusReader(NONCE));
      t.orchestrator.terminalInput(Buffer.from('cd /tmp\r'));
      t.output(`cd /tmp\r\n${report(0)}$ `);
      t.orchestrator.start('#!require-exit-status\ntrue', 'list');
      expect(t.of('prompt-confirm')).toHaveLength(1);
    });

    it('decides at the prompt the operator confirms when none was detected', () => {
      const t = setup(undefined, new ExitStatusReader(NONCE));
      t.orchestrator.start('#!require-exit-status\ntrue', 'list');
      t.output(`${report(0)}ready? `);
      vi.advanceTimersByTime(TIMEOUT_MS);
      t.orchestrator.resolve(t.of('prompt-unresolved')[0].step, 'completed');
      expect(t.of('prompt-confirm')).toHaveLength(1);
    });
  });

  describe('directives', () => {
    it('refuses a list that requires exit statuses on a shell that does not report them', () => {
      const { orchestrator, shell, of } = setup();
      // Taken, and the run fails on it: the log says why, for everyone.
      expect(orchestrator.start('#!require-exit-status\ntrue', 'list')).toBeNull();
      expect(errorLogs(of)).toEqual([expect.stringMatching(/Line 1: this list requires exit statuses/)]);
      expect(orchestrator.currentPhase).toBe('failed');
      expect(shell.typed()).toEqual([]);
    });

    it('refuses an unknown directive rather than taking it for a comment', () => {
      const { orchestrator, of } = setup();
      expect(orchestrator.start('#!require-exit-statuses\ntrue', 'list')).toBeNull();
      expect(errorLogs(of)).toEqual([expect.stringMatching(/Line 1: unknown directive #!require-exit-statuses/)]);
      expect(orchestrator.currentPhase).toBe('failed');
    });

    it('says the run did not check exit statuses on a shell that does not report them', () => {
      const { orchestrator, output, of } = started('true');
      orchestrator.confirm(of('prompt-confirm')[0].step);
      output('$ ');
      expect(of('session-complete')[0]).toMatchObject({ exitStatusesChecked: false });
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

        expect(t.orchestrator.confirmPassword(prompt.step, 'secret')).toMatch(new RegExp(`step ${prompt.step}`));
        expect(t.shell.sent()).toEqual(['']);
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
        t.detector.output('\r\nsudo: timed out reading password\r\n$ '); // not quiet yet
        const before = t.messages.length;
        expect(t.orchestrator.confirmPassword(prompt.step, 'secret')).toMatch(/printed more after asking/);
        // Refused, and nothing changed: what is shown once quiet decides.
        expect(t.shell.sent()).toEqual([]);
        expect(t.messages).toHaveLength(before);
        vi.advanceTimersByTime(QUIET_MS);
        expect(t.of('decision-withdrawn')).toEqual([expect.objectContaining({ step: prompt.step })]);
        expect(t.of('command-complete')[0].index).toBe(0);
        expect(t.shell.sent()).toEqual([]);
      });

      it('keeps asking when the command asks again after more output, and takes the answer then', () => {
        const t = started(LIST);
        const prompt = asked(t);
        t.detector.output('\r\nSorry, try again.\r\nPassword: '); // not quiet yet
        expect(t.orchestrator.confirmPassword(prompt.step, 'wrong')).not.toBeNull();
        vi.advanceTimersByTime(QUIET_MS);
        expect(t.of('decision-withdrawn')).toEqual([]);
        expect(t.orchestrator.confirmPassword(prompt.step, 'secret')).toBeNull();
        expect(t.shell.sent()).toEqual(['', 'secret']);
      });
    });

    it('withdraws the password question at once when Ctrl-C is sent, and takes no answer to it', () => {
      const t = started(LIST);
      const prompt = asked(t);
      expect(t.orchestrator.interrupt()).toBeNull();
      expect(t.of('decision-withdrawn')).toEqual([{ type: 'decision-withdrawn', step: prompt.step, reason: 'Ctrl-C was sent to the command' }]);
      expect(t.lastState()).toMatchObject({ pendingStep: null });
      expect(t.orchestrator.confirmPassword(prompt.step, 'secret')).toMatch(/nothing is pending/);
      expect(t.shell.sent()).toEqual(['']);
      // The command is watched afresh: the prompt after Ctrl-C ends it, and the password line is not sent.
      t.output('^C\r\n$ ');
      expect(t.of('command-complete')[0]).toMatchObject({ index: 0 });
      expect(t.lastState().commands[2].status).toBe('skipped');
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
      t.orchestrator.start('# first\n*****\necho x', 'list');
      expect(t.orchestrator.currentPhase).toBe('failed');
      expect(errorLogs(t.of)).toEqual(['Line 2: ***** must follow the command that asks for the password']);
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

    it('aborts while a command runs without touching it: the command goes on', () => {
      const { orchestrator, shell, of } = started('sleep 9\necho next');
      orchestrator.confirm(of('prompt-confirm')[0].step);
      orchestrator.abort();
      expect(orchestrator.currentPhase).toBe('aborted');
      expect(shell.cleared()).toBe(0);
      expect(shell.write).not.toHaveBeenCalledWith('\x03');
    });

    it('stops the running command with Ctrl-C, and goes on observing it', () => {
      const { orchestrator, shell, output, of, lastState } = started('sleep 9\necho next');
      orchestrator.confirm(of('prompt-confirm')[0].step);
      expect(orchestrator.interrupt()).toBeNull();
      expect(shell.write).toHaveBeenLastCalledWith('\x03');
      expect(orchestrator.currentPhase).toBe('running');
      output('^C\r\n$ ');
      // The prompt that came back ends the command; the run goes on.
      expect(lastState().commands[0].status).not.toBe('executing');
      expect(of('prompt-confirm')).toHaveLength(2);
    });

    it('withdraws the question how a command ended when Ctrl-C is sent, and watches it again', () => {
      const { orchestrator, output, of, lastState } = started('sleep 99\necho next');
      orchestrator.confirm(of('prompt-confirm')[0].step);
      vi.advanceTimersByTime(TIMEOUT_MS);
      const asked = of('prompt-unresolved')[0];
      expect(orchestrator.interrupt()).toBeNull();
      expect(of('decision-withdrawn')).toEqual([expect.objectContaining({ step: asked.step })]);
      expect(orchestrator.resolve(asked.step, 'completed')).toMatch(/nothing is pending/);
      expect(lastState().commands[0].status).toBe('executing');
      output('^C\r\n$ ');
      expect(of('prompt-confirm')).toHaveLength(2);
    });

    it('withdraws the decision it waited for when the run is aborted', () => {
      const { orchestrator, of } = started('echo hello');
      const asked = of('prompt-confirm')[0];
      orchestrator.abort();
      expect(of('decision-withdrawn')).toEqual([{ type: 'decision-withdrawn', step: asked.step, reason: 'the run was aborted' }]);
    });

    describe('goes on only from what the shell prints after Ctrl-C', () => {
      it('while a command runs: a prompt printed before it, not yet quiet, ends nothing', () => {
        const t = started('sleep 99\necho next');
        t.orchestrator.confirm(t.of('prompt-confirm')[0].step);
        t.detector.output('\r\n$ '); // not quiet yet
        t.orchestrator.interrupt();
        vi.advanceTimersByTime(QUIET_MS);
        expect(t.of('command-complete')).toEqual([]);
        expect(t.of('prompt-confirm')).toHaveLength(1);
        t.output('^C\r\n$ ');
        expect(t.of('command-complete')).toHaveLength(1);
        expect(t.of('prompt-confirm')).toHaveLength(2);
      });

      it('while the run waits for the first prompt: a prompt printed before it starts nothing', () => {
        const t = setup();
        t.orchestrator.start('echo hello', 'hello');
        t.detector.output('$ '); // not quiet yet
        t.orchestrator.interrupt();
        vi.advanceTimersByTime(QUIET_MS);
        expect(t.of('prompt-confirm')).toEqual([]);
        t.output('^C\r\n$ ');
        expect(t.of('prompt-confirm')).toHaveLength(1);
      });

      it('when the person presses Ctrl-C in the terminal, as when the run sends it', () => {
        const t = started('sleep 99\necho next');
        t.orchestrator.confirm(t.of('prompt-confirm')[0].step);
        t.detector.output('\r\n$ '); // not quiet yet
        t.orchestrator.terminalInput(Buffer.from('\x03'));
        vi.advanceTimersByTime(QUIET_MS);
        expect(t.of('command-complete')).toEqual([]);
        t.output('^C\r\n$ ');
        expect(t.of('command-complete')).toHaveLength(1);
      });
    });

    it('leaves what it waited for to the end of the session to tell', () => {
      const { orchestrator, of } = started('echo hello');
      expect(orchestrator.pendingDecision()).not.toBeNull();
      orchestrator.dispose();
      expect(of('decision-withdrawn')).toEqual([]);
      expect(orchestrator.pendingDecision()).toBeNull();
    });

    it('numbers its decisions as the session tells it', () => {
      const shell = createMockShell();
      const messages: ServerMessage[] = [];
      let n = 40;
      const orchestrator = new CommandOrchestrator(shell, new PromptDetector(undefined, QUIET_MS), (m) => messages.push(m), new Logger(() => {}), { nextStep: () => ++n });
      orchestrator.start('echo hello', 'hello');
      expect(orchestrator.pendingDecision()).toBeNull();
      // No prompt in time: the first decision the run asks.
      vi.advanceTimersByTime(TIMEOUT_MS);
      expect(orchestrator.pendingDecision()).toMatchObject({ type: 'prompt-unresolved', step: 41 });
    });

    it('refuses Ctrl-C when no command runs', () => {
      const { orchestrator, shell, messages } = started('echo hello');
      const before = messages.length;
      expect(orchestrator.interrupt()).toMatch(/awaits approval/);
      expect(shell.write).not.toHaveBeenCalledWith('\x03');
      expect(messages).toHaveLength(before);
    });

    it('stops with Ctrl-C a command that Abort Run left running', () => {
      const { orchestrator, shell, of, messages } = started('sleep 9');
      orchestrator.confirm(of('prompt-confirm')[0].step);
      orchestrator.abort();
      expect(orchestrator.interrupt()).toBeNull();
      expect(shell.write).toHaveBeenLastCalledWith('\x03');
      expect(messages.at(-1)).toMatchObject({ type: 'log', entry: { message: 'Sent Ctrl-C to the shell' } });
    });

    it('stops its timers', () => {
      const { orchestrator, messages } = setup();
      orchestrator.start('echo hello', 'hello');
      orchestrator.dispose();
      const count = messages.length;
      vi.advanceTimersByTime(TIMEOUT_MS * 2);
      expect(messages).toHaveLength(count);
    });
  });
});
