import { DIRECTIVES, type ParsedCommand, type CommandStatus, type CommandOutcome, type PromptKind, type SessionPhase, type SessionState } from '../../shared/types.js';
import type { ExitStatusReader } from './exit-status.js';
import type { Decision, ServerMessage, StepId } from '../../shared/protocol.js';
import { parseCommandList } from '../../shared/command-parser.js';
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
// A decision is about what was observed when it was asked, and is taken only
// while that holds. How it ends is said where its cause is (`settle`):
// answered; withdrawn, which everyone who was asked is told; or over with
// the session, which its end tells everyone. It is withdrawn when the shell's
// output shows it no longer applies (the password prompt was replaced by
// other output, the prompt the operator was asked about returned), and when
// an operation makes it moot (Abort Run, Stop Command). The state changes in
// one place (`transition`), which refuses to leave a decision that ended in
// none of these ways: no path can drop one silently. A password is sent only while the password
// prompt is still the last thing the command printed.
//
// The end of a command is observed, never assumed. When neither prompt
// appears within the timeout, the run does not send anything (it would go to
// whatever is reading input now); it asks the operator.
//
// Whether exit statuses are checked is decided by what the shell did, not by
// what was set up for it: a hook given to the shell at startup can be removed
// by the operator's startup files, or never installed (an older bash). The run
// checks them if the shell reported a status before the prompt it starts
// from, and nothing was typed in between. A list that says
// `#!require-exit-status` is refused otherwise.
//
// When it checks them, a command whose prompt returned is complete only if it
// exited 0. Any other status, or a prompt that came back without a report,
// stops the run until the operator decides whether to carry on. When it does
// not, the returned prompt is all there is, and the run says so.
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

/**
 * Keys that make the shell or the command act: Enter (CR, LF), and Ctrl-C,
 * Ctrl-D, Ctrl-Z and Ctrl-\, which a terminal turns into a signal or an end
 * of input.
 */
const ACTING_KEYS = [0x0d, 0x0a, 0x03, 0x04, 0x1a, 0x1c];

type Timer = ReturnType<typeof setTimeout>;

/**
 * Why an operation was refused, or null if it was taken. A refusal is the
 * answer to whoever asked, and changes nothing; what a taken operation leads
 * to (a failed run among it) is the run's, and is logged and broadcast.
 */
export type Refusal = string | null;

/**
 * How a decision stops being asked: answered; withdrawn, which is told; or
 * over with the session, whose end (`disconnected`) tells it.
 */
type Ending = 'answered' | 'session-ended' | { withdrawn: string };

type RunState =
  | { kind: 'ready' }
  | { kind: 'awaiting-prompt'; timer: Timer }
  /** A command typed on the line, waiting for approval. */
  | { kind: 'awaiting-approval'; step: StepId; index: number; comments: string[] }
  /** `command` asked for a password; `index` is the password line that answers it. */
  | { kind: 'awaiting-password'; step: StepId; index: number; command: number }
  | { kind: 'executing'; index: number; timer: Timer }
  /** No prompt was seen in time. `index` is null while waiting for the first prompt. */
  | { kind: 'unresolved'; step: StepId; index: number | null; expecting: PromptKind }
  /** Command `index` ended with `exitStatus` other than 0, or null for no report. */
  | { kind: 'awaiting-exit-decision'; step: StepId; index: number; exitStatus: number | null }
  | { kind: 'finished'; phase: 'completed' | 'failed' | 'aborted' };

export interface OrchestratorOptions {
  /** How long to wait for a prompt before asking the operator. */
  promptTimeoutMs?: number;
  /** Reads the shell's exit-status reports; null for a shell set up to make none. */
  exitStatus?: ExitStatusReader | null;
  /**
   * Numbers the next decision. The session numbers every question it asks
   * (its connection's too) in one sequence; a run alone counts from 1.
   */
  nextStep?: () => StepId;
}

