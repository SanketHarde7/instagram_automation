import { describe, expect, it } from 'vitest';
import {
  getAutoFuzzyLimit,
  levenshteinDistance,
  matchComment,
  normalizeText,
  type MatcherRule,
} from '../src/engine/matcher.js';

function makeRule(overrides: Partial<MatcherRule> & { id: number }): MatcherRule {
  return {
    reelId: 'reel-1',
    matchType: 'keywords',
    keywords: ['price'],
    fuzzyLimit: null,
    priority: 0,
    enabled: true,
    ...overrides,
  };
}

describe('normalizeText', () => {
  it('lowercases, strips emoji and punctuation, and collapses spaces', () => {
    expect(normalizeText('  PRICE??  🔥🔥  Please!!!  ')).toBe('price please');
  });

  it('splits words joined by punctuation or emoji instead of merging them', () => {
    expect(normalizeText('price/cost...link😍me')).toBe('price cost link me');
  });

  it('strips ZWJ emoji sequences, skin tones, flags, and variation selectors', () => {
    expect(normalizeText('link 🙏🏻 👩‍💻 🇮🇳 ❤️✨')).toBe('link');
  });

  it('preserves non-Latin scripts like Devanagari and accented letters', () => {
    expect(normalizeText('नमस्ते! café price?')).toBe('नमस्ते café price');
  });

  it('returns empty string for emoji-only or punctuation-only comments', () => {
    expect(normalizeText('🔥🔥🔥 !!! ...')).toBe('');
  });
});

describe('getAutoFuzzyLimit', () => {
  it('matches spec length bands: 1-4 => 0, 5-8 => 1, 9+ => 2', () => {
    expect(getAutoFuzzyLimit(1)).toBe(0);
    expect(getAutoFuzzyLimit(4)).toBe(0);
    expect(getAutoFuzzyLimit(5)).toBe(1);
    expect(getAutoFuzzyLimit(8)).toBe(1);
    expect(getAutoFuzzyLimit(9)).toBe(2);
    expect(getAutoFuzzyLimit(15)).toBe(2);
  });
});

describe('levenshteinDistance', () => {
  it('computes standard edit distance for insert, delete, substitute, and transposition', () => {
    expect(levenshteinDistance('price', 'price')).toBe(0);
    expect(levenshteinDistance('price', 'prce')).toBe(1);
    expect(levenshteinDistance('price', 'prize')).toBe(1);
    expect(levenshteinDistance('price', 'prices')).toBe(1);
    expect(levenshteinDistance('price', 'prcie')).toBe(2);
    expect(levenshteinDistance('price', 'prxze')).toBe(2);
    expect(levenshteinDistance('', 'abc')).toBe(3);
  });
});

