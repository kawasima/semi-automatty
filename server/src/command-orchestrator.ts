import type { ParsedCommand, CommandStatus, CommandOutcome, PromptKind, SessionPhase, SessionState } from '../../shared/types.js';
import type { ServerMessage, StepId } from '../../shared/protocol.js';
import { parseCommandList } from './command-parser.js';
import type { ShellProvider } from './shell-provider.js';
import type { PromptDetector } from './prompt-detector.js';
import { Logger } from './logger.js';

// Runs a command list one step at a time, with the operator's approval.
//
// The run is always in exactly one of the states below, and each state carries
// the data that is valid in it. An operation is accepted only in the state it
// belongs to, and an answer from the operator must name the step it answers:
// a late or repeated answer (a second click, a key held down, a gesture seen
// twice) refers to a step that is no longer pending and is rejected instead of
// acting on whatever is pending now.
//
// The end of a command is observed, never assumed. What ends it depends on
// the step after it: a command followed by a password step ends when it asks
// for the password, any other when the shell prompt returns. When the
// expected prompt does not appear within the timeout, the run does not send
// the next step (it would go to whatever is reading input now); it asks the
// operator.
//
// The run owns the shell's input line while it types a command: it clears the
// line first, so keys typed while the previous command ran cannot become part
// of the command the operator approves.

/** Ctrl+E (end of line) then Ctrl+U (erase to the start): an empty line in readline, zsh, fish and a tty in canonical mode. */
const CLEAR_LINE = '\x05\x15';

type RunState =
  | { kind: 'ready' }
  | { kind: 'awaiting-prompt'; timer: ReturnType<typeof setTimeout> }
  | { kind: 'awaiting-approval'; step: StepId; index: number; password: boolean }
  | { kind: 'executing'; index: number; expecting: PromptKind; timer: ReturnType<typeof setTimeout> }
  /** The expected prompt was not seen in time. `index` is null while waiting for the first prompt. */
  | { kind: 'unresolved'; step: StepId; index: number | null; expecting: PromptKind }
  | { kind: 'finished'; phase: 'completed' | 'failed' | 'aborted' };

export interface OrchestratorOptions {
  /** How long to wait for a prompt before asking the operator. */
  promptTimeoutMs?: number;
}

export class CommandOrchestrator {
  private commands: ParsedCommand[] = [];
  private statuses: CommandStatus[] = [];
  private outcomes: Array<CommandOutcome | undefined> = [];
  private currentIndex = 0;
  private accumulatedComments: string[] = [];
  private state: RunState = { kind: 'ready' };
  private lastStep: StepId = 0;
  private readonly promptTimeoutMs: number;

  constructor(
    private readonly shell: ShellProvider,
    private readonly detector: PromptDetector,
    private readonly sendControl: (msg: ServerMessage) => void,
    private readonly logger: Logger,
    options: OrchestratorOptions = {},
  ) {
    this.promptTimeoutMs = options.promptTimeoutMs ?? 30_000;
    detector.onQuiet = () => this.onOutputQuiet();
  }

  get currentPhase(): SessionPhase {
    switch (this.state.kind) {
      case 'ready':
        return 'ready';
      case 'finished':
        return this.state.phase;
      default:
        return 'running';
    }
  }

  /** Keystrokes reach the shell except while a typed command awaits approval. */
  acceptsTerminalInput(): boolean {
    return this.state.kind !== 'awaiting-approval';
  }

  start(content: string): void {
    if (this.state.kind !== 'ready') return this.reject('The run has already started');
    this.commands = parseCommandList(content);
    this.statuses = this.commands.map(() => 'pending');
    this.outcomes = this.commands.map(() => undefined);
    this.currentIndex = 0;
    const count = this.commands.filter((c) => c.type === 'command' || c.type === 'password').length;
    this.logger.log('info', `Loaded ${count} commands`);
    this.logger.log('info', 'Migration execution started, waiting for shell prompt...');
    this.state = { kind: 'awaiting-prompt', timer: this.promptTimer(null, 'shell-prompt') };
    this.broadcastState();
    // The prompt may already be on screen.
    this.onOutputQuiet();
  }

