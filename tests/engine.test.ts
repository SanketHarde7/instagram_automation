import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createDb, type Db } from '../src/db/client.js';
import { comments, events, reels, rules, variations } from '../src/db/schema.js';
import { applyActionBlock, applyRateLimitCooldown, getEngineState } from '../src/engine/cooldown.js';
import { createEngine } from '../src/engine/engine.js';
import { createInstagramClient, type FetchFn } from '../src/instagram/client.js';

const FAKE_TOKEN = 'EAA_FAKE_ENGINE_TOKEN';
const API_VERSION = 'v21.0';
const IG_USER_ID = 'ig-1';
const OWN_USERNAME = 'MyShop';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createFakeClock(startIso = '2026-01-01T10:00:00.000Z') {
  let ms = new Date(startIso).getTime();
  return {
    now: () => new Date(ms),
    advance: (deltaMs: number) => {
      ms += deltaMs;
    },
  };
}

function seedRuleAndReel(db: Db) {
  db.insert(reels).values({ id: 'r1', commentsCount: 1, tracked: true }).run();
  const rule = db
    .insert(rules)
    .values({ name: 'Default', reelId: null, matchType: 'any', keywords: [], enabled: true })
    .returning()
    .get();
  db.insert(variations).values({ ruleId: rule.id, text: 'DM us please!', position: 0, enabled: true }).run();
  return rule;
}

