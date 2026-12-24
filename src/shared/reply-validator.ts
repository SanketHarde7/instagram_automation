export const MAX_REPLY_LENGTH = 2200;

export type ReplyValidationIssue =
  | { readonly code: 'empty'; readonly message: string }
  | { readonly code: 'too_long'; readonly message: string }
  | { readonly code: 'phone_number'; readonly message: string }
  | { readonly code: 'link'; readonly message: string }
  | { readonly code: 'mention'; readonly message: string };

export type ReplyValidationResult =
  | { readonly valid: true; readonly text: string }
  | { readonly valid: false; readonly issues: readonly ReplyValidationIssue[] };

// Match 10+ digits (including Unicode decimal digits) separated only by common phone separators.
// The digit and separator classes are disjoint to prevent regex backtracking.
const PHONE_NUMBER_PATTERN = /\p{Nd}(?:[\s()._/\u2013\u2014\u00A0-]*\p{Nd}){9,}/u;
const ANY_DIGIT_PATTERN = /\p{Nd}/u;
const ZERO_WIDTH_PATTERN = /[\u200B-\u200D\uFEFF]/g;
// Match Instagram @mentions at start or after whitespace/opening punctuation (avoids email bodies).
const MENTION_PATTERN = /(?:^|[\s([{"'])@[a-z0-9._]{1,30}\b/i;

const PROTOCOL_URL_PATTERN = /\b(?:https?|ftp):\/\/\S+/iu;
const WWW_URL_PATTERN = /\bwww\.[a-z0-9-]+(?:\.[a-z0-9-]+)+/iu;
// Unambiguous TLDs are blocked even without a path; ambiguous short words (e.g. .in, .me, .to, .co)
// are blocked when part of a known shortener or followed by a path to avoid false positives on typos.
const UNAMBIGUOUS_TLD_PATTERN =
  /\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:[a-z0-9-]{1,61}\.)*(?:com|net|org|edu|gov|io|info|biz|ly|ee|gl|tv|gg|ai|app|dev|shop|store|site|online|link|bio|page|live|pro|xyz|club|tech|media|blog|news|email|click|top|vip|space|world|social|video|digital|agency|studio|uk|au|ca|de|fr|eu)\b/iu;
const KNOWN_SHORT_DOMAIN_PATTERN =
  /\b(?:wa\.me|t\.me|t\.co|m\.me|fb\.me|ig\.me|g\.co|youtu\.be|amzn\.to|instagr\.am)(?:[/?#]\S*|\b)/iu;
const DOMAIN_WITH_PATH_PATTERN =
  /\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:[a-z0-9-]{1,61}\.)*[a-z]{2,}\/\S+/iu;

function normalizeForScan(text: string): string {
  // NFKC folds fullwidth digits/punctuation so disguised numbers or links are still caught.
  return text.normalize('NFKC').replace(ZERO_WIDTH_PATTERN, '');
}

export function containsPhoneNumber(text: string): boolean {
  return PHONE_NUMBER_PATTERN.test(normalizeForScan(text));
}

export function containsAnyDigit(text: string): boolean {
  return ANY_DIGIT_PATTERN.test(normalizeForScan(text));
}

export function containsMention(text: string): boolean {
  return MENTION_PATTERN.test(normalizeForScan(text));
}

export function containsLink(text: string): boolean {
  const normalized = normalizeForScan(text);
  return (
    PROTOCOL_URL_PATTERN.test(normalized) ||
    WWW_URL_PATTERN.test(normalized) ||
    UNAMBIGUOUS_TLD_PATTERN.test(normalized) ||
    KNOWN_SHORT_DOMAIN_PATTERN.test(normalized) ||
    DOMAIN_WITH_PATH_PATTERN.test(normalized)
  );
}

export function validateReplyText(text: string): ReplyValidationResult {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return {
      valid: false,
      issues: [{ code: 'empty', message: 'Reply text cannot be empty.' }],
    };
  }

  const issues: ReplyValidationIssue[] = [];

  if (trimmed.length >= MAX_REPLY_LENGTH) {
    issues.push({
      code: 'too_long',
      message: `Reply text must be under ${String(MAX_REPLY_LENGTH)} characters.`,
    });
  }

  if (containsPhoneNumber(trimmed)) {
    issues.push({
      code: 'phone_number',
      message: 'Reply text must not contain a phone number.',
    });
  }

  if (containsLink(trimmed)) {
    issues.push({
      code: 'link',
      message: 'Reply text must not contain a link.',
    });
  }

  if (containsMention(trimmed)) {
    issues.push({
      code: 'mention',
      message: 'Reply text must not contain @mentions.',
    });
  }

  if (issues.length > 0) {
    return { valid: false, issues };
  }

  return { valid: true, text: trimmed };
}
