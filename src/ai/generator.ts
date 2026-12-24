import { z } from 'zod';
import {
  containsAnyDigit,
  containsMention,
  validateReplyText,
} from '../shared/reply-validator.js';
import { findSimilarVariationPairs } from '../shared/similarity.js';
import type {
  AiGenerateMode,
  AiGenerateResponseDto,
  AiImproveResponseDto,
} from '../shared/types.js';
import type { ChatMessage } from './openai-compatible.js';
import type { AiPool } from './pool.js';
import type { AiProviderConfig } from './providers.js';

const repliesObjectSchema = z.object({
  replies: z.array(z.string()),
});

const repliesArraySchema = z.array(z.string());

const improvedObjectSchema = z.object({
  improved: z.string(),
});

function buildMessages(mode: AiGenerateMode, sourceText: string, count: number): ChatMessage[] {
  const systemPrompt = [
    'You write high-converting, genuinely human Instagram reel comment replies for a real creator or small business owner.',
    'Goal: make the commenter feel acknowledged and guide them naturally to check their DM — never sound like an automated bot or corporate support ticket.',
    '',
    'Voice & quality rules:',
    '- Keep every reply crisp and mobile-friendly (roughly four to sixteen words, one smooth sentence or two very short clauses).',
    '- Mirror the exact language and vibe of the user input:',
    '  * English -> natural, warm, confident everyday English (e.g. "Just sent the details over to your DM — have a look!").',
    '  * Hinglish (Roman Hindi + English) -> authentic Indian everyday Hinglish, the way real creators reply (e.g. "DM check karo, poori details bhej di hai!" or "Inbox mein share kar diya hai, ek baar dekh lena!"). Never write stiff literal translations or overly bookish Hindi.',
    '  * Hindi (Devanagari) -> warm, polite, natural conversational Hindi.',
    '- Vary EVERY reply structurally: change the opening word, sentence rhythm, warmth level (some short and casual, some polite and direct, some friendly and enthusiastic), and call-to-action.',
    '- Avoid robotic clichés: never use "Just slid into your DM", "Feel free to", "I would be happy to", "Kindly note", "Don\'t hesitate", or "Please reach out".',
    '- Use emojis sparingly: zero or one natural emoji per reply, and do not put an emoji on every single reply.',
    '',
    'Strict safety rules (never break):',
    '- Never include ANY numbers or digits (no phone numbers, no WhatsApp numbers, no prices, no counts, no dates).',
    '- Never include links, URLs, domains, or email addresses.',
    '- Never include @mentions, usernames, or hashtags.',
    '- Never invent discounts, freebies, or promises that were not in the input.',
    '',
    `Output format: return ONLY valid JSON in the exact format {"replies":["...","..."]} with exactly ${String(count)} distinct strings and no extra text.`,
  ].join('\n');

  const userPrompt =
    mode === 'variations'
      ? `Write ${String(count)} fresh, genuinely distinct Instagram comment replies that keep the exact intent and language style of this reply without echoing its phrasing:\n"${sourceText}"`
      : `Write ${String(count)} genuinely distinct Instagram comment replies based on this topic or instruction, keeping the same language style:\n"${sourceText}"`;

  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ];
}

function buildImproveMessages(text: string): ChatMessage[] {
  const systemPrompt = [
    'You are a sharp editor polishing a single Instagram comment reply drafted by a creator.',
    'Fix grammar, spelling, punctuation, capitalization, and awkward wording while keeping it warm, clear, polite, and genuinely human.',
    '',
    'Rules:',
    '- Preserve the exact meaning and intent — do not invent new facts, promises, or extra sentences.',
    '- Preserve the exact language style (English stays English, Hinglish stays natural everyday Hinglish, Hindi stays natural conversational Hindi).',
    '- Keep it concise and professional yet approachable (not stiff corporate jargon).',
    '- Keep any existing safe emojis only if they fit naturally.',
    '- Never include ANY numbers or digits (no phone numbers, WhatsApp numbers, prices, or counts).',
    '- Never include links, URLs, domains, email addresses, @mentions, or hashtags.',
    '',
    'Output format: return ONLY valid JSON in the exact format {"improved":"..."} with no extra commentary.',
  ].join('\n');

  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: `Improve this Instagram reply:\n"${text}"` },
  ];
}

function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenced ? (fenced[1] ?? '').trim() : trimmed;
}

