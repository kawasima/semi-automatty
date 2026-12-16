import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CommandOrchestrator } from '../command-orchestrator.js';
import { PromptDetector } from '../prompt-detector.js';
import type { ShellProvider } from '../shell-provider.js';
import type { ServerMessage } from '../../../shared/protocol.js';
import { Logger } from '../logger.js';

const QUIET_MS = 100;
const TIMEOUT_MS = 30_000;

function createMockShell() {
  return {
    write: vi.fn(),
    sendCommand: vi.fn(),
    typeCommand: vi.fn(),
    resize: vi.fn(),
    disconnect: vi.fn(),
    get isConnected() { return true; },
  } satisfies ShellProvider;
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
      expect(shell.typeCommand).not.toHaveBeenCalled(); // still arriving
      vi.advanceTimersByTime(QUIET_MS);
      expect(shell.typeCommand).toHaveBeenCalledWith('echo hello');
      expect(of('prompt-confirm')).toHaveLength(1);
    });

    it('does not take a prompt-like line for the prompt while more output follows', () => {
      const { orchestrator, shell, detector } = setup();
      orchestrator.start('echo hello');
      detector.push('$ ');
      vi.advanceTimersByTime(QUIET_MS - 10);
      detector.push('Last login: today\n');
      vi.advanceTimersByTime(QUIET_MS);
      expect(shell.typeCommand).not.toHaveBeenCalled();
    });

    it('uses a prompt that was printed before start', () => {
      const { orchestrator, shell, output } = setup();
      output('Welcome\r\n$ ');
      orchestrator.start('echo hello');
      expect(shell.typeCommand).toHaveBeenCalledWith('echo hello');
    });

    it('ignores a prompt that is no longer the end of the output', () => {
      const { orchestrator, shell, output } = setup();
      output('$ \r\nThis system will reboot in 5 minutes\r\n');
      orchestrator.start('echo hello');
      vi.advanceTimersByTime(QUIET_MS);
      expect(shell.typeCommand).not.toHaveBeenCalled();
    });

    it('starts only once, however often output goes quiet', () => {
      const { orchestrator, shell, output } = setup();
      orchestrator.start('echo hello');
      output('$ ');
      output('');
      vi.advanceTimersByTime(TIMEOUT_MS);
      expect(shell.typeCommand).toHaveBeenCalledTimes(1);
    });

    it('rejects a second start', () => {
      const { orchestrator, shell, output, of } = started('echo hello');
      orchestrator.start('echo other');
      output('$ ');
      expect(of('error').at(-1)?.message).toBe('The run has already started');
      expect(shell.typeCommand).toHaveBeenCalledTimes(1);
    });

    it('asks the operator, instead of typing, when no prompt appears in time', () => {
      const { orchestrator, shell, of } = setup();
      orchestrator.start('echo hello');
      vi.advanceTimersByTime(TIMEOUT_MS);
      expect(shell.typeCommand).not.toHaveBeenCalled();
      const [unresolved] = of('prompt-unresolved');
      expect(unresolved).toMatchObject({ index: null, waitedMs: TIMEOUT_MS });

      orchestrator.resolve(unresolved.step, 'completed');
      expect(shell.typeCommand).toHaveBeenCalledWith('echo hello');
    });

    it('still starts if the prompt appears after the timeout', () => {
      const { orchestrator, shell, output } = setup();
      orchestrator.start('echo hello');
      vi.advanceTimersByTime(TIMEOUT_MS);
      output('$ ');
      expect(shell.typeCommand).toHaveBeenCalledWith('echo hello');
    });

    it('stops the run when the operator gives up on the first prompt', () => {
      const { orchestrator, shell, of } = setup();
      orchestrator.start('echo hello');
      vi.advanceTimersByTime(TIMEOUT_MS);
      orchestrator.resolve(of('prompt-unresolved')[0].step, 'failed');
      expect(orchestrator.currentPhase).toBe('failed');
      expect(shell.typeCommand).not.toHaveBeenCalled();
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
      expect(shell.sendCommand).toHaveBeenCalledWith('');
      expect(lastState().commands[0].status).toBe('executing');
    });

    it('rejects an answer for another step and does nothing', () => {
      const { orchestrator, shell, of } = started('echo hello');
      const step = of('prompt-confirm')[0].step;
      orchestrator.confirm(step + 1);
      expect(shell.sendCommand).not.toHaveBeenCalled();
      expect(of('error').at(-1)?.message).toMatch(new RegExp(`step ${step} is pending`));
    });

    it('accepts one approval per step: a repeated answer cannot approve the next command', () => {
      const { orchestrator, shell, output, of } = started('echo one\necho two');
      const first = of('prompt-confirm')[0].step;
      orchestrator.confirm(first);
      output('one\r\n$ ');
      expect(of('prompt-confirm')).toHaveLength(2);
      orchestrator.confirm(first); // late duplicate (second click, key repeat, gesture)
      expect(shell.sendCommand).toHaveBeenCalledTimes(1);
      expect(of('error')).toHaveLength(1);
    });

    it('rejects skip while a command is running', () => {
      const { orchestrator, shell, of } = started('echo one\necho two');
      const step = of('prompt-confirm')[0].step;
      orchestrator.confirm(step);
      orchestrator.skip(step);
      expect(shell.write).not.toHaveBeenCalledWith('\x15');
      expect(shell.typeCommand).toHaveBeenCalledTimes(1);
    });

    it('skip clears the typed command and moves on', () => {
      const { orchestrator, shell, of, lastState } = started('echo one\necho two');
      orchestrator.skip(of('prompt-confirm')[0].step);
      expect(shell.write).toHaveBeenCalledWith('\x15');
      expect(shell.typeCommand).toHaveBeenLastCalledWith('echo two');
      expect(lastState().commands[0].status).toBe('skipped');
    });

    it('asks for a password and sends it only for that step', () => {
      const { orchestrator, shell, of } = started('*****');
      const [prompt] = of('prompt-password');
      orchestrator.confirm(prompt.step); // the command path cannot answer a password step
      expect(shell.sendCommand).not.toHaveBeenCalled();
      orchestrator.confirmPassword(prompt.step, 'secret');
      expect(shell.sendCommand).toHaveBeenCalledWith('secret');
      orchestrator.confirmPassword(prompt.step, 'secret');
      expect(shell.sendCommand).toHaveBeenCalledTimes(1);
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
        outcome: { result: 'completed', basis: 'prompt-returned' },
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
      expect(shell.typeCommand).toHaveBeenCalledTimes(1);
      expect(orchestrator.acceptsTerminalInput()).toBe(true);
    });

    it('records the operator as the basis when they mark it completed', () => {
      const { orchestrator, shell, of } = started('sleep 100\necho next');
      orchestrator.confirm(of('prompt-confirm')[0].step);
      vi.advanceTimersByTime(TIMEOUT_MS);
      orchestrator.resolve(of('prompt-unresolved')[0].step, 'completed');
      expect(of('command-complete')[0].outcome).toEqual({ result: 'completed', basis: 'operator' });
      expect(shell.typeCommand).toHaveBeenLastCalledWith('echo next');
    });

    it('stops the run when the operator marks it failed', () => {
      const { orchestrator, shell, of, lastState } = started('false-ish\necho next');
      orchestrator.confirm(of('prompt-confirm')[0].step);
      vi.advanceTimersByTime(TIMEOUT_MS);
      orchestrator.resolve(of('prompt-unresolved')[0].step, 'failed');
      expect(lastState().phase).toBe('failed');
      expect(lastState().commands[0]).toMatchObject({ status: 'failed', outcome: { result: 'failed', basis: 'operator' } });
      expect(shell.typeCommand).toHaveBeenCalledTimes(1);
    });

    it('completes by prompt if it returns after the timeout, and rejects the stale decision', () => {
      const { orchestrator, output, of } = started('sleep 40');
      orchestrator.confirm(of('prompt-confirm')[0].step);
      vi.advanceTimersByTime(TIMEOUT_MS);
      output('$ ');
      expect(of('command-complete')[0].outcome.basis).toBe('prompt-returned');
      orchestrator.resolve(of('prompt-unresolved')[0].step, 'failed');
      expect(orchestrator.currentPhase).toBe('completed');
    });
  });

  describe('abort and dispose', () => {
    it('clears the typed command and accepts nothing afterwards', () => {
      const { orchestrator, shell, output, of } = started('echo hello');
      const step = of('prompt-confirm')[0].step;
      orchestrator.abort();
      expect(shell.write).toHaveBeenCalledWith('\x15');
      expect(orchestrator.currentPhase).toBe('aborted');
      orchestrator.confirm(step);
      output('$ ');
      expect(shell.sendCommand).not.toHaveBeenCalled();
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
