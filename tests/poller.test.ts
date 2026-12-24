import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createPollerState,
  DEFAULT_FULL_SWEEP_INTERVAL_MINUTES,
  DEFAULT_POLL_INTERVAL_MINUTES,
  readFullSweepIntervalMinutes,
  readPollIntervalMinutes,
  runPollCycle,
} from '../src/engine/poller.js';
import { createDb, type Db } from '../src/db/client.js';
import { comments, events, reels, settings } from '../src/db/schema.js';
import { createInstagramClient, type FetchFn } from '../src/instagram/client.js';
import { ALREADY_REPLIED_REASON } from '../src/shared/types.js';
import {
  InstagramActionBlockError,
  InstagramRateLimitError,
  InstagramTokenError,
} from '../src/instagram/errors.js';

const FAKE_TOKEN = 'EAA_FAKE_POLL_TOKEN';
const API_VERSION = 'v21.0';
const IG_USER_ID = 'ig-user-1';
const OWN_USERNAME = 'MyShop';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeClient(handler: (url: URL) => Response | Promise<Response>) {
  const calledPaths: string[] = [];
  const fetchFn: FetchFn = async (input) => {
    const raw =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw);
    calledPaths.push(url.pathname + url.search);
    return handler(url);
  };
  return {
    client: createInstagramClient({ accessToken: FAKE_TOKEN, apiVersion: API_VERSION, fetchFn }),
    calledPaths,
  };
}

function reelMedia(id: string, commentsCount: number, overrides: Record<string, unknown> = {}) {
  return {
    id,
    media_type: 'VIDEO',
    media_product_type: 'REELS',
    comments_count: commentsCount,
    timestamp: '2026-01-01T00:00:00+0000',
    ...overrides,
  };
}

describe('poller settings helpers', () => {
  it('uses fixed internal defaults of 5 min poll and 60 min full sweep', () => {
    expect(readPollIntervalMinutes()).toBe(DEFAULT_POLL_INTERVAL_MINUTES);
    expect(readPollIntervalMinutes()).toBe(5);
    expect(readFullSweepIntervalMinutes()).toBe(DEFAULT_FULL_SWEEP_INTERVAL_MINUTES);
    expect(readFullSweepIntervalMinutes()).toBe(60);
  });
});

