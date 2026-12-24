export interface RoundRobinVariation {
  readonly id: number;
  readonly position: number;
  readonly enabled: boolean;
}

export interface RoundRobinSelection<T extends RoundRobinVariation> {
  readonly variation: T;
  readonly selectedIndex: number;
  readonly nextRrIndex: number;
}

/**
 * Pure round-robin selection over enabled variations ordered by position (then id).
 * Callers persist `nextRrIndex` in the same DB transaction as updating the comment.
 */
export function selectNextVariation<T extends RoundRobinVariation>(
  variations: readonly T[],
  rrIndex: number,
): RoundRobinSelection<T> | null {
  const active = variations
    .filter((variation) => variation.enabled)
    .sort((a, b) => a.position - b.position || a.id - b.id);

  const count = active.length;
  if (count === 0) {
    return null;
  }

  const normalized = Number.isFinite(rrIndex) ? Math.trunc(rrIndex) : 0;
  // Double-modulo wraps negative or out-of-range persisted indices cleanly.
  const selectedIndex = ((normalized % count) + count) % count;
  const variation = active[selectedIndex];
  if (variation === undefined) {
    return null;
  }

  return {
    variation,
    selectedIndex,
    nextRrIndex: (selectedIndex + 1) % count,
  };
}
