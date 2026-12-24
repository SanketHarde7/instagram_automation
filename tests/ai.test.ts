import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  AiUnsafeOutputError,
  filterAiCandidates,
  generateReplySuggestions,
  improveReplyWithAi,
  parseAiImprovedOutput,
  parseAiRepliesOutput,
} from '../src/ai/generator.js';
import {
  AiProviderError,
  requestChatCompletion,
  type AiFetchFn,
} from '../src/ai/openai-compatible.js';
import {
  AI_AUTH_COOLDOWN_MS,
  AI_RATE_LIMIT_COOLDOWN_MS,
  AiAllProvidersFailedError,
  createAiPool,
} from '../src/ai/pool.js';
import {
  AI_PROVIDER_MAP,
  readAiProviderConfigs,
  saveAiProviderConfigs,
} from '../src/ai/providers.js';
import { loadEnv, parseApiKeyList } from '../src/config/env.js';
import { createDb, type Db } from '../src/db/client.js';
import { createEngine } from '../src/engine/engine.js';
import { createInstagramClient } from '../src/instagram/client.js';
import { createApp } from '../src/server/app.js';

const FAKE_GEMINI_1 = 'gem_secret_key_one';
const FAKE_GEMINI_2 = 'gem_secret_key_two';
const FAKE_GROQ_1 = 'gsk_secret_key_one';
const FAKE_OR_1 = 'sk_or_secret_key_one';
const FAKE_XAI_1 = 'xai_secret_key_one';
const LOCAL_HEADERS = { host: '127.0.0.1:3000' };

function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...init.headers },
  });
}

function completionBody(content: string) {
  return {
    choices: [{ message: { content } }],
  };
}

describe('AI env key parsing', () => {
  it('parses comma-separated keys, trims whitespace, ignores blanks, and deduplicates', () => {
    expect(parseApiKeyList(undefined)).toEqual([]);
    expect(parseApiKeyList(' , , ')).toEqual([]);
    expect(parseApiKeyList(` ${FAKE_GEMINI_1} , ${FAKE_GEMINI_2}, ${FAKE_GEMINI_1}, `)).toEqual([
      FAKE_GEMINI_1,
      FAKE_GEMINI_2,
    ]);
  });

  it('loads AI key lists from env without exposing keys', () => {
    const env = loadEnv({
      IG_ACCESS_TOKEN: 'ig-token',
      IG_USER_ID: '123',
      IG_USERNAME: 'shop',
      GEMINI_API_KEYS: `${FAKE_GEMINI_1}, ${FAKE_GEMINI_2}`,
      OPENROUTER_API_KEYS: FAKE_OR_1,
      GROQ_API_KEYS: '',
      XAI_API_KEYS: undefined,
    });
    expect(env.GEMINI_API_KEYS).toEqual([FAKE_GEMINI_1, FAKE_GEMINI_2]);
    expect(env.OPENROUTER_API_KEYS).toEqual([FAKE_OR_1]);
    expect(env.GROQ_API_KEYS).toEqual([]);
    expect(env.XAI_API_KEYS).toEqual([]);
  });
});

