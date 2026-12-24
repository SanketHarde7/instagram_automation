import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { loadEnv } from '../src/config/env.js';
import { createDb, type Db } from '../src/db/client.js';
import { comments, engineState, events, reels, rules, settings, variations } from '../src/db/schema.js';
import { createEngine } from '../src/engine/engine.js';
import { createInstagramClient, type FetchFn } from '../src/instagram/client.js';
import { createApp } from '../src/server/app.js';

const FAKE_TOKEN = 'EAA_SECRET_SHOULD_NEVER_APPEAR_IN_API';
const ALLOWED_PORT = 3000;
const LOCAL_HEADERS = { host: `127.0.0.1:${String(ALLOWED_PORT)}` };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('loadEnv', () => {
  it('defaults DRY_RUN=true, GRAPH_API_VERSION=v21.0, and PORT=3000', () => {
    const env = loadEnv({
      IG_ACCESS_TOKEN: FAKE_TOKEN,
      IG_USER_ID: '123',
      IG_USERNAME: 'shop',
    });
    expect(env.DRY_RUN).toBe(true);
    expect(env.GRAPH_API_VERSION).toBe('v21.0');
    expect(env.PORT).toBe(3000);
  });

  it('handles optional IG_APP_ID and IG_APP_SECRET (empty strings become undefined)', () => {
    const empty = loadEnv({
      IG_ACCESS_TOKEN: FAKE_TOKEN,
      IG_USER_ID: '123',
      IG_USERNAME: 'shop',
      IG_APP_ID: '   ',
      IG_APP_SECRET: '',
    });
    expect(empty.IG_APP_ID).toBeUndefined();
    expect(empty.IG_APP_SECRET).toBeUndefined();

    const present = loadEnv({
      IG_ACCESS_TOKEN: FAKE_TOKEN,
      IG_USER_ID: '123',
      IG_USERNAME: 'shop',
      IG_APP_ID: ' 123456 ',
      IG_APP_SECRET: ' secret_value ',
    });
    expect(present.IG_APP_ID).toBe('123456');
    expect(present.IG_APP_SECRET).toBe('secret_value');
  });

  it('rejects missing or invalid values without echoing the secret token', () => {
    let message = '';
    try {
      loadEnv({
        IG_ACCESS_TOKEN: FAKE_TOKEN,
        IG_USER_ID: '',
        IG_USERNAME: 'shop',
        GRAPH_API_VERSION: 'bad',
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('IG_USER_ID');
    expect(message).toContain('GRAPH_API_VERSION');
    expect(message).not.toContain(FAKE_TOKEN);
  });
});

describe('server routes and security', () => {
  let db: Db;
  let closeDb: () => void;
  let app: FastifyInstance;
  let engineStop: () => Promise<unknown>;

  beforeEach(async () => {
    const created = createDb(':memory:');
    db = created.db;
    closeDb = created.close;

    const fetchFn: FetchFn = (input) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(raw);
      if (url.pathname.endsWith('/debug_token')) {
        return Promise.resolve(
          jsonResponse({
            data: {
              is_valid: true,
              expires_at: 1_900_000_000,
              scopes: ['instagram_basic', 'instagram_manage_comments'],
              type: 'USER',
              user_id: 'ig-1',
            },
          }),
        );
      }
      return Promise.resolve(jsonResponse({ data: [] }));
    };

    const client = createInstagramClient({ accessToken: FAKE_TOKEN, apiVersion: 'v21.0', fetchFn });
    const engine = createEngine({
      db,
      client,
      igUserId: 'ig-1',
      ownUsername: 'MyShop',
      dryRun: true,
      sleep: (_ms, signal) =>
        new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener('abort', () => { resolve(); }, { once: true });
        }),
    });
    engineStop = () => engine.stop();

    app = await createApp({
      db,
      engine,
      allowedPort: ALLOWED_PORT,
      webDistDir: '__nonexistent_dist_dir__',
    });
  });

  afterEach(async () => {
    await engineStop();
    await app.close();
    closeDb();
  });

  it('blocks disallowed Host, Origin, and cross-site requests and disables CORS', async () => {
    const badHosts = ['evil.com:3000', '127.0.0.1.evil.com:3000', '127.0.0.1:9999'];
    for (const host of badHosts) {
      const res = await app.inject({ method: 'GET', url: '/engine/state', headers: { host } });
      expect(res.statusCode).toBe(403);
    }

    const badOrigins = ['https://evil.com', 'http://evil.com:3000', 'null', 'http://localhost:9999'];
    for (const origin of badOrigins) {
      const res = await app.inject({
        method: 'POST',
        url: '/engine/start',
        headers: { ...LOCAL_HEADERS, origin },
      });
      expect(res.statusCode).toBe(403);
    }

    const crossSite = await app.inject({
      method: 'POST',
      url: '/engine/start',
      headers: { ...LOCAL_HEADERS, 'sec-fetch-site': 'cross-site' },
    });
    expect(crossSite.statusCode).toBe(403);

    const ok = await app.inject({
      method: 'GET',
      url: '/engine/state',
      headers: { host: 'localhost:3000', origin: 'http://localhost:3000' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('does not auto-start engine, returns dryRun and token expiry, and never exposes the token', async () => {
    const initial = await app.inject({ method: 'GET', url: '/engine/state', headers: LOCAL_HEADERS });
    expect(initial.statusCode).toBe(200);
    expect(initial.body).not.toContain(FAKE_TOKEN);
    const initialBody = initial.json<{
      running: boolean;
      dryRun: boolean;
      status: string;
      token: null | { expiresAt: string | null };
    }>();
    expect(initialBody.running).toBe(false);
    expect(initialBody.dryRun).toBe(true);
    expect(initialBody.status).toBe('stopped');
    expect(initialBody.token).toBeNull();

    const started = await app.inject({ method: 'POST', url: '/engine/start', headers: LOCAL_HEADERS });
    expect(started.statusCode).toBe(200);
    expect(started.body).not.toContain(FAKE_TOKEN);

    // Let token check settle.
    await new Promise<void>((resolve) => { setTimeout(resolve, 25); });

    const runningState = await app.inject({ method: 'GET', url: '/engine/state', headers: LOCAL_HEADERS });
    expect(runningState.body).not.toContain(FAKE_TOKEN);
    const runningBody = runningState.json<{
      running: boolean;
      dryRun: boolean;
      token: { isValid: boolean; expiresAt: string | null } | null;
    }>();
    expect(runningBody.running).toBe(true);
    expect(runningBody.dryRun).toBe(true);
    expect(runningBody.token?.isValid).toBe(true);
    expect(runningBody.token?.expiresAt).toBe(new Date(1_900_000_000 * 1000).toISOString());

    const stopped = await app.inject({ method: 'POST', url: '/engine/stop', headers: LOCAL_HEADERS });
    expect(stopped.statusCode).toBe(200);
    expect(stopped.json<{ running: boolean; status: string }>().running).toBe(false);
  });

  it('validates rules and variation text via reply-validator and rematches unmatched comments', async () => {
    db.insert(reels).values({ id: 'r1', tracked: true }).run();
    db.insert(comments)
      .values({
        id: 'c-unmatched',
        reelId: 'r1',
        username: 'buyer',
        text: 'price please',
        commentedAt: new Date('2026-01-01T00:00:00.000Z'),
        status: 'unmatched',
      })
      .run();

    // Missing keywords.
    const noKeywords = await app.inject({
      method: 'POST',
      url: '/rules',
      headers: LOCAL_HEADERS,
      payload: {
        name: 'Bad',
        reelId: 'r1',
        matchType: 'keywords',
        keywords: [],
        enabled: true,
        variations: [{ text: 'Please DM us!' }],
      },
    });
    expect(noKeywords.statusCode).toBe(400);

    // Enabled rule with no enabled variations.
    const noVariations = await app.inject({
      method: 'POST',
      url: '/rules',
      headers: LOCAL_HEADERS,
      payload: {
        name: 'Bad',
        reelId: 'r1',
        matchType: 'keywords',
        keywords: ['price'],
        enabled: true,
      },
    });
    expect(noVariations.statusCode).toBe(400);

    // Phone number in variation rejected.
    const phoneInVar = await app.inject({
      method: 'POST',
      url: '/rules',
      headers: LOCAL_HEADERS,
      payload: {
        name: 'Phone',
        reelId: 'r1',
        matchType: 'keywords',
        keywords: ['price'],
        enabled: true,
        variations: [{ text: 'Call 9876543210 now' }],
      },
    });
    expect(phoneInVar.statusCode).toBe(400);

    // Valid rule creation rematches c-unmatched -> queued.
    const created = await app.inject({
      method: 'POST',
      url: '/rules',
      headers: LOCAL_HEADERS,
      payload: {
        name: 'Price rule',
        reelId: 'r1',
        matchType: 'keywords',
        keywords: ['price'],
        enabled: true,
        variations: [{ text: 'Sent you a DM with details!' }],
      },
    });
    expect(created.statusCode).toBe(201);
    const createdBody = created.json<{
      rule: { id: number; variations: Array<{ id: number }> };
      rematch: { queued: number };
    }>();
    expect(createdBody.rematch.queued).toBe(1);

    const ruleId = createdBody.rule.id;
    const varId = createdBody.rule.variations[0]?.id;
    expect(varId).toBeDefined();

    // Link rejected on POST /rules/:id/variations.
    const badVar = await app.inject({
      method: 'POST',
      url: `/rules/${String(ruleId)}/variations`,
      headers: LOCAL_HEADERS,
      payload: { text: 'Visit https://example.com' },
    });
    expect(badVar.statusCode).toBe(400);

    // Cannot disable or delete the last enabled variation of an enabled rule.
    const disableLast = await app.inject({
      method: 'PATCH',
      url: `/rules/${String(ruleId)}/variations/${String(varId)}`,
      headers: LOCAL_HEADERS,
      payload: { enabled: false },
    });
    expect(disableLast.statusCode).toBe(400);

    const deleteLast = await app.inject({
      method: 'DELETE',
      url: `/rules/${String(ruleId)}/variations/${String(varId)}`,
      headers: LOCAL_HEADERS,
    });
    expect(deleteLast.statusCode).toBe(400);

    // Adding a second variation works and rematch runs.
    const addSecond = await app.inject({
      method: 'POST',
      url: `/rules/${String(ruleId)}/variations`,
      headers: LOCAL_HEADERS,
      payload: { text: 'Please check your DM inbox.' },
    });
    expect(addSecond.statusCode).toBe(201);

    // Deleting the rule works.
    const deleted = await app.inject({
      method: 'DELETE',
      url: `/rules/${String(ruleId)}`,
      headers: LOCAL_HEADERS,
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json<{ deleted: boolean }>().deleted).toBe(true);
  });

  it('supports comments filtering, approve, reject, retry, reels, settings, and events', async () => {
    db.insert(reels).values({ id: 'r1', tracked: true }).run();
    const rule = db
      .insert(rules)
      .values({ name: 'Default', reelId: null, matchType: 'any', keywords: [], enabled: true })
      .returning()
      .get();
    const v1 = db
      .insert(variations)
      .values({ ruleId: rule.id, text: 'DM sent!', position: 0, enabled: true })
      .returning()
      .get();

    db.insert(comments)
      .values([
        {
          id: 'c-review-1',
          reelId: 'r1',
          username: 'u1',
          text: 'prxze',
          commentedAt: new Date('2026-01-01T00:00:00.000Z'),
          status: 'needs_review',
          matchedRuleId: rule.id,
          matchedKeyword: 'price',
          matchDistance: 2,
        },
        {
          id: 'c-review-2',
          reelId: 'r1',
          username: 'u2',
          text: 'prxce',
          commentedAt: new Date('2026-01-01T00:01:00.000Z'),
          status: 'needs_review',
          matchedRuleId: rule.id,
        },
        {
          id: 'c-failed',
          reelId: 'r1',
          username: 'u3',
          text: 'info',
          commentedAt: new Date('2026-01-01T00:02:00.000Z'),
          status: 'failed',
          attempts: 3,
          variationId: v1.id,
        },
        {
          id: 'c-sending',
          reelId: 'r1',
          username: 'u4',
          text: 'cost',
          commentedAt: new Date('2026-01-01T00:03:00.000Z'),
          status: 'sending',
          attempts: 1,
        },
      ])
      .run();
    db.insert(events).values({ level: 'warn', message: 'Heads up' }).run();

    const listRes = await app.inject({
      method: 'GET',
      url: '/comments?status=failed&reelId=r1',
      headers: LOCAL_HEADERS,
    });
    expect(listRes.statusCode).toBe(200);
    const listBody = listRes.json<{ total: number; items: Array<{ id: string; variationText: string | null }> }>();
    expect(listBody.total).toBe(1);
    expect(listBody.items[0]?.id).toBe('c-failed');
    expect(listBody.items[0]?.variationText).toBe('DM sent!');

    const approve = await app.inject({
      method: 'POST',
      url: '/comments/c-review-1/approve',
      headers: LOCAL_HEADERS,
    });
    expect(approve.statusCode).toBe(200);
    expect(approve.json<{ status: string }>().status).toBe('queued');

    const reject = await app.inject({
      method: 'POST',
      url: '/comments/c-review-2/reject',
      headers: LOCAL_HEADERS,
    });
    expect(reject.statusCode).toBe(200);
    expect(reject.json<{ status: string }>().status).toBe('skipped');

    const retryFailed = await app.inject({
      method: 'POST',
      url: '/comments/c-failed/retry',
      headers: LOCAL_HEADERS,
    });
    expect(retryFailed.statusCode).toBe(200);
    expect(retryFailed.json<{ status: string; attempts: number }>().status).toBe('queued');
    expect(retryFailed.json<{ status: string; attempts: number }>().attempts).toBe(0);

    // Must refuse retrying a comment in `sending` state.
    const retrySending = await app.inject({
      method: 'POST',
      url: '/comments/c-sending/retry',
      headers: LOCAL_HEADERS,
    });
    expect(retrySending.statusCode).toBe(409);

    // Settings validation + update.
    const badSettings = await app.inject({
      method: 'PATCH',
      url: '/settings',
      headers: LOCAL_HEADERS,
      payload: { gap_min: 200, gap_max: 100 },
    });
    expect(badSettings.statusCode).toBe(400);

    const unknownSetting = await app.inject({
      method: 'PATCH',
      url: '/settings',
      headers: LOCAL_HEADERS,
      payload: { sneaky: true },
    });
    expect(unknownSetting.statusCode).toBe(400);

    const rejectedAdvanced = await app.inject({
      method: 'PATCH',
      url: '/settings',
      headers: LOCAL_HEADERS,
      payload: { poll_interval: 10 },
    });
    expect(rejectedAdvanced.statusCode).toBe(400);

    const goodSettings = await app.inject({
      method: 'PATCH',
      url: '/settings',
      headers: LOCAL_HEADERS,
      payload: { gap_min: 90, gap_max: 240, auto_discover: false, daily_cap: 50 },
    });
    expect(goodSettings.statusCode).toBe(200);
    expect(
      goodSettings.json<{
        gap_min: number;
        gap_max: number;
        poll_interval: number;
        auto_discover: boolean;
        daily_cap: number;
      }>(),
    ).toMatchObject({
      gap_min: 90,
      gap_max: 240,
      poll_interval: 5,
      auto_discover: false,
      daily_cap: 50,
    });

    // Reels.
    const reelPatch = await app.inject({
      method: 'PATCH',
      url: '/reels/r1',
      headers: LOCAL_HEADERS,
      payload: { tracked: false },
    });
    expect(reelPatch.statusCode).toBe(200);
    expect(reelPatch.json<{ tracked: boolean }>().tracked).toBe(false);

    const missingReel = await app.inject({
      method: 'PATCH',
      url: '/reels/missing',
      headers: LOCAL_HEADERS,
      payload: { tracked: false },
    });
    expect(missingReel.statusCode).toBe(404);

    // Events.
    const eventsRes = await app.inject({
      method: 'GET',
      url: '/events?level=warn',
      headers: LOCAL_HEADERS,
    });
    expect(eventsRes.statusCode).toBe(200);
    expect(eventsRes.json<Array<{ message: string }>>()[0]?.message).toBe('Heads up');
  });

  it('sorts reels by newest publish date or most comments, and sorts comments by newest or oldest', async () => {
    db.insert(reels)
      .values([
        {
          id: 'r-old-popular',
          caption: 'Older viral reel',
          commentsCount: 50,
          publishedAt: new Date('2026-01-01T00:00:00.000Z'),
        },
        {
          id: 'r-newest',
          caption: 'Brand new reel',
          commentsCount: 5,
          publishedAt: new Date('2026-03-01T00:00:00.000Z'),
        },
        {
          id: 'r-null-date',
          caption: 'No date yet',
          commentsCount: 20,
          publishedAt: null,
        },
      ])
      .run();

    db.insert(comments)
      .values([
        {
          id: 'c-first',
          reelId: 'r-newest',
          username: 'u1',
          text: 'oldest',
          commentedAt: new Date('2026-03-01T01:00:00.000Z'),
          status: 'skipped',
          error: 'Already replied by you',
        },
        {
          id: 'c-second',
          reelId: 'r-newest',
          username: 'u2',
          text: 'newest',
          commentedAt: new Date('2026-03-01T02:00:00.000Z'),
          status: 'pending',
        },
      ])
      .run();

    const reelsNewest = await app.inject({ method: 'GET', url: '/reels', headers: LOCAL_HEADERS });
    expect(reelsNewest.statusCode).toBe(200);
    expect(reelsNewest.json<Array<{ id: string }>>().map((r) => r.id)).toEqual([
      'r-newest',
      'r-old-popular',
      'r-null-date',
    ]);

    const reelsPopular = await app.inject({
      method: 'GET',
      url: '/reels?sort=most_comments',
      headers: LOCAL_HEADERS,
    });
    expect(reelsPopular.json<Array<{ id: string }>>().map((r) => r.id)).toEqual([
      'r-old-popular',
      'r-null-date',
      'r-newest',
    ]);

    const commentsNewest = await app.inject({
      method: 'GET',
      url: '/comments?sort=newest',
      headers: LOCAL_HEADERS,
    });
    expect(
      commentsNewest.json<{ items: Array<{ id: string }> }>().items.map((c) => c.id),
    ).toEqual(['c-second', 'c-first']);

    const commentsOldest = await app.inject({
      method: 'GET',
      url: '/comments?sort=oldest',
      headers: LOCAL_HEADERS,
    });
    const oldestItems = commentsOldest.json<{ items: Array<{ id: string; error: string | null }> }>().items;
    expect(oldestItems.map((c) => c.id)).toEqual(['c-first', 'c-second']);
    expect(oldestItems[0]?.error).toBe('Already replied by you');
  });

  it('groups comments by reel ordered by publish date newest first with server pagination and per-status counts', async () => {
    db.insert(reels)
      .values([
        {
          id: 'r-old',
          caption: 'Old reel',
          publishedAt: new Date('2026-01-01T00:00:00.000Z'),
        },
        {
          id: 'r-new',
          caption: 'New reel',
          publishedAt: new Date('2026-03-01T00:00:00.000Z'),
        },
        {
          id: 'r-null',
          caption: 'Undated reel',
          publishedAt: null,
        },
      ])
      .run();

    db.insert(comments)
      .values([
        {
          id: 'n1',
          reelId: 'r-new',
          username: 'u1',
          text: 'new oldest',
          commentedAt: new Date('2026-03-01T01:00:00.000Z'),
          status: 'queued',
        },
        {
          id: 'n2',
          reelId: 'r-new',
          username: 'u2',
          text: 'new middle',
          commentedAt: new Date('2026-03-01T02:00:00.000Z'),
          status: 'replied',
        },
        {
          id: 'n3',
          reelId: 'r-new',
          username: 'u3',
          text: 'new newest',
          commentedAt: new Date('2026-03-01T03:00:00.000Z'),
          status: 'skipped',
        },
        {
          id: 'o1',
          reelId: 'r-old',
          username: 'u4',
          text: 'old oldest',
          commentedAt: new Date('2026-01-02T01:00:00.000Z'),
          status: 'failed',
        },
        {
          id: 'o2',
          reelId: 'r-old',
          username: 'u5',
          text: 'old newest',
          commentedAt: new Date('2026-01-02T05:00:00.000Z'),
          status: 'queued',
        },
        {
          id: 'z1',
          reelId: 'r-null',
          username: 'u6',
          text: 'null date',
          commentedAt: new Date('2026-04-01T00:00:00.000Z'),
          status: 'queued',
        },
      ])
      .run();

    // Page 1 (size 2): newest 2 comments from r-new, with FULL per-status counts for r-new (total 3).
    const page1 = await app.inject({
      method: 'GET',
      url: '/comments?groupBy=reel&sort=newest&limit=2&offset=0',
      headers: LOCAL_HEADERS,
    });
    expect(page1.statusCode).toBe(200);
    const body1 = page1.json<{
      total: number;
      items: Array<{ id: string; reelId: string }>;
      reelSummaries: Array<{
        reelId: string;
        caption: string | null;
        publishedAt: string | null;
        total: number;
        counts: Record<string, number>;
      }>;
    }>();
    expect(body1.total).toBe(6);
    expect(body1.items.map((c) => c.id)).toEqual(['n3', 'n2']);
    expect(body1.reelSummaries).toHaveLength(1);
    expect(body1.reelSummaries[0]).toMatchObject({
      reelId: 'r-new',
      caption: 'New reel',
      total: 3,
      counts: { queued: 1, replied: 1, skipped: 1 },
    });

    // Page 2 (size 2): last comment of r-new, then newest comment of r-old.
    const page2 = await app.inject({
      method: 'GET',
      url: '/comments?groupBy=reel&sort=newest&limit=2&offset=2',
      headers: LOCAL_HEADERS,
    });
    const body2 = page2.json<{
      items: Array<{ id: string; reelId: string }>;
      reelSummaries: Array<{ reelId: string; total: number; counts: Record<string, number> }>;
    }>();
    expect(body2.items.map((c) => c.id)).toEqual(['n1', 'o2']);
    expect(body2.reelSummaries.map((s) => s.reelId)).toEqual(['r-new', 'r-old']);
    expect(body2.reelSummaries[0]?.total).toBe(3);
    expect(body2.reelSummaries[1]).toMatchObject({
      reelId: 'r-old',
      total: 2,
      counts: { failed: 1, queued: 1 },
    });

    // Page 3 (size 2): remaining comment of r-old, then r-null (null publishedAt goes last even with newer comment date).
    const page3 = await app.inject({
      method: 'GET',
      url: '/comments?groupBy=reel&sort=newest&limit=2&offset=4',
      headers: LOCAL_HEADERS,
    });
    const body3 = page3.json<{
      items: Array<{ id: string; reelId: string }>;
      reelSummaries: Array<{ reelId: string; publishedAt: string | null }>;
    }>();
    expect(body3.items.map((c) => c.id)).toEqual(['o1', 'z1']);
    expect(body3.reelSummaries.map((s) => s.reelId)).toEqual(['r-old', 'r-null']);
    expect(body3.reelSummaries[1]?.publishedAt).toBeNull();

    // Respects status filter in both items and per-status counts.
    const filtered = await app.inject({
      method: 'GET',
      url: '/comments?groupBy=reel&status=queued&sort=oldest',
      headers: LOCAL_HEADERS,
    });
    const filteredBody = filtered.json<{
      total: number;
      items: Array<{ id: string }>;
      reelSummaries: Array<{ reelId: string; total: number; counts: Record<string, number> }>;
    }>();
    expect(filteredBody.total).toBe(3);
    expect(filteredBody.items.map((c) => c.id)).toEqual(['n1', 'o2', 'z1']);
    expect(filteredBody.reelSummaries[0]).toMatchObject({
      reelId: 'r-new',
      total: 1,
      counts: { queued: 1, replied: 0, skipped: 0 },
    });
  });

  it('rematches queued and needs_review comments on rule disable/edit/delete without turning them failed, and keeps manually approved comments when their rule is unchanged', async () => {
    db.insert(reels).values({ id: 'r1', tracked: true }).run();

    // Primary rule matching "price" (and review zone "prxze" d=2).
    const primaryRes = await app.inject({
      method: 'POST',
      url: '/rules',
      headers: LOCAL_HEADERS,
      payload: {
        name: 'Price rule',
        reelId: 'r1',
        matchType: 'keywords',
        keywords: ['price'],
        enabled: true,
        variations: [{ text: 'Check DM for price!' }],
      },
    });
    const primaryId = primaryRes.json<{ rule: { id: number } }>().rule.id;

    // Fallback default "any" rule.
    const fallbackRes = await app.inject({
      method: 'POST',
      url: '/rules',
      headers: LOCAL_HEADERS,
      payload: {
        name: 'Fallback rule',
        reelId: null,
        matchType: 'any',
        keywords: [],
        enabled: true,
        variations: [{ text: 'Sent you a DM!' }],
      },
    });
    const fallbackId = fallbackRes.json<{ rule: { id: number } }>().rule.id;

    // Seed comments: c-queued (matched primary), c-review (needs_review primary), c-approved (manually approved on primary).
    db.insert(comments)
      .values([
        {
          id: 'c-queued',
          reelId: 'r1',
          username: 'u1',
          text: 'price please',
          commentedAt: new Date('2026-01-01T00:00:00.000Z'),
          status: 'queued',
          matchedRuleId: primaryId,
          matchedKeyword: 'price',
          matchDistance: 0,
        },
        {
          id: 'c-review',
          reelId: 'r1',
          username: 'u2',
          text: 'prxze',
          commentedAt: new Date('2026-01-01T00:01:00.000Z'),
          status: 'needs_review',
          matchedRuleId: primaryId,
          matchedKeyword: 'price',
          matchDistance: 2,
        },
        {
          id: 'c-approved',
          reelId: 'r1',
          username: 'u3',
          text: 'prxce',
          commentedAt: new Date('2026-01-01T00:02:00.000Z'),
          status: 'needs_review',
          matchedRuleId: primaryId,
          matchedKeyword: 'price',
          matchDistance: 2,
        },
      ])
      .run();

    // Manually approve c-approved -> queued.
    await app.inject({ method: 'POST', url: '/comments/c-approved/approve', headers: LOCAL_HEADERS });
    expect(db.select().from(comments).where(eq(comments.id, 'c-approved')).get()?.status).toBe('queued');

    // Editing fallback rule (unrelated) or renaming primary rule MUST keep c-approved queued on primary.
    await app.inject({
      method: 'PATCH',
      url: `/rules/${String(fallbackId)}`,
      headers: LOCAL_HEADERS,
      payload: { name: 'Fallback renamed' },
    });
    await app.inject({
      method: 'PATCH',
      url: `/rules/${String(primaryId)}`,
      headers: LOCAL_HEADERS,
      payload: { name: 'Price renamed' },
    });
    expect(db.select().from(comments).where(eq(comments.id, 'c-approved')).get()?.status).toBe('queued');
    expect(db.select().from(comments).where(eq(comments.id, 'c-approved')).get()?.matchedRuleId).toBe(primaryId);

    // Editing primary rule keywords ("price" -> "cost") MUST re-match its queued and needs_review comments to fallback.
    await app.inject({
      method: 'PATCH',
      url: `/rules/${String(primaryId)}`,
      headers: LOCAL_HEADERS,
      payload: { keywords: ['cost'] },
    });
    expect(db.select().from(comments).where(eq(comments.id, 'c-queued')).get()?.matchedRuleId).toBe(fallbackId);
    expect(db.select().from(comments).where(eq(comments.id, 'c-queued')).get()?.status).toBe('queued');
    expect(db.select().from(comments).where(eq(comments.id, 'c-review')).get()?.matchedRuleId).toBe(fallbackId);
    expect(db.select().from(comments).where(eq(comments.id, 'c-review')).get()?.status).toBe('queued');

    // Re-point c-queued to primary, then disable primary -> must re-match to fallback.
    db.update(comments).set({ matchedRuleId: primaryId, status: 'queued' }).where(eq(comments.id, 'c-queued')).run();
    await app.inject({
      method: 'PATCH',
      url: `/rules/${String(primaryId)}`,
      headers: LOCAL_HEADERS,
      payload: { enabled: false },
    });
    expect(db.select().from(comments).where(eq(comments.id, 'c-queued')).get()?.matchedRuleId).toBe(fallbackId);
    expect(db.select().from(comments).where(eq(comments.id, 'c-queued')).get()?.status).toBe('queued');

    // Delete fallback rule -> its queued comments must be re-matched to unmatched (NOT left null-queued / failed!).
    await app.inject({
      method: 'DELETE',
      url: `/rules/${String(fallbackId)}`,
      headers: LOCAL_HEADERS,
    });
    const afterDelete = db.select().from(comments).where(eq(comments.id, 'c-queued')).get();
    expect(afterDelete?.status).toBe('unmatched');
    expect(afterDelete?.matchedRuleId).toBeNull();
  });

  it('copies rules, variations, and settings (including AI settings) from test DB to LIVE DB without comments or engine_state', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'insta-copy-test-'));
    const testDbPath = join(dir, 'dry-run.db');
    const liveDbPath = join(dir, 'app.db');
    const testDb = createDb(testDbPath);
    const liveDb = createDb(liveDbPath);
    try {
      // Seed test DB with reel, rule, variation, settings (incl AI), comment, event, blocked engine_state.
      testDb.db
        .insert(reels)
        .values({
          id: 'r-test',
          caption: 'Test reel',
          commentsCount: 5,
          tracked: true,
          lastSyncedAt: new Date('2026-01-02T00:00:00.000Z'),
        })
        .run();
      const testRule = testDb.db
        .insert(rules)
        .values({
          name: 'Test rule',
          reelId: 'r-test',
          matchType: 'keywords',
          keywords: ['price'],
          enabled: true,
          rrIndex: 2,
        })
        .returning()
        .get();
      testDb.db
        .insert(variations)
        .values({ ruleId: testRule.id, text: 'DM sent!', position: 0, enabled: true, useCount: 7 })
        .run();
      testDb.db
        .insert(settings)
        .values([
          { key: 'gap_min', value: 45 },
          { key: 'ai_groq_enabled', value: true },
          { key: 'ai_groq_model', value: 'user-model' },
        ])
        .run();
      testDb.db
        .insert(comments)
        .values({
          id: 'c-secret-test',
          reelId: 'r-test',
          username: 'buyer',
          text: 'price?',
          commentedAt: new Date('2026-01-01T00:00:00.000Z'),
          status: 'replied',
        })
        .run();
      testDb.db.insert(events).values({ level: 'warn', message: 'Test event' }).run();
      testDb.db.update(engineState).set({ status: 'blocked', lastError: 'Code 368' }).where(eq(engineState.id, 1)).run();

      // Seed a stale advanced safety override directly via reopen test and verify DB init clears it.
      testDb.db.insert(settings).values({ key: 'poll_interval', value: 99 }).run();
      testDb.close();
      const reopened = createDb(testDbPath);
      expect(
        reopened.db.select().from(settings).where(eq(settings.key, 'poll_interval')).get(),
      ).toBeUndefined();
      reopened.close();
      const freshSource = createDb(testDbPath);

      const liveClient = createInstagramClient({
        accessToken: FAKE_TOKEN,
        apiVersion: 'v21.0',
        fetchFn: () => Promise.resolve(jsonResponse({ data: [] })),
      });
      const liveEngine = createEngine({
        db: liveDb.db,
        client: liveClient,
        igUserId: 'ig-1',
        ownUsername: 'MyShop',
        dryRun: false,
      });
      const liveApp = await createApp({
        db: liveDb.db,
        engine: liveEngine,
        allowedPort: ALLOWED_PORT,
        webDistDir: '__nonexistent_dist_dir__',
        sourceTestDbPath: testDbPath,
      });

      try {
        const statusRes = await liveApp.inject({
          method: 'GET',
          url: '/settings/copy-from-test',
          headers: LOCAL_HEADERS,
        });
        expect(statusRes.statusCode).toBe(200);
        expect(statusRes.json()).toMatchObject({
          available: true,
          dryRun: false,
          sourceExists: true,
          targetHasRules: false,
          sourceRulesCount: 1,
          sourceVariationsCount: 1,
          sourceSettingsCount: 3,
        });

        const copyRes = await liveApp.inject({
          method: 'POST',
          url: '/settings/copy-from-test',
          headers: LOCAL_HEADERS,
        });
        expect(copyRes.statusCode).toBe(200);
        expect(copyRes.json()).toMatchObject({
          copiedRules: 1,
          copiedVariations: 1,
          copiedSettings: 3,
        });

        // Rules, replies, settings (incl AI) copied with reset pointers.
        const liveRules = liveDb.db.select().from(rules).all();
        expect(liveRules).toHaveLength(1);
        expect(liveRules[0]?.name).toBe('Test rule');
        expect(liveRules[0]?.rrIndex).toBe(0);
        const liveVars = liveDb.db.select().from(variations).all();
        expect(liveVars).toHaveLength(1);
        expect(liveVars[0]?.text).toBe('DM sent!');
        expect(liveVars[0]?.useCount).toBe(0);
        const liveSettings = new Map(
          liveDb.db.select().from(settings).all().map((row) => [row.key, row.value]),
        );
        expect(liveSettings.get('gap_min')).toBe(45);
        expect(liveSettings.get('ai_groq_enabled')).toBe(true);
        expect(liveSettings.get('ai_groq_model')).toBe('user-model');

        // Referenced reel stub exists with lastSyncedAt=null so LIVE fetches all real comments.
        expect(liveDb.db.select().from(reels).where(eq(reels.id, 'r-test')).get()?.lastSyncedAt).toBeNull();

        // Comments, events, and engine_state MUST NOT be copied.
        expect(liveDb.db.select().from(comments).all()).toHaveLength(0);
        expect(liveDb.db.select().from(events).all()).toHaveLength(0);
        expect(liveDb.db.select().from(engineState).where(eq(engineState.id, 1)).get()?.status).toBe('stopped');

        // Repeating copy in LIVE must refuse (one-time safe guard).
        const secondCopy = await liveApp.inject({
          method: 'POST',
          url: '/settings/copy-from-test',
          headers: LOCAL_HEADERS,
        });
        expect(secondCopy.statusCode).toBe(409);

        // Copy endpoint must also refuse when running in DRY_RUN mode.
        const dryRunRefusal = await app.inject({
          method: 'POST',
          url: '/settings/copy-from-test',
          headers: LOCAL_HEADERS,
        });
        expect(dryRunRefusal.statusCode).toBe(400);
      } finally {
        await liveApp.close();
        freshSource.close();
      }
    } finally {
      liveDb.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports POST /comments/:id/reply with validation, dry-run safety, conflict guard, and GET manualReplyText', async () => {
    db.insert(reels).values({ id: 'r1', tracked: true }).run();
    db.insert(comments)
      .values({
        id: 'c-manual-1',
        reelId: 'r1',
        username: 'buyer_demo',
        text: 'does this work in my city?',
        commentedAt: new Date('2026-12-23T13:28:00.000Z'),
        status: 'unmatched',
      })
      .run();

    const bad = await app.inject({
      method: 'POST',
      url: '/comments/c-manual-1/reply',
      headers: LOCAL_HEADERS,
      payload: { text: 'Call 9876543210' },
    });
    expect(bad.statusCode).toBe(400);

    const ok = await app.inject({
      method: 'POST',
      url: '/comments/c-manual-1/reply',
      headers: LOCAL_HEADERS,
      payload: { text: 'Yes, we work in your city too — check your DM!' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({
      commentId: 'c-manual-1',
      status: 'replied',
      dryRun: true,
      manualReplyText: 'Yes, we work in your city too — check your DM!',
      skippedReason: null,
    });

    const duplicate = await app.inject({
      method: 'POST',
      url: '/comments/c-manual-1/reply',
      headers: LOCAL_HEADERS,
      payload: { text: 'Another reply' },
    });
    expect(duplicate.statusCode).toBe(409);

    const list = await app.inject({
      method: 'GET',
      url: '/comments?status=replied',
      headers: LOCAL_HEADERS,
    });
    expect(list.json<{ items: Array<{ manualReplyText: string | null }> }>().items[0]?.manualReplyText).toBe(
      'Yes, we work in your city too — check your DM!',
    );
  });
});
