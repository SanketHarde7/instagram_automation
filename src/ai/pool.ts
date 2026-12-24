import { redactSecrets } from '../instagram/errors.js';
import { AI_PROVIDER_IDS, type AiProviderId } from '../shared/types.js';
import {
  AiProviderError,
  requestChatCompletion,
  type AiFetchFn,
  type ChatMessage,
} from './openai-compatible.js';
import {
  AI_PROVIDER_MAP,
  type AiKeyMap,
  type AiProviderConfig,
} from './providers.js';

export const AI_RATE_LIMIT_COOLDOWN_MS = 60_000;
export const AI_AUTH_COOLDOWN_MS = 15 * 60_000;
export const AI_ERROR_COOLDOWN_MS = 30_000;

export class AiNoProvidersConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AiNoProvidersConfiguredError';
  }
}

export class AiAllProvidersFailedError extends Error {
  readonly attempts: readonly string[];

  constructor(message: string, attempts: readonly string[]) {
    super(message);
    this.name = 'AiAllProvidersFailedError';
    this.attempts = attempts;
  }
}

export interface AiPoolOptions {
  readonly keysByProvider: AiKeyMap;
  readonly fetchFn?: AiFetchFn;
  readonly now?: () => number;
  readonly timeoutMs?: number;
}

export interface AiPoolEntry {
  readonly providerId: AiProviderId;
  readonly label: string;
  readonly model: string;
  readonly keyIndex: number;
  readonly apiKey: string;
}

export interface AiCompletionSuccess {
  readonly providerId: AiProviderId;
  readonly providerLabel: string;
  readonly model: string;
  readonly keyNumber: number;
  readonly totalKeys: number;
  readonly latencyMs: number;
  readonly content: string;
  readonly attempts: readonly string[];
}

export interface AiPool {
  getKeyCount(providerId: AiProviderId): number;
  getKeysOnCooldownCount(providerId: AiProviderId): number;
  completeWithFailover(params: {
    configs: readonly AiProviderConfig[];
    messages: readonly ChatMessage[];
    maxTokens?: number;
    temperature?: number;
  }): Promise<AiCompletionSuccess>;
  testProvider(params: {
    providerId: AiProviderId;
    model: string;
  }): Promise<AiCompletionSuccess>;
}

function cooldownKey(providerId: AiProviderId, keyIndex: number): string {
  return `${providerId}:${String(keyIndex)}`;
}

function cooldownDurationFor(error: unknown): number {
  if (error instanceof AiProviderError) {
    if (error.kind === 'rate_limit') {
      return error.retryAfterMs ?? AI_RATE_LIMIT_COOLDOWN_MS;
    }
    if (error.kind === 'auth') {
      return AI_AUTH_COOLDOWN_MS;
    }
  }
  return AI_ERROR_COOLDOWN_MS;
}