  confirm(step: StepId): void {
    const s = this.state;
    if (s.kind !== 'awaiting-approval' || s.step !== step || s.password) return this.rejectStep(step);
    this.logger.log('info', `Executing: ${this.commands[s.index].content}`);
    this.execute(s.index, '');
  }

  confirmPassword(step: StepId, password: string): void {
    const s = this.state;
    if (s.kind !== 'awaiting-approval' || s.step !== step || !s.password) return this.rejectStep(step);
    this.logger.log('command', 'Executing: ***** (password input)');
    this.execute(s.index, password);
  }

  skip(step: StepId): void {
    const s = this.state;
    if (s.kind !== 'awaiting-approval' || s.step !== step) return this.rejectStep(step);
    if (!s.password) this.shell.write(CLEAR_LINE);
    this.statuses[s.index] = 'skipped';
    this.logger.log('info', `Skipped: ${this.commands[s.index].content} (line ${this.commands[s.index].lineNumber})`);
    this.currentIndex = s.index + 1;
    this.advance();
  }

  /** The operator's decision when the end of a step could not be observed. */
  resolve(step: StepId, result: 'completed' | 'failed'): void {
    const s = this.state;
    if (s.kind !== 'unresolved' || s.step !== step) return this.rejectStep(step);
    if (s.index === null) {
      if (result === 'completed') {
        this.logger.log('info', 'Operator confirmed the shell is ready, starting commands');
        this.advance();
      } else {
        this.logger.log('error', 'Operator stopped the run: no shell prompt');
        this.finish('failed');
      }
      return;
    }
    this.complete(s.index, { result, basis: 'operator' });
  }

  abort(): void {
    const s = this.state;
    if (s.kind === 'finished') return;
    if (s.kind === 'awaiting-approval' && !s.password) this.shell.write(CLEAR_LINE);
    this.logger.log('warn', 'Migration aborted by user');
    this.finish('aborted');
  }

  /** Stops all timers; the session is over. */
  dispose(): void {
    this.clearTimer();
    this.detector.dispose();
    if (this.state.kind !== 'finished') this.state = { kind: 'finished', phase: 'aborted' };
  }

  private execute(index: number, line: string): void {
    // Only what the shell prints after this Enter can end the command.
    this.detector.reset();
    this.shell.write(`${line}\n`);
    this.statuses[index] = 'executing';
    const expecting = this.expectedPrompt(index);
    this.state = { kind: 'executing', index, expecting, timer: this.promptTimer(index, expecting) };
    this.broadcastState();
  }

  /** What ends step `index`: the next step's password prompt, or the shell prompt. */
  private expectedPrompt(index: number): PromptKind {
    const next = this.commands.slice(index + 1).find((c) => c.type === 'command' || c.type === 'password');
    return next?.type === 'password' ? 'password-prompt' : 'shell-prompt';
  }

  private onOutputQuiet(): void {
    const s = this.state;
    const waiting =
      s.kind === 'awaiting-prompt' ? { index: null, expecting: 'shell-prompt' as const } :
      s.kind === 'executing' || s.kind === 'unresolved' ? s :
      null;
    if (!waiting || !this.detector.atPrompt(waiting.expecting)) return;

    if (waiting.index === null) {
      this.logger.log('info', 'Shell prompt detected, starting commands');
      this.advance();
    } else {
      this.complete(waiting.index, { result: 'completed', basis: waiting.expecting });
    }
  }

  private promptTimer(index: number | null, expecting: PromptKind): ReturnType<typeof setTimeout> {
    return setTimeout(() => this.onPromptTimeout(index, expecting), this.promptTimeoutMs);
  }

