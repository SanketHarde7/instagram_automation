import { desc, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../../db/client.js';
import { reels } from '../../db/schema.js';
import { reelsQuerySchema, stringIdParamSchema, updateReelSchema } from '../../shared/api-schemas.js';
import { parseOrReply } from './validation.js';

function serializeReel(reel: typeof reels.$inferSelect) {
  return {
    ...reel,
    publishedAt: reel.publishedAt?.toISOString() ?? null,
    lastSyncedAt: reel.lastSyncedAt?.toISOString() ?? null,
  };
}

export function registerReelRoutes(app: FastifyInstance, deps: { db: Db }): void {
  const { db } = deps;

  app.get('/reels', (request, reply) => {
    const query = parseOrReply(reelsQuerySchema, request.query, reply);
    if (!query) return;

    const nullsLast = sql`${reels.publishedAt} is null asc`;
    const rows =
      query.sort === 'most_comments'
        ? db
            .select()
            .from(reels)
            .orderBy(desc(reels.commentsCount), nullsLast, desc(reels.publishedAt), desc(reels.id))
            .all()
        : db
            .select()
            .from(reels)
            .orderBy(nullsLast, desc(reels.publishedAt), desc(reels.id))
            .all();

    return rows.map(serializeReel);
  });

  app.patch('/reels/:id', (request, reply) => {
    const params = parseOrReply(stringIdParamSchema, request.params, reply);
    if (!params) return;
    const body = parseOrReply(updateReelSchema, request.body, reply);
    if (!body) return;

    const [updated] = db
      .update(reels)
      .set({ tracked: body.tracked })
      .where(eq(reels.id, params.id))
      .returning()
      .all();

    if (!updated) {
      return reply.code(404).send({ error: `Reel ${params.id} not found` });
    }

    return serializeReel(updated);
  });
}
