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
//   on the camera frame rate. If frames stop arriving for longer than
//   `maxFrameGapMs` (tab hidden, camera stall), any progress is discarded,
//   because nothing was observed in between.

export interface ApprovalGateOptions {
  holdMs: number;
  releaseMs: number;
  maxFrameGapMs: number;
}

export const DEFAULT_APPROVAL_GATE_OPTIONS: ApprovalGateOptions = {
  holdMs: 500,
  releaseMs: 300,
  maxFrameGapMs: 250,
};

type GateState =
  | { kind: 'awaiting-release'; absentSince: number | null }
  | { kind: 'armed' }
  | { kind: 'holding'; since: number };

export class ApprovalGate {
  private state: GateState = { kind: 'awaiting-release', absentSince: null };
  private lastFrameAt: number | null = null;

  constructor(private readonly options: ApprovalGateOptions = DEFAULT_APPROVAL_GATE_OPTIONS) {}

  /** Starts a new confirmation: the gesture has to be released first. */
  reset(): void {
    this.state = { kind: 'awaiting-release', absentSince: null };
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
      if (this.state.kind === 'awaiting-release') this.state.absentSince = null;
    }

    switch (this.state.kind) {
      case 'awaiting-release':
        if (gesturePresent) {
          this.state.absentSince = null;
        } else if (this.state.absentSince === null) {
          this.state.absentSince = now;
        }
        if (this.state.absentSince !== null && now - this.state.absentSince >= this.options.releaseMs) {
          this.state = { kind: 'armed' };
        }
        return false;

      case 'armed':
        if (gesturePresent) this.state = { kind: 'holding', since: now };
        return false;

      case 'holding':
        if (!gesturePresent) {
          this.state = { kind: 'armed' };
          return false;
        }
        if (now - this.state.since >= this.options.holdMs) {
          this.state = { kind: 'awaiting-release', absentSince: null };
          return true;
        }
        return false;
    }
  }
}
