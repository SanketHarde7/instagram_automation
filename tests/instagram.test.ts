import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  createInstagramClient,
  fetchAllPages,
  type FetchFn,
} from '../src/instagram/client.js';
import {
  COMMENT_FIELDS,
  COMMENTS_PAGE_LIMIT,
  hasReplyByUsername,
  listComments,
} from '../src/instagram/comments.js';
import {
  classifyGraphError,
  formatNetworkErrorDetail,
  GRAPH_ERROR_CODES,
  InstagramActionBlockError,
  InstagramApiError,
  InstagramNetworkError,
  InstagramRateLimitError,
  InstagramResponseError,
  InstagramTemporaryError,
  InstagramTokenError,
  redactSecrets,
  redactUrl,
} from '../src/instagram/errors.js';
import { listMedia, MEDIA_FIELDS, MEDIA_PAGE_LIMIT } from '../src/instagram/media.js';
import {
  listCommentReplies,
  REPLIES_PAGE_LIMIT,
  REPLY_FIELDS,
  sendReply,
} from '../src/instagram/replies.js';
import { checkToken } from '../src/instagram/token.js';

const FAKE_TOKEN = 'EAA_FAKE_TEST_TOKEN_12345';
const API_VERSION = 'v21.0';

function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...init.headers },
  });
}

function createMockFetch(handler: (url: URL, init?: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: URL; init: RequestInit | undefined }> = [];
  const fetchFn: FetchFn = async (input, init) => {
    const raw =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw);
    calls.push({ url, init });
    return handler(url, init);
  };
  return { fetchFn, calls };
}

describe('redaction', () => {
  it('redacts access_token and input_token query params while keeping other params', () => {
    const url =
      'https://graph.facebook.com/v21.0/debug_token?input_token=SECRET1&fields=id&access_token=SECRET2';
    expect(redactUrl(url)).toBe(
      'https://graph.facebook.com/v21.0/debug_token?input_token=[REDACTED]&fields=id&access_token=[REDACTED]',
    );
  });

  it('redacts raw token and URL-encoded token inside arbitrary text', () => {
    const token = 'EAA+test/token=abc';
    const text = `Failed calling ${token} and ${encodeURIComponent(token)} with ?access_token=other`;
    const redacted = redactSecrets(text, token);
    expect(redacted).not.toContain(token);
    expect(redacted).not.toContain(encodeURIComponent(token));
    expect(redacted).not.toContain('other');
    expect(redacted).toBe('Failed calling [REDACTED] and [REDACTED] with ?access_token=[REDACTED]');
  });

  it('extracts nested error.cause and AggregateError details for network failures', () => {
    const inner = Object.assign(new Error('read ECONNRESET'), {
      code: 'ECONNRESET',
      syscall: 'read',
      address: '157.240.1.1',
      port: 443,
    });
    const top = new TypeError('fetch failed', { cause: inner });
    expect(formatNetworkErrorDetail(top)).toBe(
      'fetch failed (cause: ECONNRESET syscall=read addr=157.240.1.1:443 read ECONNRESET)',
    );

    const agg = new AggregateError(
      [
        Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }),
        Object.assign(new Error('connect ENETUNREACH'), { code: 'ENETUNREACH' }),
      ],
      'All promises rejected',
    );
    const wrapped = new TypeError('fetch failed', { cause: agg });
    expect(formatNetworkErrorDetail(wrapped)).toContain('ETIMEDOUT connect ETIMEDOUT | ENETUNREACH connect ENETUNREACH');
  });
});

