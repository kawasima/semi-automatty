import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CommandOrchestrator } from '../command-orchestrator.js';
import type { ShellProvider } from '../shell-provider.js';
import type { ServerMessage } from '../../../shared/protocol.js';
import { Logger } from '../logger.js';

function createMockShell(): ShellProvider {
  return {
    write: vi.fn(),
    sendCommand: vi.fn(),
    typeCommand: vi.fn(),
    resize: vi.fn(),
    disconnect: vi.fn(),
    get isConnected() { return true; },
  };
}

function createOrchestrator(
  options?: { promptPattern?: string; completionTimeout?: number },
) {
  const shell = createMockShell();
  const messages: ServerMessage[] = [];
  const sendControl = (msg: ServerMessage) => messages.push(msg);
  const logger = new Logger();
  const orchestrator = new CommandOrchestrator(shell, sendControl, logger, options);
  return { orchestrator, shell, messages, logger };
}

describe('CommandOrchestrator', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  describe('loadCommands', () => {
    it('sets phase to loaded', () => {
      const { orchestrator } = createOrchestrator();
      orchestrator.loadCommands('echo hello');
      expect(orchestrator.currentPhase).toBe('loaded');
    });

    it('broadcasts state after loading', () => {
      const { orchestrator, messages } = createOrchestrator();
      orchestrator.loadCommands('echo hello');
      const stateMsg = messages.find((m) => m.type === 'state-update');
      expect(stateMsg).toBeDefined();
    });
  });

  describe('start and initial prompt detection', () => {
    it('sets phase to running and waits for prompt', () => {
      const { orchestrator } = createOrchestrator();
      orchestrator.loadCommands('echo hello');
      orchestrator.start();
      expect(orchestrator.currentPhase).toBe('running');
    });

    it('advances after prompt is detected', () => {
      const { orchestrator, messages, shell } = createOrchestrator();
      orchestrator.loadCommands('echo hello');
      orchestrator.start();

      // Simulate shell outputting a prompt
      orchestrator.onShellData('user@host:~$ ');

      // Should have sent prompt-confirm for the first command
      const confirm = messages.find((m) => m.type === 'prompt-confirm');
      expect(confirm).toBeDefined();
      expect(shell.typeCommand).toHaveBeenCalledWith('echo hello');
    });

    it('uses a prompt that was printed before start', () => {
      const { orchestrator, messages, shell } = createOrchestrator();
      orchestrator.onShellData('Welcome\r\nuser@host:~$ ');
      orchestrator.loadCommands('echo hello');
      orchestrator.start();
      expect(shell.typeCommand).toHaveBeenCalledWith('echo hello');
      expect(messages.some((m) => m.type === 'prompt-confirm')).toBe(true);
    });

    it('does not mistake earlier output without a prompt for one', () => {
      const { orchestrator, messages } = createOrchestrator();
      orchestrator.onShellData('Last login: Mon Dec 14\r\n');
      orchestrator.loadCommands('echo hello');
      orchestrator.start();
      expect(messages.some((m) => m.type === 'prompt-confirm')).toBe(false);
      orchestrator.onShellData('user@host:~$ ');
      expect(messages.some((m) => m.type === 'prompt-confirm')).toBe(true);
    });

    it('advances only once when the prompt arrives after start', () => {
      const { orchestrator, messages, shell } = createOrchestrator();
      orchestrator.loadCommands('# step\necho hello');
      orchestrator.start();
      orchestrator.onShellData('$ ');
      vi.advanceTimersByTime(500);
      expect(shell.typeCommand).toHaveBeenCalledTimes(1);
      const prompts = messages.filter((m) => m.type === 'prompt-confirm');
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toMatchObject({ comments: ['step'] });
    });

    it('advances on timeout if prompt not detected', () => {
      const { orchestrator, messages, shell } = createOrchestrator({ completionTimeout: 1000 });
      orchestrator.loadCommands('echo hello');
      orchestrator.start();

      // No shell data, advance timer past timeout
      vi.advanceTimersByTime(1100);

      const confirm = messages.find((m) => m.type === 'prompt-confirm');
      expect(confirm).toBeDefined();
      expect(shell.typeCommand).toHaveBeenCalledWith('echo hello');
    });
  });

  describe('prompt detection with ANSI sequences', () => {
    it('detects prompt after stripping CSI sequences', () => {
      const { orchestrator, messages } = createOrchestrator();
      orchestrator.loadCommands('echo hello');
      orchestrator.start();

      orchestrator.onShellData('\x1b[32muser@host\x1b[0m:\x1b[34m~\x1b[0m$ ');

      const confirm = messages.find((m) => m.type === 'prompt-confirm');
      expect(confirm).toBeDefined();
    });

    it('detects prompt after stripping OSC sequences', () => {
      const { orchestrator, messages } = createOrchestrator();
      orchestrator.loadCommands('echo hello');
      orchestrator.start();

      orchestrator.onShellData('\x1b]0;user@host:~\x07user@host:~$ ');

      const confirm = messages.find((m) => m.type === 'prompt-confirm');
      expect(confirm).toBeDefined();
    });

    it('detects prompt after stripping private mode CSI', () => {
      const { orchestrator, messages } = createOrchestrator();
      orchestrator.loadCommands('echo hello');
      orchestrator.start();

      orchestrator.onShellData('\x1b[?2004huser@host:~$ ');

      const confirm = messages.find((m) => m.type === 'prompt-confirm');
      expect(confirm).toBeDefined();
    });

    it('detects prompt with fish shell right-prompt using \\r', () => {
      const { orchestrator, messages } = createOrchestrator();
      orchestrator.loadCommands('echo hello');
      orchestrator.start();

      // Fish shell: prompt on left, right-prompt written with \r
      orchestrator.onShellData('kawasima@host ~> \r                              (base)\n');

      const confirm = messages.find((m) => m.type === 'prompt-confirm');
      expect(confirm).toBeDefined();
    });

    it('detects prompt with OSC 133 shell integration markers', () => {
      const { orchestrator, messages } = createOrchestrator();
      orchestrator.loadCommands('echo hello');
      orchestrator.start();

      orchestrator.onShellData('\x1b]133;A\x07kawasima@host ~> \x1b]133;B\x07');

      const confirm = messages.find((m) => m.type === 'prompt-confirm');
      expect(confirm).toBeDefined();
    });
  });

  describe('command execution flow', () => {
    it('skips comments and empty lines', () => {
      const { orchestrator, messages, shell } = createOrchestrator();
      orchestrator.loadCommands('# section\n\necho hello');
      orchestrator.start();
      orchestrator.onShellData('$ ');

      const confirm = messages.find((m) => m.type === 'prompt-confirm');
      expect(confirm).toBeDefined();
      if (confirm && confirm.type === 'prompt-confirm') {
        expect(confirm.command.content).toBe('echo hello');
        expect(confirm.comments).toEqual(['section']);
      }
    });

    it('sends prompt-password for ***** lines', () => {
      const { orchestrator, messages } = createOrchestrator();
      orchestrator.loadCommands('*****');
      orchestrator.start();
      orchestrator.onShellData('$ ');

      const pw = messages.find((m) => m.type === 'prompt-password');
      expect(pw).toBeDefined();
    });

    it('confirm sends Enter and starts completion detection', () => {
      const { orchestrator, shell } = createOrchestrator();
      orchestrator.loadCommands('echo hello');
      orchestrator.start();
      orchestrator.onShellData('$ ');

      orchestrator.confirm();
      expect(shell.sendCommand).toHaveBeenCalledWith('');
    });

    it('detects command completion when prompt appears', () => {
      const { orchestrator, messages } = createOrchestrator();
      orchestrator.loadCommands('echo hello');
      orchestrator.start();
      orchestrator.onShellData('$ ');

      orchestrator.confirm();

      // Simulate command output + new prompt
      orchestrator.onShellData('hello\nuser@host:~$ ');

      const complete = messages.find((m) => m.type === 'command-complete');
      expect(complete).toBeDefined();
    });

    it('completes session after last command', () => {
      const { orchestrator, messages } = createOrchestrator();
      orchestrator.loadCommands('echo hello');
      orchestrator.start();
      orchestrator.onShellData('$ ');

      orchestrator.confirm();
      orchestrator.onShellData('hello\n$ ');

      const sessionComplete = messages.find((m) => m.type === 'session-complete');
      expect(sessionComplete).toBeDefined();
      expect(orchestrator.currentPhase).toBe('completed');
    });

    it('skip clears typed command and advances', () => {
      const { orchestrator, shell, messages } = createOrchestrator();
      orchestrator.loadCommands('echo a\necho b');
      orchestrator.start();
      orchestrator.onShellData('$ ');

      orchestrator.skip();

      // Ctrl+U sent to clear line
      expect(shell.write).toHaveBeenCalledWith('\x15');
      // Should advance to next command
      const confirms = messages.filter((m) => m.type === 'prompt-confirm');
      expect(confirms).toHaveLength(2);
    });
  });

  describe('abort', () => {
    it('sets phase to aborted', () => {
      const { orchestrator } = createOrchestrator();
      orchestrator.loadCommands('echo hello');
      orchestrator.start();
      orchestrator.onShellData('$ ');

      orchestrator.abort();
      expect(orchestrator.currentPhase).toBe('aborted');
    });

    it('clears typed command on abort while waiting for Enter', () => {
      const { orchestrator, shell } = createOrchestrator();
      orchestrator.loadCommands('echo hello');
      orchestrator.start();
      orchestrator.onShellData('$ ');

      orchestrator.abort();
      expect(shell.write).toHaveBeenCalledWith('\x15');
    });
  });

  describe('manualComplete', () => {
    it('forces completion when waiting', () => {
      const { orchestrator, messages } = createOrchestrator();
      orchestrator.loadCommands('echo hello');
      orchestrator.start();
      orchestrator.onShellData('$ ');

      orchestrator.confirm();
      orchestrator.manualComplete();

      const complete = messages.find((m) => m.type === 'command-complete');
      expect(complete).toBeDefined();
    });

    it('does nothing when not waiting for completion', () => {
      const { orchestrator, messages } = createOrchestrator();
      orchestrator.loadCommands('echo hello');
      orchestrator.start();
      orchestrator.onShellData('$ ');

      // Still waiting for Enter, not for completion
      orchestrator.manualComplete();

      const complete = messages.find((m) => m.type === 'command-complete');
      expect(complete).toBeUndefined();
    });
  });

  describe('onTerminalInput', () => {
    it('detects Enter key and starts execution', () => {
      const { orchestrator, messages } = createOrchestrator();
      orchestrator.loadCommands('echo hello');
      orchestrator.start();
      orchestrator.onShellData('$ ');

      orchestrator.onTerminalInput('\r');

      const stateUpdates = messages.filter(
        (m) => m.type === 'state-update' && m.state.commands.some((c) => c.status === 'executing'),
      );
      expect(stateUpdates.length).toBeGreaterThan(0);
    });
  });

  describe('custom prompt pattern', () => {
    it('uses custom regex for prompt detection', () => {
      const { orchestrator, messages } = createOrchestrator({
        promptPattern: 'mysql>\\s*$',
      });
      orchestrator.loadCommands('SELECT 1;');
      orchestrator.start();

      orchestrator.onShellData('mysql> ');

      const confirm = messages.find((m) => m.type === 'prompt-confirm');
      expect(confirm).toBeDefined();
    });
  });
});
