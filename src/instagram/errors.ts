import { z } from 'zod';

export const GRAPH_ERROR_CODES = {
  RATE_LIMIT: [4, 17, 32, 613, 80002],
  ACTION_BLOCK: 368,
  TOKEN_INVALID: 190,
  TEMPORARY: [1, 2],
} as const;

const RATE_LIMIT_SET: ReadonlySet<number> = new Set(GRAPH_ERROR_CODES.RATE_LIMIT);
const TEMPORARY_SET: ReadonlySet<number> = new Set(GRAPH_ERROR_CODES.TEMPORARY);

// Match query params as well as bare key=value pairs in error messages (e.g. "invalid access_token=...").
const SENSITIVE_QUERY_PARAM = /\b((?:access_token|input_token)=)[^&\s"']*/gi;
const REDACTED = '[REDACTED]';

const graphErrorBodySchema = z.object({
  error: z.object({
    message: z.string().optional(),
    type: z.string().optional(),
    code: z.number().optional(),
    error_subcode: z.number().optional(),
    fbtrace_id: z.string().optional(),
    estimated_time_to_regain_access: z.number().optional(),
    error_data: z
      .looseObject({
        estimated_time_to_regain_access: z.number().optional(),
      })
      .optional(),
  }),
});

export type GraphErrorPayload = z.infer<typeof graphErrorBodySchema>['error'];

const usageEntrySchema = z.object({
  estimated_time_to_regain_access: z.number().optional(),
});

const businessUsageHeaderSchema = z.record(z.string(), z.array(usageEntrySchema));

export function redactUrl(rawUrl: string): string {
  return rawUrl.replace(SENSITIVE_QUERY_PARAM, `$1${REDACTED}`);
}

/**
 * Strips access_token/input_token query params and any occurrence of the raw
 * (or URL-encoded) secret strings so credentials never leak into logs, DB events, or errors.
 */
export function redactSecrets(text: string, ...secrets: Array<string | undefined>): string {
  let result = redactUrl(text);
  for (const secret of secrets) {
    if (!secret || secret.length === 0) continue;
    result = result.replaceAll(secret, REDACTED);
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) {
      result = result.replaceAll(encoded, REDACTED);
    }
  }
  return result;
}

/**
 * Node's fetch (undici) wraps socket, DNS, and TLS errors inside `error.cause`
 * with a generic top-level message ("fetch failed"). Walk causes recursively so
 * logs capture the actual root failure.
 */
export function formatNetworkErrorDetail(error: unknown, depth = 0): string {
  if (depth > 4 || error === undefined || error === null) {
    return '';
  }
  if (!(error instanceof Error)) {
    return typeof error === 'string' ? error : '';
  }

  const parts: string[] = [];
  const meta = error as Error & {
    code?: unknown;
    syscall?: unknown;
    hostname?: unknown;
    address?: unknown;
    port?: unknown;
    errors?: unknown[];
  };

  if (typeof meta.code === 'string' && meta.code.length > 0) {
    parts.push(meta.code);
  }
  if (typeof meta.syscall === 'string' && meta.syscall.length > 0) {
    parts.push(`syscall=${meta.syscall}`);
  }
  if (typeof meta.hostname === 'string' && meta.hostname.length > 0) {
    parts.push(`host=${meta.hostname}`);
  } else if (typeof meta.address === 'string' && meta.address.length > 0) {
    parts.push(
      `addr=${meta.address}${typeof meta.port === 'number' ? `:${String(meta.port)}` : ''}`,
    );
  }
  if (meta.message.length > 0) {
    parts.push(meta.message);
  }

  if (Array.isArray(meta.errors) && meta.errors.length > 0) {
    const inner = meta.errors
      .slice(0, 3)
      .map((entry) => formatNetworkErrorDetail(entry, depth + 1))
      .filter((entry) => entry.length > 0);
    if (inner.length > 0) {
      parts.push(`[${inner.join(' | ')}]`);
    }
  }

  const base = parts.join(' ');
  const causeText = formatNetworkErrorDetail(error.cause, depth + 1);
  if (causeText.length > 0 && causeText !== base) {
    return depth === 0 ? `${base} (cause: ${causeText})` : `${base} -> ${causeText}`;
  }
  return base;
}

export interface InstagramErrorOptions {
  code?: number | null;
  subcode?: number | null;
  httpStatus?: number | null;
  fbtraceId?: string | null;
  retryable?: boolean;
  cause?: unknown;
}

export class InstagramError extends Error {
  readonly code: number | null;
  readonly subcode: number | null;
  readonly httpStatus: number | null;
  readonly fbtraceId: string | null;
  readonly retryable: boolean;

  constructor(message: string, options: InstagramErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    this.code = options.code ?? null;
    this.subcode = options.subcode ?? null;
    this.httpStatus = options.httpStatus ?? null;
    this.fbtraceId = options.fbtraceId ?? null;
    this.retryable = options.retryable ?? false;
  }
}

export class InstagramRateLimitError extends InstagramError {
  readonly estimatedTimeToRegainAccessMin: number | null;

