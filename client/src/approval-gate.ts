// Decides when a recognized gesture becomes an approval.
//
// Approving runs a command, so a gesture must be a deliberate act for the
// command currently shown, not a hand that happens to stay raised:
//
// - The gesture must be held for `holdMs` without interruption.
// - After every approval, and whenever a new confirmation starts, the gesture
//   must first be absent for `releaseMs`. A thumb raised before the command
//   appeared, or kept up from the previous command, never approves.
// - Time is measured from frame timestamps, so the behaviour does not depend
//   on the frame rate. A minimum number of frames is also required, so a
//   slow recognizer (a few frames per second without a GPU) cannot approve
//   or re-arm on one or two observations.
// - If frames stop arriving for longer than `maxFrameGapMs` (tab hidden,
//   camera stall), any progress is discarded, because nothing was observed
//   in between. This must stay well above the frame interval of a slow
//   machine (measured up to ~1.3 s on CI runners), or nothing ever approves.

export interface ApprovalGateOptions {
  holdMs: number;
  holdFrames: number;
  releaseMs: number;
  releaseFrames: number;
  maxFrameGapMs: number;
}

export const DEFAULT_APPROVAL_GATE_OPTIONS: ApprovalGateOptions = {
  holdMs: 500,
  holdFrames: 3,
  releaseMs: 300,
  releaseFrames: 2,
  maxFrameGapMs: 1500,
};

type GateState =
  | { kind: 'awaiting-release'; absentSince: number | null; absentFrames: number }
  | { kind: 'armed' }
  | { kind: 'holding'; since: number; frames: number };

export class ApprovalGate {
  private state: GateState = { kind: 'awaiting-release', absentSince: null, absentFrames: 0 };
  private lastFrameAt: number | null = null;

  constructor(private readonly options: ApprovalGateOptions = DEFAULT_APPROVAL_GATE_OPTIONS) {}

  /** Starts a new confirmation: the gesture has to be released first. */
  reset(): void {
    this.state = { kind: 'awaiting-release', absentSince: null, absentFrames: 0 };
    this.lastFrameAt = null;
  }

  /**
   * Feeds one observed frame. Returns true exactly once per deliberate
   * gesture, at the frame where the hold time is reached.
   */
  observe(gesturePresent: boolean, now: number): boolean {
    const gap = this.lastFrameAt === null ? 0 : now - this.lastFrameAt;
    this.lastFrameAt = now;
    if (gap > this.options.maxFrameGapMs) {
      // Nothing is known about the unobserved interval.
      if (this.state.kind === 'holding') this.state = { kind: 'armed' };
      if (this.state.kind === 'awaiting-release') {
        this.state.absentSince = null;
        this.state.absentFrames = 0;
      }
    }

    switch (this.state.kind) {
      case 'awaiting-release':
        if (gesturePresent) {
          this.state.absentSince = null;
          this.state.absentFrames = 0;
          return false;
        }
        this.state.absentSince ??= now;
        this.state.absentFrames++;
        if (
          now - this.state.absentSince >= this.options.releaseMs &&
          this.state.absentFrames >= this.options.releaseFrames
        ) {
          this.state = { kind: 'armed' };
        }
        return false;

      case 'armed':
        if (gesturePresent) this.state = { kind: 'holding', since: now, frames: 1 };
        return false;

      case 'holding':
        if (!gesturePresent) {
          this.state = { kind: 'armed' };
          return false;
        }
        this.state.frames++;
        if (now - this.state.since >= this.options.holdMs && this.state.frames >= this.options.holdFrames) {
          this.state = { kind: 'awaiting-release', absentSince: null, absentFrames: 0 };
          return true;
        }
        return false;
    }
  }
}
