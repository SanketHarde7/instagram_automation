export const MATCH_TYPES = ['any', 'keywords'] as const;
export const COMMENT_STATUSES = [
  'pending',
  'queued',
  'needs_review',
  'unmatched',
  'sending',
  'replied',
  'failed',
  'skipped',
] as const;
export const ENGINE_STATUSES = ['stopped', 'running', 'paused', 'cooldown', 'blocked'] as const;
export const EVENT_LEVELS = ['info', 'warn', 'error'] as const;
export const REEL_SORTS = ['newest', 'most_comments'] as const;
export const COMMENT_SORTS = ['newest', 'oldest'] as const;
export const COMMENT_GROUP_BYS = ['none', 'reel'] as const;
export const AI_PROVIDER_IDS = ['gemini', 'openrouter', 'groq', 'xai'] as const;
export const AI_GENERATE_MODES = ['variations', 'write'] as const;

export const ALREADY_REPLIED_REASON = 'Already replied by you';

export type MatchType = (typeof MATCH_TYPES)[number];
export type CommentStatus = (typeof COMMENT_STATUSES)[number];
export type EngineStatus = (typeof ENGINE_STATUSES)[number];
export type EventLevel = (typeof EVENT_LEVELS)[number];
export type ReelSort = (typeof REEL_SORTS)[number];
export type CommentSort = (typeof COMMENT_SORTS)[number];
export type CommentGroupBy = (typeof COMMENT_GROUP_BYS)[number];
export type AiProviderId = (typeof AI_PROVIDER_IDS)[number];
export type AiGenerateMode = (typeof AI_GENERATE_MODES)[number];

export interface ValidationIssueDto {
  readonly path: string;
  readonly message: string;
}

export interface ApiErrorDto {
  readonly error: string;
  readonly issues?: readonly ValidationIssueDto[];
}

export interface EngineTokenDto {
  readonly isValid: boolean;
  readonly expiryKnown: boolean;
  readonly expiresAt: string | null;
  readonly dataAccessExpiresAt: string | null;
  readonly scopes: readonly string[];
  readonly type: string | null;
  readonly userId: string | null;
  readonly errorCode: number | null;
  readonly errorMessage: string | null;
}

export interface EngineCountsDto {
  readonly repliesToday: number;
  readonly pending: number;
  readonly queued: number;
  readonly needsReview: number;
  readonly unmatched: number;
  readonly sending: number;
  readonly replied: number;
  readonly failed: number;
  readonly skipped: number;
}

export interface EngineStateDto {
  readonly running: boolean;
  readonly dryRun: boolean;
  readonly status: EngineStatus;
  readonly pausedUntil: string | null;
  readonly blockUntil: string | null;
  readonly nextReplyAt: string | null;
  readonly gapMultiplier: number;
  readonly rateLimitHits: number;
  readonly successStreak: number;
  readonly slowRepliesLeft: number;
  readonly lastError: string | null;
  readonly failedReelIds: readonly string[];
  readonly waitingForConnection: boolean;
  readonly token: EngineTokenDto | null;
  readonly counts: EngineCountsDto;
}

export interface VariationDto {
  readonly id: number;
  readonly ruleId: number;
  readonly text: string;
  readonly position: number;
  readonly enabled: boolean;
  readonly useCount: number;
}

export interface RuleDto {
  readonly id: number;
  readonly name: string;
  readonly reelId: string | null;
  readonly matchType: MatchType;
  readonly keywords: readonly string[];
  readonly fuzzyLimit: number | null;
  readonly priority: number;
  readonly enabled: boolean;
  readonly rrIndex: number;
  readonly variations: readonly VariationDto[];
}

export interface RematchSummaryDto {
  readonly processed: number;
  readonly queued: number;
  readonly needsReview: number;
  readonly unmatched: number;
}

export interface RuleMutationDto {
  readonly rule: RuleDto;
  readonly rematch: RematchSummaryDto;
}

export interface VariationMutationDto {
  readonly variation: VariationDto;
  readonly rematch: RematchSummaryDto;
}

export interface DeleteResultDto {
  readonly deleted: boolean;
  readonly id: number;
  readonly rematch: RematchSummaryDto;
}

