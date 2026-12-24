export type MatchType = 'any' | 'keywords';

export interface MatcherRule {
  readonly id: number;
  readonly reelId: string | null;
  readonly matchType: MatchType;
  readonly keywords: readonly string[];
  readonly fuzzyLimit: number | null;
  readonly priority: number;
  readonly enabled: boolean;
}

export interface MatcherComment {
  readonly reelId: string;
  readonly text: string;
}

export type MatchResult =
  | {
      readonly status: 'queued';
      readonly matchedRuleId: number;
      readonly matchedKeyword: string | null;
      readonly matchDistance: number | null;
    }
  | {
      readonly status: 'needs_review';
      readonly matchedRuleId: number;
      readonly matchedKeyword: string;
      readonly matchDistance: number;
    }
  | {
      readonly status: 'unmatched';
      readonly matchedRuleId: null;
      readonly matchedKeyword: null;
      readonly matchDistance: null;
    };

interface NormalizedKeyword {
  readonly raw: string;
  readonly normalized: string;
  readonly charLength: number;
}

interface PreparedRule {
  readonly rule: MatcherRule;
  readonly level: 1 | 2 | 3 | 4;
  readonly specificity: 1 | 2 | 3;
  readonly keywords: readonly NormalizedKeyword[];
}

const EMOJI_AND_JOINER_PATTERN =
  /[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\uFE0E\uFE0F]|\u200D|\u20E3/gu;
const PUNCTUATION_AND_SYMBOL_PATTERN = /[\p{P}\p{S}]+/gu;