export class CommandOrchestrator {
  /** The name of the list loaded, once one is. */
  private list: string | null = null;
  private commands: ParsedCommand[] = [];
  private statuses: CommandStatus[] = [];
  private outcomes: Array<CommandOutcome | undefined> = [];
  /** For each password line, the command it answers. */
  private owners: Array<number | null> = [];
  private currentIndex = 0;
  private accumulatedComments: string[] = [];
  private state: RunState = { kind: 'ready' };
  /** The decision `settle` ended, until the state moves on from it. */
  private settled: StepId | null = null;
  private readonly nextStep: () => StepId;
  private readonly promptTimeoutMs: number;
  private readonly exitStatus: ExitStatusReader | null;
  /** Whether this run checks exit statuses: decided at the prompt it starts from. */
  private checksExitStatus = false;

  constructor(
    private readonly shell: ShellProvider,
    private readonly detector: PromptDetector,
    private readonly sendControl: (msg: ServerMessage) => void,
    private readonly logger: Logger,
    options: OrchestratorOptions = {},
  ) {
    this.promptTimeoutMs = options.promptTimeoutMs ?? 30_000;
    this.exitStatus = options.exitStatus ?? null;
    let last = 0;
    this.nextStep = options.nextStep ?? (() => ++last);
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
    return (
      this.state.kind !== 'awaiting-approval' &&
      this.state.kind !== 'awaiting-password' &&
      // The shell is at its prompt: a line typed there would run outside the list.
      this.state.kind !== 'awaiting-exit-decision'
    );
  }

  /**
   * Keystrokes from the operator's terminal, passed on while the run accepts
   * them. A key that makes the shell or the command act (ACTING_KEYS) starts
   * what is observed afresh, as the run's own writes do; other keys are
   * echoed and change nothing that was observed.
   */
  terminalInput(data: Buffer): void {
    if (!this.acceptsTerminalInput()) return;
    if (ACTING_KEYS.some((key) => data.includes(key))) this.write(data);
    else this.shell.write(data);
  }

  /**
   * Writes to the shell for the run. What follows is the shell's answer to
   * this: what was observed before it (output, a reported status) is
   * forgotten, whatever the state, and only what the shell prints next counts.
   */
  private write(data: string | Buffer): void {
    this.forgetObservations();
    this.shell.write(data);
  }

  /**
   * Loads `content` and starts the run. Refused, with the run left as it was,
   * once a run has started. A list the run cannot carry out is not refused:
   * the run fails, and the log says why.
   */
  start(content: string, name: string): Refusal {
    if (this.state.kind !== 'ready') return 'The run has already started';
    this.list = name;
    this.commands = parseCommandList(content);
    this.statuses = this.commands.map(() => 'pending');
    this.outcomes = this.commands.map(() => undefined);
    this.owners = ownersOf(this.commands);
    this.currentIndex = 0;

    const failure = this.refusal();
    if (failure) {
      this.logger.log('error', failure);
      this.finish('failed');
      return null;
    }
    const count = this.commands.filter((c) => c.type === 'command').length;
    this.logger.log('info', `Loaded ${count} commands`);
    this.logger.log('info', 'Run started, waiting for the shell prompt...');
    this.transition({ kind: 'awaiting-prompt', timer: this.promptTimer(null) });
    this.broadcastState();
    // The prompt may already be on screen.
    this.onOutputQuiet();
    return null;
  }

  confirm(step: StepId): Refusal {
    const s = this.state;
    if (s.kind !== 'awaiting-approval' || s.step !== step) return this.notPending(step);
    this.settle('answered');
    this.logger.log('info', `Executing: ${this.commands[s.index].content}`);
    this.write('\n');
    this.watch(s.index);
    return null;
  }

  /**
   * Sends the password step `step` asks for. Refused, and nothing changes,
   * if output came after the prompt: what the command shows once that output
   * is quiet decides whether the question still stands (onOutputQuiet).
   */
  confirmPassword(step: StepId, password: string): Refusal {
    const s = this.state;
    if (s.kind !== 'awaiting-password' || s.step !== step) return this.notPending(step);
    // Checked again at the moment of sending: output may have arrived since.
    if (!this.detector.atPrompt('password-prompt')) {
      return `Did not send the password for step ${step}: the command printed more after asking for it`;
    }
    this.settle('answered');
    this.write(`${password}\n`);
    this.statuses[s.index] = 'completed';
    this.logger.log('command', `Sent the password (line ${this.commands[s.index].lineNumber})`);
    this.watch(s.command);
    return null;
  }

