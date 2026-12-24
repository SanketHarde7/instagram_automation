import { eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { engineState, settings } from '../db/schema.js';
import {
  DEFAULT_FULL_SWEEP_INTERVAL_MINUTES,
  DEFAULT_POLL_INTERVAL_MINUTES,
} from './poller.js';

export const RATE_LIMIT_MAX_COOLDOWN_MIN = 240;
export const MAX_SEND_ATTEMPTS = 3;
export const MAX_CHECK_ATTEMPTS = 3;
export const MAX_CONSECUTIVE_SEND_FAILURES = 3;
export const MAX_CONSECUTIVE_CHECK_API_FAILURES = 3;
export const TEMP_RETRY_BASE_BACKOFF_MS = 30_000;
export const TEMP_RETRY_MAX_BACKOFF_MS = 300_000;
const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MULTIPLIER_SNAP_THRESHOLD = 1.01;

export interface EngineSettings {
  readonly gapMin: number;
  readonly gapMax: number;
  readonly pollInterval: number;
  readonly fullSweepInterval: number;
  readonly dailyCap: number | null;
  readonly gapGrowth: number;
  readonly gapMaxCap: number;
  readonly postCooldownReplies: number;
  readonly postCooldownMultiplier: number;
  readonly recoverySuccessCount: number;
  readonly blockGapMultiplier: number;
  readonly blockGapHours: number;
  readonly rateLimitCooldownDefaultMin: number;
}

export const DEFAULT_ENGINE_SETTINGS: EngineSettings = {
  gapMin: 30,
  gapMax: 150,
  pollInterval: DEFAULT_POLL_INTERVAL_MINUTES,
  fullSweepInterval: DEFAULT_FULL_SWEEP_INTERVAL_MINUTES,
  dailyCap: null,
  gapGrowth: 1.5,
  gapMaxCap: 600,
  postCooldownReplies: 10,
  postCooldownMultiplier: 2,
  recoverySuccessCount: 20,
  blockGapMultiplier: 2,
  blockGapHours: 24,
  rateLimitCooldownDefaultMin: 15,
};

// Advanced safety controls were removed from the UI and remain fixed internal defaults.
export const ADVANCED_SAFETY_SETTING_KEYS: readonly string[] = [
  'poll_interval',
  'full_sweep_interval',
  'gap_growth',
  'gap_max_cap',
  'post_cooldown_replies',
  'post_cooldown_multiplier',
  'recovery_success_count',
  'block_gap_multiplier',
  'block_gap_hours',
  'rate_limit_cooldown_default_min',
];

export function resetAdvancedSafetyOverrides(db: Db): number {
  const deleted = db
    .delete(settings)
    .where(inArray(settings.key, [...ADVANCED_SAFETY_SETTING_KEYS]))
    .run();
  return deleted.changes;
}

export type EngineStateRow = typeof engineState.$inferSelect;

function positiveNumber(
  raw: string | number | boolean | null | undefined,
  fallback: number,
): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

function positiveIntOrNull(
  raw: string | number | boolean | null | undefined,
  fallback: number | null,
): number | null {
  if (raw === null) return null;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.trunc(raw);
  }
  return fallback;
}