export function parseAiRepliesOutput(raw: string): string[] {
  const cleaned = stripCodeFences(raw);

  try {
    const parsed = JSON.parse(cleaned) as unknown;
    const obj = repliesObjectSchema.safeParse(parsed);
    if (obj.success) {
      return obj.data.replies.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
    }
    const arr = repliesArraySchema.safeParse(parsed);
    if (arr.success) {
      return arr.data.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
    }
  } catch {
    // Fall back to line splitting if the model ignored JSON instructions.
  }

  return cleaned
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*•]+|\d+[.)])\s+/, '').replace(/^["']|["']$/g, '').trim())
    .filter((line) => line.length > 0);
}

export function parseAiImprovedOutput(raw: string): string {
  const cleaned = stripCodeFences(raw);

  try {
    const parsed = JSON.parse(cleaned) as unknown;
    const obj = improvedObjectSchema.safeParse(parsed);
    if (obj.success) {
      return obj.data.improved.trim();
    }
  } catch {
    // Fall back to raw trimmed single reply if the model skipped JSON wrapping.
  }

  return cleaned.replace(/^["']|["']$/g, '').trim();
}

export function isAiCandidateSafe(text: string): boolean {
  if (!validateReplyText(text).valid) {
    return false;
  }
  if (containsAnyDigit(text)) {
    return false;
  }
  if (containsMention(text)) {
    return false;
  }
  return true;
}

export interface GenerateAiRepliesResult {
  readonly suggestions: string[];
  readonly invalidCount: number;
  readonly tooSimilarCount: number;
}

export function filterAiCandidates(params: {
  rawCandidates: readonly string[];
  mode: AiGenerateMode;
  sourceText: string;
  existingTexts: readonly string[];
  limit: number;
}): GenerateAiRepliesResult {
  const { rawCandidates, mode, sourceText, existingTexts, limit } = params;

  const comparisonBase: Array<{ id: number; text: string }> = [];
  let nextId = 1;
  if (mode === 'variations' && sourceText.trim().length > 0) {
    comparisonBase.push({ id: nextId, text: sourceText.trim() });
    nextId += 1;
  }
  for (const existing of existingTexts) {
    const trimmed = existing.trim();
    if (trimmed.length === 0) continue;
    comparisonBase.push({ id: nextId, text: trimmed });
    nextId += 1;
  }

  const accepted: string[] = [];
  let invalidCount = 0;
  let tooSimilarCount = 0;

  for (const raw of rawCandidates) {
    const candidate = raw.trim();
    if (candidate.length === 0) continue;

    if (!isAiCandidateSafe(candidate)) {
      invalidCount += 1;
      continue;
    }

    const candidateId = nextId;
    nextId += 1;
    const pairs = findSimilarVariationPairs([
      ...comparisonBase,
      ...accepted.map((text, idx) => ({ id: candidateId + idx + 1, text })),
      { id: candidateId, text: candidate },
    ]);
    const isTooSimilar = pairs.some(
      (pair) => pair.firstId === candidateId || pair.secondId === candidateId,
    );
    if (isTooSimilar) {
      tooSimilarCount += 1;
      continue;
    }

    accepted.push(candidate);
    if (accepted.length >= limit) {
      break;
    }
  }

  return {
    suggestions: accepted,
    invalidCount,
    tooSimilarCount,
  };
}

/**
 * Generates safe, non-duplicate reply variation drafts using the configured AI
 * key pool. Accepts only rule copy or a topic — never commenter names or comment text.
 */
export async function generateReplySuggestions(params: {
  pool: AiPool;
  configs: readonly AiProviderConfig[];
  mode: AiGenerateMode;
  sourceText: string;
  count: number;
  existingTexts: readonly string[];
}): Promise<AiGenerateResponseDto> {
  const messages = buildMessages(params.mode, params.sourceText, params.count);
  const completion = await params.pool.completeWithFailover({
    configs: params.configs,
    messages,
    // Leave ample headroom for reasoning models (e.g. gpt-oss, thinking models)
    // that consume completion tokens on internal reasoning before emitting JSON.
    maxTokens: Math.min(4096, Math.max(1024, params.count * 350)),
    temperature: 0.85,
  });

  const rawCandidates = parseAiRepliesOutput(completion.content);
  const filtered = filterAiCandidates({
    rawCandidates,
    mode: params.mode,
    sourceText: params.sourceText,
    existingTexts: params.existingTexts,
    limit: params.count,
  });

  return {
    providerId: completion.providerId,
    providerLabel: completion.providerLabel,
    model: completion.model,
    suggestions: filtered.suggestions,
    filtered: {
      invalid: filtered.invalidCount,
      tooSimilar: filtered.tooSimilarCount,
    },
    ...(completion.attempts.length > 0 ? { attempts: completion.attempts } : {}),
  };
}

export class AiUnsafeOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AiUnsafeOutputError';
  }
}

/**
 * Polishes grammar and wording of a user-drafted reply without changing meaning
 * or language style. Receives only the draft text — never commenter names or comment text.
 */
export async function improveReplyWithAi(params: {
  pool: AiPool;
  configs: readonly AiProviderConfig[];
  text: string;
}): Promise<AiImproveResponseDto> {
  const messages = buildImproveMessages(params.text);
  const completion = await params.pool.completeWithFailover({
    configs: params.configs,
    messages,
    maxTokens: 1024,
    temperature: 0.35,
  });

  const improved = parseAiImprovedOutput(completion.content);
  if (!isAiCandidateSafe(improved)) {
    throw new AiUnsafeOutputError(
      'AI suggestion was blocked because it was empty or contained numbers, links, or @mentions. Please edit your reply directly.',
    );
  }

  return {
    providerId: completion.providerId,
    providerLabel: completion.providerLabel,
    model: completion.model,
    improved,
    ...(completion.attempts.length > 0 ? { attempts: completion.attempts } : {}),
  };
}
