import { inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { settings } from '../db/schema.js';
import { AI_PROVIDER_IDS, type AiProviderId } from '../shared/types.js';

export interface AiProviderDefinition {
  readonly id: AiProviderId;
  readonly label: string;
  readonly envVar: string;
  readonly baseUrl: string;
  readonly extraHeaders?: Readonly<Record<string, string>>;
}

export const AI_PROVIDER_MAP: Readonly<Record<AiProviderId, AiProviderDefinition>> = {
  gemini: {
    id: 'gemini',
    label: 'Google Gemini',
    envVar: 'GEMINI_API_KEYS',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    envVar: 'OPENROUTER_API_KEYS',
    baseUrl: 'https://openrouter.ai/api/v1',
    extraHeaders: {
      'X-OpenRouter-Title': 'Reply Studio',
    },
  },
  groq: {
    id: 'groq',
    label: 'Groq',
    envVar: 'GROQ_API_KEYS',
    baseUrl: 'https://api.groq.com/openai/v1',
  },
  xai: {
    id: 'xai',
    label: 'xAI Grok',
    envVar: 'XAI_API_KEYS',
    baseUrl: 'https://api.x.ai/v1',
  },
};

export const AI_PROVIDER_DEFINITIONS: readonly AiProviderDefinition[] = AI_PROVIDER_IDS.map(
  (id) => AI_PROVIDER_MAP[id],
);

export interface AiProviderConfig {
  readonly id: AiProviderId;
  readonly enabled: boolean;
  readonly model: string;
}

export type AiKeyMap = Partial<Readonly<Record<AiProviderId, readonly string[]>>>;

function enabledKey(id: AiProviderId): string {
  return `ai_${id}_enabled`;
}

function modelKey(id: AiProviderId): string {
  return `ai_${id}_model`;
}

export function readAiProviderConfigs(db: Db): AiProviderConfig[] {
  const keys = AI_PROVIDER_IDS.flatMap((id) => [enabledKey(id), modelKey(id)]);
  const rows = db.select().from(settings).where(inArray(settings.key, keys)).all();
  const byKey = new Map(rows.map((row) => [row.key, row.value]));

  return AI_PROVIDER_IDS.map((id) => {
    const rawEnabled = byKey.get(enabledKey(id));
    const rawModel = byKey.get(modelKey(id));
    return {
      id,
      enabled: typeof rawEnabled === 'boolean' ? rawEnabled : false,
      model: typeof rawModel === 'string' ? rawModel.trim() : '',
    };
  });
}

export function saveAiProviderConfigs(db: Db, updates: readonly AiProviderConfig[]): AiProviderConfig[] {
  db.transaction((tx) => {
    for (const entry of updates) {
      tx.insert(settings)
        .values({ key: enabledKey(entry.id), value: entry.enabled })
        .onConflictDoUpdate({
          target: settings.key,
          set: { value: entry.enabled },
        })
        .run();

      tx.insert(settings)
        .values({ key: modelKey(entry.id), value: entry.model.trim() })
        .onConflictDoUpdate({
          target: settings.key,
          set: { value: entry.model.trim() },
        })
        .run();
    }
  });

  return readAiProviderConfigs(db);
}