export function normalizeText(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(EMOJI_AND_JOINER_PATTERN, ' ')
    .replace(PUNCTUATION_AND_SYMBOL_PATTERN, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function getAutoFuzzyLimit(keywordLength: number): number {
  if (keywordLength <= 4) {
    return 0;
  }
  if (keywordLength <= 8) {
    return 1;
  }
  return 2;
}

export function levenshteinDistance(a: string, b: string): number {
  if (a === b) {
    return 0;
  }

  const charsA = Array.from(a);
  const charsB = Array.from(b);

  if (charsA.length === 0) {
    return charsB.length;
  }
  if (charsB.length === 0) {
    return charsA.length;
  }

  // Keep the DP row sized to the shorter string to minimize memory use.
  const shorter = charsA.length <= charsB.length ? charsA : charsB;
  const longer = charsA.length <= charsB.length ? charsB : charsA;

  let prev = Array.from({ length: shorter.length + 1 }, (_, i) => i);
  let curr = new Array<number>(shorter.length + 1).fill(0);

  for (let i = 1; i <= longer.length; i += 1) {
    curr[0] = i;
    const longChar = longer[i - 1];

    for (let j = 1; j <= shorter.length; j += 1) {
      const shortChar = shorter[j - 1];
      const substitutionCost = longChar === shortChar ? 0 : 1;
      const deletion = (prev[j] ?? 0) + 1;
      const insertion = (curr[j - 1] ?? 0) + 1;
      const substitution = (prev[j - 1] ?? 0) + substitutionCost;
      curr[j] = Math.min(deletion, insertion, substitution);
    }

    const temp = prev;
    prev = curr;
    curr = temp;
  }

  return prev[shorter.length] ?? 0;
}

function resolveFuzzyLimit(keywordCharLength: number, override: number | null): number {
  if (override !== null) {
    return Math.max(0, Math.trunc(override));
  }
  return getAutoFuzzyLimit(keywordCharLength);
}

function normalizeKeywords(keywords: readonly string[]): NormalizedKeyword[] {
  const seen = new Set<string>();
  const result: NormalizedKeyword[] = [];

  for (const raw of keywords) {
    const normalized = normalizeText(raw);
    if (normalized.length === 0 || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    result.push({
      raw: raw.trim(),
      normalized,
      charLength: Array.from(normalized).length,
    });
  }

  return result;
}

function getSpecificity(matchType: MatchType, keywordCount: number): 1 | 2 | 3 {
  if (matchType === 'any') {
    return 3;
  }
  return keywordCount > 1 ? 1 : 2;
}

function prepareApplicableRules(
  rules: readonly MatcherRule[],
  reelId: string,
): PreparedRule[] {
  const prepared: PreparedRule[] = [];

  for (const rule of rules) {
    if (!rule.enabled) {
      continue;
    }
    if (rule.reelId !== null && rule.reelId !== reelId) {
      continue;
    }

    if (rule.matchType === 'keywords') {
      const keywords = normalizeKeywords(rule.keywords);
      if (keywords.length === 0) {
        continue;
      }
      const specificity = getSpecificity('keywords', keywords.length);
      prepared.push({
        rule,
        level: rule.reelId === null ? 4 : specificity,
        specificity,
        keywords,
      });
    } else {
      prepared.push({
        rule,
        level: rule.reelId === null ? 4 : 3,
        specificity: 3,
        keywords: [],
      });
    }
  }

  // First match wins: level ASC, priority DESC within equal level, then specificity ASC and id ASC.
  return prepared.sort(
    (a, b) =>
      a.level - b.level ||
      b.rule.priority - a.rule.priority ||
      a.specificity - b.specificity ||
      a.rule.id - b.rule.id,
  );
}

function evaluateKeywordRule(
  rule: MatcherRule,
  keywords: readonly NormalizedKeyword[],
  normalizedComment: string,
  commentWords: readonly { readonly value: string; readonly charLength: number }[],
): Exclude<MatchResult, { status: 'unmatched' }> | null {
  let bestMatch: { keyword: string; distance: number } | null = null;
  let bestReview: { keyword: string; distance: number } | null = null;

  for (const keyword of keywords) {
    // Substring match wins immediately with distance 0.
    if (normalizedComment.includes(keyword.normalized)) {
      return {
        status: 'queued',
        matchedRuleId: rule.id,
        matchedKeyword: keyword.raw,
        matchDistance: 0,
      };
    }

    const limit = resolveFuzzyLimit(keyword.charLength, rule.fuzzyLimit);
    const reviewThreshold = limit + 1;

    for (const word of commentWords) {
      // Edit distance can never be less than the length difference.
      if (Math.abs(word.charLength - keyword.charLength) > reviewThreshold) {
        continue;
      }

      const distance = levenshteinDistance(keyword.normalized, word.value);
      if (distance <= limit) {
        if (bestMatch === null || distance < bestMatch.distance) {
          bestMatch = { keyword: keyword.raw, distance };
        }
      } else if (distance === reviewThreshold) {
        if (bestReview === null || distance < bestReview.distance) {
          bestReview = { keyword: keyword.raw, distance };
        }
      }
    }
  }

  if (bestMatch !== null) {
    return {
      status: 'queued',
      matchedRuleId: rule.id,
      matchedKeyword: bestMatch.keyword,
      matchDistance: bestMatch.distance,
    };
  }

  if (bestReview !== null) {
    return {
      status: 'needs_review',
      matchedRuleId: rule.id,
      matchedKeyword: bestReview.keyword,
      matchDistance: bestReview.distance,
    };
  }

  return null;
}

export function matchComment(
  comment: MatcherComment,
  rules: readonly MatcherRule[],
): MatchResult {
  const orderedRules = prepareApplicableRules(rules, comment.reelId);
  if (orderedRules.length === 0) {
    return {
      status: 'unmatched',
      matchedRuleId: null,
      matchedKeyword: null,
      matchDistance: null,
    };
  }

  const normalizedComment = normalizeText(comment.text);
  const commentWords =
    normalizedComment.length === 0
      ? []
      : normalizedComment.split(' ').map((value) => ({
          value,
          charLength: Array.from(value).length,
        }));

  for (const candidate of orderedRules) {
    if (candidate.rule.matchType === 'any') {
      return {
        status: 'queued',
        matchedRuleId: candidate.rule.id,
        matchedKeyword: null,
        matchDistance: null,
      };
    }

    const result = evaluateKeywordRule(
      candidate.rule,
      candidate.keywords,
      normalizedComment,
      commentWords,
    );
    if (result !== null) {
      return result;
    }
  }

  return {
    status: 'unmatched',
    matchedRuleId: null,
    matchedKeyword: null,
    matchDistance: null,
  };
}
