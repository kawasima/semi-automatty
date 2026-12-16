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
// A password line (*****) is not a step of its own: it is input to the
// command before it, which keeps running while it asks. While a command has
// a password line left, the run watches for two things: a password prompt
// (it asks the operator, sends the password, and goes back to watching the
// same command) and the shell prompt (the command ended without asking; its
// remaining password lines are skipped). Skipping a password line sends
// nothing; the command still waits for input and the run keeps watching it.
// A command that is skipped takes its password lines with it.
//
// A decision is about what was observed when it was asked. When the shell's
// output shows that this is no longer so (the password prompt was replaced
// by other output, or the prompt the operator was asked about returned), the
// decision is withdrawn: the client is told, and an answer to it is rejected.
// A password is sent only while the password prompt is still the last thing
// the command printed.
//
// The end of a command is observed, never assumed. When neither prompt
// appears within the timeout, the run does not send anything (it would go to
// whatever is reading input now); it asks the operator.
//
// The run types each command on a line it clears first, so keys typed while
// the previous command ran do not join it. Clearing relies on the shell's
// line editing (see CLEAR_LINE); what the shell then does with the line is
// observed only through its output.

/**
 * Ctrl+E (end of line) then Ctrl+U (erase to the start). This empties the
 * line in bash and zsh (emacs key bindings), fish, and any program reading a
 * tty in canonical mode (sh, dash). Other key bindings (vi mode) are not
 * supported.
 */
const CLEAR_LINE = '\x05\x15';

type Timer = ReturnType<typeof setTimeout>;

type RunState =
  | { kind: 'ready' }
  | { kind: 'awaiting-prompt'; timer: Timer }
  /** A command typed on the line, waiting for approval. */
  | { kind: 'awaiting-approval'; step: StepId; index: number }
  /** `command` asked for a password; `index` is the password line that answers it. */
  | { kind: 'awaiting-password'; step: StepId; index: number; command: number }
  | { kind: 'executing'; index: number; timer: Timer }
  /** No prompt was seen in time. `index` is null while waiting for the first prompt. */
  | { kind: 'unresolved'; step: StepId; index: number | null }
  | { kind: 'finished'; phase: 'completed' | 'failed' | 'aborted' };

export interface OrchestratorOptions {
  /** How long to wait for a prompt before asking the operator. */
  promptTimeoutMs?: number;
}

export class CommandOrchestrator {
  private commands: ParsedCommand[] = [];
  private statuses: CommandStatus[] = [];
  private outcomes: Array<CommandOutcome | undefined> = [];
  /** For each password line, the command it answers. */
  private owners: Array<number | null> = [];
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

  /**
   * Keystrokes reach the shell except while the run waits for the operator's
   * answer to what is on the line or what the command asked.
   */
  acceptsTerminalInput(): boolean {
    return this.state.kind !== 'awaiting-approval' && this.state.kind !== 'awaiting-password';
  }

  start(content: string): void {
    if (this.state.kind !== 'ready') return this.reject('The run has already started');
    this.commands = parseCommandList(content);
    this.statuses = this.commands.map(() => 'pending');
    this.outcomes = this.commands.map(() => undefined);
    this.owners = ownersOf(this.commands);
    this.currentIndex = 0;

    const orphan = this.commands.find((c, i) => c.type === 'password' && this.owners[i] === null);
    if (orphan) {
      const message = `Line ${orphan.lineNumber}: ***** must follow the command that asks for the password`;
      this.logger.log('error', message);
      this.reject(message);
      this.finish('failed');
      return;
    }
    const count = this.commands.filter((c) => c.type === 'command').length;
    this.logger.log('info', `Loaded ${count} commands`);
    this.logger.log('info', 'Run started, waiting for the shell prompt...');
    this.state = { kind: 'awaiting-prompt', timer: this.promptTimer(null) };
    this.broadcastState();
    // The prompt may already be on screen.
    this.onOutputQuiet();
  }

  confirm(step: StepId): void {
    const s = this.state;
    if (s.kind !== 'awaiting-approval' || s.step !== step) return this.rejectStep(step);
    this.logger.log('info', `Executing: ${this.commands[s.index].content}`);
    this.shell.write('\n');
    this.watch(s.index);
  }