export function loadEngineSettings(db: Db): EngineSettings {
  const rows = db.select().from(settings).all();
  const map = new Map<string, string | number | boolean | null>();
  for (const row of rows) {
    map.set(row.key, row.value);
  }

  const gapMin = positiveNumber(map.get('gap_min'), DEFAULT_ENGINE_SETTINGS.gapMin);
  const gapMaxRaw = positiveNumber(map.get('gap_max'), DEFAULT_ENGINE_SETTINGS.gapMax);
  const gapMax = Math.max(gapMin, gapMaxRaw);

  // Advanced safety values stay fixed internal defaults regardless of any stale DB rows.
  return {
    gapMin,
    gapMax,
    pollInterval: DEFAULT_ENGINE_SETTINGS.pollInterval,
    fullSweepInterval: DEFAULT_ENGINE_SETTINGS.fullSweepInterval,
    dailyCap: map.has('daily_cap')
      ? positiveIntOrNull(map.get('daily_cap'), null)
      : DEFAULT_ENGINE_SETTINGS.dailyCap,
    gapGrowth: DEFAULT_ENGINE_SETTINGS.gapGrowth,
    gapMaxCap: DEFAULT_ENGINE_SETTINGS.gapMaxCap,
    postCooldownReplies: DEFAULT_ENGINE_SETTINGS.postCooldownReplies,
    postCooldownMultiplier: DEFAULT_ENGINE_SETTINGS.postCooldownMultiplier,
    recoverySuccessCount: DEFAULT_ENGINE_SETTINGS.recoverySuccessCount,
    blockGapMultiplier: DEFAULT_ENGINE_SETTINGS.blockGapMultiplier,
    blockGapHours: DEFAULT_ENGINE_SETTINGS.blockGapHours,
    rateLimitCooldownDefaultMin: DEFAULT_ENGINE_SETTINGS.rateLimitCooldownDefaultMin,
  };
}

export function getEngineState(db: Db): EngineStateRow {
  const row = db.select().from(engineState).where(eq(engineState.id, 1)).get();
  if (!row) {
    db.insert(engineState).values({ id: 1 }).onConflictDoNothing().run();
    const created = db.select().from(engineState).where(eq(engineState.id, 1)).get();
    if (!created) {
      throw new Error('Failed to initialize engine_state row');
    }
    return created;
  }
  return row;
}

export function computeRateLimitCooldownMinutes(
  prevHits: number,
  estimatedRegainMin: number | null,
  cfg: EngineSettings,
): number {
  if (estimatedRegainMin !== null && Number.isFinite(estimatedRegainMin) && estimatedRegainMin > 0) {
    return estimatedRegainMin;
  }
  const escalated = cfg.rateLimitCooldownDefaultMin * 2 ** Math.max(0, prevHits);
  return Math.min(escalated, RATE_LIMIT_MAX_COOLDOWN_MIN);
}

export function computeEscalatedGapMultiplier(prevMultiplier: number, cfg: EngineSettings): number {
  const maxMultiplier = Math.max(1, cfg.gapMaxCap / cfg.gapMax);
  const grown = Math.max(1, prevMultiplier) * cfg.gapGrowth;
  return Math.min(grown, maxMultiplier);
}

export function computeTempRetryBackoffMs(attempts: number): number {
  const exponent = Math.max(0, attempts - 1);
  return Math.min(TEMP_RETRY_BASE_BACKOFF_MS * 2 ** exponent, TEMP_RETRY_MAX_BACKOFF_MS);
}

export function computeNextGapMs(
  state: Pick<EngineStateRow, 'gapMultiplier' | 'slowRepliesLeft' | 'blockUntil'>,
  cfg: EngineSettings,
  now: Date,
  random: () => number,
): number {
  const rawRand = random();
  const unitRand = Number.isFinite(rawRand) ? Math.min(1, Math.max(0, rawRand)) : 0.5;
  const baseSeconds = cfg.gapMin + unitRand * (cfg.gapMax - cfg.gapMin);

  let effectiveMultiplier = Math.max(1, state.gapMultiplier);
  if (state.slowRepliesLeft > 0) {
    effectiveMultiplier *= cfg.postCooldownMultiplier;
  }
  if (state.blockUntil !== null && now.getTime() < state.blockUntil.getTime()) {
    effectiveMultiplier *= cfg.blockGapMultiplier;
  }

  const seconds = Math.min(baseSeconds * effectiveMultiplier, cfg.gapMaxCap);
  return Math.round(seconds * 1000);
}