describe('matchComment - keyword and fuzzy matching', () => {
  it('matches exact and substring keywords anywhere in the comment with distance 0', () => {
    const rules = [makeRule({ id: 1, keywords: ['price'] })];
    expect(matchComment({ reelId: 'reel-1', text: 'What is the PRICEplease?! 🔥' }, rules)).toEqual({
      status: 'queued',
      matchedRuleId: 1,
      matchedKeyword: 'price',
      matchDistance: 0,
    });
  });

  it('matches multi-word keywords as substring after normalization', () => {
    const rules = [makeRule({ id: 1, keywords: ['send link'] })];
    expect(matchComment({ reelId: 'reel-1', text: 'Please SEND-LINK 🙏' }, rules)).toEqual({
      status: 'queued',
      matchedRuleId: 1,
      matchedKeyword: 'send link',
      matchDistance: 0,
    });
  });

  it('preserves trimmed original keyword casing in the match result', () => {
    const rules = [makeRule({ id: 1, keywords: ['  Price  '] })];
    expect(matchComment({ reelId: 'reel-1', text: 'price?' }, rules)).toEqual({
      status: 'queued',
      matchedRuleId: 1,
      matchedKeyword: 'Price',
      matchDistance: 0,
    });
  });

  it('applies 1-4 char auto limit 0: distance 1 goes to needs_review, distance 2 does not match', () => {
    const rules = [makeRule({ id: 1, keywords: ['link'] })];

    expect(matchComment({ reelId: 'reel-1', text: 'linc please' }, rules)).toEqual({
      status: 'needs_review',
      matchedRuleId: 1,
      matchedKeyword: 'link',
      matchDistance: 1,
    });

    expect(matchComment({ reelId: 'reel-1', text: 'lixc please' }, rules)).toEqual({
      status: 'unmatched',
      matchedRuleId: null,
      matchedKeyword: null,
      matchDistance: null,
    });
  });

  it('applies 5-8 char auto limit 1: distance 1 queues, distance 2 needs_review, distance 3 misses', () => {
    const rules = [makeRule({ id: 1, keywords: ['price'] })];

    expect(matchComment({ reelId: 'reel-1', text: 'prce please' }, rules)).toEqual({
      status: 'queued',
      matchedRuleId: 1,
      matchedKeyword: 'price',
      matchDistance: 1,
    });

    expect(matchComment({ reelId: 'reel-1', text: 'prxze please' }, rules)).toEqual({
      status: 'needs_review',
      matchedRuleId: 1,
      matchedKeyword: 'price',
      matchDistance: 2,
    });

    expect(matchComment({ reelId: 'reel-1', text: 'pxxze please' }, rules)).toEqual({
      status: 'unmatched',
      matchedRuleId: null,
      matchedKeyword: null,
      matchDistance: null,
    });
  });

  it('applies 8-char boundary (limit 1)', () => {
    const rules = [makeRule({ id: 1, keywords: ['discount'] })];

    expect(matchComment({ reelId: 'reel-1', text: 'discont' }, rules)).toEqual({
      status: 'queued',
      matchedRuleId: 1,
      matchedKeyword: 'discount',
      matchDistance: 1,
    });

    expect(matchComment({ reelId: 'reel-1', text: 'discxxnt' }, rules)).toEqual({
      status: 'needs_review',
      matchedRuleId: 1,
      matchedKeyword: 'discount',
      matchDistance: 2,
    });

    expect(matchComment({ reelId: 'reel-1', text: 'dixcxxnt' }, rules)).toEqual({
      status: 'unmatched',
      matchedRuleId: null,
      matchedKeyword: null,
      matchDistance: null,
    });
  });

  it('applies 9+ char auto limit 2: distance 2 queues, distance 3 needs_review, distance 4 misses', () => {
    const rules = [makeRule({ id: 1, keywords: ['chocolate'] })];

    expect(matchComment({ reelId: 'reel-1', text: 'chocxlxte' }, rules)).toEqual({
      status: 'queued',
      matchedRuleId: 1,
      matchedKeyword: 'chocolate',
      matchDistance: 2,
    });

    expect(matchComment({ reelId: 'reel-1', text: 'chxcxlxte' }, rules)).toEqual({
      status: 'needs_review',
      matchedRuleId: 1,
      matchedKeyword: 'chocolate',
      matchDistance: 3,
    });

    expect(matchComment({ reelId: 'reel-1', text: 'chxcxlxtx' }, rules)).toEqual({
      status: 'unmatched',
      matchedRuleId: null,
      matchedKeyword: null,
      matchDistance: null,
    });
  });

  it('supports rule fuzzyLimit override (both stricter and looser)', () => {
    const strict = [makeRule({ id: 1, keywords: ['chocolate'], fuzzyLimit: 0 })];
    expect(matchComment({ reelId: 'reel-1', text: 'chocxlate' }, strict)).toEqual({
      status: 'needs_review',
      matchedRuleId: 1,
      matchedKeyword: 'chocolate',
      matchDistance: 1,
    });
    expect(matchComment({ reelId: 'reel-1', text: 'chocxlxte' }, strict)).toEqual({
      status: 'unmatched',
      matchedRuleId: null,
      matchedKeyword: null,
      matchDistance: null,
    });

    const loose = [makeRule({ id: 2, keywords: ['link'], fuzzyLimit: 2 })];
    expect(matchComment({ reelId: 'reel-1', text: 'lixc' }, loose)).toEqual({
      status: 'queued',
      matchedRuleId: 2,
      matchedKeyword: 'link',
      matchDistance: 2,
    });
    expect(matchComment({ reelId: 'reel-1', text: 'lxxx' }, loose)).toEqual({
      status: 'needs_review',
      matchedRuleId: 2,
      matchedKeyword: 'link',
      matchDistance: 3,
    });
  });

  it('prefers an exact/fuzzy match over needs_review within the same rule', () => {
    const rules = [makeRule({ id: 1, keywords: ['price', 'details'] })];
    expect(matchComment({ reelId: 'reel-1', text: 'prxze and details' }, rules)).toEqual({
      status: 'queued',
      matchedRuleId: 1,
      matchedKeyword: 'details',
      matchDistance: 0,
    });
  });

  it('matches emoji-only comments on an any rule, and leaves them unmatched for keyword rules', () => {
    const keywordOnly = [makeRule({ id: 1, keywords: ['price'] })];
    expect(matchComment({ reelId: 'reel-1', text: '🔥🔥🔥' }, keywordOnly)).toEqual({
      status: 'unmatched',
      matchedRuleId: null,
      matchedKeyword: null,
      matchDistance: null,
    });

    const withAny = [
      makeRule({ id: 1, keywords: ['price'] }),
      makeRule({ id: 2, matchType: 'any', keywords: [] }),
    ];
    expect(matchComment({ reelId: 'reel-1', text: '🔥🔥🔥' }, withAny)).toEqual({
      status: 'queued',
      matchedRuleId: 2,
      matchedKeyword: null,
      matchDistance: null,
    });
  });
});

