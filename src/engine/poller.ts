import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { comments, events, reels, settings } from '../db/schema.js';
import type { InstagramClient } from '../instagram/client.js';
import { hasReplyByUsername, listComments } from '../instagram/comments.js';
import {
  InstagramActionBlockError,
  InstagramRateLimitError,
  InstagramTokenError,
} from '../instagram/errors.js';
import { listMedia } from '../instagram/media.js';
import { ALREADY_REPLIED_REASON, type CommentStatus } from '../shared/types.js';

const SKIPPABLE_EXISTING_STATUSES: readonly CommentStatus[] = [
  'pending',
  'queued',
  'needs_review',
  'unmatched',
  'failed',
];

export const REEL_PRODUCT_TYPE = 'REELS';
export const DEFAULT_POLL_INTERVAL_MINUTES = 5;
export const DEFAULT_FULL_SWEEP_INTERVAL_MINUTES = 60;
const MS_PER_MINUTE = 60_000;

export interface PollReelFailure {
  reelId: string;
  error: string;
}

export interface PollResult {
  fullSweep: boolean;
  reelsDiscovered: number;
  newReels: number;
  reelsSynced: number;
  reelsSkippedUnchanged: number;
  newComments: number;
  skippedOwnComments: number;
  skippedAlreadyReplied: number;
  existingComments: number;
  failedReels: PollReelFailure[];
}

export interface PollerState {
  lastFullSweepAt: Date | null;
  failedReelIds: Set<string>;
}

export function createPollerState(): PollerState {
  return {
    // Null forces a full sweep on every engine start.
    lastFullSweepAt: null,
    failedReelIds: new Set<string>(),
  };
}

export interface PollOptions {
  db: Db;
  client: InstagramClient;
  igUserId: string;
  ownUsername: string;
  state?: PollerState;
  forceFullSweep?: boolean;
  now?: () => Date;
}

export function readPollIntervalMinutes(): number {
  return DEFAULT_POLL_INTERVAL_MINUTES;
}

export function readFullSweepIntervalMinutes(): number {
  return DEFAULT_FULL_SWEEP_INTERVAL_MINUTES;
}

export function readAutoDiscover(db: Db): boolean {
  const row = db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, 'auto_discover'))
    .get();
  return typeof row?.value === 'boolean' ? row.value : true;
}

/**
 * Errors that affect the whole account or session must abort the entire poll
 * cycle immediately so the engine can pause/block instead of hammering the API.
 */
function isFatalPollError(error: unknown): boolean {
  return (
    error instanceof InstagramRateLimitError ||
    error instanceof InstagramActionBlockError ||
    error instanceof InstagramTokenError
  );
}

function logEvent(db: Db, level: 'info' | 'warn' | 'error', message: string, at: Date): void {
  db.insert(events).values({ level, message, at }).run();
}

function formatReelName(caption: string | null | undefined, reelId: string): string {
  const clean = caption?.replace(/\s+/g, ' ').trim();
  if (clean && clean.length > 0) {
    return clean.length > 40 ? `"${clean.slice(0, 40)}…"` : `"${clean}"`;
  }
  return `reel ${reelId}`;
}