describe('classifyGraphError', () => {
  it.each(GRAPH_ERROR_CODES.RATE_LIMIT)('maps code %i to InstagramRateLimitError', (code) => {
    const err = classifyGraphError({
      body: { error: { code, message: 'Rate limited', fbtrace_id: 'trace-1' } },
      httpStatus: 400,
      headers: new Headers(),
      token: FAKE_TOKEN,
      rawText: '',
    });
    expect(err).toBeInstanceOf(InstagramRateLimitError);
    expect(err.code).toBe(code);
    expect(err.fbtraceId).toBe('trace-1');
    expect(err.retryable).toBe(false);
    expect(err).toBeInstanceOf(InstagramRateLimitError);
    if (err instanceof InstagramRateLimitError) {
      expect(err.estimatedTimeToRegainAccessMin).toBeNull();
    }
  });

  it('maps code 80002 (Instagram platform rate limit) to InstagramRateLimitError', () => {
    expect(GRAPH_ERROR_CODES.RATE_LIMIT).toContain(80002);
    const err = classifyGraphError({
      body: { error: { code: 80002, message: 'Platform rate limit reached' } },
      httpStatus: 400,
      headers: new Headers(),
      token: FAKE_TOKEN,
      rawText: '',
    });
    expect(err).toBeInstanceOf(InstagramRateLimitError);
    expect(err.code).toBe(80002);
  });

  it('extracts max estimated_time_to_regain_access from body and headers', () => {
    const headers = new Headers({
      'x-business-use-case-usage': JSON.stringify({
        '123': [
          { call_count: 100, estimated_time_to_regain_access: 12 },
          { call_count: 100, estimated_time_to_regain_access: 45 },
        ],
      }),
      'x-app-usage': JSON.stringify({ estimated_time_to_regain_access: 20 }),
    });
    const err = classifyGraphError({
      body: {
        error: {
          code: 4,
          message: 'Too many calls',
          estimated_time_to_regain_access: 10,
          error_data: { estimated_time_to_regain_access: 30 },
        },
      },
      httpStatus: 400,
      headers,
      token: FAKE_TOKEN,
      rawText: '',
    });
    expect(err).toBeInstanceOf(InstagramRateLimitError);
    if (err instanceof InstagramRateLimitError) {
      expect(err.estimatedTimeToRegainAccessMin).toBe(45);
    }
  });

  it('ignores malformed usage headers and non-positive values', () => {
    const headers = new Headers({
      'x-business-use-case-usage': 'not-json',
      'x-app-usage': JSON.stringify({ estimated_time_to_regain_access: 0 }),
    });
    const err = classifyGraphError({
      body: { error: { code: 17, message: 'User limit', estimated_time_to_regain_access: -5 } },
      httpStatus: 400,
      headers,
      token: FAKE_TOKEN,
      rawText: '',
    });
    expect(err).toBeInstanceOf(InstagramRateLimitError);
    if (err instanceof InstagramRateLimitError) {
      expect(err.estimatedTimeToRegainAccessMin).toBeNull();
    }
  });

  it('maps code 368 to InstagramActionBlockError (non-retryable)', () => {
    const err = classifyGraphError({
      body: { error: { code: 368, error_subcode: 1390008, message: 'Temporarily blocked' } },
      httpStatus: 400,
      headers: new Headers(),
      token: FAKE_TOKEN,
      rawText: '',
    });
    expect(err).toBeInstanceOf(InstagramActionBlockError);
    expect(err.code).toBe(368);
    expect(err.subcode).toBe(1390008);
    expect(err.retryable).toBe(false);
  });

  it('maps code 190 to InstagramTokenError (non-retryable)', () => {
    const err = classifyGraphError({
      body: { error: { code: 190, message: `Invalid token ${FAKE_TOKEN}` } },
      httpStatus: 401,
      headers: new Headers(),
      token: FAKE_TOKEN,
      rawText: '',
    });
    expect(err).toBeInstanceOf(InstagramTokenError);
    expect(err.message).not.toContain(FAKE_TOKEN);
    expect(err.message).toContain('[REDACTED]');
    expect(err.retryable).toBe(false);
  });

  it.each(GRAPH_ERROR_CODES.TEMPORARY)('maps code %i to retryable InstagramTemporaryError', (code) => {
    const err = classifyGraphError({
      body: { error: { code, message: 'Unknown error' } },
      httpStatus: 500,
      headers: new Headers(),
      token: FAKE_TOKEN,
      rawText: '',
    });
    expect(err).toBeInstanceOf(InstagramTemporaryError);
    expect(err.retryable).toBe(true);
  });

  it('maps HTTP 5xx without Graph code to retryable InstagramTemporaryError', () => {
    const err = classifyGraphError({
      body: null,
      httpStatus: 503,
      headers: new Headers(),
      token: FAKE_TOKEN,
      rawText: `Upstream error with ${FAKE_TOKEN}`,
    });
    expect(err).toBeInstanceOf(InstagramTemporaryError);
    expect(err.retryable).toBe(true);
    expect(err.message).not.toContain(FAKE_TOKEN);
  });

  it('maps other API errors to non-retryable InstagramApiError', () => {
    const err = classifyGraphError({
      body: { error: { code: 100, message: 'Unsupported get request' } },
      httpStatus: 400,
      headers: new Headers(),
      token: FAKE_TOKEN,
      rawText: '',
    });
    expect(err).toBeInstanceOf(InstagramApiError);
    expect(err.retryable).toBe(false);
  });
});