describe('engine lifecycle and persistence', () => {
  it('start twice never creates two loops, and stop aborts during a waiting gap immediately', async () => {
    const { db, close } = createDb(':memory:');
    try {
      seedRuleAndReel(db);
      const clock = createFakeClock();
      let postCalls = 0;
      let tokenCalls = 0;

      const fetchFn: FetchFn = (input, init) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const url = new URL(raw);
        if (url.pathname.endsWith('/debug_token')) {
          tokenCalls += 1;
          return Promise.resolve(jsonResponse({ data: { is_valid: true, expires_at: 0 } }));
        }
        if (url.pathname.endsWith(`/${IG_USER_ID}/media`)) {
          return Promise.resolve(
            jsonResponse({
              data: [
                {
                  id: 'r1',
                  media_type: 'VIDEO',
                  media_product_type: 'REELS',
                  comments_count: 1,
                  timestamp: '2026-01-01T09:00:00+0000',
                },
              ],
            }),
          );
        }
        if (url.pathname.endsWith('/r1/comments')) {
          return Promise.resolve(
            jsonResponse({
              data: [
                { id: 'c1', text: 'Price?', username: 'buyer', timestamp: '2026-01-01T09:30:00+0000' },
              ],
            }),
          );
        }
        if (url.pathname.endsWith('/c1/replies') && init?.method === 'POST') {
          postCalls += 1;
          return Promise.resolve(jsonResponse({ id: 'rep-1' }));
        }
        return Promise.resolve(jsonResponse({ data: [] }));
      };

      const client = createInstagramClient({ accessToken: FAKE_TOKEN, apiVersion: API_VERSION, fetchFn });

      let sleepStartedResolve: (() => void) | null = null;
      const sleepStarted = new Promise<void>((resolve) => {
        sleepStartedResolve = resolve;
      });
      let recordedSleepMs: number | null = null;

      const engine = createEngine({
        db,
        client,
        igUserId: IG_USER_ID,
        ownUsername: OWN_USERNAME,
        dryRun: false,
        now: clock.now,
        random: () => 0.5, // 90s base gap
        sleep: (ms, signal) =>
          new Promise<void>((resolve) => {
            recordedSleepMs = ms;
            sleepStartedResolve?.();
            if (signal.aborted) {
              resolve();
              return;
            }
            signal.addEventListener('abort', () => { resolve(); }, { once: true });
          }),
      });

      await engine.start();
      await engine.start(); // second call must be a no-op
      expect(engine.isRunning()).toBe(true);

      await sleepStarted;
      expect(tokenCalls).toBe(1);
      expect(postCalls).toBe(1);
      expect(recordedSleepMs).toBe(90_000);

      const stopped = await engine.stop();
      expect(stopped.running).toBe(false);
      expect(stopped.state.status).toBe('stopped');
      expect(db.select().from(comments).where(eq(comments.id, 'c1')).get()?.status).toBe('replied');
    } finally {
      close();
    }
  });

  it('persists block (368), refuses auto-resume on restart, and applies 2x gap for 24h after manual resume', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'insta-engine-block-'));
    const dbPath = join(dir, 'test.db');
    try {
      const clock = createFakeClock('2026-01-01T10:00:00.000Z');
      let apiCalls = 0;

      const fetchFn: FetchFn = (input) => {
        apiCalls += 1;
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const url = new URL(raw);
        if (url.pathname.endsWith('/debug_token')) {
          return Promise.resolve(jsonResponse({ data: { is_valid: true, expires_at: 0 } }));
        }
        return Promise.resolve(jsonResponse({ data: [] }));
      };
      const client = createInstagramClient({ accessToken: FAKE_TOKEN, apiVersion: API_VERSION, fetchFn });

      // Simulate block saved before process exit.
      const firstDb = createDb(dbPath);
      applyActionBlock(firstDb.db, { errorMessage: 'Code 368 block' });
      firstDb.close();

      // Restart: open fresh DB connection on the same file.
      const secondDb = createDb(dbPath);
      try {
        const engine = createEngine({
          db: secondDb.db,
          client,
          igUserId: IG_USER_ID,
          ownUsername: OWN_USERNAME,
          dryRun: true,
          now: clock.now,
          sleep: (_ms, signal) =>
            new Promise<void>((resolve) => {
              if (signal.aborted) {
                resolve();
                return;
              }
              signal.addEventListener('abort', () => { resolve(); }, { once: true });
            }),
        });

        const startAttempt = await engine.start();
        expect(startAttempt.running).toBe(false);
        expect(startAttempt.state.status).toBe('blocked');
        expect(apiCalls).toBe(0);

        // Manual resume clears block and sets 24h elevated gap window.
        await engine.resume();
        const resumedState = getEngineState(secondDb.db);
        expect(resumedState.status).toBe('running');
        expect(resumedState.blockUntil?.getTime()).toBe(clock.now().getTime() + 24 * 3_600_000);
        await engine.stop();
      } finally {
        secondDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists cooldown, pausedUntil, and gapMultiplier across restart and resumes only after cooldown elapses', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'insta-engine-cooldown-'));
    const dbPath = join(dir, 'test.db');
    try {
      const clock = createFakeClock('2026-01-01T10:00:00.000Z');

      const firstDb = createDb(dbPath);
      applyRateLimitCooldown(firstDb.db, {
        errorMessage: 'Code 4 rate limit',
        estimatedRegainMin: null,
        now: clock.now(),
      });
      firstDb.close();

      const secondDb = createDb(dbPath);
      try {
        const sleptDurations: number[] = [];
        let sleepResolve: (() => void) | null = null;
        const enteredCooldownSleep = new Promise<void>((resolve) => {
          sleepResolve = resolve;
        });

        const client = createInstagramClient({
          accessToken: FAKE_TOKEN,
          apiVersion: API_VERSION,
          fetchFn: (input) => {
            const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
            const url = new URL(raw);
            if (url.pathname.endsWith('/debug_token')) {
              return Promise.resolve(jsonResponse({ data: { is_valid: true, expires_at: 0 } }));
            }
            return Promise.resolve(jsonResponse({ data: [] }));
          },
        });

        const engine = createEngine({
          db: secondDb.db,
          client,
          igUserId: IG_USER_ID,
          ownUsername: OWN_USERNAME,
          dryRun: true,
          now: clock.now,
          sleep: (ms, signal) =>
            new Promise<void>((resolve) => {
              sleptDurations.push(ms);
              sleepResolve?.();
              if (signal.aborted) {
                resolve();
                return;
              }
              signal.addEventListener('abort', () => { resolve(); }, { once: true });
            }),
        });

        await engine.start();
        await enteredCooldownSleep;
        expect(sleptDurations[0]).toBe(15 * 60_000);

        // Stop during cooldown must preserve cooldown and gapMultiplier in DB.
        const stopped = await engine.stop();
        expect(stopped.state.status).toBe('cooldown');
        expect(stopped.state.gapMultiplier).toBe(1.5);
        expect(stopped.state.pausedUntil?.getTime()).toBe(clock.now().getTime() + 15 * 60_000);
      } finally {
        secondDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs the full SPEC section 3 flow including repeated polling on schedule', async () => {
    const { db, close } = createDb(':memory:');
    try {
      seedRuleAndReel(db);
      const clock = createFakeClock('2026-01-01T10:00:00.000Z');
      let mediaCalls = 0;
      let commentCalls = 0;
      let replyCalls = 0;

      const fetchFn: FetchFn = (input, init) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const url = new URL(raw);
        if (url.pathname.endsWith('/debug_token')) {
          return Promise.resolve(jsonResponse({ data: { is_valid: true, expires_at: 0 } }));
        }
        if (url.pathname.endsWith(`/${IG_USER_ID}/media`)) {
          mediaCalls += 1;
          return Promise.resolve(
            jsonResponse({
              data: [
                {
                  id: 'r1',
                  media_type: 'VIDEO',
                  media_product_type: 'REELS',
                  comments_count: mediaCalls === 1 ? 1 : 2,
                  timestamp: '2026-01-01T09:00:00+0000',
                },
              ],
            }),
          );
        }
        if (url.pathname.endsWith('/r1/comments')) {
          commentCalls += 1;
          const items =
            commentCalls === 1
              ? [{ id: 'c1', text: 'First', username: 'u1', timestamp: '2026-01-01T09:10:00+0000' }]
              : [
                  { id: 'c1', text: 'First', username: 'u1', timestamp: '2026-01-01T09:10:00+0000' },
                  { id: 'c2', text: 'Second', username: 'u2', timestamp: '2026-01-01T10:03:00+0000' },
                ];
          return Promise.resolve(jsonResponse({ data: items }));
        }
        if (url.pathname.includes('/replies') && init?.method === 'POST') {
          replyCalls += 1;
          return Promise.resolve(jsonResponse({ id: `rep-${String(replyCalls)}` }));
        }
        return Promise.resolve(jsonResponse({ data: [] }));
      };

      const client = createInstagramClient({ accessToken: FAKE_TOKEN, apiVersion: API_VERSION, fetchFn });
      let secondPollDoneResolve: (() => void) | null = null;
      const secondPollDone = new Promise<void>((resolve) => {
        secondPollDoneResolve = resolve;
      });
      let sleepCount = 0;

      const engine = createEngine({
        db,
        client,
        igUserId: IG_USER_ID,
        ownUsername: OWN_USERNAME,
        dryRun: false,
        now: clock.now,
        random: () => 0, // 30s gap
        sleep: (ms, signal) => {
          sleepCount += 1;
          if (replyCalls >= 2) {
            secondPollDoneResolve?.();
            return new Promise<void>((resolve) => {
              if (signal.aborted) {
                resolve();
                return;
              }
              signal.addEventListener('abort', () => { resolve(); }, { once: true });
            });
          }
          // Advance fake clock immediately so repeated polling executes without waiting.
          clock.advance(ms);
          return Promise.resolve();
        },
      });

      await engine.start();
      await secondPollDone;
      await engine.stop();

      expect(mediaCalls).toBe(2);
      expect(commentCalls).toBe(2);
      expect(replyCalls).toBe(2);
      expect(sleepCount).toBeGreaterThanOrEqual(2);
      expect(db.select().from(comments).where(eq(comments.id, 'c1')).get()?.status).toBe('replied');
      expect(db.select().from(comments).where(eq(comments.id, 'c2')).get()?.status).toBe('replied');
    } finally {
      close();
    }
  });

  it.each([
    { code: 4, expectedStatus: 'cooldown' as const },
    { code: 368, expectedStatus: 'blocked' as const },
    { code: 190, expectedStatus: 'paused' as const },
  ])('routes poller error code $code through the shared cooldown/block/pause state logic', async ({ code, expectedStatus }) => {
    const { db, close } = createDb(':memory:');
    try {
      const clock = createFakeClock('2026-01-01T10:00:00.000Z');
      let enteredWaitResolve: (() => void) | null = null;
      const enteredWait = new Promise<void>((resolve) => {
        enteredWaitResolve = resolve;
      });

      const client = createInstagramClient({
        accessToken: FAKE_TOKEN,
        apiVersion: API_VERSION,
        fetchFn: (input) => {
          const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const url = new URL(raw);
          if (url.pathname.endsWith('/debug_token')) {
            return Promise.resolve(jsonResponse({ data: { is_valid: true, expires_at: 0 } }));
          }
          return Promise.resolve(jsonResponse({ error: { code, message: `Poll error ${String(code)}` } }, 400));
        },
      });

      const engine = createEngine({
        db,
        client,
        igUserId: IG_USER_ID,
        ownUsername: OWN_USERNAME,
        dryRun: true,
        now: clock.now,
        sleep: (_ms, signal) =>
          new Promise<void>((resolve) => {
            enteredWaitResolve?.();
            if (signal.aborted) {
              resolve();
              return;
            }
            signal.addEventListener('abort', () => { resolve(); }, { once: true });
          }),
      });

      await engine.start();
      if (expectedStatus === 'cooldown') {
        await enteredWait;
      } else {
        // Wait for the loop promise to exit cleanly on block/token error.
        for (let i = 0; i < 50 && engine.isRunning(); i += 1) {
          await new Promise<void>((resolve) => { setTimeout(resolve, 5); });
        }
      }

      const stopped = await engine.stop();
      expect(stopped.state.status).toBe(expectedStatus);
      if (expectedStatus === 'cooldown') {
        expect(stopped.state.gapMultiplier).toBe(1.5);
        expect(stopped.state.pausedUntil?.getTime()).toBe(clock.now().getTime() + 15 * 60_000);
      } else {
        expect(stopped.state.pausedUntil).toBeNull();
      }
    } finally {
      close();
    }
  });

  it('logs debug_token #100 expiry-unknown only once across restarts of the engine loop', async () => {
    const { db, close } = createDb(':memory:');
    try {
      const clock = createFakeClock('2026-01-01T10:00:00.000Z');
      let debugTokenCalls = 0;
      let pollDoneResolve: (() => void) | null = null;
      let pollDone = new Promise<void>((resolve) => {
        pollDoneResolve = resolve;
      });

      const client = createInstagramClient({
        accessToken: FAKE_TOKEN,
        apiVersion: API_VERSION,
        fetchFn: (input) => {
          const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const url = new URL(raw);
          if (url.pathname.endsWith('/debug_token')) {
            debugTokenCalls += 1;
            return Promise.resolve(
              jsonResponse(
                {
                  error: {
                    code: 100,
                    message: 'You must provide an app access token',
                  },
                },
                400,
              ),
            );
          }
          return Promise.resolve(jsonResponse({ data: [] }));
        },
      });

      const engine = createEngine({
        db,
        client,
        igUserId: IG_USER_ID,
        ownUsername: OWN_USERNAME,
        dryRun: true,
        now: clock.now,
        sleep: (_ms, signal) => {
          pollDoneResolve?.();
          return new Promise<void>((resolve) => {
            if (signal.aborted) {
              resolve();
              return;
            }
            signal.addEventListener('abort', () => { resolve(); }, { once: true });
          });
        },
      });

      await engine.start();
      await pollDone;
      const firstStatus = engine.getStatus();
      expect(firstStatus.tokenInfo?.isValid).toBe(true);
      expect(firstStatus.tokenInfo?.expiryKnown).toBe(false);
      await engine.stop();

      // Restarting the engine in the same session must not call debug_token again or re-log.
      pollDone = new Promise<void>((resolve) => {
        pollDoneResolve = resolve;
      });
      await engine.start();
      await pollDone;
      await engine.stop();

      expect(debugTokenCalls).toBe(1);
      const tokenEvents = db
        .select()
        .from(events)
        .all()
        .filter((e) => e.message.includes('Token expiry unknown'));
      expect(tokenEvents).toHaveLength(1);
      expect(tokenEvents[0]?.level).toBe('info');
      expect(tokenEvents[0]?.message).toContain('IG_APP_ID');
      expect(tokenEvents[0]?.message).toContain('IG_APP_SECRET');
    } finally {
      close();
    }
  });

  it('exposes failedReelIds on status, clears them after retry succeeds, and logs match summary', async () => {
    const { db, close } = createDb(':memory:');
    try {
      seedRuleAndReel(db);
      const clock = createFakeClock('2026-01-01T10:00:00.000Z');
      let failComments = true;
      let cycleCount = 0;
      let waitResolve: (() => void) | null = null;
      const firstWait = new Promise<void>((resolve) => {
        waitResolve = resolve;
      });
      let secondWaitResolve: (() => void) | null = null;
      const secondWait = new Promise<void>((resolve) => {
        secondWaitResolve = resolve;
      });

      const client = createInstagramClient({
        accessToken: FAKE_TOKEN,
        apiVersion: API_VERSION,
        fetchFn: (input, init) => {
          const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const url = new URL(raw);
          if (url.pathname.endsWith('/debug_token')) {
            return Promise.resolve(jsonResponse({ data: { is_valid: true, expires_at: 0 } }));
          }
          if (url.pathname.endsWith(`/${IG_USER_ID}/media`)) {
            cycleCount += 1;
            return Promise.resolve(
              jsonResponse({
                data: [
                  {
                    id: 'r1',
                    caption: 'Launch reel',
                    media_type: 'VIDEO',
                    media_product_type: 'REELS',
                    comments_count: 1,
                    timestamp: '2026-01-01T09:00:00+0000',
                  },
                ],
              }),
            );
          }
          if (url.pathname.endsWith('/r1/comments')) {
            if (failComments) {
              return Promise.resolve(
                jsonResponse({ error: { code: 100, message: 'Temporary fetch failure' } }, 400),
              );
            }
            return Promise.resolve(
              jsonResponse({
                data: [
                  { id: 'c1', text: 'Price?', username: 'buyer', timestamp: '2026-01-01T09:30:00+0000' },
                ],
              }),
            );
          }
          if (url.pathname.includes('/replies') && init?.method === 'POST') {
            return Promise.resolve(jsonResponse({ id: 'rep-1' }));
          }
          return Promise.resolve(jsonResponse({ data: [] }));
        },
      });

      const engine = createEngine({
        db,
        client,
        igUserId: IG_USER_ID,
        ownUsername: OWN_USERNAME,
        dryRun: true,
        now: clock.now,
        random: () => 0.5,
        sleep: (ms, signal) => {
          if (cycleCount === 1) {
            waitResolve?.();
            return new Promise<void>((resolve) => {
              if (signal.aborted) {
                resolve();
                return;
              }
              signal.addEventListener('abort', () => { resolve(); }, { once: true });
            });
          }
          if (ms > 10_000) {
            secondWaitResolve?.();
            return new Promise<void>((resolve) => {
              if (signal.aborted) {
                resolve();
                return;
              }
              signal.addEventListener('abort', () => { resolve(); }, { once: true });
            });
          }
          clock.advance(ms);
          return Promise.resolve();
        },
      });

      await engine.start();
      await firstWait;
      expect(engine.getStatus().failedReelIds).toEqual(['r1']);
      await engine.stop();

      // Next start succeeds, clears failedReelIds, and logs the match summary event.
      failComments = false;
      await engine.start();
      await secondWait;
      expect(engine.getStatus().failedReelIds).toEqual([]);
      await engine.stop();

      const eventMessages = db.select().from(events).all().map((e) => e.message);
      expect(eventMessages.some((m) => m.includes('Failed to sync comments for "Launch reel"'))).toBe(true);
      expect(eventMessages.some((m) => m.includes('Synced "Launch reel": 1 fetched, 0 already answered, 1 new.'))).toBe(true);
      expect(eventMessages.some((m) => m.includes('Sorted 1 new comment(s): 1 queued, 0 needs review, 0 unmatched.'))).toBe(true);
    } finally {
      close();
    }
  });

  it('waits the normal gap after every failed POST and pauses after 3 consecutive send failures', async () => {
    const { db, close } = createDb(':memory:');
    try {
      const rule = seedRuleAndReel(db);
      for (let i = 1; i <= 4; i += 1) {
        db.insert(comments)
          .values({
            id: `c-${String(i)}`,
            reelId: 'r1',
            username: `buyer${String(i)}`,
            text: 'price?',
            commentedAt: new Date(`2026-01-01T09:0${String(i)}:00.000Z`),
            status: 'queued',
            matchedRuleId: rule.id,
          })
          .run();
      }

      const clock = createFakeClock('2026-01-01T10:00:00.000Z');
      let postAttempts = 0;
      const postTimes: number[] = [];

      const client = createInstagramClient({
        accessToken: FAKE_TOKEN,
        apiVersion: API_VERSION,
        fetchFn: (input, init) => {
          const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const url = new URL(raw);
          if (url.pathname.endsWith('/debug_token')) {
            return Promise.resolve(jsonResponse({ data: { is_valid: true, expires_at: 0 } }));
          }
          if (url.pathname.includes('/replies') && init?.method === 'POST') {
            postAttempts += 1;
            postTimes.push(clock.now().getTime());
            return Promise.resolve(
              jsonResponse({ error: { code: 100, message: 'Unsupported request' } }, 400),
            );
          }
          return Promise.resolve(jsonResponse({ data: [] }));
        },
      });

      const engine = createEngine({
        db,
        client,
        igUserId: IG_USER_ID,
        ownUsername: OWN_USERNAME,
        dryRun: false,
        now: clock.now,
        random: () => 0.5, // 90s base gap
        sleep: (ms) => {
          clock.advance(ms);
          return Promise.resolve();
        },
      });

      await engine.start();
      for (let i = 0; i < 60 && engine.isRunning(); i += 1) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 5);
        });
      }
      const status = await engine.stop();

      // Exactly 3 POST attempts, spaced by the normal 90s gap each time.
      expect(postAttempts).toBe(3);
      expect((postTimes[1] ?? 0) - (postTimes[0] ?? 0)).toBe(90_000);
      expect((postTimes[2] ?? 0) - (postTimes[1] ?? 0)).toBe(90_000);

      // Engine must pause after 3 consecutive failures and alert via events.
      expect(status.state.status).toBe('paused');
      expect(status.state.lastError).toContain('3 consecutive');
      expect(
        db
          .select()
          .from(events)
          .all()
          .some((e) => e.level === 'error' && e.message.includes('3 consecutive')),
      ).toBe(true);
      // 4th comment was never sent.
      expect(db.select().from(comments).where(eq(comments.id, 'c-4')).get()?.status).toBe('queued');
    } finally {
      close();
    }
  });

  it('on network outage during pre-send check: keeps ALL comments queued (0 failed), backs off 30s..5min, sets waitingForConnection, and resumes once recovered', async () => {
    const { db, close } = createDb(':memory:');
    try {
      const rule = seedRuleAndReel(db);
      for (let i = 1; i <= 5; i += 1) {
        db.insert(comments)
          .values({
            id: `c-${String(i)}`,
            reelId: 'r1',
            username: `u${String(i)}`,
            text: 'price?',
            commentedAt: new Date(`2026-01-01T09:0${String(i)}:00.000Z`),
            status: 'queued',
            matchedRuleId: rule.id,
          })
          .run();
      }

      const clock = createFakeClock('2026-01-01T10:00:00.000Z');
      let networkDown = true;
      let seenWaitingTrue = false;
      const checkTimes: number[] = [];

      const client = createInstagramClient({
        accessToken: FAKE_TOKEN,
        apiVersion: API_VERSION,
        fetchFn: (input, init) => {
          const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const url = new URL(raw);
          if (url.pathname.endsWith('/debug_token')) {
            return Promise.resolve(jsonResponse({ data: { is_valid: true, expires_at: 0 } }));
          }
          if (url.pathname.includes('/replies') && (init?.method ?? 'GET') === 'GET') {
            checkTimes.push(clock.now().getTime());
            if (networkDown) {
              return Promise.reject(new TypeError('fetch failed'));
            }
            return Promise.resolve(jsonResponse({ data: [] }));
          }
          if (url.pathname.includes('/replies') && init?.method === 'POST') {
            return Promise.resolve(jsonResponse({ id: `rep-${String(checkTimes.length)}` }));
          }
          return Promise.resolve(jsonResponse({ data: [] }));
        },
      });

      let stopAfterRecoverResolve: (() => void) | null = null;
      const stopAfterRecover = new Promise<void>((resolve) => {
        stopAfterRecoverResolve = resolve;
      });

      const engine = createEngine({
        db,
        client,
        igUserId: IG_USER_ID,
        ownUsername: OWN_USERNAME,
        dryRun: false,
        now: clock.now,
        random: () => 0.5, // 90s gap
        sleep: (ms, signal) => {
          if (networkDown) {
            if (engine.getStatus().waitingForConnection) {
              seenWaitingTrue = true;
            }
            // Bring network back right before the 8th check (after 7 failed checks).
            if (checkTimes.length >= 7) {
              networkDown = false;
            }
            clock.advance(ms);
            return Promise.resolve();
          }
          const c1Status = db.select().from(comments).where(eq(comments.id, 'c-1')).get()?.status;
          if (c1Status !== 'replied') {
            clock.advance(ms);
            return Promise.resolve();
          }
          stopAfterRecoverResolve?.();
          return new Promise<void>((resolve) => {
            if (signal.aborted) {
              resolve();
              return;
            }
            signal.addEventListener('abort', () => {
              resolve();
            }, { once: true });
          });
        },
      });

      await engine.start();
      await stopAfterRecover;
      const afterRecover = await engine.stop();

      // Outage backoff between checks grows 30s -> 60s -> 120s -> 240s -> 300s (5m cap) -> 300s.
      const deltas = checkTimes.slice(1).map((time, idx) => time - (checkTimes[idx] ?? time));
      expect(seenWaitingTrue).toBe(true);
      expect(deltas.slice(0, 6)).toEqual([30_000, 60_000, 120_000, 240_000, 300_000, 300_000]);
      expect(afterRecover.waitingForConnection).toBe(false);

      const allComments = db.select().from(comments).all();
      expect(allComments.filter((c) => c.status === 'failed')).toHaveLength(0);
      expect(allComments.find((c) => c.id === 'c-1')?.status).toBe('replied');
      expect(allComments.find((c) => c.id === 'c-1')?.attempts).toBe(1); // Only the real POST attempt!
      expect(allComments.filter((c) => c.status === 'queued' && c.attempts === 0)).toHaveLength(4);
    } finally {
      close();
    }
  });

  it('pauses engine and alerts when 3 different comments in a row fail the pre-send check with API errors', async () => {
    const { db, close } = createDb(':memory:');
    try {
      const rule = seedRuleAndReel(db);
      for (let i = 1; i <= 4; i += 1) {
        db.insert(comments)
          .values({
            id: `c-${String(i)}`,
            reelId: 'r1',
            username: `u${String(i)}`,
            text: 'price?',
            commentedAt: new Date(`2026-01-01T09:0${String(i)}:00.000Z`),
            status: 'queued',
            matchedRuleId: rule.id,
          })
          .run();
      }

      const clock = createFakeClock('2026-01-01T10:00:00.000Z');
      let checkedComments = 0;

      const client = createInstagramClient({
        accessToken: FAKE_TOKEN,
        apiVersion: API_VERSION,
        fetchFn: (input) => {
          const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const url = new URL(raw);
          if (url.pathname.endsWith('/debug_token')) {
            return Promise.resolve(jsonResponse({ data: { is_valid: true, expires_at: 0 } }));
          }
          if (url.pathname.includes('/replies')) {
            checkedComments += 1;
            return Promise.resolve(
              jsonResponse({ error: { code: 100, message: 'Unsupported get request' } }, 400),
            );
          }
          return Promise.resolve(jsonResponse({ data: [] }));
        },
      });

      let sleepCount = 0;
      let stoppedEarlyResolve: (() => void) | null = null;
      const doneWaiting = new Promise<void>((resolve) => {
        stoppedEarlyResolve = resolve;
      });
      const engine = createEngine({
        db,
        client,
        igUserId: IG_USER_ID,
        ownUsername: OWN_USERNAME,
        dryRun: false,
        now: clock.now,
        sleep: (ms, signal) => {
          sleepCount += 1;
          if (sleepCount > 20) {
            stoppedEarlyResolve?.();
            return new Promise<void>((resolve) => {
              if (signal.aborted) {
                resolve();
                return;
              }
              signal.addEventListener('abort', () => { resolve(); }, { once: true });
            });
          }
          clock.advance(ms);
          return Promise.resolve();
        },
      });

      await engine.start();
      await Promise.race([
        doneWaiting,
        (async () => {
          for (let i = 0; i < 60 && engine.isRunning(); i += 1) {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 5);
            });
          }
        })(),
      ]);
      const status = await engine.stop();

      expect(checkedComments).toBe(3);
      expect(status.state.status).toBe('paused');
      expect(status.state.lastError).toContain('3 different comments');
      expect(
        db
          .select()
          .from(events)
          .all()
          .some((e) => e.level === 'error' && e.message.includes('3 different comments')),
      ).toBe(true);
      // None of the comments used up send attempts or got marked failed prematurely.
      expect(db.select().from(comments).all().every((c) => c.attempts === 0 && c.status === 'queued')).toBe(true);
    } finally {
      close();
    }
  });

  it('does not pause the engine when only 1 comment fails the pre-send check 3 times', async () => {
    const { db, close } = createDb(':memory:');
    try {
      const rule = seedRuleAndReel(db);
      db.insert(comments)
        .values({
          id: 'c-single-deleted',
          reelId: 'r1',
          username: 'u1',
          text: 'price?',
          commentedAt: new Date('2026-01-01T09:00:00.000Z'),
          status: 'queued',
          matchedRuleId: rule.id,
        })
        .run();

      const clock = createFakeClock('2026-01-01T10:00:00.000Z');
      let doneResolve: (() => void) | null = null;
      const done = new Promise<void>((resolve) => {
        doneResolve = resolve;
      });

      const client = createInstagramClient({
        accessToken: FAKE_TOKEN,
        apiVersion: API_VERSION,
        fetchFn: (input) => {
          const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const url = new URL(raw);
          if (url.pathname.endsWith('/debug_token')) {
            return Promise.resolve(jsonResponse({ data: { is_valid: true, expires_at: 0 } }));
          }
          if (url.pathname.includes('/c-single-deleted/replies')) {
            return Promise.resolve(
              jsonResponse({ error: { code: 100, message: 'Object does not exist' } }, 400),
            );
          }
          return Promise.resolve(jsonResponse({ data: [] }));
        },
      });

      const engine = createEngine({
        db,
        client,
        igUserId: IG_USER_ID,
        ownUsername: OWN_USERNAME,
        dryRun: false,
        now: clock.now,
        sleep: (ms, signal) => {
          const row = db.select().from(comments).where(eq(comments.id, 'c-single-deleted')).get();
          if (row?.status === 'failed') {
            doneResolve?.();
            return new Promise<void>((resolve) => {
              if (signal.aborted) {
                resolve();
                return;
              }
              signal.addEventListener('abort', () => { resolve(); }, { once: true });
            });
          }
          clock.advance(ms);
          return Promise.resolve();
        },
      });

      await engine.start();
      await done;
      const status = await engine.stop();

      const failedRow = db.select().from(comments).where(eq(comments.id, 'c-single-deleted')).get();
      expect(failedRow?.status).toBe('failed');
      expect(failedRow?.attempts).toBe(0);
      expect(status.state.status).toBe('stopped'); // NOT paused!
    } finally {
      close();
    }
  });
});