export async function runPollCycle(options: PollOptions): Promise<PollResult> {
  const { db, client, igUserId, ownUsername, state, forceFullSweep = false, now = () => new Date() } =
    options;

  if (igUserId.trim().length === 0) {
    throw new Error('Instagram user id must not be empty');
  }
  const normalizedOwnUsername = ownUsername.trim().toLowerCase();
  if (normalizedOwnUsername.length === 0) {
    throw new Error('Own Instagram username must not be empty');
  }

  const cycleStartedAt = now();
  const fullSweepIntervalMs = readFullSweepIntervalMinutes() * MS_PER_MINUTE;
  const fullSweep =
    forceFullSweep ||
    !state ||
    state.lastFullSweepAt === null ||
    cycleStartedAt.getTime() - state.lastFullSweepAt.getTime() >= fullSweepIntervalMs;

  const autoDiscover = readAutoDiscover(db);
  const discoveredMedia = await listMedia(client, igUserId);
  const discoveredReels = discoveredMedia.filter(
    (item) => item.mediaProductType === REEL_PRODUCT_TYPE,
  );
  const discoveredCounts = new Map<string, number>();

  let newReels = 0;
  // Upsert metadata without overwriting the user's `tracked` choice or `lastSyncedAt`.
  // For tracked reels, keep the previous `commentsCount` until comment sync succeeds so
  // a failed fetch or aborted cycle is guaranteed to retry on the next fast-path poll.
  db.transaction((tx) => {
    for (const item of discoveredReels) {
      discoveredCounts.set(item.id, item.commentsCount);

      const existing = tx
        .select({ id: reels.id, tracked: reels.tracked })
        .from(reels)
        .where(eq(reels.id, item.id))
        .get();

      if (!existing) {
        newReels += 1;
        tx.insert(reels)
          .values({
            id: item.id,
            caption: item.caption,
            permalink: item.permalink,
            commentsCount: item.commentsCount,
            publishedAt: item.timestamp,
            tracked: autoDiscover,
          })
          .run();
        continue;
      }

      if (existing.tracked) {
        tx.update(reels)
          .set({ caption: item.caption, permalink: item.permalink, publishedAt: item.timestamp })
          .where(eq(reels.id, item.id))
          .run();
      } else {
        tx.update(reels)
          .set({
            caption: item.caption,
            permalink: item.permalink,
            commentsCount: item.commentsCount,
            publishedAt: item.timestamp,
          })
          .where(eq(reels.id, item.id))
          .run();
      }
    }
  });

  const trackedReels = db
    .select({
      id: reels.id,
      caption: reels.caption,
      commentsCount: reels.commentsCount,
      lastSyncedAt: reels.lastSyncedAt,
    })
    .from(reels)
    .where(eq(reels.tracked, true))
    .all();

  const result: PollResult = {
    fullSweep,
    reelsDiscovered: discoveredReels.length,
    newReels,
    reelsSynced: 0,
    reelsSkippedUnchanged: 0,
    newComments: 0,
    skippedOwnComments: 0,
    skippedAlreadyReplied: 0,
    existingComments: 0,
    failedReels: [],
  };

  for (const reel of trackedReels) {
    const failedLastTime = state?.failedReelIds.has(reel.id) ?? false;
    const latestCount = discoveredCounts.get(reel.id);
    const shouldFetch =
      fullSweep ||
      failedLastTime ||
      reel.lastSyncedAt === null ||
      (latestCount !== undefined && latestCount !== reel.commentsCount);

    if (!shouldFetch) {
      result.reelsSkippedUnchanged += 1;
      continue;
    }

    try {
      const fetched = await listComments(client, reel.id);
      // Sort oldest first so insertion order matches catch-up order (SPEC.md section 3).
      fetched.sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());

      // Resolve any paginated nested replies before opening the synchronous SQLite transaction.
      const alreadyRepliedIds = new Set<string>();
      for (const comment of fetched) {
        if (comment.username.trim().toLowerCase() === normalizedOwnUsername) {
          continue;
        }
        if (await hasReplyByUsername(client, comment, normalizedOwnUsername)) {
          alreadyRepliedIds.add(comment.id);
        }
      }

      let reelNew = 0;
      let reelSkippedOwn = 0;
      let reelSkippedAlreadyReplied = 0;
      let reelExisting = 0;
      const syncedAt = now();

      db.transaction((tx) => {
        for (const comment of fetched) {
          if (comment.username.trim().toLowerCase() === normalizedOwnUsername) {
            reelSkippedOwn += 1;
            continue;
          }

          if (alreadyRepliedIds.has(comment.id)) {
            const inserted = tx
              .insert(comments)
              .values({
                id: comment.id,
                reelId: reel.id,
                username: comment.username,
                text: comment.text,
                commentedAt: comment.timestamp,
                status: 'skipped',
                error: ALREADY_REPLIED_REASON,
              })
              .onConflictDoNothing({ target: comments.id })
              .run();

            if (inserted.changes > 0) {
              reelSkippedAlreadyReplied += 1;
            } else {
              const updated = tx
                .update(comments)
                .set({ status: 'skipped', error: ALREADY_REPLIED_REASON })
                .where(
                  and(
                    eq(comments.id, comment.id),
                    inArray(comments.status, [...SKIPPABLE_EXISTING_STATUSES]),
                  ),
                )
                .run();
              if (updated.changes > 0) {
                reelSkippedAlreadyReplied += 1;
              } else {
                reelExisting += 1;
              }
            }
            continue;
          }

          const inserted = tx
            .insert(comments)
            .values({
              id: comment.id,
              reelId: reel.id,
              username: comment.username,
              text: comment.text,
              commentedAt: comment.timestamp,
              status: 'pending',
            })
            .onConflictDoNothing({ target: comments.id })
            .run();

          if (inserted.changes > 0) {
            reelNew += 1;
          } else {
            reelExisting += 1;
          }
        }

        const nextCount = latestCount ?? reel.commentsCount;
        tx.update(reels)
          .set({ lastSyncedAt: syncedAt, commentsCount: nextCount })
          .where(eq(reels.id, reel.id))
          .run();
      });

      state?.failedReelIds.delete(reel.id);
      result.reelsSynced += 1;
      result.newComments += reelNew;
      result.skippedOwnComments += reelSkippedOwn;
      result.skippedAlreadyReplied += reelSkippedAlreadyReplied;
      result.existingComments += reelExisting;

      if (fetched.length > 0 || reelNew > 0 || reelSkippedAlreadyReplied > 0) {
        logEvent(
          db,
          'info',
          `Synced ${formatReelName(reel.caption, reel.id)}: ${String(fetched.length)} fetched, ${String(reelSkippedAlreadyReplied)} already answered, ${String(reelNew)} new${reelSkippedOwn > 0 ? `, ${String(reelSkippedOwn)} own` : ''}.`,
          syncedAt,
        );
      }
    } catch (error) {
      if (isFatalPollError(error)) {
        state?.failedReelIds.add(reel.id);
        throw error;
      }

      state?.failedReelIds.add(reel.id);
      const message = error instanceof Error ? error.message : String(error);
      result.failedReels.push({ reelId: reel.id, error: message });
      logEvent(
        db,
        'error',
        `Failed to sync comments for ${formatReelName(reel.caption, reel.id)}: ${message}`,
        now(),
      );
    }
  }

  // Only advance lastFullSweepAt when the cycle completes without a fatal abort,
  // so an interrupted full sweep finishes on the next run.
  if (fullSweep && state) {
    state.lastFullSweepAt = cycleStartedAt;
  }

  return result;
}
