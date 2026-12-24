import { existsSync } from 'node:fs';
import Database from 'better-sqlite3';
import { count } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from './schema.js';
import type { Db } from './client.js';
import { ADVANCED_SAFETY_SETTING_KEYS } from '../engine/cooldown.js';
import type { CopyFromTestResultDto, CopyFromTestStatusDto } from '../shared/types.js';

export class CopyFromTestError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'CopyFromTestError';
    this.statusCode = statusCode;
  }
}

interface SourceCounts {
  rules: number;
  variations: number;
  settings: number;
}

function openSourceReadOnly(sourceDbPath: string) {
  const sqlite = new Database(sourceDbPath, { readonly: true, fileMustExist: true });
  const db = drizzle(sqlite, { schema });
  return { db, close: () => sqlite.close() };
}

function readSourceCounts(sourceDb: ReturnType<typeof openSourceReadOnly>['db']): SourceCounts {
  const ruleCount = sourceDb.select({ total: count() }).from(schema.rules).get()?.total ?? 0;
  const variationCount =
    sourceDb.select({ total: count() }).from(schema.variations).get()?.total ?? 0;
  const settingRows = sourceDb.select({ key: schema.settings.key }).from(schema.settings).all();
  const settingCount = settingRows.filter(
    (row) => !ADVANCED_SAFETY_SETTING_KEYS.includes(row.key),
  ).length;
  return {
    rules: ruleCount,
    variations: variationCount,
    settings: settingCount,
  };
}

export function getCopyFromTestStatus(params: {
  targetDb: Db;
  sourceDbPath: string;
  dryRun: boolean;
}): CopyFromTestStatusDto {
  const { targetDb, sourceDbPath, dryRun } = params;
  const targetRulesCount = targetDb.select({ total: count() }).from(schema.rules).get()?.total ?? 0;
  const targetHasRules = targetRulesCount > 0;
  const sourceExists = existsSync(sourceDbPath);

  if (!sourceExists) {
    return {
      available: false,
      dryRun,
      sourceExists: false,
      targetHasRules,
      sourceRulesCount: 0,
      sourceVariationsCount: 0,
      sourceSettingsCount: 0,
    };
  }

  let counts: SourceCounts;
  const source = openSourceReadOnly(sourceDbPath);
  try {
    counts = readSourceCounts(source.db);
  } finally {
    source.close();
  }

  const hasData = counts.rules > 0 || counts.settings > 0;
  return {
    available: !dryRun && !targetHasRules && hasData,
    dryRun,
    sourceExists: true,
    targetHasRules,
    sourceRulesCount: counts.rules,
    sourceVariationsCount: counts.variations,
    sourceSettingsCount: counts.settings,
  };
}

/**
 * One-time safe copy of rules, reply variations, and settings (including AI provider
 * settings) from the DRY_RUN database into the LIVE database. Never copies comments,
 * activity events, or engine_state. Inserts bare reel stubs (lastSyncedAt=null) only
 * for reels referenced by copied rules so SQLite foreign keys succeed and LIVE still
 * fetches all real comments.
 */
export function copyConfigFromTestDb(params: {
  targetDb: Db;
  sourceDbPath: string;
  dryRun: boolean;
}): Omit<CopyFromTestResultDto, 'rematch'> {
  const { targetDb, sourceDbPath, dryRun } = params;

  if (dryRun) {
    throw new CopyFromTestError(
      400,
      'Copy from test mode is only available when running in LIVE mode.',
    );
  }

  if (!existsSync(sourceDbPath)) {
    throw new CopyFromTestError(
      404,
      'No test mode database (data/dry-run.db) was found to copy from.',
    );
  }

  const targetRulesCount = targetDb.select({ total: count() }).from(schema.rules).get()?.total ?? 0;
  if (targetRulesCount > 0) {
    throw new CopyFromTestError(
      409,
      'LIVE mode already has rules. One-time copy only runs into an empty rule set to avoid duplicates.',
    );
  }

  const source = openSourceReadOnly(sourceDbPath);
  let sourceReels: Array<typeof schema.reels.$inferSelect> = [];
  let sourceRules: Array<typeof schema.rules.$inferSelect> = [];
  let sourceVariations: Array<typeof schema.variations.$inferSelect> = [];
  let sourceSettings: Array<typeof schema.settings.$inferSelect> = [];

  try {
    sourceRules = source.db.select().from(schema.rules).all();
    sourceVariations = source.db.select().from(schema.variations).all();
    sourceSettings = source.db.select().from(schema.settings).all();

    const referencedReelIds = new Set<string>();
    for (const rule of sourceRules) {
      if (rule.reelId !== null) {
        referencedReelIds.add(rule.reelId);
      }
    }
    if (referencedReelIds.size > 0) {
      sourceReels = source.db
        .select()
        .from(schema.reels)
        .all()
        .filter((r) => referencedReelIds.has(r.id));
    }
  } finally {
    source.close();
  }

  let copiedReelRefs = 0;
  let copiedRules = 0;
  let copiedVariations = 0;
  let copiedSettings = 0;

  targetDb.transaction((tx) => {
    for (const reel of sourceReels) {
      const inserted = tx
        .insert(schema.reels)
        .values({
          id: reel.id,
          caption: reel.caption,
          permalink: reel.permalink,
          commentsCount: 0,
          tracked: reel.tracked,
          publishedAt: reel.publishedAt,
          // Always null so LIVE fetches every real comment on first start.
          lastSyncedAt: null,
        })
        .onConflictDoNothing({ target: schema.reels.id })
        .run();
      copiedReelRefs += inserted.changes;
    }

    const ruleIdMap = new Map<number, number>();
    for (const rule of sourceRules) {
      const inserted = tx
        .insert(schema.rules)
        .values({
          name: rule.name,
          reelId: rule.reelId,
          matchType: rule.matchType,
          keywords: rule.keywords,
          fuzzyLimit: rule.fuzzyLimit,
          priority: rule.priority,
          enabled: rule.enabled,
          // Reset round-robin pointer for a clean LIVE start.
          rrIndex: 0,
        })
        .returning({ id: schema.rules.id })
        .get();
      ruleIdMap.set(rule.id, inserted.id);
      copiedRules += 1;
    }

    for (const variation of sourceVariations) {
      const newRuleId = ruleIdMap.get(variation.ruleId);
      if (newRuleId === undefined) continue;
      tx.insert(schema.variations)
        .values({
          ruleId: newRuleId,
          text: variation.text,
          position: variation.position,
          enabled: variation.enabled,
          // Reset usage counters for a clean LIVE start.
          useCount: 0,
        })
        .run();
      copiedVariations += 1;
    }

    for (const setting of sourceSettings) {
      if (ADVANCED_SAFETY_SETTING_KEYS.includes(setting.key)) {
        continue;
      }
      tx.insert(schema.settings)
        .values({ key: setting.key, value: setting.value })
        .onConflictDoUpdate({
          target: schema.settings.key,
          set: { value: setting.value },
        })
        .run();
      copiedSettings += 1;
    }
  });

  return {
    copiedRules,
    copiedVariations,
    copiedSettings,
    copiedReelRefs,
  };
}
