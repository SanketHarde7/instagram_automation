import { and, asc, count, eq, gte, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { comments, events, rules, variations } from '../db/schema.js';
import type { InstagramClient } from '../instagram/client.js';
import {
  InstagramActionBlockError,
  InstagramNetworkError,
  InstagramRateLimitError,
  InstagramResponseError,
  InstagramTemporaryError,
  InstagramTokenError,
} from '../instagram/errors.js';
import { listCommentReplies, sendReply } from '../instagram/replies.js';
import { ALREADY_REPLIED_REASON } from '../shared/types.js';
import { validateReplyText } from '../shared/reply-validator.js';
import {
  applyActionBlock,
  applyRateLimitCooldown,
  applyReplySuccess,
  applyTokenPause,
  computeTempRetryBackoffMs,
  getEngineState,
  loadEngineSettings,
  MAX_CHECK_ATTEMPTS,
  MAX_SEND_ATTEMPTS,
  type EngineStateRow,
} from './cooldown.js';
import { matchComment, type MatcherRule } from './matcher.js';
import { selectNextVariation } from './variations.js';

export interface MatchBatchResult {
  readonly processed: number;
  readonly queued: number;
  readonly needsReview: number;
  readonly unmatched: number;
}

export interface ReconcileResult {
  readonly resolvedReplied: number;
  readonly requeued: number;
  readonly failed: number;
  readonly stillSending: number;
  readonly fatalStatus: 'cooldown' | 'blocked' | 'paused' | null;
}

export interface CheckFailureEntry {
  readonly attempts: number;
  readonly nextAttemptAt: number;
}

export type CheckBackoffMap = Map<string, CheckFailureEntry>;

export type DispatchResult =
  | { readonly kind: 'idle' }
  | { readonly kind: 'lock_lost' }
  | { readonly kind: 'waiting_backoff'; readonly retryAfterMs: number }
  | { readonly kind: 'daily_cap_reached'; readonly repliedToday: number; readonly cap: number }
  | {
      readonly kind: 'replied';
      readonly commentId: string;
      readonly replyId: string;
      readonly dryRun: boolean;
      readonly recovered: boolean;
      readonly stateAfter: EngineStateRow;
    }
  | { readonly kind: 'skipped'; readonly commentId: string; readonly reason: string }
  | {
      readonly kind: 'rematched';
      readonly commentId: string;
      readonly newStatus: 'queued' | 'needs_review' | 'unmatched';
    }
  | {
      readonly kind: 'connection_error';
      readonly commentId: string;
      readonly error: string;
    }
  | {
      readonly kind: 'check_failed';
      readonly commentId: string;
      readonly retryAfterMs: number;
      readonly attempts: number;
      readonly error: string;
    }
  | {
      readonly kind: 'failed';
      readonly commentId: string;
      readonly error: string;
      readonly attemptedPost: boolean;
      readonly checkApiError?: boolean;
    }
  | {
      readonly kind: 'retry_scheduled';
      readonly commentId: string;
      readonly attempts: number;
      readonly retryAfterMs: number;
      readonly error: string;
    }
  | { readonly kind: 'uncertain'; readonly commentId: string; readonly error: string }
  | {
      readonly kind: 'cooldown';
      readonly commentId: string;
      readonly pausedUntil: Date | null;
      readonly error: string;
    }
  | { readonly kind: 'blocked'; readonly commentId: string; readonly error: string }
  | { readonly kind: 'token_error'; readonly commentId: string; readonly error: string };

export interface DispatchOptions {
  readonly db: Db;
  readonly client: InstagramClient;
  readonly ownUsername: string;
  readonly dryRun: boolean;
  readonly now?: () => Date;
  /** Must return false if this copy of the app no longer owns the send lock. */
  readonly confirmLock?: () => boolean;
  readonly checkBackoffMap?: CheckBackoffMap;
}

export interface ReconcileOptions {
  readonly db: Db;
  readonly client: InstagramClient;
  readonly ownUsername: string;
  readonly dryRun: boolean;
  readonly now?: () => Date;
}

function logEvent(db: Db, level: 'info' | 'warn' | 'error', message: string, at: Date): void {
  db.insert(events).values({ level, message, at }).run();
}

function toMatcherRules(rows: (typeof rules.$inferSelect)[]): MatcherRule[] {
  return rows.map((row) => ({
    id: row.id,
    reelId: row.reelId,
    matchType: row.matchType,
    keywords: row.keywords,
    fuzzyLimit: row.fuzzyLimit,
    priority: row.priority,
    enabled: row.enabled,
  }));
}

function matchCommentRows(
  db: Db,
  rows: readonly {
    readonly id: string;
    readonly reelId: string;
    readonly text: string;
    readonly status: string;
  }[],
): MatchBatchResult {
  if (rows.length === 0) {
    return { processed: 0, queued: 0, needsReview: 0, unmatched: 0 };
  }

  const matcherRules = toMatcherRules(db.select().from(rules).all());
  const summary = { processed: 0, queued: 0, needsReview: 0, unmatched: 0 };

  db.transaction((tx) => {
    for (const row of rows) {
      const result = matchComment({ reelId: row.reelId, text: row.text }, matcherRules);
      const updated = tx
        .update(comments)
        .set({
          status: result.status,
          matchedRuleId: result.matchedRuleId,
          matchedKeyword: result.matchedKeyword,
          matchDistance: result.matchDistance,
          variationId: null,
        })
        .where(and(eq(comments.id, row.id), eq(comments.status, row.status as typeof comments.$inferSelect.status)))
        .run();

      if (updated.changes === 0) {
        continue;
      }

      summary.processed += 1;
      if (result.status === 'queued') {
        summary.queued += 1;
      } else if (result.status === 'needs_review') {
        summary.needsReview += 1;
      } else {
        summary.unmatched += 1;
      }
    }
  });

  return summary;
}

function matchCommentsWithStatus(db: Db, sourceStatus: 'pending' | 'unmatched'): MatchBatchResult {
  const rows = db
    .select({
      id: comments.id,
      reelId: comments.reelId,
      text: comments.text,
      status: comments.status,
    })
    .from(comments)
    .where(eq(comments.status, sourceStatus))
    .orderBy(asc(comments.commentedAt), asc(comments.id))
    .all();

  return matchCommentRows(db, rows);
}

export function matchPendingComments(db: Db): MatchBatchResult {
  return matchCommentsWithStatus(db, 'pending');
}

export function rematchUnmatchedComments(db: Db): MatchBatchResult {
  return matchCommentsWithStatus(db, 'unmatched');
}

/**
 * Re-matches queued and needs_review comments belonging to a specific rule
 * (after disabling or editing that rule's matching criteria). Unrelated rules'
 * comments — including manually approved ones — are never touched.
 */
export function rematchRuleComments(db: Db, ruleId: number): MatchBatchResult {
  const rows = db
    .select({
      id: comments.id,
      reelId: comments.reelId,
      text: comments.text,
      status: comments.status,
    })
    .from(comments)
    .where(
      and(
        eq(comments.matchedRuleId, ruleId),
        inArray(comments.status, ['queued', 'needs_review']),
      ),
    )
    .orderBy(asc(comments.commentedAt), asc(comments.id))
    .all();

  return matchCommentRows(db, rows);
}

/**
 * Re-matches specific comment IDs (captured before deleting a rule so SQLite's
 * ON DELETE SET NULL never leaves queued comments stranded without a rule).
 */
export function rematchCommentIds(db: Db, commentIds: readonly string[]): MatchBatchResult {
  if (commentIds.length === 0) {
    return { processed: 0, queued: 0, needsReview: 0, unmatched: 0 };
  }

  const rows = db
    .select({
      id: comments.id,
      reelId: comments.reelId,
      text: comments.text,
      status: comments.status,
    })
    .from(comments)
    .where(
      and(
        inArray(comments.id, [...commentIds]),
        inArray(comments.status, ['queued', 'needs_review']),
      ),
    )
    .orderBy(asc(comments.commentedAt), asc(comments.id))
    .all();

  return matchCommentRows(db, rows);
}

export function mergeMatchSummaries(a: MatchBatchResult, b: MatchBatchResult): MatchBatchResult {
  return {
    processed: a.processed + b.processed,
    queued: a.queued + b.queued,
    needsReview: a.needsReview + b.needsReview,
    unmatched: a.unmatched + b.unmatched,
  };
}

function countRepliedToday(db: Db, now: Date): number {
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const row = db
    .select({ total: count() })
    .from(comments)
    .where(and(eq(comments.status, 'replied'), gte(comments.repliedAt, startOfDay)))
    .get();
  return row?.total ?? 0;
}

function handleFatalSendError(
  db: Db,
  error: InstagramRateLimitError | InstagramActionBlockError | InstagramTokenError,
  at: Date,
): 'cooldown' | 'blocked' | 'paused' {
  if (error instanceof InstagramRateLimitError) {
    const state = applyRateLimitCooldown(db, {
      errorMessage: error.message,
      estimatedRegainMin: error.estimatedTimeToRegainAccessMin,
      now: at,
    });
    logEvent(
      db,
      'warn',
      `Rate limit hit (code ${String(error.code ?? '?')}); cooling down until ${state.pausedUntil?.toISOString() ?? 'unknown'}`,
      at,
    );
    return 'cooldown';
  }
  if (error instanceof InstagramActionBlockError) {
    applyActionBlock(db, { errorMessage: error.message });
    logEvent(db, 'error', `Action block (code 368): engine blocked until manual Resume.`, at);
    return 'blocked';
  }
  applyTokenPause(db, { errorMessage: error.message });
  logEvent(db, 'error', `Token error (code 190): engine paused until token is fixed.`, at);
  return 'paused';
}

function isFatalError(
  error: unknown,
): error is InstagramRateLimitError | InstagramActionBlockError | InstagramTokenError {
  return (
    error instanceof InstagramRateLimitError ||
    error instanceof InstagramActionBlockError ||
    error instanceof InstagramTokenError
  );
}

/**
 * Checks Instagram for an existing reply by our own username before ever
 * re-queueing a comment stuck in `sending` (SPEC.md section 6).
 */
async function verifyReplyByLookup(params: {
  db: Db;
  client: InstagramClient;
  commentId: string;
  normalizedOwnUsername: string;
  attempts: number;
  now: () => Date;
  triggerErrorMessage: string | null;
}): Promise<
  | { readonly outcome: 'replied'; readonly replyId: string; readonly stateAfter: EngineStateRow }
  | { readonly outcome: 'requeued' }
  | { readonly outcome: 'failed'; readonly error: string }
  | { readonly outcome: 'still_sending'; readonly error: string }
  | { readonly outcome: 'fatal'; readonly status: 'cooldown' | 'blocked' | 'paused'; readonly error: string }
> {
  const { db, client, commentId, normalizedOwnUsername, attempts, now, triggerErrorMessage } = params;

  try {
    const replies = await listCommentReplies(client, commentId);
    const ownReply = replies.find(
      (reply) => reply.username.trim().toLowerCase() === normalizedOwnUsername,
    );

    if (ownReply) {
      db.update(comments)
        .set({
          status: 'replied',
          replyId: ownReply.id,
          repliedAt: ownReply.timestamp,
          error: null,
        })
        .where(eq(comments.id, commentId))
        .run();
      const stateAfter = applyReplySuccess(db, { now: now() });
      logEvent(
        db,
        'info',
        `Confirmed existing reply ${ownReply.id} on comment ${commentId}; marked replied.`,
        now(),
      );
      return { outcome: 'replied', replyId: ownReply.id, stateAfter };
    }

    if (attempts >= MAX_SEND_ATTEMPTS) {
      const message = triggerErrorMessage ?? 'Max send attempts reached after reply lookup';
      db.update(comments)
        .set({ status: 'failed', error: message })
        .where(eq(comments.id, commentId))
        .run();
      logEvent(db, 'error', `Comment ${commentId} failed after ${String(attempts)} attempts: ${message}`, now());
      return { outcome: 'failed', error: message };
    }

    db.update(comments)
      .set({ status: 'queued', error: triggerErrorMessage })
      .where(eq(comments.id, commentId))
      .run();
    return { outcome: 'requeued' };
  } catch (lookupError) {
    if (isFatalError(lookupError)) {
      // Leave comment as `sending` so it is never retried blindly after cooldown/resume.
      db.update(comments)
        .set({ error: lookupError.message })
        .where(eq(comments.id, commentId))
        .run();
      const fatalStatus = handleFatalSendError(db, lookupError, now());
      return { outcome: 'fatal', status: fatalStatus, error: lookupError.message };
    }

    const message = lookupError instanceof Error ? lookupError.message : String(lookupError);
    db.update(comments)
      .set({ error: message })
      .where(eq(comments.id, commentId))
      .run();
    logEvent(
      db,
      'warn',
      `Could not verify reply for comment ${commentId}; leaving as sending: ${message}`,
      now(),
    );
    return { outcome: 'still_sending', error: message };
  }
}

export async function resolveSendingComments(options: ReconcileOptions): Promise<ReconcileResult> {
  const { db, client, ownUsername, dryRun, now = () => new Date() } = options;
  const normalizedOwnUsername = ownUsername.trim().toLowerCase();

  const stuck = db
    .select({ id: comments.id, attempts: comments.attempts })
    .from(comments)
    .where(eq(comments.status, 'sending'))
    .orderBy(asc(comments.commentedAt), asc(comments.id))
    .all();

  const summary = {
    resolvedReplied: 0,
    requeued: 0,
    failed: 0,
    stillSending: 0,
    fatalStatus: null as 'cooldown' | 'blocked' | 'paused' | null,
  };

  if (stuck.length === 0) {
    return summary;
  }

  if (dryRun) {
    for (const row of stuck) {
      db.update(comments).set({ status: 'queued', error: null }).where(eq(comments.id, row.id)).run();
      summary.requeued += 1;
    }
    logEvent(db, 'warn', `[DRY_RUN] Re-queued ${String(stuck.length)} leftover sending comments.`, now());
    return summary;
  }

  for (let i = 0; i < stuck.length; i += 1) {
    const row = stuck[i];
    if (!row) continue;

    const outcome = await verifyReplyByLookup({
      db,
      client,
      commentId: row.id,
      normalizedOwnUsername,
      attempts: row.attempts,
      now,
      triggerErrorMessage: null,
    });

    if (outcome.outcome === 'replied') {
      summary.resolvedReplied += 1;
    } else if (outcome.outcome === 'requeued') {
      summary.requeued += 1;
    } else if (outcome.outcome === 'failed') {
      summary.failed += 1;
    } else if (outcome.outcome === 'still_sending') {
      summary.stillSending += 1;
    } else {
      summary.fatalStatus = outcome.status;
      // Remaining sending comments were not checked and must stay `sending`.
      summary.stillSending += stuck.length - i;
      break;
    }
  }

  return summary;
}

type ClaimOutcome =
  | { readonly kind: 'none' }
  | { readonly kind: 'skipped'; readonly commentId: string; readonly reason: string }
  | {
      readonly kind: 'rematched';
      readonly commentId: string;
      readonly newStatus: 'queued' | 'needs_review' | 'unmatched';
    }
  | { readonly kind: 'failed'; readonly commentId: string; readonly error: string }
  | {
      readonly kind: 'claimed';
      readonly commentId: string;
      readonly text: string;
      readonly variationId: number;
      readonly attempts: number;
    };

/**
 * Picks the next variation, validates its text, advances rr_index, increments
 * use_count, and marks the comment `sending` in ONE SQLite transaction before
 * any API call is attempted. Never sends with a missing or disabled rule.
 */
function claimNextQueuedComment(
  db: Db,
  normalizedOwnUsername: string,
  at: Date,
  targetCommentId: string,
): ClaimOutcome {
  return db.transaction((tx): ClaimOutcome => {
    const comment = tx
      .select()
      .from(comments)
      .where(and(eq(comments.id, targetCommentId), eq(comments.status, 'queued')))
      .get();

    if (!comment) {
      return { kind: 'none' };
    }

    if (comment.username.trim().toLowerCase() === normalizedOwnUsername) {
      tx.update(comments)
        .set({ status: 'skipped', error: 'Skipped own username' })
        .where(eq(comments.id, comment.id))
        .run();
      return { kind: 'skipped', commentId: comment.id, reason: 'own_username' };
    }

    const rule =
      comment.matchedRuleId !== null
        ? tx.select().from(rules).where(eq(rules.id, comment.matchedRuleId)).get()
        : undefined;

    // Never send with a deleted or disabled rule; re-match against active rules instead of failing.
    if (!rule || !rule.enabled) {
      const matcherRules = toMatcherRules(tx.select().from(rules).all());
      const rematched = matchComment({ reelId: comment.reelId, text: comment.text }, matcherRules);
      tx.update(comments)
        .set({
          status: rematched.status,
          matchedRuleId: rematched.matchedRuleId,
          matchedKeyword: rematched.matchedKeyword,
          matchDistance: rematched.matchDistance,
          variationId: null,
        })
        .where(eq(comments.id, comment.id))
        .run();
      tx.insert(events)
        .values({
          level: 'info',
          message: `Re-matched comment ${comment.id} to ${rematched.status} because its previous rule is unavailable or disabled.`,
          at,
        })
        .run();
      return { kind: 'rematched', commentId: comment.id, newStatus: rematched.status };
    }

    const ruleVariations = tx
      .select()
      .from(variations)
      .where(eq(variations.ruleId, rule.id))
      .all();
    const selected = selectNextVariation(ruleVariations, rule.rrIndex);
    if (!selected) {
      const error = `Rule "${rule.name}" has no enabled variations`;
      tx.update(comments)
        .set({ status: 'failed', error })
        .where(eq(comments.id, comment.id))
        .run();
      tx.insert(events).values({ level: 'error', message: `Comment ${comment.id} failed: ${error}`, at }).run();
      return { kind: 'failed', commentId: comment.id, error };
    }

    // Re-validate immediately before sending in case a variation was modified or imported unsafely.
    const validation = validateReplyText(selected.variation.text);
    if (!validation.valid) {
      const error = `Blocked unsafe reply text: ${validation.issues.map((issue) => issue.message).join(' ')}`;
      tx.update(comments)
        .set({ status: 'failed', error })
        .where(eq(comments.id, comment.id))
        .run();
      tx.insert(events).values({ level: 'error', message: `Comment ${comment.id} failed: ${error}`, at }).run();
      return { kind: 'failed', commentId: comment.id, error };
    }

    const nextAttempts = comment.attempts + 1;
    const claimed = tx
      .update(comments)
      .set({
        status: 'sending',
        variationId: selected.variation.id,
        attempts: nextAttempts,
        error: null,
      })
      .where(and(eq(comments.id, comment.id), eq(comments.status, 'queued')))
      .run();

    if (claimed.changes === 0) {
      return { kind: 'none' };
    }

    tx.update(rules).set({ rrIndex: selected.nextRrIndex }).where(eq(rules.id, rule.id)).run();
    tx.update(variations)
      .set({ useCount: sql`${variations.useCount} + 1` })
      .where(eq(variations.id, selected.variation.id))
      .run();

    return {
      kind: 'claimed',
      commentId: comment.id,
      text: validation.text,
      variationId: selected.variation.id,
      attempts: nextAttempts,
    };
  });
}

function isSystemWideCheckError(error: unknown): boolean {
  return (
    error instanceof InstagramNetworkError ||
    error instanceof InstagramTemporaryError ||
    error instanceof InstagramResponseError
  );
}

function selectEligibleQueuedComment(
  db: Db,
  nowMs: number,
  checkBackoffMap?: CheckBackoffMap,
):
  | { readonly kind: 'none' }
  | { readonly kind: 'waiting'; readonly retryAfterMs: number }
  | { readonly kind: 'selected'; readonly id: string; readonly username: string } {
  const queuedRows = db
    .select({
      id: comments.id,
      username: comments.username,
    })
    .from(comments)
    .where(eq(comments.status, 'queued'))
    .orderBy(asc(comments.commentedAt), asc(comments.id))
    .all();

  if (queuedRows.length === 0) {
    checkBackoffMap?.clear();
    return { kind: 'none' };
  }

  let earliestReadyMs: number | null = null;
  for (const row of queuedRows) {
    const entry = checkBackoffMap?.get(row.id);
    if (entry && entry.nextAttemptAt > nowMs) {
      earliestReadyMs =
        earliestReadyMs === null ? entry.nextAttemptAt : Math.min(earliestReadyMs, entry.nextAttemptAt);
      continue;
    }
    // Keep the entry's attempt count until the check actually succeeds or hits MAX_CHECK_ATTEMPTS.
    return { kind: 'selected', id: row.id, username: row.username };
  }

  const retryAfterMs =
    earliestReadyMs !== null ? Math.max(0, earliestReadyMs - nowMs) : computeTempRetryBackoffMs(1);
  return { kind: 'waiting', retryAfterMs };
}

export async function dispatchNextComment(options: DispatchOptions): Promise<DispatchResult> {
  const { db, client, ownUsername, dryRun, now = () => new Date(), checkBackoffMap } = options;
  const normalizedOwnUsername = ownUsername.trim().toLowerCase();
  const cfg = loadEngineSettings(db);

  if (cfg.dailyCap !== null) {
    const repliedToday = countRepliedToday(db, now());
    if (repliedToday >= cfg.dailyCap) {
      return { kind: 'daily_cap_reached', repliedToday, cap: cfg.dailyCap };
    }
  }

  const selection = selectEligibleQueuedComment(db, now().getTime(), checkBackoffMap);
  if (selection.kind === 'none') {
    return { kind: 'idle' };
  }
  if (selection.kind === 'waiting') {
    return { kind: 'waiting_backoff', retryAfterMs: selection.retryAfterMs };
  }

  const candidate = { id: selection.id, username: selection.username };

  if (candidate.username.trim().toLowerCase() === normalizedOwnUsername) {
    checkBackoffMap?.delete(candidate.id);
    db.update(comments)
      .set({ status: 'skipped', error: 'Skipped own username' })
      .where(and(eq(comments.id, candidate.id), eq(comments.status, 'queued')))
      .run();
    return { kind: 'skipped', commentId: candidate.id, reason: 'own_username' };
  }

  // Always check replies right before sending (including in DRY_RUN) so we never reply
  // to a comment the user already answered manually. If the check fails, do not send.
  try {
    const existingReplies = await listCommentReplies(client, candidate.id);
    checkBackoffMap?.delete(candidate.id);
    const alreadyAnswered = existingReplies.some(
      (reply) => reply.username.trim().toLowerCase() === normalizedOwnUsername,
    );
    if (alreadyAnswered) {
      db.update(comments)
        .set({ status: 'skipped', error: ALREADY_REPLIED_REASON })
        .where(and(eq(comments.id, candidate.id), eq(comments.status, 'queued')))
        .run();
      logEvent(
        db,
        'info',
        `Skipped comment ${candidate.id}: ${ALREADY_REPLIED_REASON}`,
        now(),
      );
      return { kind: 'skipped', commentId: candidate.id, reason: ALREADY_REPLIED_REASON };
    }
  } catch (checkError) {
    const at = now();
    if (isFatalError(checkError)) {
      const fatalStatus = handleFatalSendError(db, checkError, at);
      if (fatalStatus === 'cooldown') {
        return {
          kind: 'cooldown',
          commentId: candidate.id,
          pausedUntil: getEngineState(db).pausedUntil,
          error: checkError.message,
        };
      }
      if (fatalStatus === 'blocked') {
        return { kind: 'blocked', commentId: candidate.id, error: checkError.message };
      }
      return { kind: 'token_error', commentId: candidate.id, error: checkError.message };
    }

    const message = checkError instanceof Error ? checkError.message : String(checkError);

    // Network outages, timeouts, HTTP 5xx, codes 1/2, and bad gateway responses are
    // system-wide issues: never blame or fail the comment and never touch send attempts.
    if (isSystemWideCheckError(checkError)) {
      return {
        kind: 'connection_error',
        commentId: candidate.id,
        error: message,
      };
    }

    // Comment-specific API errors (e.g. code 100, comment deleted) use their own
    // counter so pre-send check failures never consume the real send `attempts` counter.
    const previousCheckAttempts = checkBackoffMap?.get(candidate.id)?.attempts ?? 0;
    const nextCheckAttempts = previousCheckAttempts + 1;

    if (nextCheckAttempts >= MAX_CHECK_ATTEMPTS) {
      checkBackoffMap?.delete(candidate.id);
      db.update(comments)
        .set({ status: 'failed', error: message })
        .where(and(eq(comments.id, candidate.id), eq(comments.status, 'queued')))
        .run();
      logEvent(
        db,
        'error',
        `Comment ${candidate.id} failed after ${String(nextCheckAttempts)} failed pre-send reply checks: ${message}`,
        at,
      );
      return {
        kind: 'failed',
        commentId: candidate.id,
        error: message,
        attemptedPost: false,
        checkApiError: true,
      };
    }

    const retryAfterMs = computeTempRetryBackoffMs(nextCheckAttempts);
    checkBackoffMap?.set(candidate.id, {
      attempts: nextCheckAttempts,
      nextAttemptAt: at.getTime() + retryAfterMs,
    });
    db.update(comments)
      .set({ error: message })
      .where(and(eq(comments.id, candidate.id), eq(comments.status, 'queued')))
      .run();
    logEvent(
      db,
      'warn',
      `Could not check existing replies for comment ${candidate.id} (check ${String(nextCheckAttempts)}/${String(MAX_CHECK_ATTEMPTS)}); backing off ${String(Math.round(retryAfterMs / 1000))}s: ${message}`,
      at,
    );
    return {
      kind: 'check_failed',
      commentId: candidate.id,
      retryAfterMs,
      attempts: nextCheckAttempts,
      error: message,
    };
  }

  // Checked after the last await, immediately before claiming, so two copies cannot both send.
  if (options.confirmLock && !options.confirmLock()) {
    return { kind: 'lock_lost' };
  }

  const claim = claimNextQueuedComment(db, normalizedOwnUsername, now(), candidate.id);
  if (claim.kind === 'none') {
    return { kind: 'idle' };
  }
  if (claim.kind === 'skipped') {
    return { kind: 'skipped', commentId: claim.commentId, reason: claim.reason };
  }
  if (claim.kind === 'rematched') {
    return { kind: 'rematched', commentId: claim.commentId, newStatus: claim.newStatus };
  }
  if (claim.kind === 'failed') {
    return { kind: 'failed', commentId: claim.commentId, error: claim.error, attemptedPost: false };
  }

  if (dryRun) {
    const repliedAt = now();
    const replyId = `dry-run-${claim.commentId}`;
    db.update(comments)
      .set({ status: 'replied', replyId, repliedAt, error: null })
      .where(eq(comments.id, claim.commentId))
      .run();
    const stateAfter = applyReplySuccess(db, { now: repliedAt, cfg });
    logEvent(
      db,
      'info',
      `[DRY_RUN] Simulated reply to comment ${claim.commentId} with variation #${String(claim.variationId)}`,
      repliedAt,
    );
    return {
      kind: 'replied',
      commentId: claim.commentId,
      replyId,
      dryRun: true,
      recovered: false,
      stateAfter,
    };
  }

  try {
    const reply = await sendReply(client, claim.commentId, claim.text);
    const repliedAt = now();
    db.update(comments)
      .set({ status: 'replied', replyId: reply.id, repliedAt, error: null })
      .where(eq(comments.id, claim.commentId))
      .run();
    const stateAfter = applyReplySuccess(db, { now: repliedAt, cfg });
    logEvent(db, 'info', `Replied to comment ${claim.commentId} (reply ${reply.id})`, repliedAt);
    return {
      kind: 'replied',
      commentId: claim.commentId,
      replyId: reply.id,
      dryRun: false,
      recovered: false,
      stateAfter,
    };
  } catch (error) {
    const at = now();

    if (isFatalError(error)) {
      // Meta rejected these before publishing, so return to queued without burning a retry attempt.
      db.update(comments)
        .set({
          status: 'queued',
          attempts: Math.max(0, claim.attempts - 1),
          error: error.message,
        })
        .where(eq(comments.id, claim.commentId))
        .run();

      const fatalStatus = handleFatalSendError(db, error, at);
      if (fatalStatus === 'cooldown') {
        return {
          kind: 'cooldown',
          commentId: claim.commentId,
          pausedUntil: getEngineState(db).pausedUntil,
          error: error.message,
        };
      }
      if (fatalStatus === 'blocked') {
        return { kind: 'blocked', commentId: claim.commentId, error: error.message };
      }
      return { kind: 'token_error', commentId: claim.commentId, error: error.message };
    }

    if (error instanceof InstagramNetworkError || error instanceof InstagramTemporaryError) {
      // A failed POST may still have been published; verify replies before any retry.
      const verification = await verifyReplyByLookup({
        db,
        client,
        commentId: claim.commentId,
        normalizedOwnUsername,
        attempts: claim.attempts,
        now,
        triggerErrorMessage: error.message,
      });

      if (verification.outcome === 'replied') {
        return {
          kind: 'replied',
          commentId: claim.commentId,
          replyId: verification.replyId,
          dryRun: false,
          recovered: true,
          stateAfter: verification.stateAfter,
        };
      }
      if (verification.outcome === 'requeued') {
        return {
          kind: 'retry_scheduled',
          commentId: claim.commentId,
          attempts: claim.attempts,
          retryAfterMs: computeTempRetryBackoffMs(claim.attempts),
          error: error.message,
        };
      }
      if (verification.outcome === 'failed') {
        return {
          kind: 'failed',
          commentId: claim.commentId,
          error: verification.error,
          attemptedPost: true,
        };
      }
      if (verification.outcome === 'still_sending') {
        return { kind: 'uncertain', commentId: claim.commentId, error: verification.error };
      }
      if (verification.status === 'cooldown') {
        return {
          kind: 'cooldown',
          commentId: claim.commentId,
          pausedUntil: getEngineState(db).pausedUntil,
          error: verification.error,
        };
      }
      if (verification.status === 'blocked') {
        return { kind: 'blocked', commentId: claim.commentId, error: verification.error };
      }
      return { kind: 'token_error', commentId: claim.commentId, error: verification.error };
    }

    const message = error instanceof Error ? error.message : String(error);
    db.update(comments)
      .set({ status: 'failed', error: message })
      .where(eq(comments.id, claim.commentId))
      .run();
    logEvent(db, 'error', `Comment ${claim.commentId} failed: ${message}`, at);
    return { kind: 'failed', commentId: claim.commentId, error: message, attemptedPost: true };
  }
}

const MANUAL_REPLY_ALLOWED_STATUSES = [
  'pending',
  'queued',
  'needs_review',
  'unmatched',
  'failed',
] as const;

export type ManualReplyResult =
  | { readonly kind: 'not_found' }
  | { readonly kind: 'conflict'; readonly status: string }
  | { readonly kind: 'invalid'; readonly error: string }
  | {
      readonly kind: 'replied';
      readonly commentId: string;
      readonly replyId: string;
      readonly manualReplyText: string;
      readonly dryRun: boolean;
    }
  | { readonly kind: 'skipped'; readonly commentId: string; readonly reason: string }
  | { readonly kind: 'check_failed'; readonly commentId: string; readonly error: string }
  | { readonly kind: 'failed'; readonly commentId: string; readonly error: string }
  | { readonly kind: 'uncertain'; readonly commentId: string; readonly error: string }
  | { readonly kind: 'cooldown'; readonly commentId: string; readonly error: string }
  | { readonly kind: 'blocked'; readonly commentId: string; readonly error: string }
  | { readonly kind: 'token_error'; readonly commentId: string; readonly error: string };

export interface ManualReplyOptions {
  readonly db: Db;
  readonly client: InstagramClient;
  readonly commentId: string;
  readonly text: string;
  readonly ownUsername: string;
  readonly dryRun: boolean;
  readonly now?: () => Date;
}

/**
 * Sends a one-off manual reply with the exact same safety guarantees as the
 * automated dispatcher: text validation, pre-send check for existing own reply,
 * DRY_RUN isolation, atomic `sending` mark BEFORE the POST, and lookup verification
 * on network/temporary errors.
 */
export async function sendManualReply(options: ManualReplyOptions): Promise<ManualReplyResult> {
  const { db, client, commentId, text, ownUsername, dryRun, now = () => new Date() } = options;
  const normalizedOwnUsername = ownUsername.trim().toLowerCase();

  const existing = db.select().from(comments).where(eq(comments.id, commentId)).get();
  if (!existing) {
    return { kind: 'not_found' };
  }

  if (
    !MANUAL_REPLY_ALLOWED_STATUSES.includes(
      existing.status as (typeof MANUAL_REPLY_ALLOWED_STATUSES)[number],
    )
  ) {
    return { kind: 'conflict', status: existing.status };
  }

  if (existing.username.trim().toLowerCase() === normalizedOwnUsername) {
    db.update(comments)
      .set({ status: 'skipped', error: 'Skipped own username' })
      .where(eq(comments.id, commentId))
      .run();
    return { kind: 'skipped', commentId, reason: 'Skipped own username' };
  }

  const validation = validateReplyText(text);
  if (!validation.valid) {
    return {
      kind: 'invalid',
      error: validation.issues.map((issue) => issue.message).join(' '),
    };
  }

  // Always check existing replies right before sending (including in DRY_RUN).
  try {
    const existingReplies = await listCommentReplies(client, commentId);
    const alreadyAnswered = existingReplies.some(
      (reply) => reply.username.trim().toLowerCase() === normalizedOwnUsername,
    );
    if (alreadyAnswered) {
      db.update(comments)
        .set({ status: 'skipped', error: ALREADY_REPLIED_REASON })
        .where(eq(comments.id, commentId))
        .run();
      logEvent(db, 'info', `Skipped manual reply for ${commentId}: ${ALREADY_REPLIED_REASON}`, now());
      return { kind: 'skipped', commentId, reason: ALREADY_REPLIED_REASON };
    }
  } catch (checkError) {
    const at = now();
    if (isFatalError(checkError)) {
      const fatalStatus = handleFatalSendError(db, checkError, at);
      if (fatalStatus === 'cooldown') {
        return { kind: 'cooldown', commentId, error: checkError.message };
      }
      if (fatalStatus === 'blocked') {
        return { kind: 'blocked', commentId, error: checkError.message };
      }
      return { kind: 'token_error', commentId, error: checkError.message };
    }

    const message = checkError instanceof Error ? checkError.message : String(checkError);
    logEvent(
      db,
      'warn',
      `Could not verify existing replies before manual reply to ${commentId}: ${message}`,
      at,
    );
    return { kind: 'check_failed', commentId, error: message };
  }

  // Mark `sending` atomically BEFORE any POST call.
  const previousStatus = existing.status;
  const previousAttempts = existing.attempts;
  const nextAttempts = previousAttempts + 1;
  const claimed = db
    .update(comments)
    .set({
      status: 'sending',
      manualReplyText: validation.text,
      attempts: nextAttempts,
      error: null,
    })
    .where(and(eq(comments.id, commentId), eq(comments.status, previousStatus)))
    .run();

  if (claimed.changes === 0) {
    const current = db.select({ status: comments.status }).from(comments).where(eq(comments.id, commentId)).get();
    return { kind: 'conflict', status: current?.status ?? 'unknown' };
  }

  if (dryRun) {
    const repliedAt = now();
    const replyId = `dry-run-manual-${commentId}`;
    db.update(comments)
      .set({ status: 'replied', replyId, repliedAt, error: null })
      .where(eq(comments.id, commentId))
      .run();
    logEvent(db, 'info', `[DRY_RUN] Simulated manual reply to comment ${commentId}`, repliedAt);
    return {
      kind: 'replied',
      commentId,
      replyId,
      manualReplyText: validation.text,
      dryRun: true,
    };
  }

  try {
    const reply = await sendReply(client, commentId, validation.text);
    const repliedAt = now();
    db.update(comments)
      .set({ status: 'replied', replyId: reply.id, repliedAt, error: null })
      .where(eq(comments.id, commentId))
      .run();
    applyReplySuccess(db, { now: repliedAt });
    logEvent(db, 'info', `Sent manual reply to comment ${commentId} (reply ${reply.id})`, repliedAt);
    return {
      kind: 'replied',
      commentId,
      replyId: reply.id,
      manualReplyText: validation.text,
      dryRun: false,
    };
  } catch (error) {
    const at = now();

    if (isFatalError(error)) {
      db.update(comments)
        .set({
          status: previousStatus,
          attempts: previousAttempts,
          error: error.message,
        })
        .where(eq(comments.id, commentId))
        .run();
      const fatalStatus = handleFatalSendError(db, error, at);
      if (fatalStatus === 'cooldown') {
        return { kind: 'cooldown', commentId, error: error.message };
      }
      if (fatalStatus === 'blocked') {
        return { kind: 'blocked', commentId, error: error.message };
      }
      return { kind: 'token_error', commentId, error: error.message };
    }

    if (error instanceof InstagramNetworkError || error instanceof InstagramTemporaryError) {
      const verification = await verifyReplyByLookup({
        db,
        client,
        commentId,
        normalizedOwnUsername,
        attempts: nextAttempts,
        now,
        triggerErrorMessage: error.message,
      });

      if (verification.outcome === 'replied') {
        return {
          kind: 'replied',
          commentId,
          replyId: verification.replyId,
          manualReplyText: validation.text,
          dryRun: false,
        };
      }
      if (verification.outcome === 'requeued') {
        db.update(comments)
          .set({ status: previousStatus, error: error.message })
          .where(eq(comments.id, commentId))
          .run();
        return { kind: 'failed', commentId, error: error.message };
      }
      if (verification.outcome === 'failed') {
        return { kind: 'failed', commentId, error: verification.error };
      }
      if (verification.outcome === 'still_sending') {
        return { kind: 'uncertain', commentId, error: verification.error };
      }
      if (verification.status === 'cooldown') {
        return { kind: 'cooldown', commentId, error: verification.error };
      }
      if (verification.status === 'blocked') {
        return { kind: 'blocked', commentId, error: verification.error };
      }
      return { kind: 'token_error', commentId, error: verification.error };
    }

    const message = error instanceof Error ? error.message : String(error);
    db.update(comments)
      .set({ status: 'failed', error: message })
      .where(eq(comments.id, commentId))
      .run();
    logEvent(db, 'error', `Manual reply to comment ${commentId} failed: ${message}`, at);
    return { kind: 'failed', commentId, error: message };
  }
}
