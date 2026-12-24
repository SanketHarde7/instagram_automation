import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { DRY_RUN_DB_PATH, type Db } from '../../db/client.js';
import {
  copyConfigFromTestDb,
  CopyFromTestError,
  getCopyFromTestStatus,
} from '../../db/copy-from-test.js';
import { settings } from '../../db/schema.js';
import { loadEngineSettings } from '../../engine/cooldown.js';
import type { Engine } from '../../engine/engine.js';
import { settingsPatchSchema } from '../../shared/api-schemas.js';
import { parseOrReply } from './validation.js';

function readAutoDiscover(db: Db): boolean {
  const row = db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, 'auto_discover'))
    .get();
  return typeof row?.value === 'boolean' ? row.value : true;
}

function serializeSettings(db: Db) {
  const engine = loadEngineSettings(db);
  return {
    gap_min: engine.gapMin,
    gap_max: engine.gapMax,
    poll_interval: engine.pollInterval,
    full_sweep_interval: engine.fullSweepInterval,
    daily_cap: engine.dailyCap,
    gap_growth: engine.gapGrowth,
    gap_max_cap: engine.gapMaxCap,
    post_cooldown_replies: engine.postCooldownReplies,
    post_cooldown_multiplier: engine.postCooldownMultiplier,
    recovery_success_count: engine.recoverySuccessCount,
    block_gap_multiplier: engine.blockGapMultiplier,
    block_gap_hours: engine.blockGapHours,
    rate_limit_cooldown_default_min: engine.rateLimitCooldownDefaultMin,
    auto_discover: readAutoDiscover(db),
  };
}

export function registerSettingsRoutes(
  app: FastifyInstance,
  deps: { db: Db; engine?: Engine; sourceTestDbPath?: string },
): void {
  const { db, engine, sourceTestDbPath = DRY_RUN_DB_PATH } = deps;

  app.get('/settings', () => serializeSettings(db));

  app.get('/settings/copy-from-test', () =>
    getCopyFromTestStatus({
      targetDb: db,
      sourceDbPath: sourceTestDbPath,
      dryRun: engine?.getStatus().dryRun ?? true,
    }),
  );

  app.post('/settings/copy-from-test', (_request, reply) => {
    try {
      const copied = copyConfigFromTestDb({
        targetDb: db,
        sourceDbPath: sourceTestDbPath,
        dryRun: engine?.getStatus().dryRun ?? true,
      });
      const rematch = engine
        ? engine.rematchUnmatched()
        : { processed: 0, queued: 0, needsReview: 0, unmatched: 0 };
      return { ...copied, rematch };
    } catch (error) {
      if (error instanceof CopyFromTestError) {
        return reply.code(error.statusCode).send({ error: error.message });
      }
      throw error;
    }
  });

  app.patch('/settings', (request, reply) => {
    const body = parseOrReply(settingsPatchSchema, request.body, reply);
    if (!body) return;

    const current = serializeSettings(db);
    const nextGapMin = body.gap_min ?? current.gap_min;
    const nextGapMax = body.gap_max ?? current.gap_max;

    if (nextGapMax < nextGapMin) {
      return reply.code(400).send({ error: 'Maximum wait must be at least the minimum wait.' });
    }
    if (nextGapMax > current.gap_max_cap) {
      return reply
        .code(400)
        .send({ error: `Maximum wait cannot exceed ${String(current.gap_max_cap)} seconds.` });
    }

    db.transaction((tx) => {
      for (const [key, value] of Object.entries(body)) {
        if (value === undefined) continue;
        tx.insert(settings)
          .values({ key, value })
          .onConflictDoUpdate({
            target: settings.key,
            set: { value },
          })
          .run();
      }
    });

    return serializeSettings(db);
  });
}