describe('runPollCycle', () => {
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

  it('keeps only REELS, preserves tracked=false, and skips untracked reels', async () => {
    const previousSync = new Date('2026-01-01T00:00:00.000Z');
    db.insert(reels)
      .values({
        id: 'reel-untracked',
        caption: 'Old caption',
        permalink: 'https://instagram.com/reel/old',
        commentsCount: 1,
        tracked: false,
        lastSyncedAt: previousSync,
      })
      .run();

    const { client, calledPaths } = makeClient((url) => {
      if (url.pathname.endsWith(`/${IG_USER_ID}/media`)) {
        return jsonResponse({
          data: [
            reelMedia('reel-untracked', 9, {
              caption: 'Updated caption',
              permalink: 'https://instagram.com/reel/new',
            }),
            reelMedia('reel-new', 2, {
              caption: 'Fresh reel',
              permalink: 'https://instagram.com/reel/fresh',
            }),
            {
              id: 'feed-photo',
              media_type: 'IMAGE',
              media_product_type: 'FEED',
              comments_count: 50,
              timestamp: '2026-01-02T00:00:00+0000',
            },
            {
              id: 'story-video',
              media_type: 'VIDEO',
              media_product_type: 'STORY',
              comments_count: 3,
              timestamp: '2026-01-02T00:00:00+0000',
            },
          ],
        });
      }
      if (url.pathname.endsWith('/reel-new/comments')) {
        return jsonResponse({
          data: [
            {
              id: 'c1',
              text: 'Price?',
              username: 'alice',
              timestamp: '2026-01-02T10:00:00+0000',
            },
          ],
        });
      }
      throw new Error(`Unexpected path: ${url.pathname}`);
    });

    const fixedNow = new Date('2026-01-03T12:00:00.000Z');
    const result = await runPollCycle({
      db,
      client,
      igUserId: IG_USER_ID,
      ownUsername: OWN_USERNAME,
      state: createPollerState(),
      now: () => fixedNow,
    });

    expect(result).toEqual({
      fullSweep: true,
      reelsDiscovered: 2,
      newReels: 1,
      reelsSynced: 1,
      reelsSkippedUnchanged: 0,
      newComments: 1,
      skippedOwnComments: 0,
      skippedAlreadyReplied: 0,
      existingComments: 0,
      failedReels: [],
    });

    expect(db.select().from(reels).where(eq(reels.id, 'feed-photo')).get()).toBeUndefined();
    expect(db.select().from(reels).where(eq(reels.id, 'story-video')).get()).toBeUndefined();

    const untracked = db.select().from(reels).where(eq(reels.id, 'reel-untracked')).get();
    expect(untracked?.tracked).toBe(false);
    expect(untracked?.caption).toBe('Updated caption');
    expect(untracked?.commentsCount).toBe(9);
    expect(untracked?.permalink).toBe('https://instagram.com/reel/new');
    expect(untracked?.lastSyncedAt?.getTime()).toBe(previousSync.getTime());

    const fresh = db.select().from(reels).where(eq(reels.id, 'reel-new')).get();
    expect(fresh?.tracked).toBe(true);
    expect(fresh?.commentsCount).toBe(2);
    expect(fresh?.lastSyncedAt?.getTime()).toBe(fixedNow.getTime());

    expect(calledPaths.some((path) => path.includes('/reel-untracked/comments'))).toBe(false);
    expect(calledPaths.some((path) => path.includes('/feed-photo/comments'))).toBe(false);
  });

  it('uses comments_count fast-path between full sweeps and runs a full sweep after full_sweep_interval', async () => {
    db.insert(settings).values({ key: 'full_sweep_interval', value: 60 }).run();

    const r1Count = 1;
    let r2Count = 2;
    let currentTime = new Date('2026-01-03T10:00:00.000Z');
    const state = createPollerState();

    const { client, calledPaths } = makeClient((url) => {
      if (url.pathname.endsWith(`/${IG_USER_ID}/media`)) {
        return jsonResponse({
          data: [reelMedia('r1', r1Count), reelMedia('r2', r2Count)],
        });
      }
      if (url.pathname.endsWith('/r1/comments')) {
        return jsonResponse({
          data: [{ id: 'c1', text: 'Hi', username: 'u1', timestamp: '2026-01-03T09:00:00+0000' }],
        });
      }
      if (url.pathname.endsWith('/r2/comments')) {
        return jsonResponse({
          data: [{ id: 'c2', text: 'Yo', username: 'u2', timestamp: '2026-01-03T09:00:00+0000' }],
        });
      }
      throw new Error(`Unexpected path: ${url.pathname}`);
    });

    // Cycle 1 (engine start): must do a full sweep.
    const first = await runPollCycle({
      db,
      client,
      igUserId: IG_USER_ID,
      ownUsername: OWN_USERNAME,
      state,
      now: () => currentTime,
    });
    expect(first.fullSweep).toBe(true);
    expect(first.reelsSynced).toBe(2);
    expect(first.reelsSkippedUnchanged).toBe(0);

    // Cycle 2 (5 min later, r1 unchanged, r2 changed): only r2 fetched.
    calledPaths.length = 0;
    currentTime = new Date('2026-01-03T10:05:00.000Z');
    r2Count = 3;
    const second = await runPollCycle({
      db,
      client,
      igUserId: IG_USER_ID,
      ownUsername: OWN_USERNAME,
      state,
      now: () => currentTime,
    });
    expect(second.fullSweep).toBe(false);
    expect(second.reelsSynced).toBe(1);
    expect(second.reelsSkippedUnchanged).toBe(1);
    expect(calledPaths.some((path) => path.includes('/r1/comments'))).toBe(false);
    expect(calledPaths.some((path) => path.includes('/r2/comments'))).toBe(true);

    // Cycle 3 (60 min after cycle 1, counts unchanged): full sweep triggers again.
    calledPaths.length = 0;
    currentTime = new Date('2026-01-03T11:00:00.000Z');
    const third = await runPollCycle({
      db,
      client,
      igUserId: IG_USER_ID,
      ownUsername: OWN_USERNAME,
      state,
      now: () => currentTime,
    });
    expect(third.fullSweep).toBe(true);
    expect(third.reelsSynced).toBe(2);
    expect(third.reelsSkippedUnchanged).toBe(0);
    expect(calledPaths.some((path) => path.includes('/r1/comments'))).toBe(true);
    expect(calledPaths.some((path) => path.includes('/r2/comments'))).toBe(true);
  });

  it('retries a failed reel on the next fast-path cycle even when comments_count is unchanged', async () => {
    const state = createPollerState();
    let failR1 = true;
    let currentTime = new Date('2026-01-03T10:00:00.000Z');

    const { client, calledPaths } = makeClient((url) => {
      if (url.pathname.endsWith(`/${IG_USER_ID}/media`)) {
        return jsonResponse({ data: [reelMedia('r1', 5), reelMedia('r2', 2)] });
      }
      if (url.pathname.endsWith('/r1/comments')) {
        if (failR1) {
          return jsonResponse({ error: { code: 100, message: 'Transient issue' } }, 400);
        }
        return jsonResponse({
          data: [{ id: 'c1', text: 'Price', username: 'alice', timestamp: '2026-01-03T09:00:00+0000' }],
        });
      }
      if (url.pathname.endsWith('/r2/comments')) {
        return jsonResponse({ data: [] });
      }
      throw new Error(`Unexpected path: ${url.pathname}`);
    });

    const first = await runPollCycle({
      db,
      client,
      igUserId: IG_USER_ID,
      ownUsername: OWN_USERNAME,
      state,
      now: () => currentTime,
    });
    expect(first.failedReels).toHaveLength(1);
    expect(first.failedReels[0]?.reelId).toBe('r1');
    expect(db.select().from(reels).where(eq(reels.id, 'r1')).get()?.lastSyncedAt).toBeNull();

    // Next cycle 5 min later: r1 must be retried, r2 can be skipped.
    calledPaths.length = 0;
    failR1 = false;
    currentTime = new Date('2026-01-03T10:05:00.000Z');
    const second = await runPollCycle({
      db,
      client,
      igUserId: IG_USER_ID,
      ownUsername: OWN_USERNAME,
      state,
      now: () => currentTime,
    });
    expect(second.fullSweep).toBe(false);
    expect(second.reelsSynced).toBe(1);
    expect(second.reelsSkippedUnchanged).toBe(1);
    expect(second.failedReels).toHaveLength(0);
    expect(calledPaths.some((path) => path.includes('/r1/comments'))).toBe(true);
    expect(calledPaths.some((path) => path.includes('/r2/comments'))).toBe(false);
    expect(state.failedReelIds.size).toBe(0);

    // Cycle 3: both unchanged and r1 succeeded -> both skipped.
    calledPaths.length = 0;
    currentTime = new Date('2026-01-03T10:10:00.000Z');
    const third = await runPollCycle({
      db,
      client,
      igUserId: IG_USER_ID,
      ownUsername: OWN_USERNAME,
      state,
      now: () => currentTime,
    });
    expect(third.reelsSynced).toBe(0);
    expect(third.reelsSkippedUnchanged).toBe(2);
  });

  it('keeps previous commentsCount on failure so fast-path still retries even with fresh state', async () => {
    db.insert(reels)
      .values({
        id: 'r1',
        commentsCount: 2,
        tracked: true,
        lastSyncedAt: new Date('2026-01-03T09:00:00.000Z'),
      })
      .run();

    const { client } = makeClient((url) => {
      if (url.pathname.endsWith(`/${IG_USER_ID}/media`)) {
        return jsonResponse({ data: [reelMedia('r1', 5)] });
      }
      return jsonResponse({ error: { code: 100, message: 'Boom' } }, 400);
    });

    await runPollCycle({
      db,
      client,
      igUserId: IG_USER_ID,
      ownUsername: OWN_USERNAME,
      state: createPollerState(),
    });

    expect(db.select().from(reels).where(eq(reels.id, 'r1')).get()?.commentsCount).toBe(2);
  });

  it('saves newly discovered reels with tracked=false when auto_discover is off', async () => {
    db.insert(settings).values({ key: 'auto_discover', value: false }).run();
    db.insert(reels).values({ id: 'r-existing', commentsCount: 0, tracked: true }).run();

    const { client, calledPaths } = makeClient((url) => {
      if (url.pathname.endsWith(`/${IG_USER_ID}/media`)) {
        return jsonResponse({
          data: [reelMedia('r-existing', 0), reelMedia('r-brand-new', 4)],
        });
      }
      if (url.pathname.endsWith('/r-existing/comments')) {
        return jsonResponse({ data: [] });
      }
      throw new Error(`Unexpected path: ${url.pathname}`);
    });

    const result = await runPollCycle({
      db,
      client,
      igUserId: IG_USER_ID,
      ownUsername: OWN_USERNAME,
      state: createPollerState(),
    });

    expect(result.newReels).toBe(1);
    expect(db.select().from(reels).where(eq(reels.id, 'r-brand-new')).get()?.tracked).toBe(false);
    // Existing tracked reel stays tracked.
    expect(db.select().from(reels).where(eq(reels.id, 'r-existing')).get()?.tracked).toBe(true);
    expect(calledPaths.some((path) => path.includes('/r-brand-new/comments'))).toBe(false);
  });

  it('stores publishedAt from reel timestamp and skips new & existing comments already answered by IG_USERNAME', async () => {
    db.insert(reels).values({ id: 'r1', commentsCount: 1, tracked: true }).run();
    const statuses = ['pending', 'queued', 'needs_review', 'unmatched', 'failed', 'replied', 'sending'] as const;
    for (const status of statuses) {
      db.insert(comments)
        .values({
          id: `c-${status}`,
          reelId: 'r1',
          username: 'buyer',
          text: 'price?',
          commentedAt: new Date('2026-01-01T00:00:00.000Z'),
          status,
        })
        .run();
    }

    const publishedIso = '2026-02-14T15:30:00+0000';
    const { client } = makeClient((url) => {
      if (url.pathname.endsWith(`/${IG_USER_ID}/media`)) {
        return jsonResponse({
          data: [reelMedia('r1', 10, { timestamp: publishedIso })],
        });
      }
      if (url.pathname.endsWith('/r1/comments')) {
        return jsonResponse({
          data: [
            ...statuses.map((status) => ({
              id: `c-${status}`,
              text: 'price?',
              username: 'buyer',
              timestamp: '2026-01-01T00:00:00+0000',
              replies: { data: [{ id: `rep-${status}`, username: 'myshop' }] },
            })),
            {
              id: 'c-new-answered',
              text: 'details?',
              username: 'alice',
              timestamp: '2026-01-02T00:00:00+0000',
              replies: {
                data: [{ id: 'other-rep', username: 'friend' }],
                paging: { next: 'https://graph.facebook.com/v21.0/c-new-answered/replies?after=p2' },
              },
            },
          ],
        });
      }
      if (url.pathname.endsWith('/c-new-answered/replies')) {
        return jsonResponse({
          data: [{ id: 'own-rep', username: 'MYSHOP' }],
        });
      }
      throw new Error(`Unexpected path: ${url.pathname}`);
    });

    const result = await runPollCycle({
      db,
      client,
      igUserId: IG_USER_ID,
      ownUsername: OWN_USERNAME,
      state: createPollerState(),
    });

    expect(result.skippedAlreadyReplied).toBe(6); // 5 skippable existing + 1 new
    expect(result.newComments).toBe(0);

    const savedReel = db.select().from(reels).where(eq(reels.id, 'r1')).get();
    expect(savedReel?.publishedAt?.getTime()).toBe(new Date(publishedIso).getTime());

    for (const status of ['pending', 'queued', 'needs_review', 'unmatched', 'failed'] as const) {
      const row = db.select().from(comments).where(eq(comments.id, `c-${status}`)).get();
      expect(row?.status).toBe('skipped');
      expect(row?.error).toBe(ALREADY_REPLIED_REASON);
    }

    const newAnswered = db.select().from(comments).where(eq(comments.id, 'c-new-answered')).get();
    expect(newAnswered?.status).toBe('skipped');
    expect(newAnswered?.error).toBe(ALREADY_REPLIED_REASON);

    // replied and sending must NOT be overwritten.
    expect(db.select().from(comments).where(eq(comments.id, 'c-replied')).get()?.status).toBe('replied');
    expect(db.select().from(comments).where(eq(comments.id, 'c-sending')).get()?.status).toBe('sending');
  });

  it('paginates comments, skips own username case-insensitively, inserts oldest first, and preserves existing rows', async () => {
    db.insert(reels).values({ id: 'r1', commentsCount: 3, tracked: true }).run();
    db.insert(comments)
      .values({
        id: 'c-existing',
        reelId: 'r1',
        username: 'bob',
        text: 'Already replied',
        commentedAt: new Date('2026-01-01T08:00:00.000Z'),
        status: 'replied',
      })
      .run();

    const { client } = makeClient((url) => {
      if (url.pathname.endsWith(`/${IG_USER_ID}/media`)) {
        return jsonResponse({ data: [reelMedia('r1', 4)] });
      }
      if (url.pathname.endsWith('/r1/comments') && !url.searchParams.has('after')) {
        return jsonResponse({
          data: [
            {
              id: 'c-newer',
              text: 'Second',
              username: 'carol',
              timestamp: '2026-01-01T10:00:00+0000',
            },
            {
              id: 'c-own',
              text: 'DM sent!',
              username: ' myshop ',
              timestamp: '2026-01-01T09:30:00+0000',
            },
          ],
          paging: {
            next: 'https://graph.facebook.com/v27.0/r1/comments?after=p2',
          },
        });
      }
      if (url.pathname.endsWith('/r1/comments') && url.searchParams.get('after') === 'p2') {
        return jsonResponse({
          data: [
            {
              id: 'c-older',
              text: 'First',
              username: 'alice',
              timestamp: '2026-01-01T07:00:00+0000',
            },
            {
              id: 'c-existing',
              text: 'Already replied',
              username: 'bob',
              timestamp: '2026-01-01T08:00:00+0000',
            },
          ],
        });
      }
      throw new Error(`Unexpected path: ${url.pathname}`);
    });

    const result = await runPollCycle({
      db,
      client,
      igUserId: IG_USER_ID,
      ownUsername: OWN_USERNAME,
    });

    expect(result).toEqual({
      fullSweep: true,
      reelsDiscovered: 1,
      newReels: 0,
      reelsSynced: 1,
      reelsSkippedUnchanged: 0,
      newComments: 2,
      skippedOwnComments: 1,
      skippedAlreadyReplied: 0,
      existingComments: 1,
      failedReels: [],
    });

    const rows = db.select().from(comments).all();
    expect(rows.map((row) => row.id)).toEqual(['c-existing', 'c-older', 'c-newer']);
    expect(rows.find((row) => row.id === 'c-existing')?.status).toBe('replied');
    expect(rows.find((row) => row.id === 'c-older')?.status).toBe('pending');
    expect(rows.find((row) => row.id === 'c-newer')?.status).toBe('pending');
  });

  it('continues syncing other reels when one reel fails with a non-fatal error', async () => {
    const { client } = makeClient((url) => {
      if (url.pathname.endsWith(`/${IG_USER_ID}/media`)) {
        return jsonResponse({
          data: [reelMedia('r-fail', 1), reelMedia('r-ok', 1)],
        });
      }
      if (url.pathname.endsWith('/r-fail/comments')) {
        return jsonResponse({ error: { code: 100, message: 'Temporary reel issue' } }, 400);
      }
      if (url.pathname.endsWith('/r-ok/comments')) {
        return jsonResponse({
          data: [
            { id: 'c-ok', text: 'Info', username: 'dave', timestamp: '2026-01-02T10:00:00+0000' },
          ],
        });
      }
      throw new Error(`Unexpected path: ${url.pathname}`);
    });

    const result = await runPollCycle({
      db,
      client,
      igUserId: IG_USER_ID,
      ownUsername: OWN_USERNAME,
    });

    expect(result.reelsSynced).toBe(1);
    expect(result.newComments).toBe(1);
    expect(result.failedReels).toHaveLength(1);
    expect(result.failedReels[0]?.reelId).toBe('r-fail');

    expect(db.select().from(reels).where(eq(reels.id, 'r-fail')).get()?.lastSyncedAt).toBeNull();
    expect(db.select().from(reels).where(eq(reels.id, 'r-ok')).get()?.lastSyncedAt).not.toBeNull();

    const eventRows = db.select().from(events).all();
    expect(eventRows).toHaveLength(2);
    const errorEvent = eventRows.find((e) => e.level === 'error');
    const infoEvent = eventRows.find((e) => e.level === 'info');
    expect(errorEvent?.message).toContain('r-fail');
    expect(infoEvent?.message).toContain('1 fetched, 0 already answered, 1 new.');
  });

  it('logs per-reel sync counts including caption, already answered, new, and own comments', async () => {
    const { client } = makeClient((url) => {
      if (url.pathname.endsWith(`/${IG_USER_ID}/media`)) {
        return jsonResponse({
          data: [reelMedia('r-cap', 3, { caption: 'Clinic website launch reel' })],
        });
      }
      if (url.pathname.endsWith('/r-cap/comments')) {
        return jsonResponse({
          data: [
            {
              id: 'c-own',
              text: 'Thanks all!',
              username: 'myshop',
              timestamp: '2026-01-02T09:00:00+0000',
            },
            {
              id: 'c-answered',
              text: 'Price?',
              username: 'alice',
              timestamp: '2026-01-02T09:05:00+0000',
              replies: { data: [{ id: 'rep-1', username: 'MyShop' }] },
            },
            {
              id: 'c-new',
              text: 'Interested',
              username: 'bob',
              timestamp: '2026-01-02T09:10:00+0000',
            },
          ],
        });
      }
      throw new Error(`Unexpected path: ${url.pathname}`);
    });

    await runPollCycle({
      db,
      client,
      igUserId: IG_USER_ID,
      ownUsername: OWN_USERNAME,
    });

    const eventRows = db.select().from(events).all();
    expect(eventRows).toHaveLength(1);
    expect(eventRows[0]?.level).toBe('info');
    expect(eventRows[0]?.message).toBe(
      'Synced "Clinic website launch reel": 3 fetched, 1 already answered, 1 new, 1 own.',
    );
  });

  it.each([
    { code: 4, errorClass: InstagramRateLimitError, name: 'rate limit' },
    { code: 368, errorClass: InstagramActionBlockError, name: 'action block' },
    { code: 190, errorClass: InstagramTokenError, name: 'token invalid' },
  ])('aborts entire cycle, leaves lastFullSweepAt unset, and re-throws on $name (code $code)', async ({ code, errorClass }) => {
    const state = createPollerState();
    const { client, calledPaths } = makeClient((url) => {
      if (url.pathname.endsWith(`/${IG_USER_ID}/media`)) {
        return jsonResponse({
          data: [reelMedia('r1', 1), reelMedia('r2', 1)],
        });
      }
      if (url.pathname.endsWith('/r1/comments')) {
        return jsonResponse({ error: { code, message: 'Stop everything' } }, 400);
      }
      return jsonResponse({ data: [] });
    });

    await expect(
      runPollCycle({
        db,
        client,
        igUserId: IG_USER_ID,
        ownUsername: OWN_USERNAME,
        state,
      }),
    ).rejects.toThrow(errorClass);

    expect(calledPaths.some((path) => path.includes('/r2/comments'))).toBe(false);
    expect(state.lastFullSweepAt).toBeNull();
    expect(state.failedReelIds.has('r1')).toBe(true);
  });

  it('propagates fatal error during media discovery', async () => {
    const { client } = makeClient(() =>
      jsonResponse({ error: { code: 190, message: 'Expired' } }, 401),
    );

    await expect(
      runPollCycle({
        db,
        client,
        igUserId: IG_USER_ID,
        ownUsername: OWN_USERNAME,
      }),
    ).rejects.toThrow(InstagramTokenError);
  });
});
