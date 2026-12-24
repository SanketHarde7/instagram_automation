import { desc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../../db/client.js';
import { events } from '../../db/schema.js';
import { eventsQuerySchema } from '../../shared/api-schemas.js';
import { parseOrReply } from './validation.js';

export function registerEventRoutes(app: FastifyInstance, deps: { db: Db }): void {
  const { db } = deps;

  app.get('/events', (request, reply) => {
    const query = parseOrReply(eventsQuerySchema, request.query, reply);
    if (!query) return;

    const rows =
      query.level !== undefined
        ? db
            .select()
            .from(events)
            .where(eq(events.level, query.level))
            .orderBy(desc(events.id))
            .limit(query.limit)
            .all()
        : db.select().from(events).orderBy(desc(events.id)).limit(query.limit).all();

    return rows.map((row) => ({
      ...row,
      at: row.at.toISOString(),
    }));
  });
}