  constructor(
    message: string,
    options: InstagramErrorOptions & { estimatedTimeToRegainAccessMin?: number | null } = {},
  ) {
    super(message, { ...options, retryable: false });
    this.estimatedTimeToRegainAccessMin = options.estimatedTimeToRegainAccessMin ?? null;
  }
}

export class InstagramActionBlockError extends InstagramError {
  constructor(message: string, options: InstagramErrorOptions = {}) {
    super(message, { ...options, retryable: false });
  }
}

export class InstagramTokenError extends InstagramError {
  constructor(message: string, options: InstagramErrorOptions = {}) {
    super(message, { ...options, retryable: false });
  }
}

export class InstagramTemporaryError extends InstagramError {
  constructor(message: string, options: InstagramErrorOptions = {}) {
    super(message, { ...options, retryable: true });
  }
}

export class InstagramNetworkError extends InstagramError {
  constructor(message: string, options: InstagramErrorOptions = {}) {
    super(message, { ...options, retryable: true });
  }
}

export class InstagramApiError extends InstagramError {
  constructor(message: string, options: InstagramErrorOptions = {}) {
    super(message, { ...options, retryable: false });
  }
}

export class InstagramResponseError extends InstagramError {
  constructor(message: string, options: InstagramErrorOptions = {}) {
    super(message, { ...options, retryable: false });
  }
}

function considerMinutes(current: number | null, candidate: number | undefined): number | null {
  if (candidate === undefined || !Number.isFinite(candidate) || candidate <= 0) {
    return current;
  }
  return current === null ? candidate : Math.max(current, candidate);
}

/**
 * Meta reports regain wait time in minutes either in the error body or inside
 * the x-business-use-case-usage / x-app-usage JSON headers.
 */
export function extractEstimatedRegainMinutes(
  headers: Headers | null,
  errorBody: GraphErrorPayload | null,
): number | null {
  let maxMinutes: number | null = null;

  maxMinutes = considerMinutes(maxMinutes, errorBody?.estimated_time_to_regain_access);
  maxMinutes = considerMinutes(maxMinutes, errorBody?.error_data?.estimated_time_to_regain_access);

  if (!headers) return maxMinutes;

  const businessHeader = headers.get('x-business-use-case-usage');
  if (businessHeader) {
    try {
      const parsed = businessUsageHeaderSchema.safeParse(JSON.parse(businessHeader));
      if (parsed.success) {
        for (const entries of Object.values(parsed.data)) {
          for (const entry of entries) {
            maxMinutes = considerMinutes(maxMinutes, entry.estimated_time_to_regain_access);
          }
        }
      }
    } catch {
      // Ignore malformed usage header and fall back to default cooldown.
    }
  }

  const appHeader = headers.get('x-app-usage');
  if (appHeader) {
    try {
      const parsed = usageEntrySchema.safeParse(JSON.parse(appHeader));
      if (parsed.success) {
        maxMinutes = considerMinutes(maxMinutes, parsed.data.estimated_time_to_regain_access);
      }
    } catch {
      // Ignore malformed usage header and fall back to default cooldown.
    }
  }

  return maxMinutes;
}

export function extractGraphErrorPayload(body: unknown): GraphErrorPayload | null {
  const parsed = graphErrorBodySchema.safeParse(body);
  return parsed.success ? parsed.data.error : null;
}

export function classifyGraphError(params: {
  body: unknown;
  httpStatus: number;
  headers: Headers;
  token: string;
  rawText: string;
}): InstagramError {
  const { body, httpStatus, headers, token, rawText } = params;
  const payload = extractGraphErrorPayload(body);

  const code = payload?.code ?? null;
  const subcode = payload?.error_subcode ?? null;
  const fbtraceId = payload?.fbtrace_id ?? null;

  const rawMessage =
    payload?.message ??
    (rawText.trim().length > 0
      ? `Instagram API HTTP ${String(httpStatus)}: ${rawText.slice(0, 300)}`
      : `Instagram API HTTP ${String(httpStatus)}`);
  const message = redactSecrets(rawMessage, token);

  const baseOptions: InstagramErrorOptions = {
    code,
    subcode,
    httpStatus,
    fbtraceId,
  };

  if (code === GRAPH_ERROR_CODES.ACTION_BLOCK) {
    return new InstagramActionBlockError(message, baseOptions);
  }

  if (code === GRAPH_ERROR_CODES.TOKEN_INVALID) {
    return new InstagramTokenError(message, baseOptions);
  }

  if (code !== null && RATE_LIMIT_SET.has(code)) {
    const estimatedTimeToRegainAccessMin = extractEstimatedRegainMinutes(headers, payload);
    return new InstagramRateLimitError(message, {
      ...baseOptions,
      estimatedTimeToRegainAccessMin,
    });
  }

  if ((code !== null && TEMPORARY_SET.has(code)) || httpStatus >= 500) {
    return new InstagramTemporaryError(message, baseOptions);
  }

  return new InstagramApiError(message, baseOptions);
}
