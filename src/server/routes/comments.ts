import { and, asc, count, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../../db/client.js';
import { comments, reels, variations } from '../../db/schema.js';
import type { Engine } from '../../engine/engine.js';
import {
  commentsQuerySchema,
  manualReplySchema,
  stringIdParamSchema,
} from '../../shared/api-schemas.js';
import type {
  CommentStatus,
  ManualReplyResponseDto,
  ReelCommentGroupSummaryDto,
} from '../../shared/types.js';
import { parseOrReply } from './validation.js';

function emptyStatusCounts(): Record<CommentStatus, number> {
  return {
    pending: 0,
    queued: 0,
    needs_review: 0,
    unmatched: 0,
    sending: 0,
    replied: 0,
    failed: 0,
    skipped: 0,
  };
}

export function registerCommentRoutes(
  app: FastifyInstance,
  deps: { db: Db; engine?: Engine },
): void {
  const { db, engine } = deps;

  app.get('/comments', (request, reply) => {
    const query = parseOrReply(commentsQuerySchema, request.query, reply);
    if (!query) return;

    const conditions: SQL[] = [];
    if (query.status !== undefined) {
      conditions.push(eq(comments.status, query.status));
    }
    if (query.reelId !== undefined) {
      conditions.push(eq(comments.reelId, query.reelId));
    }
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const totalRow = db
      .select({ total: count() })
      .from(comments)
      .where(whereClause)
      .get();

    const commentOrderBy = [
      query.sort === 'oldest' ? asc(comments.commentedAt) : desc(comments.commentedAt),
      query.sort === 'oldest' ? asc(comments.id) : desc(comments.id),
    ];

    const isGroupedByReel = query.groupBy === 'reel';
    const orderBy = isGroupedByReel
      ? [sql`${reels.publishedAt} is null asc`, desc(reels.publishedAt), desc(reels.id), ...commentOrderBy]
      : commentOrderBy;

    const rows = db
      .select({
        id: comments.id,
        reelId: comments.reelId,
        username: comments.username,
        text: comments.text,
        commentedAt: comments.commentedAt,
        status: comments.status,
        matchedRuleId: comments.matchedRuleId,
        matchedKeyword: comments.matchedKeyword,
        matchDistance: comments.matchDistance,
        variationId: comments.variationId,
        variationText: variations.text,
        manualReplyText: comments.manualReplyText,
        replyId: comments.replyId,
        repliedAt: comments.repliedAt,
        error: comments.error,
        attempts: comments.attempts,
      })
      .from(comments)
      .innerJoin(reels, eq(comments.reelId, reels.id))
      .leftJoin(variations, eq(comments.variationId, variations.id))
      .where(whereClause)
      .orderBy(...orderBy)
      .limit(query.limit)
      .offset(query.offset)
      .all();

    let reelSummaries: ReelCommentGroupSummaryDto[] | undefined;
    if (isGroupedByReel) {
      const orderedReelIds: string[] = [];
      const seen = new Set<string>();
      for (const row of rows) {
        if (!seen.has(row.reelId)) {
          seen.add(row.reelId);
          orderedReelIds.push(row.reelId);
        }
      }

      if (orderedReelIds.length === 0) {
        reelSummaries = [];
      } else {
        const reelMetaRows = db
          .select({
            id: reels.id,
            caption: reels.caption,
            publishedAt: reels.publishedAt,
          })
          .from(reels)
          .where(inArray(reels.id, orderedReelIds))
          .all();
        const reelMeta = new Map(reelMetaRows.map((r) => [r.id, r]));

        // Compute per-status totals across all filtered comments for each reel on this page
        // so group headers remain accurate even when a reel spans multiple pages.
        const countConditions: SQL[] = [...conditions, inArray(comments.reelId, orderedReelIds)];
        const countRows = db
          .select({
            reelId: comments.reelId,
            status: comments.status,
            total: count(),
          })
          .from(comments)
          .where(and(...countConditions))
          .groupBy(comments.reelId, comments.status)
          .all();

        const summaryMap = new Map<
          string,
          { total: number; counts: Record<CommentStatus, number> }
        >();
        for (const reelId of orderedReelIds) {
          summaryMap.set(reelId, { total: 0, counts: emptyStatusCounts() });
        }
        for (const entry of countRows) {
          const bucket = summaryMap.get(entry.reelId);
          if (!bucket) continue;
          bucket.counts[entry.status] = entry.total;
          bucket.total += entry.total;
        }

        reelSummaries = orderedReelIds.map((reelId) => {
          const meta = reelMeta.get(reelId);
          const bucket = summaryMap.get(reelId) ?? { total: 0, counts: emptyStatusCounts() };
          return {
            reelId,
            caption: meta?.caption ?? null,
            publishedAt: meta?.publishedAt?.toISOString() ?? null,
            total: bucket.total,
            counts: bucket.counts,
          };
        });
      }
    }

    return {
      total: totalRow?.total ?? 0,
      items: rows.map((row) => ({
        ...row,
        commentedAt: row.commentedAt.toISOString(),
        repliedAt: row.repliedAt?.toISOString() ?? null,
      })),
      ...(reelSummaries !== undefined ? { reelSummaries } : {}),
    };
  });

  app.post('/comments/:id/approve', (request, reply) => {
    const params = parseOrReply(stringIdParamSchema, request.params, reply);
    if (!params) return;

    const existing = db.select().from(comments).where(eq(comments.id, params.id)).get();
    if (!existing) {
      return reply.code(404).send({ error: `Comment ${params.id} not found` });
    }
    if (existing.status !== 'needs_review') {
      return reply
        .code(409)
        .send({ error: `Only needs_review comments can be approved (current: ${existing.status})` });
    }

    const updated = db
      .update(comments)
      .set({ status: 'queued', error: null })
      .where(and(eq(comments.id, params.id), eq(comments.status, 'needs_review')))
      .returning()
      .get();

    return updated;
  });

  app.post('/comments/:id/reject', (request, reply) => {
    const params = parseOrReply(stringIdParamSchema, request.params, reply);
    if (!params) return;

    const existing = db.select().from(comments).where(eq(comments.id, params.id)).get();
    if (!existing) {
      return reply.code(404).send({ error: `Comment ${params.id} not found` });
    }
    if (existing.status !== 'needs_review') {
      return reply
        .code(409)
        .send({ error: `Only needs_review comments can be rejected (current: ${existing.status})` });
    }

    const updated = db
      .update(comments)
      .set({ status: 'skipped', error: null })
      .where(and(eq(comments.id, params.id), eq(comments.status, 'needs_review')))
      .returning()
      .get();

    return updated;
  });

  app.post('/comments/:id/retry', (request, reply) => {
    const params = parseOrReply(stringIdParamSchema, request.params, reply);
    if (!params) return;

    const existing = db.select().from(comments).where(eq(comments.id, params.id)).get();
    if (!existing) {
      return reply.code(404).send({ error: `Comment ${params.id} not found` });
    }
    // Never allow manual retry on `sending` or `replied` comments to prevent duplicate replies.
    if (existing.status !== 'failed') {
      return reply
        .code(409)
        .send({ error: `Only failed comments can be retried (current: ${existing.status})` });
    }

    const updated = db
      .update(comments)
      .set({ status: 'queued', attempts: 0, error: null })
      .where(and(eq(comments.id, params.id), eq(comments.status, 'failed')))
      .returning()
      .get();

    return updated;
  });

  app.post('/comments/:id/reply', async (request, reply) => {
    const params = parseOrReply(stringIdParamSchema, request.params, reply);
    if (!params) return;
    const body = parseOrReply(manualReplySchema, request.body, reply);
    if (!body) return;

    if (!engine) {
      return reply.code(503).send({ error: 'Reply engine is unavailable.' });
    }

    const result = await engine.sendManualReply({
      commentId: params.id,
      text: body.text,
    });

    switch (result.kind) {
      case 'not_found':
        return reply.code(404).send({ error: `Comment ${params.id} not found` });
      case 'conflict':
        return reply.code(409).send({
          error: `Cannot send a manual reply when comment status is ${result.status}.`,
        });
      case 'invalid':
        return reply.code(400).send({ error: result.error });
      case 'replied': {
        const dto: ManualReplyResponseDto = {
          commentId: result.commentId,
          status: 'replied',
          replyId: result.replyId,
          manualReplyText: result.manualReplyText,
          dryRun: result.dryRun,
          skippedReason: null,
        };
        return dto;
      }
      case 'skipped': {
        const dto: ManualReplyResponseDto = {
          commentId: result.commentId,
          status: 'skipped',
          replyId: null,
          manualReplyText: null,
          dryRun: engine.getStatus().dryRun,
          skippedReason: result.reason,
        };
        return dto;
      }
      case 'check_failed':
        return reply.code(502).send({
          error: `Could not verify existing replies on Instagram, so nothing was sent: ${result.error}`,
        });
      case 'uncertain':
        return reply.code(502).send({
          error: `Could not confirm whether the reply posted. Holding safely instead of retrying: ${result.error}`,
        });
      case 'cooldown':
        return reply.code(429).send({
          error: `Instagram asked us to slow down: ${result.error}`,
        });
      case 'blocked':
        return reply.code(503).send({
          error: `Instagram temporarily blocked replies (code 368): ${result.error}`,
        });
      case 'token_error':
        return reply.code(401).send({
          error: `Instagram sign-in expired or needs attention (code 190): ${result.error}`,
        });
      case 'failed':
        return reply.code(502).send({ error: result.error });
    }
  });
}