  skip(step: StepId): Refusal {
    const s = this.state;
    if (s.kind === 'awaiting-password' && s.step === step) {
      this.settle('answered');
      this.statuses[s.index] = 'skipped';
      this.logger.log('warn', `Skipped the password (line ${this.commands[s.index].lineNumber}); the command may still be waiting for input`);
      this.watch(s.command);
      return null;
    }
    if (s.kind !== 'awaiting-approval' || s.step !== step) return this.notPending(step);
    this.settle('answered');
    this.write(CLEAR_LINE);
    this.statuses[s.index] = 'skipped';
    this.skipInputs(s.index, 'its command was skipped');
    this.logger.log('info', `Skipped: ${this.commands[s.index].content} (line ${this.commands[s.index].lineNumber})`);
    this.currentIndex = s.index + 1;
    this.advance();
    return null;
  }

  /**
   * The operator's decision when the end of a step could not be observed, or
   * when it did not exit 0.
   */
  resolve(step: StepId, result: 'completed' | 'failed'): Refusal {
    const s = this.state;
    if (s.kind === 'awaiting-exit-decision' && s.step === step) {
      this.settle('answered');
      this.complete(s.index, { result, basis: 'operator', exitStatus: s.exitStatus });
      return null;
    }
    if (s.kind !== 'unresolved' || s.step !== step) return this.notPending(step);
    this.settle('answered');
    if (s.index === null) {
      if (result === 'completed') {
        this.logger.log('info', 'Operator confirmed the shell is ready');
        this.begin();
      } else {
        this.logger.log('error', 'Operator stopped the run: no shell prompt');
        this.finish('failed');
      }
      return null;
    }
    this.complete(s.index, { result, basis: 'operator' });
    return null;
  }

  /**
   * Abort Run: types nothing more. A command already running goes on: Stop
   * Command (`interrupt`) asks it to stop.
   */
  abort(): void {
    const s = this.state;
    if (s.kind === 'finished') return;
    this.settle({ withdrawn: 'the run was aborted' });
    if (s.kind === 'awaiting-approval') this.write(CLEAR_LINE);
    this.logger.log('warn', 'Run aborted by the operator');
    this.finish('aborted');
  }

  /**
   * Stop Command: sends Ctrl-C, which asks the foreground command to stop;
   * the shell decides what it does. The run goes on observing as for any
   * output: the prompt that comes back, and its exit status, end the command.
   * Refused while a typed command awaits approval (Ctrl-C would erase it
   * behind the run's back: Skip does that) and while the run waits for a
   * decision on a command that has returned to the prompt. Taken otherwise,
   * after the run is over too: a command Abort Run left running is stopped so.
   *
   * Whatever the state, the run goes on only from what the shell prints
   * after Ctrl-C (see write). What was asked about the running command (its
   * password, how it ended when no prompt came) was asked of a command
   * Ctrl-C now changes: it is withdrawn at once, and the run watches the
   * command afresh.
   */
  interrupt(): Refusal {
    const s = this.state;
    if (s.kind === 'awaiting-approval') return 'No command is running: the typed command awaits approval (Skip erases it)';
    if (s.kind === 'awaiting-exit-decision') return 'No command is running: the shell is at its prompt';
    // What the run knows runs: a command it is watching. Otherwise the shell's foreground, whatever it is.
    const index = s.kind === 'executing' ? s.index : s.kind === 'awaiting-password' ? s.command : s.kind === 'unresolved' ? s.index : null;
    this.logger.log('warn', index === null ? 'Sent Ctrl-C to the shell' : `Sent Ctrl-C to the running command (line ${this.commands[index].lineNumber})`);
    this.settle({ withdrawn: 'Ctrl-C was sent to the command' });
    this.write('\x03');
    if (s.kind === 'awaiting-password') {
      this.statuses[s.index] = 'pending';
      this.watch(s.command);
    } else if (s.kind === 'unresolved' && s.index !== null) {
      this.watch(s.index);
    } else if (s.kind === 'unresolved') {
      this.transition({ kind: 'awaiting-prompt', timer: this.promptTimer(null) });
      this.broadcastState();
    }
    return null;
  }

