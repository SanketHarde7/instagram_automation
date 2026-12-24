import { z } from 'zod';
import { formatNetworkErrorDetail, redactSecrets } from '../instagram/errors.js';
import type { AiProviderDefinition } from './providers.js';

export const DEFAULT_AI_TIMEOUT_MS = 30_000;
const MIN_RETRY_AFTER_MS = 10_000;
const MAX_RETRY_AFTER_MS = 15 * 60_000;

export type AiErrorKind = 'rate_limit' | 'auth' | 'timeout' | 'network' | 'api';

export class AiProviderError extends Error {
  readonly kind: AiErrorKind;
  readonly httpStatus: number | null;
  readonly retryAfterMs: number | null;

  constructor(
    message: string,
    options: {
      kind: AiErrorKind;
      httpStatus?: number | null;
      retryAfterMs?: number | null;
      cause?: unknown;
    },
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AiProviderError';
    this.kind = options.kind;
    this.httpStatus = options.httpStatus ?? null;
    this.retryAfterMs = options.retryAfterMs ?? null;
  }
}

export interface ChatMessage {
  readonly role: 'system' | 'user' | 'assistant';
  readonly content: string;
}

export type AiFetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface ChatCompletionParams {
  readonly provider: AiProviderDefinition;
  readonly model: string;
  readonly apiKey: string;
  readonly messages: readonly ChatMessage[];
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly timeoutMs?: number;
  readonly fetchFn?: AiFetchFn;
  readonly extraSecretsToRedact?: readonly string[];
}

const errorBodySchema = z.object({
  error: z
    .object({
      message: z.string().optional(),
    })
    .optional(),
  message: z.string().optional(),
});

const completionSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.union([
            z.string(),
            z.array(
              z.object({
                type: z.string().optional(),
                text: z.string().optional(),
              }),
            ),
          ]),
        }),
      }),
    )
    .min(1),
});

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.round(seconds * 1000)));
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, delta));
    }
  }
  return null;
}

function extractErrorMessage(rawText: string, httpStatus: number): string {
  try {
    const parsed = errorBodySchema.safeParse(JSON.parse(rawText) as unknown);
    if (parsed.success) {
      const msg = parsed.data.error?.message ?? parsed.data.message;
      if (msg && msg.trim().length > 0) {
        return msg.trim().slice(0, 240);
      }
    }
  } catch {
    // Non-JSON response body; fall back to HTTP status summary.
  }
  const compact = rawText.replace(/\s+/g, ' ').trim();
  return compact.length > 0
    ? `HTTP ${String(httpStatus)}: ${compact.slice(0, 200)}`
    : `HTTP ${String(httpStatus)}`;
}

/**
 * Shared OpenAI-compatible chat completions adapter used for Gemini, OpenRouter,
 * Groq, and xAI Grok. Redacts API keys from every error message.
 */
export async function requestChatCompletion(params: ChatCompletionParams): Promise<string> {
  const {
    provider,
    model,
    apiKey,
    messages,
    maxTokens = 600,
    temperature = 0.85,
    timeoutMs = DEFAULT_AI_TIMEOUT_MS,
    fetchFn = globalThis.fetch,
    extraSecretsToRedact = [],
  } = params;

  const secrets = [apiKey, ...extraSecretsToRedact];
  const endpoint = `${provider.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  let response: Response;
  try {
    response = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...provider.extraHeaders,
      },
      body: JSON.stringify({
        model,
        messages,
        max_tokens: maxTokens,
        temperature,
      }),
      signal: controller.signal,
      redirect: 'error',
    });
  } catch (error) {
    const isTimeout = error instanceof Error && error.name === 'AbortError';
    const detail = isTimeout
      ? `Request timed out after ${String(timeoutMs)}ms`
      : redactSecrets(formatNetworkErrorDetail(error) || 'Network request failed', ...secrets);
    throw new AiProviderError(detail, {
      kind: isTimeout ? 'timeout' : 'network',
      cause: error,
    });
  } finally {
    clearTimeout(timer);
  }

  const rawText = await response.text();

  if (!response.ok) {
    const safeMsg = redactSecrets(extractErrorMessage(rawText, response.status), ...secrets);
    const kind: AiErrorKind =
      response.status === 429
        ? 'rate_limit'
        : response.status === 401 || response.status === 403
          ? 'auth'
          : 'api';
    throw new AiProviderError(safeMsg, {
      kind,
      httpStatus: response.status,
      retryAfterMs: kind === 'rate_limit' ? parseRetryAfterMs(response.headers.get('retry-after')) : null,
    });
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText) as unknown;
  } catch {
    throw new AiProviderError('Provider returned invalid JSON.', {
      kind: 'api',
      httpStatus: response.status,
    });
  }

  const validated = completionSchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new AiProviderError('Provider response did not include a reply message.', {
      kind: 'api',
      httpStatus: response.status,
    });
  }

  const rawContent = validated.data.choices[0]?.message.content;
  if (typeof rawContent === 'string') {
    return rawContent;
  }
  if (Array.isArray(rawContent)) {
    return rawContent
      .map((part) => (typeof part.text === 'string' ? part.text : ''))
      .join('')
      .trim();
  }
  throw new AiProviderError('Provider returned an empty reply.', {
    kind: 'api',
    httpStatus: response.status,
  });
}
