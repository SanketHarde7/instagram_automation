import type { FastifyInstance } from 'fastify';
import {
  AiUnsafeOutputError,
  generateReplySuggestions,
  improveReplyWithAi,
} from '../../ai/generator.js';
import {
  AiAllProvidersFailedError,
  AiNoProvidersConfiguredError,
  type AiPool,
} from '../../ai/pool.js';
import {
  AI_PROVIDER_DEFINITIONS,
  readAiProviderConfigs,
  saveAiProviderConfigs,
} from '../../ai/providers.js';
import type { Db } from '../../db/client.js';
import {
  generateAiRepliesSchema,
  improveAiReplySchema,
  testAiProviderSchema,
  updateAiProvidersSchema,
} from '../../shared/api-schemas.js';
import type { AiProvidersResponseDto, AiTestResponseDto } from '../../shared/types.js';
import { parseOrReply } from './validation.js';

function serializeProviders(db: Db, aiPool: AiPool): AiProvidersResponseDto {
  const configs = readAiProviderConfigs(db);
  const byId = new Map(configs.map((entry) => [entry.id, entry]));

  return {
    providers: AI_PROVIDER_DEFINITIONS.map((def) => {
      const cfg = byId.get(def.id);
      return {
        id: def.id,
        label: def.label,
        envVar: def.envVar,
        enabled: cfg?.enabled ?? false,
        model: cfg?.model ?? '',
        keyCount: aiPool.getKeyCount(def.id),
        keysOnCooldown: aiPool.getKeysOnCooldownCount(def.id),
      };
    }),
  };
}

export function registerAiRoutes(
  app: FastifyInstance,
  deps: { db: Db; aiPool: AiPool },
): void {
  const { db, aiPool } = deps;

  app.get('/ai/providers', () => serializeProviders(db, aiPool));

  app.patch('/ai/providers', (request, reply) => {
    const body = parseOrReply(updateAiProvidersSchema, request.body, reply);
    if (!body) return;

    saveAiProviderConfigs(db, body.providers);
    return serializeProviders(db, aiPool);
  });

  app.post('/ai/test', async (request, reply) => {
    const body = parseOrReply(testAiProviderSchema, request.body, reply);
    if (!body) return;

    const currentConfigs = readAiProviderConfigs(db);
    const savedModel = currentConfigs.find((entry) => entry.id === body.providerId)?.model ?? '';
    const model = body.model !== undefined ? body.model : savedModel;

    try {
      const res = await aiPool.testProvider({
        providerId: body.providerId,
        model,
      });
      const response: AiTestResponseDto = {
        ok: true,
        providerId: res.providerId,
        model: res.model,
        latencyMs: res.latencyMs,
        keyNumber: res.keyNumber,
        totalKeys: res.totalKeys,
        ...(res.attempts.length > 0 ? { attempts: res.attempts } : {}),
      };
      return response;
    } catch (error) {
      if (error instanceof AiNoProvidersConfiguredError) {
        const response: AiTestResponseDto = {
          ok: false,
          providerId: body.providerId,
          model,
          error: error.message,
        };
        return response;
      }
      if (error instanceof AiAllProvidersFailedError) {
        const response: AiTestResponseDto = {
          ok: false,
          providerId: body.providerId,
          model,
          error: error.message,
          attempts: error.attempts,
        };
        return response;
      }
      const response: AiTestResponseDto = {
        ok: false,
        providerId: body.providerId,
        model,
        error: error instanceof Error ? error.message : String(error),
      };
      return response;
    }
  });

  app.post('/ai/generate', async (request, reply) => {
    const body = parseOrReply(generateAiRepliesSchema, request.body, reply);
    if (!body) return;

    const configs = readAiProviderConfigs(db);
    try {
      return await generateReplySuggestions({
        pool: aiPool,
        configs,
        mode: body.mode,
        sourceText: body.sourceText,
        count: body.count,
        existingTexts: body.existingTexts,
      });
    } catch (error) {
      if (error instanceof AiNoProvidersConfiguredError) {
        return reply.code(400).send({ error: error.message });
      }
      if (error instanceof AiAllProvidersFailedError) {
        return reply.code(502).send({
          error: `${error.message}${error.attempts.length > 0 ? ` (${error.attempts.join('; ')})` : ''}`,
        });
      }
      return reply.code(500).send({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post('/ai/improve', async (request, reply) => {
    const body = parseOrReply(improveAiReplySchema, request.body, reply);
    if (!body) return;

    const configs = readAiProviderConfigs(db);
    try {
      return await improveReplyWithAi({
        pool: aiPool,
        configs,
        text: body.text,
      });
    } catch (error) {
      if (error instanceof AiNoProvidersConfiguredError) {
        return reply.code(400).send({ error: error.message });
      }
      if (error instanceof AiUnsafeOutputError) {
        return reply.code(422).send({ error: error.message });
      }
      if (error instanceof AiAllProvidersFailedError) {
        return reply.code(502).send({
          error: `${error.message}${error.attempts.length > 0 ? ` (${error.attempts.join('; ')})` : ''}`,
        });
      }
      return reply.code(500).send({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}
