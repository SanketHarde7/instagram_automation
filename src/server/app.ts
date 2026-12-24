import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { createAiPool, type AiPool } from '../ai/pool.js';
import type { Db } from '../db/client.js';
import type { Engine } from '../engine/engine.js';
import { registerAiRoutes } from './routes/ai.js';
import { registerCommentRoutes } from './routes/comments.js';
import { registerEngineRoutes } from './routes/engine.js';
import { registerEventRoutes } from './routes/events.js';
import { registerReelRoutes } from './routes/reels.js';
import { registerRuleRoutes } from './routes/rules.js';
import { registerSettingsRoutes } from './routes/settings.js';

const DEFAULT_WEB_DIST_DIR = fileURLToPath(new URL('../../web/dist', import.meta.url));
const ALLOWED_LOCAL_HOSTNAMES = new Set(['127.0.0.1', 'localhost']);

export interface AppDeps {
  readonly db: Db;
  readonly engine: Engine;
  readonly aiPool?: AiPool;
  readonly allowedPort?: number;
  readonly now?: () => Date;
  readonly webDistDir?: string;
  readonly sourceTestDbPath?: string;
}

function isAllowedHostHeader(hostHeader: string | undefined, allowedPort: number | undefined): boolean {
  if (!hostHeader || hostHeader.trim().length === 0) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(`http://${hostHeader}`);
  } catch {
    return false;
  }

  if (!ALLOWED_LOCAL_HOSTNAMES.has(parsed.hostname)) {
    return false;
  }

  if (allowedPort !== undefined) {
    const port = parsed.port.length > 0 ? Number(parsed.port) : 80;
    if (port !== allowedPort) {
      return false;
    }
  }

  return true;
}

function isAllowedOriginHeader(
  originHeader: string | undefined,
  allowedPort: number | undefined,
): boolean {
  if (originHeader === undefined) {
    return true;
  }
  if (originHeader === 'null' || originHeader.trim().length === 0) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(originHeader);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' || !ALLOWED_LOCAL_HOSTNAMES.has(parsed.hostname)) {
    return false;
  }

  if (allowedPort !== undefined) {
    const port = parsed.port.length > 0 ? Number(parsed.port) : 80;
    if (port !== allowedPort) {
      return false;
    }
  }

  return true;
}

export async function createApp(deps: AppDeps): Promise<FastifyInstance> {
  const {
    db,
    engine,
    aiPool = createAiPool({ keysByProvider: {} }),
    allowedPort,
    now = () => new Date(),
    webDistDir = DEFAULT_WEB_DIST_DIR,
    sourceTestDbPath,
  } = deps;

  const app = Fastify({ logger: false });

  // Defend against DNS rebinding and cross-site browser requests (no CORS enabled).
  app.addHook('onRequest', (request, reply, done) => {
    if (!isAllowedHostHeader(request.headers.host, allowedPort)) {
      void reply.code(403).send({ error: 'Forbidden host' });
      return;
    }
    if (!isAllowedOriginHeader(request.headers.origin, allowedPort)) {
      void reply.code(403).send({ error: 'Forbidden origin' });
      return;
    }
    if (request.headers['sec-fetch-site'] === 'cross-site') {
      void reply.code(403).send({ error: 'Forbidden cross-site request' });
      return;
    }
    done();
  });

  registerEngineRoutes(app, { db, engine, now });
  registerRuleRoutes(app, { db, engine });
  registerCommentRoutes(app, { db, engine });
  registerSettingsRoutes(app, {
    db,
    engine,
    ...(sourceTestDbPath !== undefined ? { sourceTestDbPath } : {}),
  });
  registerAiRoutes(app, { db, aiPool });
  registerReelRoutes(app, { db });
  registerEventRoutes(app, { db });

  if (existsSync(webDistDir)) {
    await app.register(fastifyStatic, {
      root: webDistDir,
      prefix: '/',
      index: ['index.html'],
    });
  }

  return app;
}
