import { describe, it, expect } from 'vitest';
import { classify } from '../gesture-observation.js';

const frame = (categoryName: string, score: number) => ({
  gestures: [[{ categoryName, score, index: -1, displayName: '' }]],
});

describe('classify', () => {
  it('takes only a confident thumbs-up as evidence for approval', () => {
    expect(classify(frame('Thumb_Up', 0.75)).observation).toBe('approve');
    expect(classify(frame('Thumb_Up', 0.4)).observation).toBe('uncertain');
  });

  it('takes an empty view or a confident other gesture as the gesture being gone', () => {
    expect(classify({ gestures: [] })).toEqual({ label: 'None', score: null, observation: 'release' });
    expect(classify(frame('Closed_Fist', 0.9)).observation).toBe('release');
  });

  it('takes a hand it cannot name, or a weak other gesture, as neither', () => {
    expect(classify(frame('None', 0.8))).toMatchObject({ label: 'Unrecognized', observation: 'uncertain' });
    expect(classify(frame('Victory', 0.3)).observation).toBe('uncertain');
  });
});