export function applyRateLimitCooldown(
  db: Db,
  params: {
    errorMessage: string;
    estimatedRegainMin: number | null;
    now: Date;
    cfg?: EngineSettings;
  },
): EngineStateRow {
  const cfg = params.cfg ?? loadEngineSettings(db);
  const current = getEngineState(db);
  const cooldownMin = computeRateLimitCooldownMinutes(
    current.rateLimitHits,
    params.estimatedRegainMin,
    cfg,
  );
  const pausedUntil = new Date(params.now.getTime() + cooldownMin * MS_PER_MINUTE);
  const gapMultiplier = computeEscalatedGapMultiplier(current.gapMultiplier, cfg);

  db.update(engineState)
    .set({
      status: 'cooldown',
      pausedUntil,
      gapMultiplier,
      rateLimitHits: current.rateLimitHits + 1,
      successStreak: 0,
      slowRepliesLeft: cfg.postCooldownReplies,
      lastError: params.errorMessage,
    })
    .where(eq(engineState.id, 1))
    .run();

  return getEngineState(db);
}

export function applyActionBlock(
  db: Db,
  params: { errorMessage: string },
): EngineStateRow {
  db.update(engineState)
    .set({
      status: 'blocked',
      // Never auto-resume on error code 368.
      pausedUntil: null,
      successStreak: 0,
      lastError: params.errorMessage,
    })
    .where(eq(engineState.id, 1))
    .run();

  return getEngineState(db);
}

export function applyTokenPause(
  db: Db,
  params: { errorMessage: string },
): EngineStateRow {
  db.update(engineState)
    .set({
      status: 'paused',
      pausedUntil: null,
      lastError: params.errorMessage,
    })
    .where(eq(engineState.id, 1))
    .run();

  return getEngineState(db);
}

export function applyFailurePause(
  db: Db,
  params: { errorMessage: string },
): EngineStateRow {
  db.update(engineState)
    .set({
      status: 'paused',
      pausedUntil: null,
      lastError: params.errorMessage,
    })
    .where(eq(engineState.id, 1))
    .run();

  return getEngineState(db);
}

export function applyReplySuccess(
  db: Db,
  params: { now: Date; cfg?: EngineSettings },
): EngineStateRow {
  const cfg = params.cfg ?? loadEngineSettings(db);
  const current = getEngineState(db);

  const slowRepliesLeft = Math.max(0, current.slowRepliesLeft - 1);
  let successStreak = current.successStreak + 1;
  let gapMultiplier = Math.max(1, current.gapMultiplier);
  let rateLimitHits = current.rateLimitHits;

  if (successStreak >= cfg.recoverySuccessCount) {
    if (gapMultiplier > 1) {
      const decayed = gapMultiplier / cfg.gapGrowth;
      gapMultiplier = decayed <= MULTIPLIER_SNAP_THRESHOLD ? 1 : decayed;
    }
    if (gapMultiplier === 1) {
      rateLimitHits = 0;
    }
    successStreak = 0;
  }

  const blockUntil =
    current.blockUntil !== null && params.now.getTime() < current.blockUntil.getTime()
      ? current.blockUntil
      : null;

  db.update(engineState)
    .set({
      slowRepliesLeft,
      successStreak,
      gapMultiplier,
      rateLimitHits,
      blockUntil,
    })
    .where(eq(engineState.id, 1))
    .run();

  return getEngineState(db);
}

export function applyManualResume(
  db: Db,
  params: { now: Date; cfg?: EngineSettings },
): { previousStatus: EngineStateRow['status']; state: EngineStateRow } {
  const cfg = params.cfg ?? loadEngineSettings(db);
  const current = getEngineState(db);

  // After a manual resume from block 368, keep gap elevated for blockGapHours.
  const blockUntil =
    current.status === 'blocked'
      ? new Date(params.now.getTime() + cfg.blockGapHours * MS_PER_HOUR)
      : current.blockUntil !== null && params.now.getTime() < current.blockUntil.getTime()
        ? current.blockUntil
        : null;

  db.update(engineState)
    .set({
      status: 'running',
      pausedUntil: null,
      blockUntil,
      lastError: null,
    })
    .where(eq(engineState.id, 1))
    .run();

  return { previousStatus: current.status, state: getEngineState(db) };
}