  confirmPassword(step: StepId, password: string): void {
    const s = this.state;
    if (s.kind !== 'awaiting-password' || s.step !== step) return this.rejectStep(step);
    // Checked again at the moment of sending: output may have arrived since.
    if (!this.detector.atPrompt('password-prompt')) {
      this.reject(`Did not send the password for step ${step}: the command is no longer asking for it`);
      this.expirePassword(s);
      return;
    }
    this.shell.write(`${password}\n`);
    this.statuses[s.index] = 'completed';
    this.logger.log('command', `Sent the password (line ${this.commands[s.index].lineNumber})`);
    this.watch(s.command);
  }

  skip(step: StepId): void {
    const s = this.state;
    if (s.kind === 'awaiting-password' && s.step === step) {
      this.statuses[s.index] = 'skipped';
      this.logger.log('warn', `Skipped the password (line ${this.commands[s.index].lineNumber}); the command may still be waiting for input`);
      this.watch(s.command);
      return;
    }
    if (s.kind !== 'awaiting-approval' || s.step !== step) return this.rejectStep(step);
    this.shell.write(CLEAR_LINE);
    this.statuses[s.index] = 'skipped';
    this.skipInputs(s.index, 'its command was skipped');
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
    if (s.kind === 'awaiting-approval') this.shell.write(CLEAR_LINE);
    this.logger.log('warn', 'Run aborted by the operator');
    this.finish('aborted');
  }

  /** Stops all timers; the session is over. */
  dispose(): void {
    this.clearTimer();
    this.detector.dispose();
    if (this.state.kind !== 'finished') this.state = { kind: 'finished', phase: 'aborted' };
  }

  /** Watches command `index` for its next prompt, from what the shell prints next. */
  private watch(index: number): void {
    this.detector.reset();
    this.statuses[index] = 'executing';
    this.state = { kind: 'executing', index, timer: this.promptTimer(index) };
    this.broadcastState();
  }

  /** The first password line of command `index` that has not been answered. */
  private nextInput(index: number): number | undefined {
    const i = this.owners.findIndex((owner, j) => owner === index && this.statuses[j] === 'pending');
    return i === -1 ? undefined : i;
  }

  /** What command `index` is expected to show next. */
  private expecting(index: number): PromptKind {
    return this.nextInput(index) === undefined ? 'shell-prompt' : 'password-prompt';
  }

  private onOutputQuiet(): void {
    const s = this.state;
    if (s.kind === 'awaiting-password') {
      if (!this.detector.atPrompt('password-prompt')) this.expirePassword(s);
      return;
    }
    if (s.kind === 'awaiting-prompt' || (s.kind === 'unresolved' && s.index === null)) {
      if (!this.detector.atPrompt('shell-prompt')) return;
      this.withdraw('the shell prompt appeared');
      this.logger.log('info', 'Shell prompt detected, starting commands');
      this.advance();
      return;
    }
    if (s.kind !== 'executing' && s.kind !== 'unresolved') return;
    const index = s.index!;
    const input = this.nextInput(index);
    if (input !== undefined && this.detector.atPrompt('password-prompt')) {
      this.withdraw('the command asked for a password');
      this.askPassword(index, input);
    } else if (this.detector.atPrompt('shell-prompt')) {
      this.withdraw('the shell prompt returned');
      this.complete(index, { result: 'completed', basis: 'shell-prompt' });
    }
  }

  /**
   * The command printed something after asking for the password (it gave up,
   * failed, or ended): the request is withdrawn and the password line stays
   * unanswered, to be asked again if the command asks again. The output is
   * kept: it is what the command is judged by next.
   */
  private expirePassword(s: Extract<RunState, { kind: 'awaiting-password' }>): void {
    this.withdraw('the command is no longer asking for the password');
    this.statuses[s.index] = 'pending';
    this.logger.log('warn', `The password prompt is gone (line ${this.commands[s.index].lineNumber}); nothing was sent`);
    this.statuses[s.command] = 'executing';
    this.state = { kind: 'executing', index: s.command, timer: this.promptTimer(s.command) };
    this.broadcastState();
    this.onOutputQuiet();
  }

  /** Tells the client that the decision it was asked for no longer applies. */
  private withdraw(reason: string): void {
    const s = this.state;
    if (s.kind === 'awaiting-password' || s.kind === 'unresolved') {
      this.sendControl({ type: 'decision-withdrawn', step: s.step, reason });
    }
  }

