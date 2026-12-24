import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb, DRY_RUN_DB_PATH, PROD_DB_PATH, resolveDbPath, type Db } from '../src/db/client.js';
import { comments, reels, rules, settings, variations } from '../src/db/schema.js';
import { getEngineState } from '../src/engine/cooldown.js';
import {
  dispatchNextComment,
  matchPendingComments,
  rematchUnmatchedComments,
  resolveSendingComments,
  sendManualReply,
} from '../src/engine/dispatcher.js';
import { createInstagramClient, type FetchFn } from '../src/instagram/client.js';
import { ALREADY_REPLIED_REASON } from '../src/shared/types.js';

const FAKE_TOKEN = 'EAA_FAKE_DISPATCH_TOKEN';
const API_VERSION = 'v21.0';
const OWN_USERNAME = 'MyShop';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeClient(handler: (url: URL, init?: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ method: string; url: URL; body: string }> = [];
  const fetchFn: FetchFn = async (input, init) => {
    const raw =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw);
    calls.push({
      method: init?.method ?? 'GET',
      url,
      body: typeof init?.body === 'string' ? init.body : '',
    });
    return handler(url, init);
  };
  return {
    client: createInstagramClient({ accessToken: FAKE_TOKEN, apiVersion: API_VERSION, fetchFn }),
    calls,
  };
}

function seedBasicRule(db: Db, variationTexts: string[]) {
  db.insert(reels).values({ id: 'r1', tracked: true }).run();
  const insertedRule = db
    .insert(rules)
    .values({
      name: 'Default',
      reelId: null,
      matchType: 'any',
      keywords: [],
      enabled: true,
    })
    .returning()
    .get();

  variationTexts.forEach((text, index) => {
    db.insert(variations)
      .values({
        ruleId: insertedRule.id,
        text,
        position: index,
        enabled: true,
      })
      .run();
  });

  return insertedRule;
}

describe('resolveDbPath', () => {
  it('routes DRY_RUN to data/dry-run.db separate from data/app.db', () => {
    expect(resolveDbPath(true)).toBe(DRY_RUN_DB_PATH);
    expect(resolveDbPath(true).replace(/\\/g, '/')).toMatch(/data\/dry-run\.db$/);
    expect(resolveDbPath(false)).toBe(PROD_DB_PATH);
    expect(resolveDbPath(true)).not.toBe(resolveDbPath(false));
  });
});

describe('matchPendingComments and rematchUnmatchedComments', () => {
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

  it('matches pending comments and later rematches unmatched comments after rules change', () => {
    db.insert(reels).values({ id: 'r1', tracked: true }).run();
    const rule = db
      .insert(rules)
      .values({ name: 'Price', reelId: 'r1', matchType: 'keywords', keywords: ['price'], enabled: true })
      .returning()
      .get();

    db.insert(comments)
      .values([
        {
          id: 'c1',
          reelId: 'r1',
          username: 'u1',
          text: 'price?',
          commentedAt: new Date('2026-01-01T00:00:00.000Z'),
          status: 'pending',
        },
        {
          id: 'c2',
          reelId: 'r1',
          username: 'u2',
          text: 'prxze',
          commentedAt: new Date('2026-01-01T00:01:00.000Z'),
          status: 'pending',
        },
        {
          id: 'c3',
          reelId: 'r1',
          username: 'u3',
          text: 'size chart?',
          commentedAt: new Date('2026-01-01T00:02:00.000Z'),
          status: 'pending',
        },
      ])
      .run();

    const first = matchPendingComments(db);
    expect(first).toEqual({ processed: 3, queued: 1, needsReview: 1, unmatched: 1 });
    expect(db.select().from(comments).where(eq(comments.id, 'c1')).get()?.matchedRuleId).toBe(rule.id);
    expect(db.select().from(comments).where(eq(comments.id, 'c2')).get()?.status).toBe('needs_review');
    expect(db.select().from(comments).where(eq(comments.id, 'c2')).get()?.matchedKeyword).toBe('price');
    expect(db.select().from(comments).where(eq(comments.id, 'c2')).get()?.matchDistance).toBe(2);
    expect(db.select().from(comments).where(eq(comments.id, 'c3')).get()?.status).toBe('unmatched');

    // Add a new rule matching c3 and rematch unmatched only.
    const sizeRule = db
      .insert(rules)
      .values({ name: 'Size', reelId: 'r1', matchType: 'keywords', keywords: ['size'], enabled: true })
      .returning()
      .get();

    const rematch = rematchUnmatchedComments(db);
    expect(rematch).toEqual({ processed: 1, queued: 1, needsReview: 0, unmatched: 0 });
    expect(db.select().from(comments).where(eq(comments.id, 'c3')).get()?.status).toBe('queued');
    expect(db.select().from(comments).where(eq(comments.id, 'c3')).get()?.matchedRuleId).toBe(sizeRule.id);
    // c2 remains needs_review.
    expect(db.select().from(comments).where(eq(comments.id, 'c2')).get()?.status).toBe('needs_review');
  });
});

