import { describe, expect, it } from 'vitest';
import { findSimilarVariationPairs } from '../src/shared/similarity.js';

describe('findSimilarVariationPairs', () => {
  it('flags near-identical variations and ignores clearly distinct ones', () => {
    const pairs = findSimilarVariationPairs([
      { id: 1, text: 'Please check your DM for the price details' },
      { id: 2, text: 'Please check your DM for the price details!' },
      { id: 3, text: 'Just sent you a message!' },
    ]);

    expect(pairs).toHaveLength(1);
    expect(pairs[0]?.firstId).toBe(1);
    expect(pairs[0]?.secondId).toBe(2);
    expect(pairs[0]?.score).toBe(1);
  });
});