  private askPassword(command: number, index: number): void {
    this.clearTimer();
    const step = ++this.lastStep;
    this.statuses[command] = 'executing';
    this.statuses[index] = 'confirming';
    this.state = { kind: 'awaiting-password', step, index, command };
    this.sendControl({ type: 'prompt-password', step, command: this.commands[index], comments: this.commentsBefore(index) });
    this.logger.log('info', `The command asks for a password (line ${this.commands[index].lineNumber})`);
    this.broadcastState();
  }

  private promptTimer(index: number | null): Timer {
    return setTimeout(() => this.onPromptTimeout(index), this.promptTimeoutMs);
  }

  private onPromptTimeout(index: number | null): void {
    const s = this.state;
    const stillWaiting =
      (index === null && s.kind === 'awaiting-prompt') || (s.kind === 'executing' && s.index === index);
    if (!stillWaiting) return;
    const step = ++this.lastStep;
    this.state = { kind: 'unresolved', step, index };
    const seconds = this.promptTimeoutMs / 1000;
    const expecting = index === null ? 'shell-prompt' : this.expecting(index);
    if (index === null) {
      this.logger.log('warn', `No shell prompt detected within ${seconds} s. Check the prompt pattern.`);
    } else {
      this.statuses[index] = 'unresolved';
      const what = expecting === 'password-prompt' ? 'password or shell prompt' : 'prompt';
      this.logger.log('warn', `No ${what} within ${seconds} s after: ${this.commands[index].content}. It may still be running.`);
    }
    this.sendControl({ type: 'prompt-unresolved', step, index, expecting, waitedMs: this.promptTimeoutMs });
    this.broadcastState();
  }

  private complete(index: number, outcome: CommandOutcome): void {
    this.clearTimer();
    this.outcomes[index] = outcome;
    this.skipInputs(index, 'the command did not ask for it');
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
      outcome.basis === 'shell-prompt'
        ? `Command ended (line ${line}): shell prompt returned; exit status not checked`
        : `Command ended (line ${line}): marked completed by the operator`,
    );
    this.sendControl({ type: 'command-complete', index, outcome });
    this.currentIndex = index + 1;
    this.advance();
  }

  /** Marks the unanswered password lines of command `index` skipped. */
  private skipInputs(index: number, why: string): void {
    for (let input = this.nextInput(index); input !== undefined; input = this.nextInput(index)) {
      this.statuses[input] = 'skipped';
      this.logger.log('info', `Password not sent (line ${this.commands[input].lineNumber}): ${why}`);
    }
  }

  /** The comment lines directly above line `index`. */
  private commentsBefore(index: number): string[] {
    const comments: string[] = [];
    for (let i = index - 1; i >= 0 && (this.commands[i].type === 'comment' || this.commands[i].type === 'empty'); i--) {
      if (this.commands[i].type === 'comment') comments.unshift(this.commands[i].content);
    }
    return comments;
  }

  private advance(): void {
    this.clearTimer();
    this.accumulatedComments = [];

    while (this.currentIndex < this.commands.length) {
      const index = this.currentIndex;
      const cmd = this.commands[index];
      this.currentIndex++;

      if (cmd.type === 'comment') this.accumulatedComments.push(cmd.content);
      // Password lines, and the comments above them, belong to the command before.
      if (cmd.type === 'password') this.accumulatedComments = [];
      if (cmd.type !== 'command') continue;

      this.currentIndex = index;
      const step = ++this.lastStep;
      const comments = [...this.accumulatedComments];
      this.statuses[index] = 'confirming';
      // Type the command without Enter, on an empty line, for the operator to review.
      this.shell.write(CLEAR_LINE + cmd.content);
      this.logger.log('command', `Typed: ${cmd.content}`);
      this.state = { kind: 'awaiting-approval', step, index };
      this.sendControl({ type: 'prompt-confirm', step, command: cmd, comments });
      this.logger.log('info', `Awaiting confirmation: ${cmd.content} (line ${cmd.lineNumber})`);
      this.broadcastState();
      return;
    }

    this.logger.log('info', 'Run finished: every step was handled. Exit statuses were not checked.');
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
    const pending = 'step' in s ? `step ${s.step} is pending` : 'nothing is pending';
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

/** For each password line, the nearest command above it (null if none). */
function ownersOf(commands: ParsedCommand[]): Array<number | null> {
  let owner: number | null = null;
  return commands.map((c, i) => {
    if (c.type === 'command') owner = i;
    return c.type === 'password' ? owner : null;
  });
}
