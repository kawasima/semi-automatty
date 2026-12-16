import type { GestureRecognizerResult } from '@mediapipe/tasks-vision';
import type { Observation } from './approval-gate.js';

/** Gesture category (MediaPipe canned gestures) that approves a command. */
const APPROVE_GESTURE = 'Thumb_Up';
/** Minimum classifier score for a gesture to count as recognized. */
const MIN_SCORE = 0.6;

/** What one frame showed, for display; `None` means no hand in view. */
export interface Recognition {
  label: string;
  score: number | null;
  observation: Observation;
}

/**
 * Turns the recognizer's output into evidence for the approval gate. Only a
 * confidently classified thumbs-up is evidence for it; only an empty view or
 * a confidently classified other gesture is evidence that it is gone. A hand
 * the classifier cannot name ("None" category) or a low score is neither.
 */
export function classify(result: Pick<GestureRecognizerResult, 'gestures'>): Recognition {
  const top = result.gestures[0]?.[0];
  if (!top) return { label: 'None', score: null, observation: 'release' };
  const confident = top.score >= MIN_SCORE;
  if (top.categoryName === APPROVE_GESTURE) {
    return { label: APPROVE_GESTURE, score: top.score, observation: confident ? 'approve' : 'uncertain' };
  }
  if (top.categoryName === 'None' || !top.categoryName) {
    return { label: 'Unrecognized', score: top.score, observation: 'uncertain' };
  }
  return { label: top.categoryName, score: top.score, observation: confident ? 'release' : 'uncertain' };
}

