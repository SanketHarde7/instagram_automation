import { describe, expect, it } from 'vitest';
import { selectNextVariation } from '../src/engine/variations.js';

interface TestVariation {
  readonly id: number;
  readonly text: string;
  readonly position: number;
  readonly enabled: boolean;
}

describe('selectNextVariation', () => {
  it('returns null when there are no variations or none are enabled', () => {
    expect(selectNextVariation([], 0)).toBeNull();
    expect(
      selectNextVariation(
        [
          { id: 1, text: 'a', position: 0, enabled: false },
          { id: 2, text: 'b', position: 1, enabled: false },
        ],
        0,
      ),
    ).toBeNull();
  });

  it('cycles through enabled variations ordered by position then id and wraps around', () => {
    const items: readonly TestVariation[] = [
      { id: 30, text: 'third', position: 2, enabled: true },
      { id: 99, text: 'disabled', position: 1, enabled: false },
      { id: 10, text: 'first', position: 0, enabled: true },
      { id: 20, text: 'second-b', position: 1, enabled: true },
      { id: 15, text: 'second-a', position: 1, enabled: true },
    ];
    const snapshot = [...items];

    let rrIndex = 0;
    const pickedTexts: string[] = [];
    const nextIndices: number[] = [];

    for (let i = 0; i < 6; i += 1) {
      const selected = selectNextVariation(items, rrIndex);
      expect(selected).not.toBeNull();
      if (selected === null) {
        break;
      }
      pickedTexts.push(selected.variation.text);
      nextIndices.push(selected.nextRrIndex);
      rrIndex = selected.nextRrIndex;
    }

    expect(pickedTexts).toEqual([
      'first',
      'second-a',
      'second-b',
      'third',
      'first',
      'second-a',
    ]);
    expect(nextIndices).toEqual([1, 2, 3, 0, 1, 2]);
    // Input array must never be mutated.
    expect(items).toEqual(snapshot);
  });

  it('wraps out-of-range, negative, and non-finite rrIndex values safely', () => {
    const items: readonly TestVariation[] = [
      { id: 1, text: 'a', position: 0, enabled: true },
      { id: 2, text: 'b', position: 1, enabled: true },
      { id: 3, text: 'c', position: 2, enabled: true },
    ];

    expect(selectNextVariation(items, 5)).toEqual({
      variation: items[2],
      selectedIndex: 2,
      nextRrIndex: 0,
    });
    expect(selectNextVariation(items, -1)).toEqual({
      variation: items[2],
      selectedIndex: 2,
      nextRrIndex: 0,
    });
    expect(selectNextVariation(items, Number.NaN)).toEqual({
      variation: items[0],
      selectedIndex: 0,
      nextRrIndex: 1,
    });
  });

  it('handles a single enabled variation by keeping nextRrIndex at 0', () => {
    const items: readonly TestVariation[] = [
      { id: 1, text: 'only', position: 0, enabled: true },
    ];
    expect(selectNextVariation(items, 0)).toEqual({
      variation: items[0],
      selectedIndex: 0,
      nextRrIndex: 0,
    });
  });
});
