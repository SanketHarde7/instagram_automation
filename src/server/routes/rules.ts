import { and, asc, eq, inArray, max } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../../db/client.js';
import { comments, reels, rules, variations } from '../../db/schema.js';
import {
  mergeMatchSummaries,
  rematchCommentIds,
  rematchRuleComments,
} from '../../engine/dispatcher.js';
import type { Engine } from '../../engine/engine.js';
import {
  createRuleSchema,
  createVariationSchema,
  idParamSchema,
  ruleVariationParamsSchema,
  updateRuleSchema,
  updateVariationSchema,
} from '../../shared/api-schemas.js';
import { parseOrReply } from './validation.js';

function getRuleWithVariations(db: Db, ruleId: number) {
  const rule = db.select().from(rules).where(eq(rules.id, ruleId)).get();
  if (!rule) {
    return null;
  }
  const ruleVariations = db
    .select()
    .from(variations)
    .where(eq(variations.ruleId, ruleId))
    .orderBy(asc(variations.position), asc(variations.id))
    .all();
  return { ...rule, variations: ruleVariations };
}

export function registerRuleRoutes(
  app: FastifyInstance,
  deps: { db: Db; engine: Engine },
): void {
  const { db, engine } = deps;

  app.get('/rules', () => {
    const allRules = db.select().from(rules).orderBy(asc(rules.id)).all();
    const allVariations = db
      .select()
      .from(variations)
      .orderBy(asc(variations.position), asc(variations.id))
      .all();

    const byRule = new Map<number, typeof allVariations>();
    for (const variation of allVariations) {
      const list = byRule.get(variation.ruleId);
      if (list) {
        list.push(variation);
      } else {
        byRule.set(variation.ruleId, [variation]);
      }
    }

    return allRules.map((rule) => ({
      ...rule,
      variations: byRule.get(rule.id) ?? [],
    }));
  });

  app.post('/rules', (request, reply) => {
    const body = parseOrReply(createRuleSchema, request.body, reply);
    if (!body) return;

    if (body.reelId !== null) {
      const reelExists = db.select({ id: reels.id }).from(reels).where(eq(reels.id, body.reelId)).get();
      if (!reelExists) {
        return reply.code(404).send({ error: `Reel ${body.reelId} not found` });
      }
    }

    const createdId = db.transaction((tx) => {
      const inserted = tx
        .insert(rules)
        .values({
          name: body.name,
          reelId: body.reelId,
          matchType: body.matchType,
          keywords: body.keywords,
          fuzzyLimit: body.fuzzyLimit,
          priority: body.priority,
          enabled: body.enabled,
        })
        .returning({ id: rules.id })
        .get();

      if (body.variations) {
        body.variations.forEach((variation, index) => {
          tx.insert(variations)
            .values({
              ruleId: inserted.id,
              text: variation.text.trim(),
              position: index,
              enabled: variation.enabled,
            })
            .run();
        });
      }

      return inserted.id;
    });

    const rematch = engine.rematchUnmatched();
    const rule = getRuleWithVariations(db, createdId);
    return reply.code(201).send({ rule, rematch });
  });

  app.patch('/rules/:id', (request, reply) => {
    const params = parseOrReply(idParamSchema, request.params, reply);
    if (!params) return;
    const body = parseOrReply(updateRuleSchema, request.body, reply);
    if (!body) return;

    const existing = db.select().from(rules).where(eq(rules.id, params.id)).get();
    if (!existing) {
      return reply.code(404).send({ error: `Rule ${String(params.id)} not found` });
    }

    const nextReelId = body.reelId !== undefined ? body.reelId : existing.reelId;
    if (nextReelId !== null) {
      const reelExists = db.select({ id: reels.id }).from(reels).where(eq(reels.id, nextReelId)).get();
      if (!reelExists) {
        return reply.code(404).send({ error: `Reel ${nextReelId} not found` });
      }
    }

    const nextMatchType = body.matchType ?? existing.matchType;
    const nextKeywords = body.keywords ?? existing.keywords;
    const nextEnabled = body.enabled ?? existing.enabled;

    if (nextMatchType === 'keywords' && nextKeywords.length === 0) {
      return reply.code(400).send({ error: 'A keywords rule requires at least one keyword.' });
    }

    if (nextEnabled) {
      const enabledVariationCount = db
        .select({ id: variations.id })
        .from(variations)
        .where(and(eq(variations.ruleId, params.id), eq(variations.enabled, true)))
        .all().length;
      if (enabledVariationCount === 0) {
        return reply
          .code(400)
          .send({ error: 'An enabled rule requires at least one enabled variation.' });
      }
    }

    const matchingFieldsChanged =
      existing.enabled !== nextEnabled ||
      existing.reelId !== nextReelId ||
      existing.matchType !== nextMatchType ||
      existing.fuzzyLimit !== (body.fuzzyLimit !== undefined ? body.fuzzyLimit : existing.fuzzyLimit) ||
      JSON.stringify(existing.keywords) !== JSON.stringify(nextKeywords);

    db.update(rules)
      .set({
        name: body.name ?? existing.name,
        reelId: nextReelId,
        matchType: nextMatchType,
        keywords: nextKeywords,
        fuzzyLimit: body.fuzzyLimit !== undefined ? body.fuzzyLimit : existing.fuzzyLimit,
        priority: body.priority ?? existing.priority,
        enabled: nextEnabled,
      })
      .where(eq(rules.id, params.id))
      .run();

    // Only re-match this rule's comments when its matching criteria changed so manually
    // approved comments on unchanged rules remain queued.
    const ruleRematch = matchingFieldsChanged
      ? rematchRuleComments(db, params.id)
      : { processed: 0, queued: 0, needsReview: 0, unmatched: 0 };
    const unmatchedRematch = engine.rematchUnmatched();
    const rematch = mergeMatchSummaries(ruleRematch, unmatchedRematch);
    return { rule: getRuleWithVariations(db, params.id), rematch };
  });

  app.delete('/rules/:id', (request, reply) => {
    const params = parseOrReply(idParamSchema, request.params, reply);
    if (!params) return;

    const affectedIds = db
      .select({ id: comments.id })
      .from(comments)
      .where(
        and(
          eq(comments.matchedRuleId, params.id),
          inArray(comments.status, ['queued', 'needs_review']),
        ),
      )
      .all()
      .map((row) => row.id);

    const deleted = db.delete(rules).where(eq(rules.id, params.id)).run();
    if (deleted.changes === 0) {
      return reply.code(404).send({ error: `Rule ${String(params.id)} not found` });
    }

    const ruleRematch = rematchCommentIds(db, affectedIds);
    const unmatchedRematch = engine.rematchUnmatched();
    const rematch = mergeMatchSummaries(ruleRematch, unmatchedRematch);
    return { deleted: true, id: params.id, rematch };
  });

  app.get('/rules/:id/variations', (request, reply) => {
    const params = parseOrReply(idParamSchema, request.params, reply);
    if (!params) return;

    const rule = db.select({ id: rules.id }).from(rules).where(eq(rules.id, params.id)).get();
    if (!rule) {
      return reply.code(404).send({ error: `Rule ${String(params.id)} not found` });
    }

    return db
      .select()
      .from(variations)
      .where(eq(variations.ruleId, params.id))
      .orderBy(asc(variations.position), asc(variations.id))
      .all();
  });

  app.post('/rules/:id/variations', (request, reply) => {
    const params = parseOrReply(idParamSchema, request.params, reply);
    if (!params) return;
    const body = parseOrReply(createVariationSchema, request.body, reply);
    if (!body) return;

    const rule = db.select({ id: rules.id }).from(rules).where(eq(rules.id, params.id)).get();
    if (!rule) {
      return reply.code(404).send({ error: `Rule ${String(params.id)} not found` });
    }

    const maxPosRow = db
      .select({ maxPos: max(variations.position) })
      .from(variations)
      .where(eq(variations.ruleId, params.id))
      .get();
    const nextPosition = body.position ?? (maxPosRow?.maxPos ?? -1) + 1;

    const created = db
      .insert(variations)
      .values({
        ruleId: params.id,
        text: body.text.trim(),
        position: nextPosition,
        enabled: body.enabled,
      })
      .returning()
      .get();

    const rematch = engine.rematchUnmatched();
    return reply.code(201).send({ variation: created, rematch });
  });

  app.patch('/rules/:id/variations/:variationId', (request, reply) => {
    const params = parseOrReply(ruleVariationParamsSchema, request.params, reply);
    if (!params) return;
    const body = parseOrReply(updateVariationSchema, request.body, reply);
    if (!body) return;

    const rule = db.select().from(rules).where(eq(rules.id, params.id)).get();
    if (!rule) {
      return reply.code(404).send({ error: `Rule ${String(params.id)} not found` });
    }

    const existing = db
      .select()
      .from(variations)
      .where(and(eq(variations.id, params.variationId), eq(variations.ruleId, params.id)))
      .get();
    if (!existing) {
      return reply.code(404).send({ error: `Variation ${String(params.variationId)} not found` });
    }

    const nextEnabled = body.enabled ?? existing.enabled;
    if (rule.enabled && existing.enabled && !nextEnabled) {
      const enabledCount = db
        .select({ id: variations.id })
        .from(variations)
        .where(and(eq(variations.ruleId, params.id), eq(variations.enabled, true)))
        .all().length;
      if (enabledCount <= 1) {
        return reply
          .code(400)
          .send({ error: 'Cannot disable the last enabled variation of an enabled rule.' });
      }
    }

    const updated = db
      .update(variations)
      .set({
        text: body.text !== undefined ? body.text.trim() : existing.text,
        position: body.position ?? existing.position,
        enabled: nextEnabled,
      })
      .where(eq(variations.id, existing.id))
      .returning()
      .get();

    const rematch = engine.rematchUnmatched();
    return { variation: updated, rematch };
  });

  app.delete('/rules/:id/variations/:variationId', (request, reply) => {
    const params = parseOrReply(ruleVariationParamsSchema, request.params, reply);
    if (!params) return;

    const rule = db.select().from(rules).where(eq(rules.id, params.id)).get();
    if (!rule) {
      return reply.code(404).send({ error: `Rule ${String(params.id)} not found` });
    }

    const existing = db
      .select()
      .from(variations)
      .where(and(eq(variations.id, params.variationId), eq(variations.ruleId, params.id)))
      .get();
    if (!existing) {
      return reply.code(404).send({ error: `Variation ${String(params.variationId)} not found` });
    }

    if (rule.enabled && existing.enabled) {
      const enabledCount = db
        .select({ id: variations.id })
        .from(variations)
        .where(and(eq(variations.ruleId, params.id), eq(variations.enabled, true)))
        .all().length;
      if (enabledCount <= 1) {
        return reply
          .code(400)
          .send({ error: 'Cannot delete the last enabled variation of an enabled rule.' });
      }
    }

    db.delete(variations).where(eq(variations.id, existing.id)).run();
    const rematch = engine.rematchUnmatched();
    return { deleted: true, id: existing.id, rematch };
  });
}