  /** Stops all timers; the session is over, and so is what it asked, as its end says. */
  dispose(): void {
    this.detector.dispose();
    this.settle('session-ended');
    if (this.state.kind !== 'finished') this.transition({ kind: 'finished', phase: 'aborted' });
  }

  /**
   * Ends the decision the run waits for, if any (see Ending). Said where the
   * cause is, before the state moves on (see transition).
   */
  private settle(ending: Ending): void {
    const s = this.state;
    if (!('step' in s) || this.settled === s.step) return;
    if (typeof ending === 'object') this.sendControl({ type: 'decision-withdrawn', step: s.step, reason: ending.withdrawn });
    this.settled = s.step;
  }

  /**
   * The one place the state changes. A decision the run waited for must
   * have been settled first: leaving it otherwise is a fault of the run, and
   * is thrown rather than left unsaid to those who were asked.
   */
  private transition(next: RunState): void {
    const prev = this.state;
    if ('step' in prev && this.settled !== prev.step && !('step' in next && next.step === prev.step)) {
      throw new Error(`Step ${prev.step} was left neither answered nor withdrawn`);
    }
    if (prev.kind === 'awaiting-prompt' || prev.kind === 'executing') clearTimeout(prev.timer);
    this.state = next;
  }

  /**
   * The prompt on screen and the status reported before it are two
   * observations of one state of the shell, and Enter (the run's or the
   * operator's) ends that state: both are forgotten together, and only what
   * the shell shows next counts for either.
   */
  private forgetObservations(): void {
    this.detector.reset();
    this.exitStatus?.reset();
  }

