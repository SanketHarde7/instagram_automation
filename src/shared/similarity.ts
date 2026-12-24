export const SIMILAR_VARIATION_THRESHOLD = 0.8;

export interface SimilarVariationPair {
  readonly firstId: number;
  readonly secondId: number;
  readonly score: number;
}

function tokenize(text: string): Set<string> {
  const normalized = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (normalized.length === 0) {
    return new Set();
  }
  return new Set(normalized.split(' '));
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) {
    return 1;
  }
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) {
      intersection += 1;
    }
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Flags pairs of variations in the same rule that are near-identical so the UI
 * can warn the user (SPEC.md section 7.3) without blocking saves.
 */
export function findSimilarVariationPairs(
  items: readonly { readonly id: number; readonly text: string }[],
  threshold: number = SIMILAR_VARIATION_THRESHOLD,
): SimilarVariationPair[] {
  const tokenized = items.map((item) => ({ id: item.id, tokens: tokenize(item.text) }));
  const pairs: SimilarVariationPair[] = [];

  for (let i = 0; i < tokenized.length; i += 1) {
    const a = tokenized[i];
    if (!a) continue;
    for (let j = i + 1; j < tokenized.length; j += 1) {
      const b = tokenized[j];
      if (!b) continue;
      const score = jaccardSimilarity(a.tokens, b.tokens);
      if (score >= threshold) {
        pairs.push({ firstId: a.id, secondId: b.id, score });
      }
    }
  }

  return pairs;
}