describe('createInstagramClient', () => {
  it('validates non-empty token and apiVersion', () => {
    expect(() => createInstagramClient({ accessToken: '  ', apiVersion: API_VERSION })).toThrow(
      /access token/i,
    );
    expect(() => createInstagramClient({ accessToken: FAKE_TOKEN, apiVersion: '' })).toThrow(
      /version/i,
    );
  });

  it('surfaces network error.cause and redacts token and appSecret', async () => {
    const fakeAppSecret = 'APP_SECRET_999';
    const appAccessToken = `123456|${fakeAppSecret}`;
    const { fetchFn, calls } = createMockFetch((url) => {
      const cause = Object.assign(
        new Error(`connect ECONNRESET using ${fakeAppSecret} and ${appAccessToken}`),
        { code: 'ECONNRESET', syscall: 'connect', hostname: 'graph.facebook.com' },
      );
      throw new TypeError(`fetch failed for ${url.toString()}`, { cause });
    });
    const client = createInstagramClient({
      accessToken: FAKE_TOKEN,
      apiVersion: API_VERSION,
      appId: '123456',
      appSecret: fakeAppSecret,
      fetchFn,
    });

    const err = await client.get('123/media', z.object({})).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InstagramNetworkError);
    expect((err as InstagramNetworkError).retryable).toBe(true);
    expect((err as InstagramNetworkError).message).toContain('ECONNRESET');
    expect((err as InstagramNetworkError).message).toContain('syscall=connect');
    expect((err as InstagramNetworkError).message).toContain('host=graph.facebook.com');
    expect((err as InstagramNetworkError).message).not.toContain(FAKE_TOKEN);
    expect((err as InstagramNetworkError).message).not.toContain(fakeAppSecret);
    expect((err as InstagramNetworkError).message).not.toContain(appAccessToken);
    expect((err as InstagramNetworkError).message).toContain('[REDACTED]');
    expect(calls[0]?.init?.redirect).toBe('error');
  });

  it('wraps AbortError timeouts as retryable InstagramNetworkError', async () => {
    const fetchFn: FetchFn = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const abortErr = new Error('aborted');
          abortErr.name = 'AbortError';
          reject(abortErr);
        });
      });

    const client = createInstagramClient({
      accessToken: FAKE_TOKEN,
      apiVersion: API_VERSION,
      timeoutMs: 10,
      fetchFn,
    });

    await expect(client.get('me', z.object({}))).rejects.toThrow(InstagramNetworkError);
  });

  it('rejects cross-origin and downgraded paging URLs', async () => {
    const { fetchFn, calls } = createMockFetch(() => jsonResponse({ data: [] }));
    const client = createInstagramClient({
      accessToken: FAKE_TOKEN,
      apiVersion: API_VERSION,
      fetchFn,
    });

    await expect(
      client.getUrl('https://evil.example/v21.0/123/comments', z.object({ data: z.array(z.any()) })),
    ).rejects.toThrow(InstagramResponseError);
    await expect(
      client.getUrl(
        'http://graph.facebook.com/v21.0/123/comments',
        z.object({ data: z.array(z.any()) }),
      ),
    ).rejects.toThrow(InstagramResponseError);
    expect(calls).toHaveLength(0);
  });

  it('handles HTTP 200 responses carrying a top-level Graph error body', async () => {
    const { fetchFn } = createMockFetch(() =>
      jsonResponse({ error: { code: 190, message: 'Session expired' } }),
    );
    const client = createInstagramClient({
      accessToken: FAKE_TOKEN,
      apiVersion: API_VERSION,
      fetchFn,
    });

    await expect(client.get('123/media', z.object({ data: z.array(z.string()) }))).rejects.toThrow(
      InstagramTokenError,
    );
  });

  it('throws InstagramResponseError on invalid JSON or schema mismatch', async () => {
    const badJsonClient = createInstagramClient({
      accessToken: FAKE_TOKEN,
      apiVersion: API_VERSION,
      fetchFn: () => Promise.resolve(new Response('<html>oops</html>', { status: 200 })),
    });
    await expect(badJsonClient.get('123/media', z.object({}))).rejects.toThrow(
      InstagramResponseError,
    );

    const badSchemaClient = createInstagramClient({
      accessToken: FAKE_TOKEN,
      apiVersion: API_VERSION,
      fetchFn: () => Promise.resolve(jsonResponse({ unexpected: true })),
    });
    await expect(
      badSchemaClient.get('123/media', z.object({ data: z.array(z.string()) })),
    ).rejects.toThrow(InstagramResponseError);
  });

  it('detects pagination loops in fetchAllPages', async () => {
    const loopingUrl = 'https://graph.facebook.com/v27.0/123/comments?after=cursor1';
    const { fetchFn } = createMockFetch(() =>
      jsonResponse({
        data: [{ id: '1' }],
        paging: { next: loopingUrl },
      }),
    );
    const client = createInstagramClient({
      accessToken: FAKE_TOKEN,
      apiVersion: API_VERSION,
      fetchFn,
    });

    await expect(fetchAllPages(client, '123/comments', z.object({ id: z.string() }))).rejects.toThrow(
      /pagination loop/i,
    );
  });
});