  /** Watches command `index` for its next prompt, from what the shell prints next. */
  private watch(index: number): void {
    this.forgetObservations();
    this.statuses[index] = 'executing';
    this.transition({ kind: 'executing', index, timer: this.promptTimer(index) });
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
      this.settle({ withdrawn: 'the shell prompt appeared' });
      this.logger.log('info', 'Shell prompt detected');
      this.begin();
      return;
    }
    if (s.kind !== 'executing' && s.kind !== 'unresolved') return;
    const index = s.index!;
    const input = this.nextInput(index);
    if (input !== undefined && this.detector.atPrompt('password-prompt')) {
      this.settle({ withdrawn: 'the command asked for a password' });
      this.askPassword(index, input);
    } else if (this.detector.atPrompt('shell-prompt')) {
      this.settle({ withdrawn: 'the shell prompt returned' });
      this.ended(index);
    }
  }

  /**
   * The shell is at the prompt the run starts from: whether it reported a
   * status before it decides whether this run checks them.
   */
  private begin(): void {
    this.checksExitStatus = this.exitStatus?.latest() != null;
    const required = this.commands.find((c) => c.type === 'directive' && c.content === 'require-exit-status');
    if (!this.checksExitStatus) {
      const why = this.exitStatus
        ? 'the shell did not report an exit status before its prompt (its startup files may have removed the hook, the shell may be a bash older than 5.1, or the prompt is not that shell\'s)'
        : 'this connection\'s shell does not report them (a local fish, bash 5.1 or later, or zsh does)';
      if (required) {
        // The run fails here, after an answer or a prompt it waited for: no
        // request is refused, so the reason is logged and not sent as an error.
        this.logger.log('error', `Line ${required.lineNumber}: this list requires exit statuses, and ${why}`);
        this.finish('failed');
        return;
      }
      this.logger.log('info', `Exit statuses are not checked: ${why}. A returned prompt is all that is observed`);
    } else {
      this.logger.log('info', 'The shell reports exit statuses: a command that does not exit 0 stops the run');
    }
    this.logger.log('info', 'Starting commands');
    this.advance();
  }

  /** The prompt returned after command `index`: what its exit status says decides what follows. */
  private ended(index: number): void {
    if (!this.checksExitStatus || !this.exitStatus) {
      this.complete(index, { result: 'completed', basis: 'shell-prompt' });
      return;
    }
    const exitStatus = this.exitStatus.latest();
    if (exitStatus === 0) {
      this.complete(index, { result: 'completed', basis: 'exit-status', exitStatus });
      return;
    }
    const step = this.nextStep();
    this.statuses[index] = 'exit-reported';
    this.transition({ kind: 'awaiting-exit-decision', step, index, exitStatus });
    const line = this.commands[index].lineNumber;
    this.logger.log(
      'warn',
      exitStatus === null
        ? `The prompt returned without an exit status (line ${line}): the operator decides how it ended`
        : `Exited with status ${exitStatus} (line ${line}): the run waits for the operator`,
    );
    this.ask();
    this.broadcastState();
  }

  /**
   * The command printed something after asking for the password (it gave up,
   * failed, or ended): the request is withdrawn and the password line stays
   * unanswered, to be asked again if the command asks again. The output is
   * kept: it is what the command is judged by next.
   */
  private expirePassword(s: Extract<RunState, { kind: 'awaiting-password' }>): void {
    this.settle({ withdrawn: 'the command is no longer asking for the password' });
    this.statuses[s.index] = 'pending';
    this.logger.log('warn', `The password prompt is gone (line ${this.commands[s.index].lineNumber}); nothing was sent`);
    this.statuses[s.command] = 'executing';
    this.transition({ kind: 'executing', index: s.command, timer: this.promptTimer(s.command) });
    this.broadcastState();
    this.onOutputQuiet();
  }

  private askPassword(command: number, index: number): void {
    const step = this.nextStep();
    this.statuses[command] = 'executing';
    this.statuses[index] = 'confirming';
    this.transition({ kind: 'awaiting-password', step, index, command });
    this.ask();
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
    const step = this.nextStep();
    const expecting = index === null ? 'shell-prompt' : this.expecting(index);
    this.transition({ kind: 'unresolved', step, index, expecting });
    const seconds = this.promptTimeoutMs / 1000;
    if (index === null) {
      this.logger.log('warn', `No shell prompt detected within ${seconds} s. Check the prompt pattern.`);
    } else {
      this.statuses[index] = 'unresolved';
      const what = expecting === 'password-prompt' ? 'password or shell prompt' : 'prompt';
      this.logger.log('warn', `No ${what} within ${seconds} s after: ${this.commands[index].content}. It may still be running.`);
    }
    this.ask();
    this.broadcastState();
  }

  private complete(index: number, outcome: CommandOutcome): void {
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
    this.logger.log('info', `Command ended (line ${line}): ${describe(outcome)}`);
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
    const between = (c: ParsedCommand) => c.type === 'comment' || c.type === 'empty' || c.type === 'directive';
    for (let i = index - 1; i >= 0 && between(this.commands[i]); i--) {
      if (this.commands[i].type === 'comment') comments.unshift(this.commands[i].content);
    }
    return comments;
  }

  private advance(): void {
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
      const step = this.nextStep();
      const comments = [...this.accumulatedComments];
      this.statuses[index] = 'confirming';
      // Type the command without Enter, on an empty line, for the operator to review.
      this.write(CLEAR_LINE + cmd.content);
      this.logger.log('command', `Typed: ${cmd.content}`);
      this.transition({ kind: 'awaiting-approval', step, index, comments });
      this.ask();
      this.logger.log('info', `Awaiting confirmation: ${cmd.content} (line ${cmd.lineNumber})`);
      this.broadcastState();
      return;
    }

    // Said of the commands that ran, from what was observed of each.
    const exitStatusesChecked = this.outcomes.every((o) => o === undefined || ('exitStatus' in o && typeof o.exitStatus === 'number'));
    this.logger.log(
      'info',
      exitStatusesChecked
        ? 'Run finished: every step was handled.'
        : 'Run finished: every step was handled. Not every command\'s exit status was checked.',
    );
    this.finish('completed');
    this.sendControl({ type: 'session-complete', exitStatusesChecked });
  }

  /** Why the list cannot be run here, or null if it can. */
  private refusal(): string | null {
    const ofText = listRefusal(this.commands);
    if (ofText) return ofText;
    // Whether a shell set up to report them does is seen at its prompt (see begin).
    const required = this.commands.find((c) => c.type === 'directive' && c.content === 'require-exit-status');
    if (required && !this.exitStatus) {
      return `Line ${required.lineNumber}: this list requires exit statuses, and this connection's shell does not report them (a local fish, bash 5.1 or later, or zsh does)`;
    }
    return null;
  }

  private finish(phase: 'completed' | 'failed' | 'aborted'): void {
    this.transition({ kind: 'finished', phase });
    this.broadcastState();
  }

  private notPending(step: StepId): string {
    const s = this.state;
    const pending = 'step' in s ? `step ${s.step} is pending` : 'nothing is pending';
    return `Ignored an answer for step ${step}: ${pending}`;
  }

  /** The run as `state-update` reports it. */
  snapshot(): SessionState {
    return {
      phase: this.currentPhase,
      list: this.list,
      commands: this.commands.map((command, i) => ({
        command,
        status: this.statuses[i] ?? 'pending',
        ...(this.outcomes[i] ? { outcome: this.outcomes[i] } : {}),
      })),
      currentCommandIndex: this.currentIndex,
      accumulatedComments: this.accumulatedComments,
      pendingStep: this.pendingDecision()?.step ?? null,
    };
  }

  /**
   * The decision the run waits for, as the prompt that asks it; null when it
   * waits for none. The prompt sent when the decision is asked is this one,
   * so a client that comes later is asked the same.
   */
  pendingDecision(): Decision | null {
    const s = this.state;
    switch (s.kind) {
      case 'awaiting-approval':
        return { type: 'prompt-confirm', step: s.step, command: this.commands[s.index], comments: s.comments };
      case 'awaiting-password':
        return { type: 'prompt-password', step: s.step, command: this.commands[s.index], asker: this.commands[s.command], comments: this.commentsBefore(s.index) };
      case 'unresolved':
        return { type: 'prompt-unresolved', step: s.step, index: s.index, expecting: s.expecting, waitedMs: this.promptTimeoutMs };
      case 'awaiting-exit-decision':
        return { type: 'prompt-exit-status', step: s.step, index: s.index, exitStatus: s.exitStatus };
      default:
        return null;
    }
  }

  /** Asks the decision the run has just come to wait for. */
  private ask(): void {
    const decision = this.pendingDecision();
    if (decision) this.sendControl(decision);
  }

  private broadcastState(): void {
    this.sendControl({ type: 'state-update', state: this.snapshot() });
  }
}

