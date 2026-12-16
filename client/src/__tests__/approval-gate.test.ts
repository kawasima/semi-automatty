import { describe, it, expect, beforeEach } from 'vitest';
import { ApprovalGate } from '../approval-gate.js';

const OPTIONS = { holdMs: 500, holdFrames: 3, releaseMs: 300, releaseFrames: 2, maxFrameGapMs: 1500 };
const FRAME = 33; // ~30 fps

/** Feeds `durationMs` of frames with the same observation; returns approval count. */
function feed(gate: ApprovalGate, clock: { now: number }, present: boolean, durationMs: number, frameMs = FRAME): number {
  let approvals = 0;
  const end = clock.now + durationMs;
  while (clock.now < end) {
    clock.now += frameMs;
    if (gate.observe(present, clock.now)) approvals++;
  }
  return approvals;
}

describe('ApprovalGate', () => {
  let gate: ApprovalGate;
  let clock: { now: number };

  beforeEach(() => {
    gate = new ApprovalGate(OPTIONS);
    clock = { now: 1000 };
    gate.reset();
  });

  it('approves once after release and a full hold', () => {
    expect(feed(gate, clock, false, 400)).toBe(0);
    expect(feed(gate, clock, true, 450)).toBe(0);
    expect(feed(gate, clock, true, 100)).toBe(1);
  });

  it('never approves a gesture that was already raised when the confirmation started', () => {
    expect(feed(gate, clock, true, 5000)).toBe(0);
  });

  it('approves only once while the gesture is kept raised', () => {
    feed(gate, clock, false, 400);
    expect(feed(gate, clock, true, 5000)).toBe(1);
  });

  it('does not carry a raised gesture over to the next confirmation', () => {
    feed(gate, clock, false, 400);
    expect(feed(gate, clock, true, 600)).toBe(1);
    gate.reset(); // next command shown, hand still up
    expect(feed(gate, clock, true, 5000)).toBe(0);
  });

  it('approves again after the gesture is lowered for the release time', () => {
    feed(gate, clock, false, 400);
    expect(feed(gate, clock, true, 600)).toBe(1);
    gate.reset();
    expect(feed(gate, clock, false, 350)).toBe(0);
    expect(feed(gate, clock, true, 600)).toBe(1);
  });

  it('ignores a release shorter than the release time', () => {
    feed(gate, clock, false, 400);
    feed(gate, clock, true, 600);
    gate.reset();
    feed(gate, clock, false, 200); // a flicker, not a deliberate release
    expect(feed(gate, clock, true, 5000)).toBe(0);
  });

  it('restarts the hold when the gesture drops out', () => {
    feed(gate, clock, false, 400);
    feed(gate, clock, true, 400);
    feed(gate, clock, false, FRAME);
    expect(feed(gate, clock, true, 450)).toBe(0);
    expect(feed(gate, clock, true, 100)).toBe(1);
  });

  it('measures time, not frames', () => {
    feed(gate, clock, false, 400, 100);
    // 10 fps: five frames span 400 ms from the first one, below the hold time
    // (at 30 fps, five frames used to be enough to approve)
    expect(feed(gate, clock, true, 500, 100)).toBe(0);
    expect(feed(gate, clock, true, 100, 100)).toBe(1);
  });

  it('approves on a slow machine that processes a few frames per second', () => {
    // Frame intervals measured on CI runners without a GPU: ~300-500 ms.
    expect(feed(gate, clock, false, 1000, 400)).toBe(0);
    expect(feed(gate, clock, true, 3000, 400)).toBe(1);
  });

  it('needs several frames, not just two observations far apart', () => {
    feed(gate, clock, false, 1000, 400);
    // Two frames 1 s apart span the hold time but are only two observations.
    expect(gate.observe(true, (clock.now += 1000))).toBe(false);
    expect(gate.observe(true, (clock.now += 1000))).toBe(false);
    expect(gate.observe(true, (clock.now += 1000))).toBe(true);
  });

  it('needs several frames to count as released', () => {
    feed(gate, clock, false, 400);
    feed(gate, clock, true, 600);
    gate.reset();
    // One frame without the gesture, even after a long interval, is not a release.
    gate.observe(false, (clock.now += 1000));
    expect(feed(gate, clock, true, 5000)).toBe(0);
  });

  it('discards progress across a gap in frames', () => {
    feed(gate, clock, false, 400);
    feed(gate, clock, true, 300);
    clock.now += 3000; // camera stalled or tab hidden
    expect(gate.observe(true, clock.now)).toBe(false);
    expect(feed(gate, clock, true, 450)).toBe(0);
    expect(feed(gate, clock, true, 100)).toBe(1);
  });

  it('does not count an unobserved gap as release time', () => {
    feed(gate, clock, false, 100);
    clock.now += 3000;
    gate.observe(false, clock.now);
    expect(feed(gate, clock, true, 600)).toBe(0);
  });
});