export interface CommentDto {
  readonly id: string;
  readonly reelId: string;
  readonly username: string;
  readonly text: string;
  readonly commentedAt: string;
  readonly status: CommentStatus;
  readonly matchedRuleId: number | null;
  readonly matchedKeyword: string | null;
  readonly matchDistance: number | null;
  readonly variationId: number | null;
  readonly variationText: string | null;
  readonly manualReplyText: string | null;
  readonly replyId: string | null;
  readonly repliedAt: string | null;
  readonly error: string | null;
  readonly attempts: number;
}

export interface ReelCommentGroupSummaryDto {
  readonly reelId: string;
  readonly caption: string | null;
  readonly publishedAt: string | null;
  readonly total: number;
  readonly counts: Readonly<Record<CommentStatus, number>>;
}

export interface CommentsListDto {
  readonly total: number;
  readonly items: readonly CommentDto[];
  readonly reelSummaries?: readonly ReelCommentGroupSummaryDto[];
}

export interface ReelDto {
  readonly id: string;
  readonly caption: string | null;
  readonly permalink: string | null;
  readonly commentsCount: number;
  readonly tracked: boolean;
  readonly publishedAt: string | null;
  readonly lastSyncedAt: string | null;
}

export interface SettingsDto {
  readonly gap_min: number;
  readonly gap_max: number;
  readonly poll_interval: number;
  readonly full_sweep_interval: number;
  readonly daily_cap: number | null;
  readonly gap_growth: number;
  readonly gap_max_cap: number;
  readonly post_cooldown_replies: number;
  readonly post_cooldown_multiplier: number;
  readonly recovery_success_count: number;
  readonly block_gap_multiplier: number;
  readonly block_gap_hours: number;
  readonly rate_limit_cooldown_default_min: number;
  readonly auto_discover: boolean;
}

export interface EventDto {
  readonly id: number;
  readonly at: string;
  readonly level: EventLevel;
  readonly message: string;
}

export interface AiProviderStatusDto {
  readonly id: AiProviderId;
  readonly label: string;
  readonly envVar: string;
  readonly enabled: boolean;
  readonly model: string;
  readonly keyCount: number;
  readonly keysOnCooldown: number;
}

export interface AiProvidersResponseDto {
  readonly providers: readonly AiProviderStatusDto[];
}

export interface AiTestResponseDto {
  readonly ok: boolean;
  readonly providerId: AiProviderId;
  readonly model: string;
  readonly latencyMs?: number;
  readonly keyNumber?: number;
  readonly totalKeys?: number;
  readonly error?: string;
  readonly attempts?: readonly string[];
}

export interface AiGenerateFilteredSummaryDto {
  readonly invalid: number;
  readonly tooSimilar: number;
}

export interface AiGenerateResponseDto {
  readonly providerId: AiProviderId;
  readonly providerLabel: string;
  readonly model: string;
  readonly suggestions: readonly string[];
  readonly filtered: AiGenerateFilteredSummaryDto;
  readonly attempts?: readonly string[];
}

export interface AiImproveResponseDto {
  readonly providerId: AiProviderId;
  readonly providerLabel: string;
  readonly model: string;
  readonly improved: string;
  readonly attempts?: readonly string[];
}

export interface ManualReplyResponseDto {
  readonly commentId: string;
  readonly status: CommentStatus;
  readonly replyId: string | null;
  readonly manualReplyText: string | null;
  readonly dryRun: boolean;
  readonly skippedReason: string | null;
}

export interface CopyFromTestStatusDto {
  readonly available: boolean;
  readonly dryRun: boolean;
  readonly sourceExists: boolean;
  readonly targetHasRules: boolean;
  readonly sourceRulesCount: number;
  readonly sourceVariationsCount: number;
  readonly sourceSettingsCount: number;
}

export interface CopyFromTestResultDto {
  readonly copiedRules: number;
  readonly copiedVariations: number;
  readonly copiedSettings: number;
  readonly copiedReelRefs: number;
  readonly rematch: RematchSummaryDto;
}

export interface SessionDto {
  readonly required: boolean;
  readonly authenticated: boolean;
}

export interface SyncResultDto {
  readonly newComments: number;
  readonly alreadyAnswered: number;
  readonly failedReels: number;
}
