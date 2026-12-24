import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { SessionDto } from '../../shared/types.js';
import {
  createLoginLimiter,
  readCookie,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  type Auth,
} from '../auth.js';

const loginSchema = z.object({ password: z.string().min(1).max(200) });

export function registerAuthRoutes(
  app: FastifyInstance,
  deps: { auth: Auth | null; secureCookie: boolean; now: () => Date },
): void {
  const { auth, secureCookie, now } = deps;
  const limiter = createLoginLimiter();

  const cookie = (value: string, maxAgeSeconds: number): string =>
    [
      `${SESSION_COOKIE}=${value}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Strict',
      `Max-Age=${String(maxAgeSeconds)}`,
      ...(secureCookie ? ['Secure'] : []),
    ].join('; ');

  app.get('/auth/session', (request): SessionDto => {
    if (!auth) return { required: false, authenticated: true };
    const token = readCookie(request.headers.cookie, SESSION_COOKIE);
    return { required: true, authenticated: token !== null && auth.isValidToken(token, now()) };
  });

  app.post('/auth/login', async (request, reply) => {
    if (!auth) return reply.code(400).send({ error: 'Login is not enabled' });
    const body = loginSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'Enter your password' });

    const waitSeconds = limiter.take(now());
    if (waitSeconds > 0) {
      const minutes = String(Math.ceil(waitSeconds / 60));
      return reply
        .code(429)
        .header('Retry-After', String(waitSeconds))
        .send({ error: `Too many wrong passwords. Try again in ${minutes} min.` });
    }
    if (!(await auth.verifyPassword(body.data.password))) {
      return reply.code(401).send({ error: 'Wrong password' });
    }
    limiter.reset();
    return reply
      .header('Set-Cookie', cookie(auth.createToken(now()), SESSION_TTL_MS / 1000))
      .send({ required: true, authenticated: true } satisfies SessionDto);
  });

  app.post('/auth/logout', (_request, reply) =>
    reply.header('Set-Cookie', cookie('', 0)).send({ required: auth !== null, authenticated: false }),
  );
}