describe('OpenAI-compatible adapter', () => {
  it.each([
    {
      id: 'gemini' as const,
      expectedUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      key: FAKE_GEMINI_1,
    },
    {
      id: 'openrouter' as const,
      expectedUrl: 'https://openrouter.ai/api/v1/chat/completions',
      key: FAKE_OR_1,
    },
    {
      id: 'groq' as const,
      expectedUrl: 'https://api.groq.com/openai/v1/chat/completions',
      key: FAKE_GROQ_1,
    },
    {
      id: 'xai' as const,
      expectedUrl: 'https://api.x.ai/v1/chat/completions',
      key: FAKE_XAI_1,
    },
  ])('posts OpenAI-compatible payload to $id base URL with Bearer auth', async ({ id, expectedUrl, key }) => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const fetchFn: AiFetchFn = (input, init) => {
      capturedUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      capturedInit = init;
      return Promise.resolve(jsonResponse(completionBody('{"replies":["Check DM!"]}')));
    };

    const content = await requestChatCompletion({
      provider: AI_PROVIDER_MAP[id],
      model: 'custom-model-id',
      apiKey: key,
      messages: [{ role: 'user', content: 'Hi' }],
      fetchFn,
    });

    expect(content).toBe('{"replies":["Check DM!"]}');
    expect(capturedUrl).toBe(expectedUrl);
    expect(capturedInit?.method).toBe('POST');
    expect(capturedInit?.redirect).toBe('error');
    const headers = capturedInit?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${key}`);
    expect(headers['Content-Type']).toBe('application/json');
    if (id === 'openrouter') {
      expect(headers['X-OpenRouter-Title']).toBe('Reply Studio');
    }
    const rawBody = typeof capturedInit?.body === 'string' ? capturedInit.body : '';
    const parsedBody = JSON.parse(rawBody) as { model: string };
    expect(parsedBody.model).toBe('custom-model-id');
  });

  it('classifies 429 with Retry-After, 401 auth errors, and network cause while redacting keys', async () => {
    const rateErr = await requestChatCompletion({
      provider: AI_PROVIDER_MAP.groq,
      model: 'm1',
      apiKey: FAKE_GROQ_1,
      messages: [{ role: 'user', content: 'Hi' }],
      fetchFn: () =>
        Promise.resolve(
          jsonResponse(
            { error: { message: `Rate limited key ${FAKE_GROQ_1}` } },
            { status: 429, headers: { 'retry-after': '120' } },
          ),
        ),
    }).catch((e: unknown) => e);
    expect(rateErr).toBeInstanceOf(AiProviderError);
    expect((rateErr as AiProviderError).kind).toBe('rate_limit');
    expect((rateErr as AiProviderError).retryAfterMs).toBe(120_000);
    expect((rateErr as AiProviderError).message).not.toContain(FAKE_GROQ_1);

    const authErr = await requestChatCompletion({
      provider: AI_PROVIDER_MAP.gemini,
      model: 'm1',
      apiKey: FAKE_GEMINI_1,
      messages: [{ role: 'user', content: 'Hi' }],
      fetchFn: () =>
        Promise.resolve(
          jsonResponse({ error: { message: `Bad key ${FAKE_GEMINI_1}` } }, { status: 401 }),
        ),
    }).catch((e: unknown) => e);
    expect((authErr as AiProviderError).kind).toBe('auth');
    expect((authErr as AiProviderError).message).not.toContain(FAKE_GEMINI_1);

    const netErr = await requestChatCompletion({
      provider: AI_PROVIDER_MAP.xai,
      model: 'm1',
      apiKey: FAKE_XAI_1,
      messages: [{ role: 'user', content: 'Hi' }],
      fetchFn: () => {
        const cause = Object.assign(new Error(`reset using ${FAKE_XAI_1}`), { code: 'ECONNRESET' });
        return Promise.reject(new TypeError('fetch failed', { cause }));
      },
    }).catch((e: unknown) => e);
    expect((netErr as AiProviderError).kind).toBe('network');
    expect((netErr as AiProviderError).message).toContain('ECONNRESET');
    expect((netErr as AiProviderError).message).not.toContain(FAKE_XAI_1);
  });
});

describe('AI key pool round-robin and cooldown failover', () => {
  it('rotates round-robin across all enabled provider keys', async () => {
    const usedAuths: string[] = [];
    const pool = createAiPool({
      keysByProvider: {
        gemini: [FAKE_GEMINI_1, FAKE_GEMINI_2],
        groq: [FAKE_GROQ_1],
      },
      fetchFn: (_input, init) => {
        const headers = init?.headers as Record<string, string>;
        usedAuths.push(headers.Authorization ?? '');
        return Promise.resolve(jsonResponse(completionBody('ok')));
      },
    });

    const configs = [
      { id: 'gemini' as const, enabled: true, model: 'gemini-model' },
      { id: 'groq' as const, enabled: true, model: 'groq-model' },
    ];

    for (let i = 0; i < 4; i += 1) {
      await pool.completeWithFailover({ configs, messages: [{ role: 'user', content: 'hi' }] });
    }

    expect(usedAuths).toEqual([
      `Bearer ${FAKE_GEMINI_1}`,
      `Bearer ${FAKE_GEMINI_2}`,
      `Bearer ${FAKE_GROQ_1}`,
      `Bearer ${FAKE_GEMINI_1}`,
    ]);
  });

  it('cools down failing keys, fails over to the next key, and skips cooling keys', async () => {
    let clockMs = 1_000_000;
    const calledKeys: string[] = [];
    const pool = createAiPool({
      keysByProvider: {
        gemini: [FAKE_GEMINI_1],
        groq: [FAKE_GROQ_1],
      },
      now: () => clockMs,
      fetchFn: (_input, init) => {
        const auth = (init?.headers as Record<string, string>).Authorization ?? '';
        calledKeys.push(auth);
        if (auth === `Bearer ${FAKE_GEMINI_1}`) {
          return Promise.resolve(
            jsonResponse({ error: { message: 'Quota exceeded' } }, { status: 429 }),
          );
        }
        return Promise.resolve(jsonResponse(completionBody('success')));
      },
    });

    const configs = [
      { id: 'gemini' as const, enabled: true, model: 'g-model' },
      { id: 'groq' as const, enabled: true, model: 'q-model' },
    ];

    const first = await pool.completeWithFailover({
      configs,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(first.providerId).toBe('groq');
    expect(first.attempts).toHaveLength(1);
    expect(first.attempts[0]).toContain('Google Gemini key #1');
    expect(first.attempts[0]).not.toContain(FAKE_GEMINI_1);
    expect(pool.getKeysOnCooldownCount('gemini')).toBe(1);

    // Next call while Gemini key is still on cooldown must skip it completely.
    calledKeys.length = 0;
    const second = await pool.completeWithFailover({
      configs,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(second.providerId).toBe('groq');
    expect(calledKeys).toEqual([`Bearer ${FAKE_GROQ_1}`]);

    // After cooldown expires, Gemini key is eligible again.
    clockMs += AI_RATE_LIMIT_COOLDOWN_MS + 1;
    expect(pool.getKeysOnCooldownCount('gemini')).toBe(0);
  });

  it('reports clear redacted error when all keys fail and when all keys are on cooldown', async () => {
    let clockMs = 5_000_000;
    const pool = createAiPool({
      keysByProvider: {
        gemini: [FAKE_GEMINI_1],
        xai: [FAKE_XAI_1],
      },
      now: () => clockMs,
      fetchFn: (_input, init) => {
        const auth = (init?.headers as Record<string, string>).Authorization ?? '';
        return Promise.resolve(
          jsonResponse(
            { error: { message: `Invalid token ${auth}` } },
            { status: 401 },
          ),
        );
      },
    });

    const configs = [
      { id: 'gemini' as const, enabled: true, model: 'g-model' },
      { id: 'xai' as const, enabled: true, model: 'x-model' },
    ];

    const firstErr = await pool
      .completeWithFailover({ configs, messages: [{ role: 'user', content: 'hi' }] })
      .catch((e: unknown) => e);
    expect(firstErr).toBeInstanceOf(AiAllProvidersFailedError);
    expect((firstErr as AiAllProvidersFailedError).message).toContain('All 2 available AI keys failed');
    expect((firstErr as AiAllProvidersFailedError).attempts.join(' ')).not.toContain(FAKE_GEMINI_1);
    expect((firstErr as AiAllProvidersFailedError).attempts.join(' ')).not.toContain(FAKE_XAI_1);

    clockMs += 1_000;
    const secondErr = await pool
      .completeWithFailover({ configs, messages: [{ role: 'user', content: 'hi' }] })
      .catch((e: unknown) => e);
    expect(secondErr).toBeInstanceOf(AiAllProvidersFailedError);
    expect((secondErr as AiAllProvidersFailedError).message).toContain('temporarily on cooldown');

    // Auth cooldown is longer than rate-limit cooldown.
    clockMs += AI_RATE_LIMIT_COOLDOWN_MS;
    expect(pool.getKeysOnCooldownCount('gemini')).toBe(1);
    clockMs += AI_AUTH_COOLDOWN_MS;
    expect(pool.getKeysOnCooldownCount('gemini')).toBe(0);
  });
});

describe('AI generator parsing, safety filtering, and near-duplicate checks', () => {
  it('parses fenced JSON, JSON arrays, and fallback line lists', () => {
    expect(parseAiRepliesOutput('```json\n{"replies":["DM sent!","Check inbox!"]}\n```')).toEqual([
      'DM sent!',
      'Check inbox!',
    ]);
    expect(parseAiRepliesOutput('["Hello DM","Inbox dekho"]')).toEqual([
      'Hello DM',
      'Inbox dekho',
    ]);
    expect(parseAiRepliesOutput('1. DM bhej diya\n2. Inbox check karo')).toEqual([
      'DM bhej diya',
      'Inbox check karo',
    ]);
  });

  it('rejects numbers, phone numbers, links, @mentions, and near-duplicates', () => {
    const result = filterAiCandidates({
      rawCandidates: [
        'Call 9876543210 right now!',
        'Reply within 5 minutes please!',
        'Visit https://example.com for details',
        'Hey @buyer check your inbox!',
        'Hey! Check your DM, details bhej diye hai.', // too similar to sourceText
        'DM check karo, poori jaankari bhej di hai.', // valid Hinglish
        'DM check karo, poori jaankari bhej di hai!', // duplicate of previous accepted
        'Aapka inbox dekhiye, sab details share kar di hai.', // valid Hinglish
      ],
      mode: 'variations',
      sourceText: 'Hey! Check your DM, details bhej diye hai',
      existingTexts: [],
      limit: 5,
    });

    expect(result.suggestions).toEqual([
      'DM check karo, poori jaankari bhej di hai.',
      'Aapka inbox dekhiye, sab details share kar di hai.',
    ]);
    expect(result.invalidCount).toBe(4);
    expect(result.tooSimilarCount).toBe(2);
  });

  it('keeps language style instructions in prompt and filters end-to-end', async () => {
    let sentPrompt = '';
    const pool = createAiPool({
      keysByProvider: { gemini: [FAKE_GEMINI_1] },
      fetchFn: (_input, init) => {
        sentPrompt = typeof init?.body === 'string' ? init.body : '';
        return Promise.resolve(
          jsonResponse(
            completionBody(
              JSON.stringify({
                replies: [
                  'Inbox dekho ji, details share kar di hai.',
                  'Bas ek baar apna DM check kar lo!',
                ],
              }),
            ),
          ),
        );
      },
    });

    const out = await generateReplySuggestions({
      pool,
      configs: [{ id: 'gemini', enabled: true, model: 'test-model' }],
      mode: 'write',
      sourceText: 'Friendly Hinglish reply asking them to check DM',
      count: 2,
      existingTexts: [],
    });

    expect(sentPrompt).toContain('Hinglish');
    expect(sentPrompt).toContain('Just slid into your DM');
    expect(sentPrompt).toContain('Never include ANY numbers or digits');
    expect(sentPrompt).toContain('Never include @mentions');
    expect(out.suggestions).toEqual([
      'Inbox dekho ji, details share kar di hai.',
      'Bas ek baar apna DM check kar lo!',
    ]);
  });

  it('parses and validates Improve with AI output, rejecting unsafe suggestions', async () => {
    expect(parseAiImprovedOutput('```json\n{"improved":"Please check your DM for details!"}\n```')).toBe(
      'Please check your DM for details!',
    );
    expect(parseAiImprovedOutput('  "DM check karo, details bhej di hai."  ')).toBe(
      'DM check karo, details bhej di hai.',
    );

    const goodPool = createAiPool({
      keysByProvider: { groq: [FAKE_GROQ_1] },
      fetchFn: () =>
        Promise.resolve(
          jsonResponse(completionBody('{"improved":"Check your DM, I have shared all the details."}'))
        ),
    });
    const ok = await improveReplyWithAi({
      pool: goodPool,
      configs: [{ id: 'groq', enabled: true, model: 'test-model' }],
      text: 'chk dm i share all detail',
    });
    expect(ok.improved).toBe('Check your DM, I have shared all the details.');

    const badPool = createAiPool({
      keysByProvider: { groq: [FAKE_GROQ_1] },
      fetchFn: () =>
        Promise.resolve(
          jsonResponse(completionBody('{"improved":"Call me at 9876543210 for info"}'))
        ),
    });
    await expect(
      improveReplyWithAi({
        pool: badPool,
        configs: [{ id: 'groq', enabled: true, model: 'test-model' }],
        text: 'chk dm please',
      }),
    ).rejects.toThrow(AiUnsafeOutputError);
  });
});

describe('AI server routes and strict privacy rules', () => {
  let db: Db;
  let closeDb: () => void;
  let app: FastifyInstance;

  beforeEach(async () => {
    const created = createDb(':memory:');
    db = created.db;
    closeDb = created.close;

    const igClient = createInstagramClient({
      accessToken: 'ig-fake-token',
      apiVersion: 'v21.0',
      fetchFn: () => Promise.resolve(jsonResponse({ data: [] })),
    });
    const engine = createEngine({
      db,
      client: igClient,
      igUserId: 'ig-1',
      ownUsername: 'MyShop',
      dryRun: true,
    });

    const aiPool = createAiPool({
      keysByProvider: {
        gemini: [FAKE_GEMINI_1, FAKE_GEMINI_2],
        groq: [FAKE_GROQ_1],
      },
      fetchFn: (_input, init) => {
        const body = typeof init?.body === 'string' ? init.body : '';
        if (body.includes('single word OK')) {
          return Promise.resolve(jsonResponse(completionBody('OK')));
        }
        if (body.includes('Improve this Instagram reply')) {
          return Promise.resolve(
            jsonResponse(
              completionBody(
                JSON.stringify({
                  improved: 'I have sent the details to your DM — please take a look!',
                }),
              ),
            ),
          );
        }
        return Promise.resolve(
          jsonResponse(
            completionBody(
              JSON.stringify({
                replies: [
                  'Aapke inbox mein details bhej di hai!',
                  'DM open kijiye, poori info share kar di hai.',
                ],
              }),
            ),
          ),
        );
      },
    });

    app = await createApp({
      db,
      engine,
      aiPool,
      allowedPort: 3000,
      webDistDir: '__nonexistent_dist_dir__',
    });
  });

  afterEach(async () => {
    await app.close();
    closeDb();
  });

  it('lists providers without leaking keys, validates model requirement, tests connection, and persists config', async () => {
    const initial = await app.inject({ method: 'GET', url: '/ai/providers', headers: LOCAL_HEADERS });
    expect(initial.statusCode).toBe(200);
    expect(initial.body).not.toContain(FAKE_GEMINI_1);
    expect(initial.body).not.toContain(FAKE_GEMINI_2);
    expect(initial.body).not.toContain(FAKE_GROQ_1);
    const initialProviders = initial.json<{ providers: Array<{ id: string; keyCount: number; model: string }> }>().providers;
    expect(initialProviders.find((p) => p.id === 'gemini')?.keyCount).toBe(2);
    expect(initialProviders.find((p) => p.id === 'openrouter')?.keyCount).toBe(0);
    expect(initialProviders.every((p) => p.model === '')).toBe(true);

    // Reject enabling without a model ID.
    const badPatch = await app.inject({
      method: 'PATCH',
      url: '/ai/providers',
      headers: LOCAL_HEADERS,
      payload: {
        providers: [{ id: 'gemini', enabled: true, model: '   ' }],
      },
    });
    expect(badPatch.statusCode).toBe(400);

    // Save valid provider config in DB settings (never keys).
    const okPatch = await app.inject({
      method: 'PATCH',
      url: '/ai/providers',
      headers: LOCAL_HEADERS,
      payload: {
        providers: [{ id: 'gemini', enabled: true, model: 'user-typed-model' }],
      },
    });
    expect(okPatch.statusCode).toBe(200);
    expect(okPatch.body).not.toContain(FAKE_GEMINI_1);
    const saved = readAiProviderConfigs(db);
    expect(saved.find((p) => p.id === 'gemini')).toEqual({
      id: 'gemini',
      enabled: true,
      model: 'user-typed-model',
    });

    // Test connection uses user-supplied model ID and never returns keys.
    const testRes = await app.inject({
      method: 'POST',
      url: '/ai/test',
      headers: LOCAL_HEADERS,
      payload: { providerId: 'gemini', model: 'user-typed-model' },
    });
    expect(testRes.statusCode).toBe(200);
    expect(testRes.body).not.toContain(FAKE_GEMINI_1);
    expect(testRes.json<{ ok: boolean; keyNumber: number; totalKeys: number }>()).toMatchObject({
      ok: true,
      keyNumber: 1,
      totalKeys: 2,
    });
  });

  it('rejects commenter data fields on /ai/generate and returns filtered editable suggestions', async () => {
    saveAiProviderConfigs(db, [{ id: 'groq', enabled: true, model: 'my-groq-model' }]);

    const leakAttempt = await app.inject({
      method: 'POST',
      url: '/ai/generate',
      headers: LOCAL_HEADERS,
      payload: {
        mode: 'write',
        sourceText: 'Reply asking to check DM',
        count: 2,
        commentText: 'should be rejected',
        username: 'some_user',
      },
    });
    expect(leakAttempt.statusCode).toBe(400);

    const ok = await app.inject({
      method: 'POST',
      url: '/ai/generate',
      headers: LOCAL_HEADERS,
      payload: {
        mode: 'write',
        sourceText: 'Friendly Hinglish reply asking to check DM',
        count: 2,
        existingTexts: [],
      },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).not.toContain(FAKE_GROQ_1);
    const body = ok.json<{
      providerId: string;
      suggestions: string[];
      filtered: { invalid: number; tooSimilar: number };
    }>();
    expect(body.providerId).toBe('groq');
    expect(body.suggestions).toHaveLength(2);
    expect(body.filtered).toEqual({ invalid: 0, tooSimilar: 0 });

    // POST /ai/improve strictly rejects commenter data fields and returns polished draft.
    const improveLeak = await app.inject({
      method: 'POST',
      url: '/ai/improve',
      headers: LOCAL_HEADERS,
      payload: {
        text: 'chk dm send detail',
        commentText: 'forbidden',
        username: 'forbidden_user',
      },
    });
    expect(improveLeak.statusCode).toBe(400);

    const improveOk = await app.inject({
      method: 'POST',
      url: '/ai/improve',
      headers: LOCAL_HEADERS,
      payload: {
        text: 'chk dm send detail',
      },
    });
    expect(improveOk.statusCode).toBe(200);
    expect(improveOk.body).not.toContain(FAKE_GROQ_1);
    expect(improveOk.json<{ improved: string }>().improved).toBe(
      'I have sent the details to your DM — please take a look!',
    );
  });
});