describe('matchComment - rule precedence and filtering', () => {
  it('orders reel multi-keyword > reel single-keyword > reel any > default regardless of priority', () => {
    const defaultRule = makeRule({
      id: 4,
      reelId: null,
      matchType: 'any',
      keywords: [],
      priority: 1000,
    });
    const reelAny = makeRule({
      id: 3,
      reelId: 'reel-1',
      matchType: 'any',
      keywords: [],
      priority: 500,
    });
    const reelSingle = makeRule({
      id: 2,
      reelId: 'reel-1',
      matchType: 'keywords',
      keywords: ['price'],
      priority: 100,
    });
    const reelMulti = makeRule({
      id: 1,
      reelId: 'reel-1',
      matchType: 'keywords',
      keywords: ['price', 'cost'],
      priority: 0,
    });

    const all = [defaultRule, reelAny, reelSingle, reelMulti];
    expect(matchComment({ reelId: 'reel-1', text: 'price?' }, all).matchedRuleId).toBe(1);
    expect(matchComment({ reelId: 'reel-1', text: 'price?' }, [defaultRule, reelAny, reelSingle]).matchedRuleId).toBe(2);
    expect(matchComment({ reelId: 'reel-1', text: 'price?' }, [defaultRule, reelAny]).matchedRuleId).toBe(3);
    expect(matchComment({ reelId: 'reel-1', text: 'price?' }, [defaultRule]).matchedRuleId).toBe(4);
  });

  it('uses higher priority first within equal level, including among default rules', () => {
    const rules = [
      makeRule({ id: 10, reelId: 'reel-1', keywords: ['price'], priority: 1 }),
      makeRule({ id: 20, reelId: 'reel-1', keywords: ['price'], priority: 5 }),
    ];
    expect(matchComment({ reelId: 'reel-1', text: 'price' }, rules).matchedRuleId).toBe(20);

    const defaults = [
      makeRule({ id: 30, reelId: null, matchType: 'keywords', keywords: ['price'], priority: 1 }),
      makeRule({ id: 40, reelId: null, matchType: 'any', keywords: [], priority: 10 }),
    ];
    expect(matchComment({ reelId: 'reel-1', text: 'price' }, defaults).matchedRuleId).toBe(40);
  });

  it('treats duplicate or blank keywords as a single keyword when computing level', () => {
    const dupes = makeRule({
      id: 1,
      reelId: 'reel-1',
      keywords: ['price', 'PRICE', '   ', '🔥'],
      priority: 100,
    });
    const realMulti = makeRule({
      id: 2,
      reelId: 'reel-1',
      keywords: ['price', 'details'],
      priority: 0,
    });

    expect(matchComment({ reelId: 'reel-1', text: 'price' }, [dupes, realMulti]).matchedRuleId).toBe(2);
  });

  it('ignores disabled rules, rules for other reels, and empty keyword rules', () => {
    const rules = [
      makeRule({ id: 1, enabled: false, keywords: ['price'] }),
      makeRule({ id: 2, reelId: 'reel-2', keywords: ['price'] }),
      makeRule({ id: 3, keywords: ['', '!!!'] }),
      makeRule({ id: 4, reelId: null, matchType: 'any', keywords: [] }),
    ];

    expect(matchComment({ reelId: 'reel-1', text: 'price' }, rules).matchedRuleId).toBe(4);
  });

  it('returns needs_review instead of letting a lower-level any rule swallow it', () => {
    const rules = [
      makeRule({ id: 1, keywords: ['price'] }),
      makeRule({ id: 2, reelId: null, matchType: 'any', keywords: [] }),
    ];

    expect(matchComment({ reelId: 'reel-1', text: 'prxze' }, rules)).toEqual({
      status: 'needs_review',
      matchedRuleId: 1,
      matchedKeyword: 'price',
      matchDistance: 2,
    });
  });

  it('returns needs_review instead of letting a same-reel any rule or lower-level keyword rule override it', () => {
    const rules = [
      makeRule({ id: 1, reelId: 'reel-1', keywords: ['price', 'cost'] }),
      makeRule({ id: 2, reelId: 'reel-1', keywords: ['prxze'] }),
      makeRule({ id: 3, reelId: 'reel-1', matchType: 'any', keywords: [] }),
      makeRule({ id: 4, reelId: null, matchType: 'any', keywords: [] }),
    ];

    expect(matchComment({ reelId: 'reel-1', text: 'prxze' }, rules)).toEqual({
      status: 'needs_review',
      matchedRuleId: 1,
      matchedKeyword: 'price',
      matchDistance: 2,
    });
  });

  it('returns unmatched when no rule matches', () => {
    expect(matchComment({ reelId: 'reel-1', text: 'nice video!' }, [])).toEqual({
      status: 'unmatched',
      matchedRuleId: null,
      matchedKeyword: null,
      matchDistance: null,
    });
  });
});
