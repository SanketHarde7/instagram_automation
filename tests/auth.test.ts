import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { createDb } from '../src/db/client.js';
import type { Engine } from '../src/engine/engine.js';
import { createApp, type AppDeps } from '../src/server/app.js';
import { LOGIN_LOCKOUT_MS, MAX_LOGIN_ATTEMPTS, SESSION_TTL_MS } from '../src/server/auth.js';

const PASSWORD = 'correct-horse-battery';
const PUBLIC_URL = 'https://studio.example.com';
const LOCAL = { host: '127.0.0.1:3000' };
const PUBLIC = { host: 'studio.example.com' };

let app: FastifyInstance | undefined;
let closeDb: (() => void) | undefined;
let clock = new Date('2026-01-01T00:00:00Z');

async function build(extra: Partial<AppDeps> = {}): Promise<FastifyInstance> {
  const handle = createDb(':memory:');
  closeDb = handle.close;
  clock = new Date('2026-01-01T00:00:00Z');
  app = await createApp({
    db: handle.db,
    engine: {} as Engine,
    allowedPort: 3000,
    now: () => clock,
    webDistDir: '__nonexistent_dist_dir__',
    password: PASSWORD,
    ...extra,
  });
  return app;
}

afterEach(async () => {
  await app?.close();
  closeDb?.();
});

const login = (server: FastifyInstance, password: string, headers: Record<string, string> = LOCAL) =>
  server.inject({ method: 'POST', url: '/auth/login', headers, payload: { password } });

async function sessionCookie(server: FastifyInstance): Promise<string> {
  const response = await login(server, PASSWORD);
  return String(response.headers['set-cookie']).split(';')[0] ?? '';
}

describe('login', () => {
  it('blocks every data route without a session, including unknown ones', async () => {
    const server = await build();
    for (const url of ['/rules', '/comments', '/settings', '/events', '/reels', '/ai/providers', '/%72ules', '/new-route']) {
      const response = await server.inject({ method: 'GET', url, headers: LOCAL });
      expect(response.statusCode, url).toBe(401);
    }
    const start = await server.inject({ method: 'POST', url: '/engine/start', headers: LOCAL });
    expect(start.statusCode).toBe(401);
  });

  it('serves the files needed to install the app before login', async () => {
    const server = await build();
    for (const url of ['/', '/manifest.webmanifest', '/sw.js', '/offline.html', '/icons/icon-192.png']) {
      const response = await server.inject({ method: 'GET', url, headers: LOCAL });
      expect(response.statusCode, url).toBe(404); // not built in tests, but not blocked
    }
  });

  it('accepts the right password and rejects forged or expired sessions', async () => {
    const server = await build();
    expect((await login(server, 'wrong-password-x')).statusCode).toBe(401);
    const cookie = await sessionCookie(server);
    const get = (value: string) =>
      server.inject({ method: 'GET', url: '/rules', headers: { ...LOCAL, cookie: value } });

    expect((await get(cookie)).statusCode).toBe(200);
    expect((await get(`${cookie}x`)).statusCode).toBe(401);
    expect((await get(cookie.replace(/=\d+\./, '=9999999999999.'))).statusCode).toBe(401);
    clock = new Date(clock.getTime() + SESSION_TTL_MS + 1);
    expect((await get(cookie)).statusCode).toBe(401);
  });

  it('locks out guessing, then allows login again', async () => {
    const server = await build();
    for (let i = 0; i < MAX_LOGIN_ATTEMPTS; i += 1) {
      expect((await login(server, 'wrong-password-x')).statusCode).toBe(401);
    }
    expect((await login(server, PASSWORD)).statusCode).toBe(429);
    clock = new Date(clock.getTime() + LOGIN_LOCKOUT_MS);
    expect((await login(server, PASSWORD)).statusCode).toBe(200);
  });

  it('counts parallel guesses', async () => {
    const server = await build();
    const results = await Promise.all(
      Array.from({ length: MAX_LOGIN_ATTEMPTS + 5 }, () => login(server, 'wrong-password-x')),
    );
    expect(results.filter((r) => r.statusCode === 429)).toHaveLength(5);
  });

  it('stays off when no password is set', async () => {
    const server = await build({ password: undefined });
    const session = await server.inject({ method: 'GET', url: '/auth/session', headers: LOCAL });
    expect(session.json()).toEqual({ required: false, authenticated: true });
    expect((await server.inject({ method: 'GET', url: '/rules', headers: LOCAL })).statusCode).toBe(200);
  });
});

describe('hosted mode', () => {
  it('allows only the public host and origin, with a secure cookie', async () => {
    const server = await build({ publicUrl: PUBLIC_URL });
    const ok = await login(server, PASSWORD, { ...PUBLIC, origin: PUBLIC_URL });
    expect(ok.statusCode).toBe(200);
    expect(String(ok.headers['set-cookie'])).toMatch(/HttpOnly; SameSite=Strict.*Secure/);
    expect((await login(server, PASSWORD, LOCAL)).statusCode).toBe(403);
    expect((await login(server, PASSWORD, { ...PUBLIC, origin: 'https://evil.example' })).statusCode).toBe(403);
  });

  it('lets a link open the page but blocks other cross-site requests', async () => {
    const server = await build({ publicUrl: PUBLIC_URL });
    const crossSite = { ...PUBLIC, 'sec-fetch-site': 'cross-site' };
    const link = await server.inject({
      method: 'GET',
      url: '/',
      headers: { ...crossSite, 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
    });
    expect(link.statusCode).toBe(404); // no built web files in tests, but not forbidden
    const background = await server.inject({ method: 'GET', url: '/auth/session', headers: crossSite });
    expect(background.statusCode).toBe(403);
  });

  it('answers the health check without login', async () => {
    const server = await build({ publicUrl: PUBLIC_URL });
    const health = await server.inject({ method: 'GET', url: '/healthz', headers: { host: 'internal' } });
    expect(health.json()).toEqual({ ok: true });
  });

  it('refuses unsafe settings', async () => {
    await expect(build({ publicUrl: PUBLIC_URL, password: undefined })).rejects.toThrow(/password/);
    const base = { IG_ACCESS_TOKEN: 't', IG_USER_ID: '1', IG_USERNAME: 'me', PUBLIC_URL };
    expect(() => loadEnv(base)).toThrow(/APP_PASSWORD/);
    expect(() => loadEnv({ ...base, APP_PASSWORD: 'short' })).toThrow(/12 characters/);
    expect(() => loadEnv({ ...base, APP_PASSWORD: PASSWORD, DRY_RUN: 'false' })).toThrow(/Turso/);
    expect(() => loadEnv({ ...base, APP_PASSWORD: PASSWORD, PUBLIC_URL: 'http://x.com' })).toThrow(/https/);
    expect(() => loadEnv({ ...base, APP_PASSWORD: PASSWORD })).not.toThrow();
  });
});