export function createAiPool(options: AiPoolOptions): AiPool {
  const { keysByProvider, fetchFn, now = () => Date.now(), timeoutMs } = options;

  const allSecrets: string[] = [];
  for (const id of AI_PROVIDER_IDS) {
    const list = keysByProvider[id];
    if (!list) continue;
    for (const key of list) {
      if (key.length > 0) allSecrets.push(key);
    }
  }

  let rrCursor = 0;
  const providerCursors = new Map<AiProviderId, number>();
  const cooldowns = new Map<string, number>();

  function getKeys(providerId: AiProviderId): readonly string[] {
    return keysByProvider[providerId] ?? [];
  }

  function isOnCooldown(providerId: AiProviderId, keyIndex: number, currentMs: number): boolean {
    const until = cooldowns.get(cooldownKey(providerId, keyIndex));
    if (until === undefined) return false;
    if (until <= currentMs) {
      cooldowns.delete(cooldownKey(providerId, keyIndex));
      return false;
    }
    return true;
  }

  function formatAttemptFailure(entry: AiPoolEntry, error: unknown): string {
    const raw =
      error instanceof AiProviderError
        ? error.kind === 'rate_limit'
          ? `rate limited${error.httpStatus ? ` (${String(error.httpStatus)})` : ''}: ${error.message}`
          : error.message
        : error instanceof Error
          ? error.message
          : String(error);
    const safe = redactSecrets(raw, ...allSecrets);
    return `${entry.label} key #${String(entry.keyIndex + 1)}: ${safe}`;
  }

  async function runAcrossEntries(params: {
    entries: readonly AiPoolEntry[];
    startCursor: number;
    setNextCursor: (next: number) => void;
    messages: readonly ChatMessage[];
    maxTokens?: number;
    temperature?: number;
    ignoreCooldown: boolean;
  }): Promise<AiCompletionSuccess> {
    const {
      entries,
      startCursor,
      setNextCursor,
      messages,
      maxTokens,
      temperature,
      ignoreCooldown,
    } = params;

    const currentMs = now();
    const availableIndices: number[] = [];
    let earliestReadyMs: number | null = null;

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry) continue;
      const until = cooldowns.get(cooldownKey(entry.providerId, entry.keyIndex));
      if (!ignoreCooldown && until !== undefined && until > currentMs) {
        earliestReadyMs = earliestReadyMs === null ? until : Math.min(earliestReadyMs, until);
        continue;
      }
      if (until !== undefined && until <= currentMs) {
        cooldowns.delete(cooldownKey(entry.providerId, entry.keyIndex));
      }
      availableIndices.push(i);
    }

    if (availableIndices.length === 0) {
      const waitSec =
        earliestReadyMs !== null ? Math.max(1, Math.ceil((earliestReadyMs - currentMs) / 1000)) : 60;
      throw new AiAllProvidersFailedError(
        `All ${String(entries.length)} configured AI key${entries.length === 1 ? ' is' : 's are'} temporarily on cooldown. Try again in ${String(waitSec)}s.`,
        [`All ${String(entries.length)} key(s) cooling down (next ready in ${String(waitSec)}s).`],
      );
    }

    // Rotate starting from startCursor across the full entry list so successive calls spread evenly.
    const ordered: number[] = [];
    const base = ((startCursor % entries.length) + entries.length) % entries.length;
    for (let offset = 0; offset < entries.length; offset += 1) {
      const candidate = (base + offset) % entries.length;
      if (availableIndices.includes(candidate)) {
        ordered.push(candidate);
      }
    }

    const attempts: string[] = [];
    for (const index of ordered) {
      const entry = entries[index];
      if (!entry) continue;
      setNextCursor((index + 1) % entries.length);

      const startedAt = now();
      try {
        const provider = AI_PROVIDER_MAP[entry.providerId];
        const content = await requestChatCompletion({
          provider,
          model: entry.model,
          apiKey: entry.apiKey,
          messages,
          ...(maxTokens !== undefined ? { maxTokens } : {}),
          ...(temperature !== undefined ? { temperature } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(fetchFn !== undefined ? { fetchFn } : {}),
          extraSecretsToRedact: allSecrets,
        });
        cooldowns.delete(cooldownKey(entry.providerId, entry.keyIndex));
        return {
          providerId: entry.providerId,
          providerLabel: entry.label,
          model: entry.model,
          keyNumber: entry.keyIndex + 1,
          totalKeys: getKeys(entry.providerId).length,
          latencyMs: Math.max(0, now() - startedAt),
          content,
          attempts,
        };
      } catch (error) {
        const waitMs = cooldownDurationFor(error);
        cooldowns.set(cooldownKey(entry.providerId, entry.keyIndex), now() + waitMs);
        attempts.push(formatAttemptFailure(entry, error));
      }
    }

    throw new AiAllProvidersFailedError(
      `All ${String(ordered.length)} available AI key${ordered.length === 1 ? '' : 's'} failed.`,
      attempts,
    );
  }

  return {
    getKeyCount(providerId: AiProviderId): number {
      return getKeys(providerId).length;
    },

    getKeysOnCooldownCount(providerId: AiProviderId): number {
      const keys = getKeys(providerId);
      const currentMs = now();
      let count = 0;
      for (let i = 0; i < keys.length; i += 1) {
        if (isOnCooldown(providerId, i, currentMs)) {
          count += 1;
        }
      }
      return count;
    },

    async completeWithFailover(params): Promise<AiCompletionSuccess> {
      const entries: AiPoolEntry[] = [];
      for (const config of params.configs) {
        if (!config.enabled || config.model.trim().length === 0) continue;
        const keys = getKeys(config.id);
        const provider = AI_PROVIDER_MAP[config.id];
        for (let keyIndex = 0; keyIndex < keys.length; keyIndex += 1) {
          entries.push({
            providerId: config.id,
            label: provider.label,
            model: config.model.trim(),
            keyIndex,
            apiKey: keys[keyIndex] ?? '',
          });
        }
      }

      if (entries.length === 0) {
        throw new AiNoProvidersConfiguredError(
          'No AI provider is enabled with a model ID and API key. Configure one in Settings and add its key to .env.',
        );
      }

      return runAcrossEntries({
        entries,
        startCursor: rrCursor,
        setNextCursor: (next) => {
          rrCursor = next;
        },
        messages: params.messages,
        ...(params.maxTokens !== undefined ? { maxTokens: params.maxTokens } : {}),
        ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
        ignoreCooldown: false,
      });
    },

    async testProvider(params): Promise<AiCompletionSuccess> {
      const { providerId, model } = params;
      const trimmedModel = model.trim();
      if (trimmedModel.length === 0) {
        throw new AiNoProvidersConfiguredError('Enter a model ID before testing the connection.');
      }

      const provider = AI_PROVIDER_MAP[providerId];
      const keys = getKeys(providerId);
      if (keys.length === 0) {
        throw new AiNoProvidersConfiguredError(
          `No API keys found for ${provider.label}. Add ${provider.envVar} to .env and restart the server.`,
        );
      }

      const entries: AiPoolEntry[] = keys.map((apiKey, keyIndex) => ({
        providerId,
        label: provider.label,
        model: trimmedModel,
        keyIndex,
        apiKey,
      }));

      // Manual Test connection ignores existing cooldown so the user can re-check immediately.
      return runAcrossEntries({
        entries,
        startCursor: providerCursors.get(providerId) ?? 0,
        setNextCursor: (next) => {
          providerCursors.set(providerId, next);
        },
        messages: [
          {
            role: 'user',
            content: 'Reply with the single word OK.',
          },
        ],
        maxTokens: 16,
        temperature: 0,
        ignoreCooldown: true,
      });
    },
  };
}