describe('media, comments, replies, and token modules', () => {
  it('listMedia paginates across Graph API versions (v21.0 -> v27.0)', async () => {
    const nextUrl = 'https://graph.facebook.com/v27.0/ig-1/media?after=abc&access_token=OLD_TOKEN';
    const { fetchFn, calls } = createMockFetch((url) => {
      if (url.pathname.startsWith('/v21.0/')) {
        return jsonResponse({
          data: [
            {
              id: 'm1',
              caption: 'First reel',
              media_type: 'VIDEO',
              media_product_type: 'REELS',
              comments_count: 5,
              permalink: 'https://instagram.com/reel/m1',
              timestamp: '2026-01-01T10:00:00+0000',
            },
          ],
          paging: { next: nextUrl },
        });
      }
      return jsonResponse({
        data: [
          {
            id: 'm2',
            media_type: 'VIDEO',
            timestamp: '2026-01-02T10:00:00+0000',
          },
        ],
      });
    });

    const client = createInstagramClient({
      accessToken: FAKE_TOKEN,
      apiVersion: API_VERSION,
      fetchFn,
    });
    const media = await listMedia(client, 'ig-1');

    expect(calls[0]?.url.pathname).toBe('/v21.0/ig-1/media');
    expect(calls[0]?.url.searchParams.get('fields')).toBe(MEDIA_FIELDS);
    expect(calls[0]?.url.searchParams.get('limit')).toBe(String(MEDIA_PAGE_LIMIT));
    expect(MEDIA_FIELDS).toContain('media_product_type');
    expect(calls[0]?.url.searchParams.get('access_token')).toBe(FAKE_TOKEN);
    expect(calls[1]?.url.pathname).toBe('/v27.0/ig-1/media');
    expect(calls[1]?.url.searchParams.get('access_token')).toBe(FAKE_TOKEN);

    expect(media).toHaveLength(2);
    expect(media[0]).toEqual({
      id: 'm1',
      caption: 'First reel',
      mediaType: 'VIDEO',
      mediaProductType: 'REELS',
      commentsCount: 5,
      permalink: 'https://instagram.com/reel/m1',
      timestamp: new Date('2026-01-01T10:00:00+0000'),
    });
    expect(media[1]).toEqual({
      id: 'm2',
      caption: null,
      mediaType: 'VIDEO',
      mediaProductType: null,
      commentsCount: 0,
      permalink: null,
      timestamp: new Date('2026-01-02T10:00:00+0000'),
    });
  });

  it('listComments requests expanded replies and paginates comments', async () => {
    const nextUrl = 'https://graph.facebook.com/v21.0/m1/comments?after=c1';
    const { fetchFn, calls } = createMockFetch((url) => {
      if (!url.searchParams.has('after')) {
        return jsonResponse({
          data: [
            {
              id: 'c1',
              text: 'Price please',
              username: 'buyer1',
              timestamp: '2026-01-03T12:00:00+0000',
              replies: {
                data: [
                  { id: 'rep-1', username: 'MyShop' },
                  { id: 'rep-2', from: { username: 'other_user' } },
                ],
                paging: { next: 'https://graph.facebook.com/v21.0/c1/replies?after=r2' },
              },
            },
          ],
          paging: { next: nextUrl },
        });
      }
      return jsonResponse({
        data: [
          {
            id: 'c2',
            timestamp: '2026-01-03T12:05:00+0000',
          },
        ],
      });
    });

    const client = createInstagramClient({
      accessToken: FAKE_TOKEN,
      apiVersion: API_VERSION,
      fetchFn,
    });
    const comments = await listComments(client, 'm1');

    expect(calls[0]?.url.searchParams.get('fields')).toBe(COMMENT_FIELDS);
    expect(calls[0]?.url.searchParams.get('limit')).toBe(String(COMMENTS_PAGE_LIMIT));
    expect(COMMENT_FIELDS).toBe('id,text,username,timestamp,replies.limit(100){id,username}');
    expect(comments).toHaveLength(2);
    expect(comments[0]?.username).toBe('buyer1');
    expect(comments[0]?.replies).toEqual([
      { id: 'rep-1', username: 'MyShop' },
      { id: 'rep-2', username: 'other_user' },
    ]);
    expect(comments[0]?.repliesNextUrl).toBe('https://graph.facebook.com/v21.0/c1/replies?after=r2');
    expect(comments[1]?.text).toBe('');
    expect(comments[1]?.username).toBe('');
    expect(comments[1]?.replies).toEqual([]);
    expect(comments[1]?.repliesNextUrl).toBeNull();
  });

  it('hasReplyByUsername checks inline replies first and paginates replies.paging.next only when needed', async () => {
    const { fetchFn, calls } = createMockFetch((url) => {
      if (url.searchParams.get('after') === 'p2') {
        return jsonResponse({
          data: [{ id: 'r2', from: { username: 'MyShop' } }],
          paging: { next: 'https://graph.facebook.com/v21.0/c1/replies?after=p3' },
        });
      }
      throw new Error(`Should stop early before ${url.toString()}`);
    });
    const client = createInstagramClient({
      accessToken: FAKE_TOKEN,
      apiVersion: API_VERSION,
      fetchFn,
    });

    // Inline match -> zero extra API calls.
    expect(
      await hasReplyByUsername(
        client,
        {
          replies: [{ id: 'r1', username: ' myshop ' }],
          repliesNextUrl: 'https://graph.facebook.com/v21.0/c1/replies?after=p2',
        },
        'myshop',
      ),
    ).toBe(true);
    expect(calls).toHaveLength(0);

    // Match on page 2 -> stops before page 3.
    expect(
      await hasReplyByUsername(
        client,
        {
          replies: [{ id: 'r1', username: 'someone_else' }],
          repliesNextUrl: 'https://graph.facebook.com/v21.0/c1/replies?after=p2',
        },
        'myshop',
      ),
    ).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('sendReply posts form-urlencoded message and access_token', async () => {
    const { fetchFn, calls } = createMockFetch(() => jsonResponse({ id: 'reply-99' }));
    const client = createInstagramClient({
      accessToken: FAKE_TOKEN,
      apiVersion: API_VERSION,
      fetchFn,
    });

    const result = await sendReply(client, 'c1', 'Please check your DM!');
    expect(result).toEqual({ id: 'reply-99' });

    const req = calls[0];
    expect(req?.url.pathname).toBe('/v21.0/c1/replies');
    expect(req?.url.searchParams.has('access_token')).toBe(false);
    expect(req?.init?.method).toBe('POST');
    const body = new URLSearchParams(typeof req?.init?.body === 'string' ? req.init.body : '');
    expect(body.get('message')).toBe('Please check your DM!');
    expect(body.get('access_token')).toBe(FAKE_TOKEN);
  });

  it('sendReply never auto-retries POST on network error, timeout, or code 1/2', async () => {
    const netMock = createMockFetch(() => {
      throw new TypeError('connection reset');
    });
    const netClient = createInstagramClient({
      accessToken: FAKE_TOKEN,
      apiVersion: API_VERSION,
      fetchFn: netMock.fetchFn,
    });
    await expect(sendReply(netClient, 'c1', 'hi')).rejects.toThrow(InstagramNetworkError);
    expect(netMock.calls).toHaveLength(1);

    const tempMock = createMockFetch(() =>
      jsonResponse({ error: { code: 2, message: 'Temporary error' } }, { status: 500 }),
    );
    const tempClient = createInstagramClient({
      accessToken: FAKE_TOKEN,
      apiVersion: API_VERSION,
      fetchFn: tempMock.fetchFn,
    });
    await expect(sendReply(tempClient, 'c1', 'hi')).rejects.toThrow(InstagramTemporaryError);
    expect(tempMock.calls).toHaveLength(1);
  });

  it('listCommentReplies fetches direct replies for crash recovery', async () => {
    const { fetchFn, calls } = createMockFetch(() =>
      jsonResponse({
        data: [
          {
            id: 'r1',
            text: 'Sent you a DM',
            username: 'myshop',
            timestamp: '2026-01-03T12:10:00+0000',
          },
        ],
      }),
    );
    const client = createInstagramClient({
      accessToken: FAKE_TOKEN,
      apiVersion: API_VERSION,
      fetchFn,
    });

    const replies = await listCommentReplies(client, 'c1');
    expect(calls[0]?.url.pathname).toBe('/v21.0/c1/replies');
    expect(calls[0]?.url.searchParams.get('fields')).toBe(REPLY_FIELDS);
    expect(calls[0]?.url.searchParams.get('limit')).toBe(String(REPLIES_PAGE_LIMIT));
    expect(replies).toHaveLength(1);
    expect(replies[0]?.username).toBe('myshop');
  });

  it('checkToken handles valid, non-expiring, and invalid tokens', async () => {
    const mock = vi.fn<FetchFn>();
    const client = createInstagramClient({
      accessToken: FAKE_TOKEN,
      apiVersion: API_VERSION,
      fetchFn: mock,
    });

    mock.mockResolvedValueOnce(
      jsonResponse({
        data: {
          is_valid: true,
          expires_at: 1_800_000_000,
          data_access_expires_at: 1_805_000_000,
          scopes: ['instagram_basic', 'instagram_manage_comments'],
          type: 'USER',
          user_id: 'ig-1',
        },
      }),
    );
    const valid = await checkToken(client);
    const firstCallArg = mock.mock.calls[0]?.[0];
    if (typeof firstCallArg !== 'string') {
      throw new Error('Expected string URL argument to fetch');
    }
    const calledUrl = new URL(firstCallArg);
    expect(calledUrl.pathname).toBe('/v21.0/debug_token');
    expect(calledUrl.searchParams.get('input_token')).toBe(FAKE_TOKEN);
    expect(calledUrl.searchParams.get('access_token')).toBe(FAKE_TOKEN);
    expect(valid).toEqual({
      isValid: true,
      expiryKnown: true,
      expiresAt: new Date(1_800_000_000 * 1000),
      dataAccessExpiresAt: new Date(1_805_000_000 * 1000),
      scopes: ['instagram_basic', 'instagram_manage_comments'],
      type: 'USER',
      userId: 'ig-1',
      errorCode: null,
      errorMessage: null,
    });

    mock.mockResolvedValueOnce(
      jsonResponse({
        data: {
          is_valid: true,
          expires_at: 0,
        },
      }),
    );
    const nonExpiring = await checkToken(client);
    expect(nonExpiring.isValid).toBe(true);
    expect(nonExpiring.expiryKnown).toBe(true);
    expect(nonExpiring.expiresAt).toBeNull();

    mock.mockResolvedValueOnce(
      jsonResponse({
        data: {
          is_valid: true,
        },
      }),
    );
    const unknownExpiry = await checkToken(client);
    expect(unknownExpiry.isValid).toBe(true);
    expect(unknownExpiry.expiryKnown).toBe(false);
    expect(unknownExpiry.expiresAt).toBeNull();

    mock.mockResolvedValueOnce(
      jsonResponse({
        data: {
          is_valid: false,
          error: {
            code: 190,
            message: 'Session expired for access_token=SECRET',
          },
        },
      }),
    );
    const invalid = await checkToken(client);
    expect(invalid.isValid).toBe(false);
    expect(invalid.errorCode).toBe(190);
    expect(invalid.errorMessage).toBe('Session expired for access_token=[REDACTED]');
  });

  it('checkToken uses appId|appSecret for debug_token when both are configured and redacts appSecret on error', async () => {
    const appSecret = 'SUPER_APP_SECRET';
    const appToken = `999888|${appSecret}`;
    const mock = vi.fn<FetchFn>();
    const client = createInstagramClient({
      accessToken: FAKE_TOKEN,
      apiVersion: API_VERSION,
      appId: '999888',
      appSecret,
      fetchFn: mock,
    });

    mock.mockResolvedValueOnce(
      jsonResponse({
        data: { is_valid: true, expires_at: 1_900_000_000 },
      }),
    );
    const ok = await checkToken(client);
    expect(ok.expiryKnown).toBe(true);
    const firstArg = mock.mock.calls[0]?.[0];
    if (typeof firstArg !== 'string') {
      throw new Error('Expected string URL argument to fetch');
    }
    const calledUrl = new URL(firstArg);
    expect(calledUrl.searchParams.get('input_token')).toBe(FAKE_TOKEN);
    expect(calledUrl.searchParams.get('access_token')).toBe(appToken);

    mock.mockResolvedValueOnce(
      jsonResponse({ error: { code: 190, message: `Bad app token ${appToken} (${appSecret})` } }, { status: 400 }),
    );
    const err = await checkToken(client).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InstagramTokenError);
    expect((err as InstagramTokenError).message).not.toContain(appSecret);
    expect((err as InstagramTokenError).message).not.toContain(appToken);
    expect((err as InstagramTokenError).message).toContain('[REDACTED]');

    // When only appId is provided without appSecret, fall back to accessToken.
    const partialMock = vi.fn<FetchFn>().mockResolvedValueOnce(
      jsonResponse({ data: { is_valid: true, expires_at: 0 } }),
    );
    const partialClient = createInstagramClient({
      accessToken: FAKE_TOKEN,
      apiVersion: API_VERSION,
      appId: '999888',
      fetchFn: partialMock,
    });
    await checkToken(partialClient);
    const partialArg = partialMock.mock.calls[0]?.[0];
    if (typeof partialArg !== 'string') {
      throw new Error('Expected string URL argument to fetch');
    }
    expect(new URL(partialArg).searchParams.get('access_token')).toBe(FAKE_TOKEN);
  });
});
