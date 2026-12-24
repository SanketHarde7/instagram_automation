import { z } from 'zod';
import {
  classifyGraphError,
  extractGraphErrorPayload,
  formatNetworkErrorDetail,
  InstagramNetworkError,
  InstagramResponseError,
  redactSecrets,
} from './errors.js';

export const DEFAULT_GRAPH_BASE_URL = 'https://graph.facebook.com';
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface InstagramClientConfig {
  accessToken: string;
  apiVersion: string;
  appId?: string | undefined;
  appSecret?: string | undefined;
  baseUrl?: string;
  timeoutMs?: number;
  fetchFn?: FetchFn;
}

export interface InstagramClient {
  get<T>(path: string, schema: z.ZodType<T>, params?: Record<string, string>): Promise<T>;
  getUrl<T>(url: string, schema: z.ZodType<T>): Promise<T>;
  post<T>(path: string, schema: z.ZodType<T>, body: Record<string, string>): Promise<T>;
  // Encapsulates access_token inside the client so token.ts never receives the secret.
  debugToken<T>(schema: z.ZodType<T>): Promise<T>;
}

function createPagedSchema<T extends z.ZodType>(itemSchema: T) {
  return z.object({
    data: z.array(itemSchema),
    paging: z
      .object({
        next: z.string().optional(),
      })
      .optional(),
  });
}

export async function fetchAllPages<T>(
  client: InstagramClient,
  path: string,
  itemSchema: z.ZodType<T>,
  params: Record<string, string> = {},
): Promise<T[]> {
  const pageSchema = createPagedSchema(itemSchema);
  const items: T[] = [];
  const seenNextUrls = new Set<string>();

  let page = await client.get(path, pageSchema, params);
  items.push(...page.data);

  while (page.paging?.next) {
    const nextUrl = page.paging.next;
    if (seenNextUrls.has(nextUrl)) {
      throw new InstagramResponseError('Instagram pagination loop detected');
    }
    seenNextUrls.add(nextUrl);

    // Follow paging.next verbatim because Graph API may advance version (e.g. v21.0 -> v27.0).
    page = await client.getUrl(nextUrl, pageSchema);
    items.push(...page.data);
  }

  return items;
}

function normalizePath(path: string): string {
  return path.replace(/^\/+/, '');
}

function safeJsonParse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

export function createInstagramClient(config: InstagramClientConfig): InstagramClient {
  const { accessToken, apiVersion, appId, appSecret } = config;
  if (accessToken.trim().length === 0) {
    throw new Error('Instagram access token must not be empty');
  }
  if (apiVersion.trim().length === 0) {
    throw new Error('Instagram Graph API version must not be empty');
  }
  const appAccessToken =
    appId && appId.trim().length > 0 && appSecret && appSecret.trim().length > 0
      ? `${appId.trim()}|${appSecret.trim()}`
      : undefined;
  const secretsToRedact = [accessToken, appSecret, appAccessToken];

  const baseUrlRaw = (config.baseUrl ?? DEFAULT_GRAPH_BASE_URL).replace(/\/+$/, '');
  const baseUrlParsed = new URL(baseUrlRaw);
  const timeoutMs = config.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const fetchFn: FetchFn = config.fetchFn ?? globalThis.fetch;

  function buildEndpointUrl(path: string, params?: Record<string, string>): URL {
    const url = new URL(`${baseUrlRaw}/${apiVersion}/${normalizePath(path)}`);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        url.searchParams.set(key, value);
      }
    }
    url.searchParams.set('access_token', accessToken);
    return url;
  }

  function validateSameOriginUrl(rawUrl: string): URL {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new InstagramResponseError('Instagram returned an invalid pagination URL');
    }
    // Reject cross-origin or downgraded links so access_token is never sent to another host.
    if (parsed.origin !== baseUrlParsed.origin || parsed.protocol !== baseUrlParsed.protocol) {
      throw new InstagramResponseError(
        `Refusing to follow pagination URL on unexpected origin: ${parsed.origin}`,
      );
    }
    parsed.searchParams.set('access_token', accessToken);
    return parsed;
  }

  async function request<T>(
    url: URL,
    schema: z.ZodType<T>,
    init: Omit<RequestInit, 'signal' | 'redirect'>,
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);

    let response: Response;
    try {
      // redirect: 'error' stops fetch from forwarding access_token on an unexpected 3xx.
      response = await fetchFn(url.toString(), {
        ...init,
        signal: controller.signal,
        redirect: 'error',
      });
    } catch (error) {
      const detail = formatNetworkErrorDetail(error) || 'Network request failed';
      const safeDetail = redactSecrets(detail, ...secretsToRedact);
      const isTimeout = error instanceof Error && error.name === 'AbortError';
      const label = isTimeout
        ? `Instagram API request timed out after ${String(timeoutMs)}ms`
        : `Instagram API network error: ${safeDetail}`;
      throw new InstagramNetworkError(label, { cause: error });
    } finally {
      clearTimeout(timer);
    }

    const rawText = await response.text();
    const parsedJson = safeJsonParse(rawText);

    if (!response.ok) {
      const classified = classifyGraphError({
        body: parsedJson.ok ? parsedJson.value : null,
        httpStatus: response.status,
        headers: response.headers,
        token: accessToken,
        rawText,
      });
      if (appSecret || appAccessToken) {
        classified.message = redactSecrets(classified.message, ...secretsToRedact);
      }
      throw classified;
    }

    if (!parsedJson.ok) {
      throw new InstagramResponseError('Instagram API returned invalid JSON', {
        httpStatus: response.status,
      });
    }

    // Graph API occasionally returns a top-level error object with HTTP 200.
    if (extractGraphErrorPayload(parsedJson.value) !== null) {
      const classified = classifyGraphError({
        body: parsedJson.value,
        httpStatus: response.status,
        headers: response.headers,
        token: accessToken,
        rawText,
      });
      if (appSecret || appAccessToken) {
        classified.message = redactSecrets(classified.message, ...secretsToRedact);
      }
      throw classified;
    }

    const validated = schema.safeParse(parsedJson.value);
    if (!validated.success) {
      const issues = validated.error.issues
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ');
      throw new InstagramResponseError(
        redactSecrets(`Instagram API response validation failed: ${issues}`, ...secretsToRedact),
        { httpStatus: response.status },
      );
    }

    return validated.data;
  }

  return {
    async get<T>(path: string, schema: z.ZodType<T>, params?: Record<string, string>): Promise<T> {
      const url = buildEndpointUrl(path, params);
      return request(url, schema, { method: 'GET' });
    },

    async getUrl<T>(rawUrl: string, schema: z.ZodType<T>): Promise<T> {
      const url = validateSameOriginUrl(rawUrl);
      return request(url, schema, { method: 'GET' });
    },

    async post<T>(path: string, schema: z.ZodType<T>, body: Record<string, string>): Promise<T> {
      const url = new URL(`${baseUrlRaw}/${apiVersion}/${normalizePath(path)}`);
      const formBody = new URLSearchParams(body);
      formBody.set('access_token', accessToken);
      return request(url, schema, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: formBody.toString(),
      });
    },

    async debugToken<T>(schema: z.ZodType<T>): Promise<T> {
      const url = buildEndpointUrl('debug_token', { input_token: accessToken });
      // Use app access token (IG_APP_ID|IG_APP_SECRET) when configured so Meta returns expiry.
      if (appAccessToken) {
        url.searchParams.set('access_token', appAccessToken);
      }
      return request(url, schema, { method: 'GET' });
    },
  };
}