function describe(outcome: CommandOutcome): string {
  switch (outcome.basis) {
    case 'exit-status':
      return 'exit status 0';
    case 'shell-prompt':
      return 'shell prompt returned; exit status not checked';
    case 'operator':
      if (outcome.exitStatus === undefined) return 'marked completed by the operator';
      if (outcome.exitStatus === null) return 'no exit status reported; marked completed by the operator';
      return `exit status ${outcome.exitStatus}; marked completed by the operator`;
  }
}

/**
 * Why a run refuses `commands` whatever the shell: an unknown directive, or
 * a password line with no command above it. Null if it does not.
 */
export function listRefusal(commands: ParsedCommand[]): string | null {
  for (const c of commands) {
    if (c.type === 'directive' && !(DIRECTIVES as readonly string[]).includes(c.content)) {
      return `Line ${c.lineNumber}: unknown directive #!${c.content} (known: ${DIRECTIVES.map((d) => `#!${d}`).join(', ')})`;
    }
  }
  const owners = ownersOf(commands);
  const orphan = commands.find((c, i) => c.type === 'password' && owners[i] === null);
  if (orphan) return `Line ${orphan.lineNumber}: ***** must follow the command that asks for the password`;
  return null;
}

/** For each password line, the nearest command above it (null if none). */
function ownersOf(commands: ParsedCommand[]): Array<number | null> {
  let owner: number | null = null;
  return commands.map((c, i) => {
    if (c.type === 'command') owner = i;
    return c.type === 'password' ? owner : null;
  });
}