  private onPromptTimeout(index: number | null, expecting: PromptKind): void {
    const s = this.state;
    const stillWaiting =
      (index === null && s.kind === 'awaiting-prompt') || (s.kind === 'executing' && s.index === index);
    if (!stillWaiting) return;
    const step = ++this.lastStep;
    this.state = { kind: 'unresolved', step, index, expecting };
    const seconds = this.promptTimeoutMs / 1000;
    if (index === null) {
      this.logger.log('warn', `No shell prompt detected within ${seconds} s. Check the prompt pattern.`);
    } else {
      this.statuses[index] = 'unresolved';
      const what = expecting === 'password-prompt' ? 'password prompt' : 'prompt';
      this.logger.log('warn', `No ${what} within ${seconds} s after: ${this.commands[index].content}. It may still be running.`);
    }
    this.sendControl({ type: 'prompt-unresolved', step, index, expecting, waitedMs: this.promptTimeoutMs });
    this.broadcastState();
  }

  private complete(index: number, outcome: CommandOutcome): void {
    this.clearTimer();
    this.outcomes[index] = outcome;
    const line = this.commands[index].lineNumber;
    if (outcome.result === 'failed') {
      this.statuses[index] = 'failed';
      this.logger.log('error', `Command marked as failed by the operator (line ${line})`);
      this.sendControl({ type: 'command-complete', index, outcome });
      this.finish('failed');
      return;
    }
    this.statuses[index] = 'completed';
    this.logger.log(
      'info',
      outcome.basis === 'shell-prompt' ? `Command completed (line ${line}): shell prompt returned; exit status not checked` :
      outcome.basis === 'password-prompt' ? `Command is asking for the password (line ${line})` :
      `Command completed (line ${line}): marked by the operator`,
    );
    this.sendControl({ type: 'command-complete', index, outcome });
    this.currentIndex = index + 1;
    this.advance();
  }

  private advance(): void {
    this.clearTimer();
    this.accumulatedComments = [];

    while (this.currentIndex < this.commands.length) {
      const index = this.currentIndex;
      const cmd = this.commands[index];

      if (cmd.type === 'empty') {
        this.currentIndex++;
        continue;
      }
      if (cmd.type === 'comment') {
        this.accumulatedComments.push(cmd.content);
        this.currentIndex++;
        continue;
      }

      const step = ++this.lastStep;
      const comments = [...this.accumulatedComments];
      this.statuses[index] = 'confirming';
      if (cmd.type === 'password') {
        this.state = { kind: 'awaiting-approval', step, index, password: true };
        this.sendControl({ type: 'prompt-password', step, command: cmd, comments });
        this.logger.log('info', `Password input requested (line ${cmd.lineNumber})`);
      } else {
        // Type the command without Enter, on an empty line, for the operator to review.
        this.shell.write(CLEAR_LINE + cmd.content);
        this.logger.log('command', `Typed: ${cmd.content}`);
        this.state = { kind: 'awaiting-approval', step, index, password: false };
        this.sendControl({ type: 'prompt-confirm', step, command: cmd, comments });
        this.logger.log('info', `Awaiting confirmation: ${cmd.content} (line ${cmd.lineNumber})`);
      }
      this.broadcastState();
      return;
    }

    this.logger.log('info', 'Migration completed successfully');
    this.finish('completed');
    this.sendControl({ type: 'session-complete' });
  }

  private finish(phase: 'completed' | 'failed' | 'aborted'): void {
    this.clearTimer();
    this.state = { kind: 'finished', phase };
    this.broadcastState();
  }

  private clearTimer(): void {
    const s = this.state;
    if (s.kind === 'awaiting-prompt' || s.kind === 'executing') clearTimeout(s.timer);
  }

  private rejectStep(step: StepId): void {
    const s = this.state;
    const pending = s.kind === 'awaiting-approval' || s.kind === 'unresolved' ? `step ${s.step} is pending` : 'nothing is pending';
    this.reject(`Ignored an answer for step ${step}: ${pending}`);
  }

  private reject(message: string): void {
    this.sendControl({ type: 'error', message });
  }

  private broadcastState(): void {
    const state: SessionState = {
      phase: this.currentPhase,
      commands: this.commands.map((command, i) => ({
        command,
        status: this.statuses[i] ?? 'pending',
        ...(this.outcomes[i] ? { outcome: this.outcomes[i] } : {}),
      })),
      currentCommandIndex: this.currentIndex,
      accumulatedComments: this.accumulatedComments,
    };
    this.sendControl({ type: 'state-update', state });
  }
}
