import type { ParsedCommand, CommandStatus, SessionPhase, SessionState } from '../../shared/types.js';
import type { ServerMessage } from '../../shared/protocol.js';
import { parseCommandList } from './command-parser.js';
import type { ShellProvider } from './shell-provider.js';
import { Logger } from './logger.js';

export class CommandOrchestrator {
  private commands: ParsedCommand[] = [];
  private statuses: CommandStatus[] = [];
  private currentIndex = 0;
  private accumulatedComments: string[] = [];
  private phase: SessionPhase = 'connected';
  private promptDetectionBuffer = '';
  /**
   * Shell output received before start(). The shell usually prints its
   * prompt while the client is still uploading commands; without this the
   * prompt would be missed and start() would wait for the timeout.
   */
  private preStartOutput = '';
  private waitingForEnter = false;
  private waitingForCompletion = false;
  private waitingForInitialPrompt = false;
  private promptPattern: RegExp;
  private completionTimeout: number;
  private completionTimer: ReturnType<typeof setTimeout> | null = null;
  private quiesceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private shell: ShellProvider,
    private sendControl: (msg: ServerMessage) => void,
    private logger: Logger,
    options?: { promptPattern?: string; completionTimeout?: number },
  ) {
    this.promptPattern = options?.promptPattern
      ? new RegExp(options.promptPattern)
      : /[$#>%]\s*$/;
    this.completionTimeout = options?.completionTimeout ?? 30000;
  }

  loadCommands(content: string): void {
    this.commands = parseCommandList(content);
    this.statuses = this.commands.map(() => 'pending');
    this.currentIndex = 0;
    this.phase = 'loaded';
    this.logger.log('info', `Loaded ${this.commands.filter((c) => c.type === 'command' || c.type === 'password').length} commands`);
    this.broadcastState();
  }

  start(): void {
    this.phase = 'running';
    this.logger.log('info', 'Migration execution started, waiting for shell prompt...');
    this.waitingForInitialPrompt = true;
    this.promptDetectionBuffer = this.preStartOutput;
    this.preStartOutput = '';

    // Fallback timeout: if prompt is not detected within completionTimeout, proceed anyway
    this.completionTimer = setTimeout(() => {
      if (this.waitingForInitialPrompt) {
        this.logger.log('warn', 'Initial prompt not detected within timeout, proceeding anyway');
        this.waitingForInitialPrompt = false;
        this.advanceToNext();
      }
    }, this.completionTimeout);

    // The prompt may already be on screen.
    this.checkForInitialPrompt();
  }

  confirm(): void {
    // Command is already typed into terminal; just send Enter
    if (!this.waitingForEnter) return;
    this.waitingForEnter = false;
    this.statuses[this.currentIndex] = 'executing';
    this.logger.log('info', `Executing: ${this.commands[this.currentIndex].content}`);
    this.shell.sendCommand('');  // send newline only
    this.waitingForCompletion = true;
    this.startCompletionDetection();
    this.broadcastState();
  }

  confirmPassword(password: string): void {
    this.statuses[this.currentIndex] = 'executing';
    this.logger.log('command', 'Executing: ***** (password input)');
    this.shell.sendCommand(password);
    this.waitingForCompletion = true;
    this.startCompletionDetection();
    this.broadcastState();
  }

  skip(): void {
    const cmd = this.commands[this.currentIndex];
    // Clear the already-typed command from terminal (Ctrl+U to kill line)
    if (this.waitingForEnter) {
      this.shell.write('\x15');
      this.waitingForEnter = false;
    }
    this.statuses[this.currentIndex] = 'skipped';
    this.logger.log('info', `Skipped: ${cmd.content} (line ${cmd.lineNumber})`);
    this.currentIndex++;
    this.broadcastState();
    this.advanceToNext();
  }

  /** Returns true if the input was consumed (Enter while waiting). */
  onTerminalInput(data: string): boolean {
    if (!this.waitingForEnter) return false;
    // Detect Enter key (\r or \n)
    if (data.includes('\r') || data.includes('\n')) {
      this.waitingForEnter = false;
      this.statuses[this.currentIndex] = 'executing';
      this.logger.log('info', `Executing: ${this.commands[this.currentIndex].content}`);
      this.waitingForCompletion = true;
      this.startCompletionDetection();
      this.broadcastState();
    }
    return false;
  }

  abort(): void {
    this.clearTimers();
    // Clear any already-typed command from terminal
    if (this.waitingForEnter) {
      this.shell.write('\x15');
    }
    this.phase = 'aborted';
    this.waitingForEnter = false;
    this.waitingForCompletion = false;
    this.waitingForInitialPrompt = false;
    this.logger.log('warn', 'Migration aborted by user');
    this.broadcastState();
  }

  manualComplete(): void {
    if (this.waitingForCompletion) {
      this.onCommandComplete();
    }
  }

  onShellData(data: string): void {
    if (this.phase === 'connected' || this.phase === 'loaded') {
      // Only the tail matters: prompt detection looks at the last line.
      this.preStartOutput = (this.preStartOutput + data).slice(-4096);
      return;
    }

    if (this.waitingForInitialPrompt) {
      this.promptDetectionBuffer += data;
      this.checkForInitialPrompt();
      // Re-check once output goes quiet, in case the prompt arrived split
      // across chunks; only while still waiting, or the prompt already found
      // would be acted on twice.
      if (this.waitingForInitialPrompt) this.scheduleQuiesceCheck(() => this.checkForInitialPrompt());
      return;
    }

    if (!this.waitingForCompletion) return;
    this.promptDetectionBuffer += data;
    this.checkForPrompt();
    if (this.waitingForCompletion) this.scheduleQuiesceCheck(() => this.checkForPrompt());
  }

  private scheduleQuiesceCheck(check: () => void): void {
    if (this.quiesceTimer) clearTimeout(this.quiesceTimer);
    this.quiesceTimer = setTimeout(() => {
      this.quiesceTimer = null;
      check();
    }, 100);
  }

  /** Stops all pending timers; called when the session ends. */
  dispose(): void {
    this.clearTimers();
    this.waitingForEnter = false;
    this.waitingForCompletion = false;
    this.waitingForInitialPrompt = false;
  }

  get currentPhase(): SessionPhase {
    return this.phase;
  }

  private advanceToNext(): void {
    this.accumulatedComments = [];

    while (this.currentIndex < this.commands.length) {
      const cmd = this.commands[this.currentIndex];

      if (cmd.type === 'empty') {
        this.currentIndex++;
        continue;
      }

      if (cmd.type === 'comment') {
        this.accumulatedComments.push(cmd.content);
        this.currentIndex++;
        continue;
      }

      if (cmd.type === 'password') {
        this.statuses[this.currentIndex] = 'confirming';
        this.sendControl({
          type: 'prompt-password',
          command: cmd,
          comments: [...this.accumulatedComments],
        });
        this.logger.log('info', `Password input requested (line ${cmd.lineNumber})`);
        this.broadcastState();
        return;
      }

      if (cmd.type === 'command') {
        this.statuses[this.currentIndex] = 'confirming';
        // Type command into terminal immediately (without Enter)
        this.shell.typeCommand(cmd.content);
        this.logger.log('command', `Typed: ${cmd.content}`);
        this.waitingForEnter = true;
        this.sendControl({
          type: 'prompt-confirm',
          command: cmd,
          comments: [...this.accumulatedComments],
        });
        this.logger.log('info', `Awaiting confirmation: ${cmd.content} (line ${cmd.lineNumber})`);
        this.broadcastState();
        return;
      }

      this.currentIndex++;
    }

    // All commands processed
    this.phase = 'completed';
    this.logger.log('info', 'Migration completed successfully');
    this.sendControl({ type: 'session-complete' });
    this.broadcastState();
  }

  private startCompletionDetection(): void {
    this.promptDetectionBuffer = '';
    this.clearTimers();

    // Fallback timeout
    this.completionTimer = setTimeout(() => {
      if (this.waitingForCompletion) {
        this.logger.log('warn', 'Command completion detected by timeout');
        this.onCommandComplete();
      }
    }, this.completionTimeout);
  }

  private checkForPrompt(): void {
    if (!this.waitingForCompletion) return;
    const stripped = this.stripAnsi(this.promptDetectionBuffer);
    // Split on \n, then each line on \r (carriage return). Shells like fish
    // use \r to draw right-prompts and status markers on the same line. Any
    // \r-segment that matches the prompt pattern indicates command completion.
    const lines = stripped.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const segments = lines[i].split('\r');
      let hasContent = false;
      for (const seg of segments) {
        const trimmed = seg.trim();
        if (trimmed.length === 0) continue;
        hasContent = true;
        if (this.promptPattern.test(trimmed)) {
          this.onCommandComplete();
          return;
        }
      }
      if (hasContent) return;
    }
  }

  private checkForInitialPrompt(): void {
    if (!this.waitingForInitialPrompt) return;
    const stripped = this.stripAnsi(this.promptDetectionBuffer);
    const lines = stripped.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const segments = lines[i].split('\r');
      for (const seg of segments) {
        const trimmed = seg.trim();
        if (trimmed.length === 0) continue;
        if (this.promptPattern.test(trimmed)) {
          this.logger.log('info', 'Shell prompt detected, starting commands');
          this.waitingForInitialPrompt = false;
          this.clearTimers();
          this.advanceToNext();
          return;
        }
      }
    }
  }

  private stripAnsi(s: string): string {
    return s
      // CSI sequences: \x1b[ optionally ? or > then digits/semicolons, letter
      .replace(/\x1b\[[?>=]?[0-9;]*[a-zA-Z]/g, '')
      // OSC sequences: \x1b] ... terminated by BEL or ST (content may include ; etc.)
      .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '')
      // Two-character escapes: \x1b followed by a single non-[ non-] char
      .replace(/\x1b[^[\]]/g, '');
  }

  private onCommandComplete(): void {
    if (!this.waitingForCompletion) return;
    this.waitingForCompletion = false;
    this.clearTimers();

    this.statuses[this.currentIndex] = 'completed';
    this.logger.log('info', `Command completed (line ${this.commands[this.currentIndex].lineNumber})`);
    this.sendControl({ type: 'command-complete', index: this.currentIndex, success: true });
    this.currentIndex++;
    this.broadcastState();
    this.advanceToNext();
  }

  private clearTimers(): void {
    if (this.completionTimer) {
      clearTimeout(this.completionTimer);
      this.completionTimer = null;
    }
    if (this.quiesceTimer) {
      clearTimeout(this.quiesceTimer);
      this.quiesceTimer = null;
    }
  }

  private broadcastState(): void {
    const state: SessionState = {
      phase: this.phase,
      commands: this.commands.map((cmd, i) => ({
        command: cmd,
        status: this.statuses[i] ?? 'pending',
      })),
      currentCommandIndex: this.currentIndex,
      accumulatedComments: this.accumulatedComments,
    };
    this.sendControl({ type: 'state-update', state });
  }
}
