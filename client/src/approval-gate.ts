// Decides when a recognized gesture becomes an approval.
//
// Approving runs a command, so a gesture must be a deliberate act for the
// command currently shown, not a hand that happens to stay raised:
//
// - The gesture must be held for `holdMs` without interruption.
// - After every approval, and whenever a new confirmation starts, the hand
//   must first be seen released for `releaseMs`. A thumb raised before the
//   command appeared, or kept up from the previous command, never approves.
// - Time is measured from frame timestamps, so the behaviour does not depend
//   on the frame rate. A minimum number of frames is also required, so a
//   slow recognizer cannot approve or re-arm on one or two observations.
//
// What the recognizer reports is not a yes/no. A frame can show the approve
// gesture, show that the gesture is gone (no hand, or a clearly different
// gesture), or show nothing certain (a hand the classifier cannot name, a
// low score). Only certain frames are evidence: an uncertain frame interrupts
// a hold but never counts as a release, and frames that were not observed at
// all (a gap longer than `maxFrameGapMs`: tab hidden, camera stall) mean the
// release has to be seen again.

/** One recognized frame, as evidence for or against the approve gesture. */
export type Observation = 'approve' | 'release' | 'uncertain';

export interface ApprovalGateOptions {
  holdMs: number;
  holdFrames: number;
  releaseMs: number;
  releaseFrames: number;
  /**
   * Longest interval between frames that still counts as continuous
   * observation. Must stay well above the frame interval of a slow machine
   * (measured up to ~1.3 s on CI runners with software rendering).
   */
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
  | { kind: 'awaiting-release'; since: number | null; frames: number }
  | { kind: 'armed' }
  | { kind: 'holding'; since: number; frames: number };

const AWAITING_RELEASE: GateState = { kind: 'awaiting-release', since: null, frames: 0 };

export class ApprovalGate {
  private state: GateState = AWAITING_RELEASE;
  private lastFrameAt: number | null = null;

  constructor(private readonly options: ApprovalGateOptions = DEFAULT_APPROVAL_GATE_OPTIONS) {}

  /** Starts a new confirmation: the release has to be seen first. */
  reset(): void {
    this.state = AWAITING_RELEASE;
    this.lastFrameAt = null;
  }

  /**
   * Feeds one observed frame. Returns true exactly once per deliberate
   * gesture, at the frame where the hold is complete.
   */
  observe(observation: Observation, now: number): boolean {
    const gap = this.lastFrameAt === null ? 0 : now - this.lastFrameAt;
    this.lastFrameAt = now;
    // Nothing is known about the unobserved interval: the hand may have been
    // raised during it, so a release must be observed again.
    if (gap > this.options.maxFrameGapMs) this.state = AWAITING_RELEASE;

    const s = this.state;
    switch (s.kind) {
      case 'awaiting-release': {
        if (observation !== 'release') {
          this.state = AWAITING_RELEASE;
          return false;
        }
        const since = s.since ?? now;
        const frames = s.frames + 1;
        this.state =
          now - since >= this.options.releaseMs && frames >= this.options.releaseFrames
            ? { kind: 'armed' }
            : { kind: 'awaiting-release', since, frames };
        return false;
      }

      case 'armed':
        if (observation === 'approve') this.state = { kind: 'holding', since: now, frames: 1 };
        return false;

      case 'holding': {
        if (observation !== 'approve') {
          // Interrupted: the next hold starts over. Nothing was approved, so
          // the gate stays armed.
          this.state = { kind: 'armed' };
          return false;
        }
        const frames = s.frames + 1;
        if (now - s.since >= this.options.holdMs && frames >= this.options.holdFrames) {
          this.state = AWAITING_RELEASE;
          return true;
        }
        this.state = { kind: 'holding', since: s.since, frames };
        return false;
      }
    }
  }
}