describe('dispatcher', () => {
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

  it('marks comment sending and advances rr_index in DB BEFORE calling the reply API', async () => {
    const rule = seedBasicRule(db, ['Reply A', 'Reply B']);
    db.insert(comments)
      .values([
        {
          id: 'c1',
          reelId: 'r1',
          username: 'buyer1',
          text: 'info',
          commentedAt: new Date('2026-01-01T00:00:00.000Z'),
          status: 'queued',
          matchedRuleId: rule.id,
        },
        {
          id: 'c2',
          reelId: 'r1',
          username: 'buyer2',
          text: 'info',
          commentedAt: new Date('2026-01-01T00:01:00.000Z'),
          status: 'queued',
          matchedRuleId: rule.id,
        },
      ])
      .run();

    let statusDuringApiCall: string | undefined;
    let rrIndexDuringApiCall: number | undefined;
    const { client, calls } = makeClient((url, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return jsonResponse({ data: [] });
      }
      if (url.pathname.endsWith('/c1/replies')) {
        statusDuringApiCall = db.select().from(comments).where(eq(comments.id, 'c1')).get()?.status;
        rrIndexDuringApiCall = db.select().from(rules).where(eq(rules.id, rule.id)).get()?.rrIndex;
        return jsonResponse({ id: 'rep-1' });
      }
      return jsonResponse({ id: 'rep-2' });
    });

    const first = await dispatchNextComment({ db, client, ownUsername: OWN_USERNAME, dryRun: false });
    expect(first.kind).toBe('replied');
    expect(statusDuringApiCall).toBe('sending');
    expect(rrIndexDuringApiCall).toBe(1);

    const second = await dispatchNextComment({ db, client, ownUsername: OWN_USERNAME, dryRun: false });
    expect(second.kind).toBe('replied');
    expect(db.select().from(rules).where(eq(rules.id, rule.id)).get()?.rrIndex).toBe(0);
    const postCalls = calls.filter((c) => c.method === 'POST');
    expect(new URLSearchParams(postCalls[0]?.body).get('message')).toBe('Reply A');
    expect(new URLSearchParams(postCalls[1]?.body).get('message')).toBe('Reply B');
  });

  it('re-validates reply text just before sending and refuses phone numbers or links without advancing rr_index', async () => {
    const rule = seedBasicRule(db, ['Call me at 9876543210', 'Check https://example.com']);
    db.insert(comments)
      .values({
        id: 'c1',
        reelId: 'r1',
        username: 'buyer',
        text: 'info',
        commentedAt: new Date('2026-01-01T00:00:00.000Z'),
        status: 'queued',
        matchedRuleId: rule.id,
      })
      .run();

    const { client, calls } = makeClient((_url, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return jsonResponse({ data: [] });
      }
      return jsonResponse({ id: 'should-not-send' });
    });
    const res = await dispatchNextComment({ db, client, ownUsername: OWN_USERNAME, dryRun: false });

    expect(res.kind).toBe('failed');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    expect(db.select().from(comments).where(eq(comments.id, 'c1')).get()?.status).toBe('failed');
    expect(db.select().from(rules).where(eq(rules.id, rule.id)).get()?.rrIndex).toBe(0);
  });

  it('in DRY_RUN mode still checks replies before sending, never posts a reply, and simulates reply when unanswered', async () => {
    const rule = seedBasicRule(db, ['Please DM us!']);
    db.insert(comments)
      .values({
        id: 'c1',
        reelId: 'r1',
        username: 'buyer',
        text: 'info',
        commentedAt: new Date('2026-01-01T00:00:00.000Z'),
        status: 'queued',
        matchedRuleId: rule.id,
      })
      .run();

    const { client, calls } = makeClient((_url, init) => {
      if ((init?.method ?? 'GET') === 'POST') {
        throw new Error('DRY_RUN must not send reply POST');
      }
      return jsonResponse({ data: [] });
    });
    const res = await dispatchNextComment({ db, client, ownUsername: OWN_USERNAME, dryRun: true });
    expect(res.kind).toBe('replied');
    if (res.kind === 'replied') {
      expect(res.dryRun).toBe(true);
    }
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(1);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it.each([false, true])('skips already-answered comment before sending (dryRun=%s) without advancing rr_index', async (dryRun) => {
    const rule = seedBasicRule(db, ['Reply A', 'Reply B']);
    db.insert(comments)
      .values({
        id: 'c-answered',
        reelId: 'r1',
        username: 'buyer',
        text: 'info',
        commentedAt: new Date('2026-01-01T00:00:00.000Z'),
        status: 'queued',
        matchedRuleId: rule.id,
      })
      .run();

    const { client, calls } = makeClient((_url, init) => {
      if ((init?.method ?? 'GET') === 'POST') {
        throw new Error('Must not POST to an already-answered comment');
      }
      return jsonResponse({
        data: [{ id: 'manual-rep', text: 'Replied manually', username: 'myshop', timestamp: '2026-01-01T00:05:00+0000' }],
      });
    });

    const res = await dispatchNextComment({ db, client, ownUsername: OWN_USERNAME, dryRun });
    expect(res).toEqual({
      kind: 'skipped',
      commentId: 'c-answered',
      reason: ALREADY_REPLIED_REASON,
    });
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    const saved = db.select().from(comments).where(eq(comments.id, 'c-answered')).get();
    expect(saved?.status).toBe('skipped');
    expect(saved?.error).toBe(ALREADY_REPLIED_REASON);
    expect(db.select().from(rules).where(eq(rules.id, rule.id)).get()?.rrIndex).toBe(0);
  });

  it.each([false, true])('treats network/temporary/timeout pre-send check errors as system-wide connection_error without incrementing attempts or failing comments (dryRun=%s)', async (dryRun) => {
    const rule = seedBasicRule(db, ['Reply A']);
    db.insert(comments)
      .values({
        id: 'c-check-fail',
        reelId: 'r1',
        username: 'buyer',
        text: 'info',
        commentedAt: new Date('2026-01-01T00:00:00.000Z'),
        status: 'queued',
        matchedRuleId: rule.id,
      })
      .run();

    const { client, calls } = makeClient(() => {
      throw new TypeError('temporary lookup outage');
    });

    const res = await dispatchNextComment({ db, client, ownUsername: OWN_USERNAME, dryRun });
    expect(res.kind).toBe('connection_error');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    const saved = db.select().from(comments).where(eq(comments.id, 'c-check-fail')).get();
    expect(saved?.status).toBe('queued');
    expect(saved?.attempts).toBe(0);
    expect(db.select().from(rules).where(eq(rules.id, rule.id)).get()?.rrIndex).toBe(0);
  });

  it('respects daily_cap and skips own username', async () => {
    const rule = seedBasicRule(db, ['DM us!']);
    const now = new Date('2026-01-01T10:00:00.000Z');
    db.insert(settings).values({ key: 'daily_cap', value: 1 }).run();
    db.insert(comments)
      .values([
        {
          id: 'c-own',
          reelId: 'r1',
          username: ' myshop ',
          text: 'hi',
          commentedAt: new Date('2026-01-01T08:00:00.000Z'),
          status: 'queued',
          matchedRuleId: rule.id,
        },
        {
          id: 'c-done',
          reelId: 'r1',
          username: 'alice',
          text: 'hi',
          commentedAt: new Date('2026-01-01T07:00:00.000Z'),
          status: 'replied',
          repliedAt: new Date('2026-01-01T09:00:00.000Z'),
          matchedRuleId: rule.id,
        },
      ])
      .run();

    const { client } = makeClient(() => jsonResponse({ id: 'rep-1' }));
    const capped = await dispatchNextComment({
      db,
      client,
      ownUsername: OWN_USERNAME,
      dryRun: false,
      now: () => now,
    });
    expect(capped.kind).toBe('daily_cap_reached');

    db.update(settings).set({ value: null }).where(eq(settings.key, 'daily_cap')).run();
    const skipped = await dispatchNextComment({
      db,
      client,
      ownUsername: OWN_USERNAME,
      dryRun: false,
      now: () => now,
    });
    expect(skipped.kind).toBe('skipped');
  });

  it.each([4, 17, 32, 613, 80002])('handles rate limit code %i by entering cooldown and re-queueing without burning attempts', async (code) => {
    const rule = seedBasicRule(db, ['DM us!']);
    db.insert(comments)
      .values({
        id: 'c1',
        reelId: 'r1',
        username: 'buyer',
        text: 'info',
        commentedAt: new Date('2026-01-01T00:00:00.000Z'),
        status: 'queued',
        matchedRuleId: rule.id,
      })
      .run();

    const { client } = makeClient((_url, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return jsonResponse({ data: [] });
      }
      return jsonResponse({ error: { code, message: 'Rate limited' } }, 400);
    });
    const res = await dispatchNextComment({
      db,
      client,
      ownUsername: OWN_USERNAME,
      dryRun: false,
      now: () => new Date('2026-01-01T10:00:00.000Z'),
    });

    expect(res.kind).toBe('cooldown');
    expect(getEngineState(db).status).toBe('cooldown');
    expect(getEngineState(db).gapMultiplier).toBe(1.5);
    const c1 = db.select().from(comments).where(eq(comments.id, 'c1')).get();
    expect(c1?.status).toBe('queued');
    expect(c1?.attempts).toBe(0);
  });

  it('handles action block (368) with no auto-resume and token error (190) by pausing', async () => {
    const rule = seedBasicRule(db, ['DM us!']);
    db.insert(comments)
      .values({
        id: 'c1',
        reelId: 'r1',
        username: 'buyer',
        text: 'info',
        commentedAt: new Date('2026-01-01T00:00:00.000Z'),
        status: 'queued',
        matchedRuleId: rule.id,
      })
      .run();

    const blockClient = makeClient((_url, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return jsonResponse({ data: [] });
      }
      return jsonResponse({ error: { code: 368, message: 'Action blocked' } }, 400);
    }).client;
    const blocked = await dispatchNextComment({ db, client: blockClient, ownUsername: OWN_USERNAME, dryRun: false });
    expect(blocked.kind).toBe('blocked');
    expect(getEngineState(db).status).toBe('blocked');
    expect(getEngineState(db).pausedUntil).toBeNull();
    expect(db.select().from(comments).where(eq(comments.id, 'c1')).get()?.status).toBe('queued');

    const tokenClient = makeClient((_url, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return jsonResponse({ data: [] });
      }
      return jsonResponse({ error: { code: 190, message: 'Token expired' } }, 401);
    }).client;
    const paused = await dispatchNextComment({ db, client: tokenClient, ownUsername: OWN_USERNAME, dryRun: false });
    expect(paused.kind).toBe('token_error');
    expect(getEngineState(db).status).toBe('paused');
    expect(getEngineState(db).pausedUntil).toBeNull();
  });

  it('on network error: marks replied if reply lookup finds own reply; leaves sending if lookup fails; retries only if absent', async () => {
    const rule = seedBasicRule(db, ['DM us!']);
    const insertComment = (id: string, attempts = 0) =>
      db
        .insert(comments)
        .values({
          id,
          reelId: 'r1',
          username: 'buyer',
          text: 'info',
          commentedAt: new Date('2026-01-01T00:00:00.000Z'),
          status: 'queued',
          matchedRuleId: rule.id,
          attempts,
        })
        .run();

    // Case 1: POST failed with network error, but reply WAS published.
    insertComment('c-published');
    let publishedLookupCalls = 0;
    const publishedClient = makeClient((_url, init) => {
      if (init?.method === 'POST') {
        throw new TypeError('socket hang up');
      }
      publishedLookupCalls += 1;
      // First GET is the pre-send check (not answered yet); second GET is post-error verification (found!).
      if (publishedLookupCalls === 1) {
        return jsonResponse({ data: [] });
      }
      return jsonResponse({
        data: [{ id: 'rep-found', text: 'DM us!', username: 'myshop', timestamp: '2026-01-01T10:01:00+0000' }],
      });
    }).client;
    const r1 = await dispatchNextComment({ db, client: publishedClient, ownUsername: OWN_USERNAME, dryRun: false });
    expect(r1.kind).toBe('replied');
    if (r1.kind === 'replied') {
      expect(r1.recovered).toBe(true);
      expect(r1.replyId).toBe('rep-found');
    }
    expect(db.select().from(comments).where(eq(comments.id, 'c-published')).get()?.status).toBe('replied');

    // Case 2: POST failed AND post-error reply lookup failed -> MUST stay `sending`.
    insertComment('c-uncertain');
    let uncertainLookupCalls = 0;
    const uncertainClient = makeClient((_url, init) => {
      if (init?.method === 'POST') {
        throw new TypeError('network down');
      }
      uncertainLookupCalls += 1;
      if (uncertainLookupCalls === 1) {
        return jsonResponse({ data: [] });
      }
      throw new TypeError('network down');
    }).client;
    const r2 = await dispatchNextComment({ db, client: uncertainClient, ownUsername: OWN_USERNAME, dryRun: false });
    expect(r2.kind).toBe('uncertain');
    expect(db.select().from(comments).where(eq(comments.id, 'c-uncertain')).get()?.status).toBe('sending');

    // Clear c-uncertain so c-absent is oldest queued.
    db.update(comments).set({ status: 'skipped' }).where(eq(comments.id, 'c-uncertain')).run();

    // Case 3: POST failed with code 1, lookup confirms absent -> retry_scheduled; at attempt 3 -> failed.
    insertComment('c-absent', 0);
    const absentClient = makeClient((_url, init) => {
      if (init?.method === 'POST') {
        return jsonResponse({ error: { code: 1, message: 'Temporary error' } }, 500);
      }
      return jsonResponse({ data: [] });
    }).client;
    const r3 = await dispatchNextComment({ db, client: absentClient, ownUsername: OWN_USERNAME, dryRun: false });
    expect(r3.kind).toBe('retry_scheduled');
    expect(db.select().from(comments).where(eq(comments.id, 'c-absent')).get()?.status).toBe('queued');

    db.update(comments).set({ attempts: 2 }).where(eq(comments.id, 'c-absent')).run();
    const r4 = await dispatchNextComment({ db, client: absentClient, ownUsername: OWN_USERNAME, dryRun: false });
    expect(r4.kind).toBe('failed');
    expect(db.select().from(comments).where(eq(comments.id, 'c-absent')).get()?.status).toBe('failed');
  });

  it('resolveSendingComments reconciles crash leftovers: found -> replied, absent -> queued, failed lookup -> stays sending', async () => {
    const rule = seedBasicRule(db, ['DM us!']);
    db.insert(comments)
      .values([
        {
          id: 's-found',
          reelId: 'r1',
          username: 'u1',
          text: 'hi',
          commentedAt: new Date('2026-01-01T00:00:00.000Z'),
          status: 'sending',
          matchedRuleId: rule.id,
          attempts: 1,
        },
        {
          id: 's-absent',
          reelId: 'r1',
          username: 'u2',
          text: 'hi',
          commentedAt: new Date('2026-01-01T00:01:00.000Z'),
          status: 'sending',
          matchedRuleId: rule.id,
          attempts: 1,
        },
        {
          id: 's-err',
          reelId: 'r1',
          username: 'u3',
          text: 'hi',
          commentedAt: new Date('2026-01-01T00:02:00.000Z'),
          status: 'sending',
          matchedRuleId: rule.id,
          attempts: 1,
        },
      ])
      .run();

    const { client } = makeClient((url) => {
      if (url.pathname.includes('/s-found/replies')) {
        return jsonResponse({
          data: [{ id: 'r-ok', text: 'DM us!', username: 'MYSHOP', timestamp: '2026-01-01T00:05:00+0000' }],
        });
      }
      if (url.pathname.includes('/s-absent/replies')) {
        return jsonResponse({ data: [] });
      }
      throw new TypeError('Lookup offline');
    });

    const summary = await resolveSendingComments({
      db,
      client,
      ownUsername: OWN_USERNAME,
      dryRun: false,
    });
    expect(summary).toEqual({
      resolvedReplied: 1,
      requeued: 1,
      failed: 0,
      stillSending: 1,
      fatalStatus: null,
    });
    expect(db.select().from(comments).where(eq(comments.id, 's-found')).get()?.status).toBe('replied');
    expect(db.select().from(comments).where(eq(comments.id, 's-absent')).get()?.status).toBe('queued');
    expect(db.select().from(comments).where(eq(comments.id, 's-err')).get()?.status).toBe('sending');
  });

  it('prevents head-of-line blocking on comment-specific API errors without using up send attempts', async () => {
    const rule = seedBasicRule(db, ['DM us!']);
    db.insert(comments)
      .values([
        {
          id: 'c-deleted',
          reelId: 'r1',
          username: 'u1',
          text: 'info',
          commentedAt: new Date('2026-01-01T00:00:00.000Z'),
          status: 'queued',
          matchedRuleId: rule.id,
        },
        {
          id: 'c-healthy',
          reelId: 'r1',
          username: 'u2',
          text: 'info',
          commentedAt: new Date('2026-01-01T00:01:00.000Z'),
          status: 'queued',
          matchedRuleId: rule.id,
        },
      ])
      .run();

    let clockMs = new Date('2026-01-01T10:00:00.000Z').getTime();
    const { client, calls } = makeClient((url, init) => {
      if (url.pathname.includes('/c-deleted/replies')) {
        return jsonResponse({ error: { code: 100, message: 'Object does not exist' } }, 400);
      }
      if (url.pathname.includes('/c-healthy/replies') && (init?.method ?? 'GET') === 'GET') {
        return jsonResponse({ data: [] });
      }
      if (url.pathname.includes('/c-healthy/replies') && init?.method === 'POST') {
        return jsonResponse({ id: 'rep-healthy' });
      }
      throw new Error(`Unexpected call: ${url.pathname}`);
    });

    const checkBackoffMap = new Map<string, { attempts: number; nextAttemptAt: number }>();

    // Attempt 1 on c-deleted fails check -> separate check counter = 1, send attempts stays 0!
    const step1 = await dispatchNextComment({
      db,
      client,
      ownUsername: OWN_USERNAME,
      dryRun: false,
      now: () => new Date(clockMs),
      checkBackoffMap,
    });
    expect(step1.kind).toBe('check_failed');
    expect(db.select().from(comments).where(eq(comments.id, 'c-deleted')).get()?.attempts).toBe(0);
    expect(db.select().from(comments).where(eq(comments.id, 'c-deleted')).get()?.status).toBe('queued');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);

    // Immediately after, c-deleted is backed off so dispatcher MUST move on and send c-healthy!
    const step2 = await dispatchNextComment({
      db,
      client,
      ownUsername: OWN_USERNAME,
      dryRun: false,
      now: () => new Date(clockMs),
      checkBackoffMap,
    });
    expect(step2.kind).toBe('replied');
    if (step2.kind === 'replied') {
      expect(step2.commentId).toBe('c-healthy');
    }
    expect(db.select().from(comments).where(eq(comments.id, 'c-healthy')).get()?.status).toBe('replied');

    // Advance past backoff 1 (30s) -> check attempt 2 fails, send attempts still 0.
    clockMs += 31_000;
    const step3 = await dispatchNextComment({
      db,
      client,
      ownUsername: OWN_USERNAME,
      dryRun: false,
      now: () => new Date(clockMs),
      checkBackoffMap,
    });
    expect(step3.kind).toBe('check_failed');
    expect(db.select().from(comments).where(eq(comments.id, 'c-deleted')).get()?.attempts).toBe(0);

    // Advance past backoff 2 (60s) -> check attempt 3 fails -> marked failed with send attempts still 0!
    clockMs += 61_000;
    const step4 = await dispatchNextComment({
      db,
      client,
      ownUsername: OWN_USERNAME,
      dryRun: false,
      now: () => new Date(clockMs),
      checkBackoffMap,
    });
    expect(step4.kind).toBe('failed');
    const deletedRow = db.select().from(comments).where(eq(comments.id, 'c-deleted')).get();
    expect(deletedRow?.status).toBe('failed');
    expect(deletedRow?.attempts).toBe(0);
    expect(calls.filter((c) => c.url.pathname.includes('/c-deleted/') && c.method === 'POST')).toHaveLength(0);
  });

  it('pre-send check failures before an eventual success do not reduce the 3 real send attempts', async () => {
    const rule = seedBasicRule(db, ['DM us!']);
    db.insert(comments)
      .values({
        id: 'c-flaky-then-ok',
        reelId: 'r1',
        username: 'u1',
        text: 'info',
        commentedAt: new Date('2026-01-01T00:00:00.000Z'),
        status: 'queued',
        matchedRuleId: rule.id,
      })
      .run();

    let clockMs = new Date('2026-01-01T10:00:00.000Z').getTime();
    let getCalls = 0;
    let postCalls = 0;
    const { client } = makeClient((_url, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        getCalls += 1;
        // First 2 pre-send checks fail with code 100; later checks succeed.
        if (getCalls <= 2) {
          return jsonResponse({ error: { code: 100, message: 'Transient object error' } }, 400);
        }
        return jsonResponse({ data: [] });
      }
      postCalls += 1;
      return jsonResponse({ error: { code: 1, message: 'Temporary POST error' } }, 500);
    });

    const checkBackoffMap = new Map<string, { attempts: number; nextAttemptAt: number }>();
    await dispatchNextComment({ db, client, ownUsername: OWN_USERNAME, dryRun: false, now: () => new Date(clockMs), checkBackoffMap });
    clockMs += 31_000;
    await dispatchNextComment({ db, client, ownUsername: OWN_USERNAME, dryRun: false, now: () => new Date(clockMs), checkBackoffMap });
    clockMs += 61_000;

    // Comment still has ALL 3 real send attempts left!
    const try1 = await dispatchNextComment({ db, client, ownUsername: OWN_USERNAME, dryRun: false, now: () => new Date(clockMs), checkBackoffMap });
    const try2 = await dispatchNextComment({ db, client, ownUsername: OWN_USERNAME, dryRun: false, now: () => new Date(clockMs), checkBackoffMap });
    const try3 = await dispatchNextComment({ db, client, ownUsername: OWN_USERNAME, dryRun: false, now: () => new Date(clockMs), checkBackoffMap });
    expect(postCalls).toBe(3);
    expect(try1.kind).toBe('retry_scheduled');
    expect(try2.kind).toBe('retry_scheduled');
    expect(try3.kind).toBe('failed');
    expect(db.select().from(comments).where(eq(comments.id, 'c-flaky-then-ok')).get()?.attempts).toBe(3);
  });

  it('never sends with a disabled rule and rematches the comment instead of failing it', async () => {
    db.insert(reels).values({ id: 'r1', tracked: true }).run();
    const disabledRule = db
      .insert(rules)
      .values({ name: 'Old rule', reelId: 'r1', matchType: 'any', keywords: [], enabled: false })
      .returning()
      .get();
    db.insert(variations)
      .values({ ruleId: disabledRule.id, text: 'Should never send', position: 0, enabled: true })
      .run();

    db.insert(comments)
      .values({
        id: 'c-disabled',
        reelId: 'r1',
        username: 'buyer',
        text: 'hello',
        commentedAt: new Date('2026-01-01T00:00:00.000Z'),
        status: 'queued',
        matchedRuleId: disabledRule.id,
      })
      .run();

    const { client, calls } = makeClient((_url, init) => {
      if ((init?.method ?? 'GET') === 'POST') {
        throw new Error('Must never send with a disabled rule');
      }
      return jsonResponse({ data: [] });
    });

    const res = await dispatchNextComment({
      db,
      client,
      ownUsername: OWN_USERNAME,
      dryRun: false,
    });
    expect(res.kind).not.toBe('replied');
    expect(res.kind).not.toBe('failed');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    const saved = db.select().from(comments).where(eq(comments.id, 'c-disabled')).get();
    expect(saved?.status).toBe('unmatched');
    expect(saved?.matchedRuleId).toBeNull();
  });

  it('sendManualReply validates text, checks replies first, marks sending before POST, simulates in DRY_RUN, and prevents duplicate sends', async () => {
    db.insert(reels).values({ id: 'r1', tracked: true }).run();
    db.insert(comments)
      .values([
        {
          id: 'c-unmatched',
          reelId: 'r1',
          username: 'buyer_demo',
          text: 'does this work in my city?',
          commentedAt: new Date('2026-12-23T13:28:00.000Z'),
          status: 'unmatched',
        },
        {
          id: 'c-already-answered',
          reelId: 'r1',
          username: 'bob',
          text: 'hi',
          commentedAt: new Date('2026-12-23T13:29:00.000Z'),
          status: 'unmatched',
        },
      ])
      .run();

    // Reject phone number / link / @mention.
    const noPostClient = makeClient(() => {
      throw new Error('Must not call API for invalid text');
    }).client;
    const badText = await sendManualReply({
      db,
      client: noPostClient,
      commentId: 'c-unmatched',
      text: 'WhatsApp 9876543210',
      ownUsername: OWN_USERNAME,
      dryRun: false,
    });
    expect(badText.kind).toBe('invalid');

    // DRY_RUN simulates without POSTing and saves manualReplyText.
    const dryMock = makeClient((_url, init) => {
      if ((init?.method ?? 'GET') === 'POST') {
        throw new Error('DRY_RUN must not send POST');
      }
      return jsonResponse({ data: [] });
    });
    const dryRes = await sendManualReply({
      db,
      client: dryMock.client,
      commentId: 'c-unmatched',
      text: 'Yes, we serve your city too! Please check your DM.',
      ownUsername: OWN_USERNAME,
      dryRun: true,
    });
    expect(dryRes).toMatchObject({
      kind: 'replied',
      commentId: 'c-unmatched',
      dryRun: true,
      manualReplyText: 'Yes, we serve your city too! Please check your DM.',
    });
    expect(dryMock.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    expect(db.select().from(comments).where(eq(comments.id, 'c-unmatched')).get()?.manualReplyText).toBe(
      'Yes, we serve your city too! Please check your DM.',
    );

    // Refuses sending twice to already-replied comment.
    const conflict = await sendManualReply({
      db,
      client: noPostClient,
      commentId: 'c-unmatched',
      text: 'Second reply',
      ownUsername: OWN_USERNAME,
      dryRun: false,
    });
    expect(conflict).toEqual({ kind: 'conflict', status: 'replied' });

    // Skips if already answered manually on Instagram.
    const answeredMock = makeClient((_url, init) => {
      if ((init?.method ?? 'GET') === 'POST') {
        throw new Error('Must not POST when already answered');
      }
      return jsonResponse({
        data: [{ id: 'own-rep', text: 'Replied already', username: 'myshop', timestamp: '2026-12-23T14:00:00+0000' }],
      });
    });
    const skippedRes = await sendManualReply({
      db,
      client: answeredMock.client,
      commentId: 'c-already-answered',
      text: 'Hello!',
      ownUsername: OWN_USERNAME,
      dryRun: false,
    });
    expect(skippedRes).toEqual({
      kind: 'skipped',
      commentId: 'c-already-answered',
      reason: ALREADY_REPLIED_REASON,
    });

    // LIVE mode marks status `sending` BEFORE calling the reply POST.
    db.insert(comments)
      .values({
        id: 'c-live',
        reelId: 'r1',
        username: 'carol',
        text: 'where?',
        commentedAt: new Date('2026-12-23T13:30:00.000Z'),
        status: 'unmatched',
      })
      .run();
    let statusDuringPost: string | undefined;
    const liveMock = makeClient((_url, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return jsonResponse({ data: [] });
      }
      statusDuringPost = db.select().from(comments).where(eq(comments.id, 'c-live')).get()?.status;
      return jsonResponse({ id: 'live-rep-1' });
    });
    const liveRes = await sendManualReply({
      db,
      client: liveMock.client,
      commentId: 'c-live',
      text: 'We work across India! Check your DM.',
      ownUsername: OWN_USERNAME,
      dryRun: false,
    });
    expect(statusDuringPost).toBe('sending');
    expect(liveRes).toMatchObject({
      kind: 'replied',
      commentId: 'c-live',
      replyId: 'live-rep-1',
      dryRun: false,
    });
  });
});
