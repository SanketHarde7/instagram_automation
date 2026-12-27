import { and, count, eq, gte } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../../db/client.js';
import { comments, COMMENT_STATUSES } from '../../db/schema.js';
import { SyncUnavailableError, type Engine, type EngineStatus } from '../../engine/engine.js';
import {
  InstagramActionBlockError,
  InstagramNetworkError,
  InstagramRateLimitError,
  InstagramTokenError,
} from '../../instagram/errors.js';

function buildCounts(db: Db, now: Date) {
  const grouped = db
    .select({
      status: comments.status,
      total: count(),
    })
    .from(comments)
    .groupBy(comments.status)
    .all();

  const byStatus: Record<(typeof COMMENT_STATUSES)[number], number> = {
    pending: 0,
    queued: 0,
    needs_review: 0,
    unmatched: 0,
    sending: 0,
    replied: 0,
    failed: 0,
    skipped: 0,
  };
  for (const row of grouped) {
    byStatus[row.status] = row.total;
  }

  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const todayRow = db
    .select({ total: count() })
    .from(comments)
    .where(and(eq(comments.status, 'replied'), gte(comments.repliedAt, startOfDay)))
    .get();

  return {
    repliesToday: todayRow?.total ?? 0,
    pending: byStatus.pending,
    queued: byStatus.queued,
    needsReview: byStatus.needs_review,
    unmatched: byStatus.unmatched,
    sending: byStatus.sending,
    replied: byStatus.replied,
    failed: byStatus.failed,
    skipped: byStatus.skipped,
  };
}

function serializeEngineState(status: EngineStatus, db: Db, now: Date) {
  const token = status.tokenInfo
    ? {
        isValid: status.tokenInfo.isValid,
        expiryKnown: status.tokenInfo.expiryKnown,
        expiresAt: status.tokenInfo.expiresAt?.toISOString() ?? null,
        dataAccessExpiresAt: status.tokenInfo.dataAccessExpiresAt?.toISOString() ?? null,
        scopes: status.tokenInfo.scopes,
        type: status.tokenInfo.type,
        userId: status.tokenInfo.userId,
        errorCode: status.tokenInfo.errorCode,
        errorMessage: status.tokenInfo.errorMessage,
      }
    : null;

  return {
    running: status.running,
    dryRun: status.dryRun,
    status: status.state.status,
    pausedUntil: status.state.pausedUntil?.toISOString() ?? null,
    blockUntil: status.state.blockUntil?.toISOString() ?? null,
    nextReplyAt: status.nextReplyAt?.toISOString() ?? null,
    gapMultiplier: status.state.gapMultiplier,
    rateLimitHits: status.state.rateLimitHits,
    successStreak: status.state.successStreak,
    slowRepliesLeft: status.state.slowRepliesLeft,
    lastError: status.state.lastError,
    failedReelIds: status.failedReelIds,
    waitingForConnection: status.waitingForConnection,
    // Never include or return the access token secret.
    token,
    counts: buildCounts(db, now),
  };
}

export function registerEngineRoutes(
  app: FastifyInstance,
  deps: { db: Db; engine: Engine; now: () => Date },
): void {
  const { db, engine, now } = deps;

  app.get('/engine/state', () => serializeEngineState(engine.getStatus(), db, now()));

  app.post('/engine/start', async () => {
    const status = await engine.start();
    return serializeEngineState(status, db, now());
  });

  app.post('/engine/stop', async () => {
    const status = await engine.stop();
    return serializeEngineState(status, db, now());
  });

  app.post('/engine/sync', async (_request, reply) => {
    try {
      return await engine.syncNow();
    } catch (error) {
      if (
        error instanceof SyncUnavailableError ||
        error instanceof InstagramRateLimitError ||
        error instanceof InstagramActionBlockError ||
        error instanceof InstagramTokenError
      ) {
        return reply.code(409).send({ error: error.message });
      }
      const message =
        error instanceof InstagramNetworkError
          ? 'Could not reach Instagram. Check your internet and try again.'
          : 'Sync failed. Try again.';
      console.error(error instanceof Error ? error.message : String(error));
      return reply.code(502).send({ error: message });
    }
  });

  app.post('/engine/resume', async () => {
    const status = await engine.resume();
    return serializeEngineState(status, db, now());
  });
}
