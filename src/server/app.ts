import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { createAiPool, type AiPool } from '../ai/pool.js';
import type { Db } from '../db/client.js';
import type { Engine } from '../engine/engine.js';
import { createAuth, readCookie, SESSION_COOKIE } from './auth.js';
import { registerAiRoutes } from './routes/ai.js';
import { registerAuthRoutes } from './routes/auth.js';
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
  /** When set, everything except the web files and login needs a session. */
  readonly password?: string | undefined;
  /** Public https origin when hosted, such as https://name.onrender.com. */
  readonly publicUrl?: string | undefined;
}

// Web files the browser fetches before login, some of them without cookies.
const PUBLIC_FILES = new Set([
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/sw.js',
  '/offline.html',
]);

// Deny by default: a route added later is protected unless it is listed here.
function isPublicPath(method: string, path: string): boolean {
  if (path.startsWith('/auth/')) return true;
  if (method !== 'GET' && method !== 'HEAD') return false;
  return PUBLIC_FILES.has(path) || path.startsWith('/assets/') || path.startsWith('/icons/');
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

  const publicUrl = deps.publicUrl ? new URL(deps.publicUrl) : null;
  const auth = deps.password ? createAuth(deps.password) : null;
  if (publicUrl && !auth) {
    throw new Error('A public server must have a password');
  }

  const app = Fastify({ logger: false });

  // Health check for the host's uptime pings: no data, so no checks.
  app.get('/healthz', () => ({ ok: true }));

  app.addHook('onRequest', (request, reply, done) => {
    const path = request.url.split('?', 1)[0] ?? '';
    if (path === '/healthz') {
      done();
      return;
    }

    reply.header('X-Frame-Options', 'DENY');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    if (publicUrl) reply.header('Strict-Transport-Security', 'max-age=31536000');

    // Defend against DNS rebinding and cross-site browser requests (no CORS enabled).
    const { host, origin } = request.headers;
    const hostAllowed = publicUrl
      ? host?.toLowerCase() === publicUrl.host
      : isAllowedHostHeader(host, allowedPort);
    if (!hostAllowed) {
      void reply.code(403).send({ error: 'Forbidden host' });
      return;
    }
    const originAllowed = publicUrl
      ? origin === undefined || origin === publicUrl.origin
      : isAllowedOriginHeader(origin, allowedPort);
    if (!originAllowed) {
      void reply.code(403).send({ error: 'Forbidden origin' });
      return;
    }
    // Opening a link to the hosted app from another site is fine; background requests are not.
    const openedFromLink =
      publicUrl !== null &&
      request.method === 'GET' &&
      request.headers['sec-fetch-mode'] === 'navigate' &&
      request.headers['sec-fetch-dest'] === 'document';
    if (request.headers['sec-fetch-site'] === 'cross-site' && !openedFromLink) {
      void reply.code(403).send({ error: 'Forbidden cross-site request' });
      return;
    }

    if (auth && !isPublicPath(request.method, path)) {
      const token = readCookie(request.headers.cookie, SESSION_COOKIE);
      if (token === null || !auth.isValidToken(token, now())) {
        void reply.code(401).send({ error: 'Please log in' });
        return;
      }
    }
    if (!path.startsWith('/assets/')) reply.header('Cache-Control', 'no-store');
    done();
  });

  registerAuthRoutes(app, { auth, secureCookie: publicUrl !== null, now });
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
