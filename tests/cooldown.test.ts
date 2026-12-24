import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb, type Db } from '../src/db/client.js';
import { settings } from '../src/db/schema.js';
import {
  applyActionBlock,
  applyManualResume,
  applyRateLimitCooldown,
  applyReplySuccess,
  applyTokenPause,
  computeEscalatedGapMultiplier,
  computeNextGapMs,
  computeRateLimitCooldownMinutes,
  computeTempRetryBackoffMs,
  DEFAULT_ENGINE_SETTINGS,
  getEngineState,
  loadEngineSettings,
} from '../src/engine/cooldown.js';

describe('cooldown and gap math', () => {
  let db: Db;
  let close: () => void;

  beforeEach(() => {
    const created = createDb(':memory:');
    db = created.db;
    close = created.close;
  });

  afterEach(() => {
    close();
  });

  it('loads fixed internal defaults for advanced safety and ignores stored overrides', () => {
    expect(loadEngineSettings(db)).toEqual(DEFAULT_ENGINE_SETTINGS);

    db.insert(settings)
      .values([
        { key: 'gap_min', value: 40 },
        { key: 'gap_max', value: 20 },
        { key: 'daily_cap', value: 50 },
        { key: 'poll_interval', value: 10 },
        { key: 'gap_growth', value: 9 },
        { key: 'block_gap_hours', value: 99 },
      ])
      .run();

    const loaded = loadEngineSettings(db);
    expect(loaded.gapMin).toBe(40);
    // gapMax is clamped to >= gapMin.
    expect(loaded.gapMax).toBe(40);
    expect(loaded.dailyCap).toBe(50);
    // Advanced safety values stay at fixed internal defaults.
    expect(loaded.pollInterval).toBe(DEFAULT_ENGINE_SETTINGS.pollInterval);
    expect(loaded.gapGrowth).toBe(DEFAULT_ENGINE_SETTINGS.gapGrowth);
    expect(loaded.blockGapHours).toBe(DEFAULT_ENGINE_SETTINGS.blockGapHours);
  });

  it('escalates rate limit cooldown 15 -> 30 -> 60 -> 120 -> 240 min max, honoring Meta hint', () => {
    const cfg = DEFAULT_ENGINE_SETTINGS;
    expect(computeRateLimitCooldownMinutes(0, null, cfg)).toBe(15);
    expect(computeRateLimitCooldownMinutes(1, null, cfg)).toBe(30);
    expect(computeRateLimitCooldownMinutes(2, null, cfg)).toBe(60);
    expect(computeRateLimitCooldownMinutes(3, null, cfg)).toBe(120);
    expect(computeRateLimitCooldownMinutes(4, null, cfg)).toBe(240);
    expect(computeRateLimitCooldownMinutes(10, null, cfg)).toBe(240);
    expect(computeRateLimitCooldownMinutes(2, 42, cfg)).toBe(42);
  });

  it('grows gap multiplier and caps at gap_max_cap / gap_max', () => {
    const cfg = DEFAULT_ENGINE_SETTINGS; // gapMax=150, gapMaxCap=600 -> maxMultiplier=4
    expect(computeEscalatedGapMultiplier(1, cfg)).toBe(1.5);
    expect(computeEscalatedGapMultiplier(1.5, cfg)).toBe(2.25);
    expect(computeEscalatedGapMultiplier(2.25, cfg)).toBe(3.375);
    expect(computeEscalatedGapMultiplier(3.375, cfg)).toBe(4);
    expect(computeEscalatedGapMultiplier(4, cfg)).toBe(4);
  });

  it('computes random gap with post-cooldown 2x, block 2x, and gap_max_cap ceiling', () => {
    const cfg = DEFAULT_ENGINE_SETTINGS;
    const now = new Date('2026-01-01T00:00:00.000Z');

    expect(
      computeNextGapMs({ gapMultiplier: 1, slowRepliesLeft: 0, blockUntil: null }, cfg, now, () => 0),
    ).toBe(30_000);
    expect(
      computeNextGapMs({ gapMultiplier: 1, slowRepliesLeft: 0, blockUntil: null }, cfg, now, () => 1),
    ).toBe(150_000);
    expect(
      computeNextGapMs({ gapMultiplier: 1, slowRepliesLeft: 10, blockUntil: null }, cfg, now, () => 0.5),
    ).toBe(180_000); // 90s * 2
    expect(
      computeNextGapMs(
        {
          gapMultiplier: 1,
          slowRepliesLeft: 0,
          blockUntil: new Date('2026-01-02T00:00:00.000Z'),
        },
        cfg,
        now,
        () => 0,
      ),
    ).toBe(60_000); // 30s * 2
    expect(
      computeNextGapMs(
        {
          gapMultiplier: 4,
          slowRepliesLeft: 5,
          blockUntil: new Date('2026-01-02T00:00:00.000Z'),
        },
        cfg,
        now,
        () => 1,
      ),
    ).toBe(600_000); // capped at gapMaxCap
  });

  it('decays multiplier after 20 consecutive successes and resets rateLimitHits at 1', () => {
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    applyRateLimitCooldown(db, { errorMessage: 'Limit 1', estimatedRegainMin: null, now: t0 });
    const afterHit = getEngineState(db);
    expect(afterHit.status).toBe('cooldown');
    expect(afterHit.pausedUntil?.getTime()).toBe(t0.getTime() + 15 * 60_000);
    expect(afterHit.gapMultiplier).toBe(1.5);
    expect(afterHit.rateLimitHits).toBe(1);
    expect(afterHit.slowRepliesLeft).toBe(10);

    for (let i = 0; i < 19; i += 1) {
      applyReplySuccess(db, { now: t0 });
    }
    expect(getEngineState(db).slowRepliesLeft).toBe(0);
    expect(getEngineState(db).gapMultiplier).toBe(1.5);

    applyReplySuccess(db, { now: t0 });
    const recovered = getEngineState(db);
    expect(recovered.gapMultiplier).toBe(1);
    expect(recovered.rateLimitHits).toBe(0);
    expect(recovered.successStreak).toBe(0);
  });

  it('applies action block with no auto-resume and sets 24h blockUntil on manual resume', () => {
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    applyActionBlock(db, { errorMessage: 'Action blocked' });
    const blocked = getEngineState(db);
    expect(blocked.status).toBe('blocked');
    expect(blocked.pausedUntil).toBeNull();

    const resumed = applyManualResume(db, { now: t0 });
    expect(resumed.previousStatus).toBe('blocked');
    expect(resumed.state.status).toBe('running');
    expect(resumed.state.blockUntil?.getTime()).toBe(t0.getTime() + 24 * 3_600_000);
    expect(resumed.state.lastError).toBeNull();
  });

  it('pauses on token error without auto-resume and computes temp retry backoff', () => {
    applyTokenPause(db, { errorMessage: 'Invalid token' });
    const state = getEngineState(db);
    expect(state.status).toBe('paused');
    expect(state.pausedUntil).toBeNull();

    expect(computeTempRetryBackoffMs(1)).toBe(30_000);
    expect(computeTempRetryBackoffMs(2)).toBe(60_000);
    expect(computeTempRetryBackoffMs(3)).toBe(120_000);
    expect(computeTempRetryBackoffMs(10)).toBe(300_000);
  });
});
