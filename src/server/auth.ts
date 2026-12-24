import { createHmac, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';

export const SESSION_COOKIE = 'reply_studio_session';
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_LOGIN_ATTEMPTS = 10;
export const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;

const SALT = 'reply-studio-session';
const KEY_LENGTH = 32;

/**
 * Single-password login. Sessions are signed tokens, not stored rows, so they survive
 * a server restart (free hosts sleep often). Changing the password ends every session.
 */
export function createAuth(password: string) {
  // Slow derivation: a leaked cookie cannot be used to guess the password quickly.
  const key = scryptSync(password, SALT, KEY_LENGTH);
  const sign = (expiresAt: string): Buffer => createHmac('sha256', key).update(expiresAt).digest();

  return {
    verifyPassword(candidate: string): Promise<boolean> {
      return new Promise((resolve, reject) => {
        scrypt(candidate, SALT, KEY_LENGTH, (error, derived) => {
          if (error) reject(error);
          else resolve(timingSafeEqual(derived, key));
        });
      });
    },

    createToken(now: Date): string {
      const expiresAt = String(now.getTime() + SESSION_TTL_MS);
      return `${expiresAt}.${sign(expiresAt).toString('base64url')}`;
    },

    isValidToken(token: string, now: Date): boolean {
      const [expiresAt, signature, ...extra] = token.split('.');
      if (!expiresAt || !signature || extra.length > 0) return false;
      const given = Buffer.from(signature, 'base64url');
      const expected = sign(expiresAt);
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;
      return Number(expiresAt) > now.getTime();
    },
  };
}

export type Auth = ReturnType<typeof createAuth>;

/**
 * Caps password guesses. Global rather than per IP because proxy IP headers can be
 * forged. Someone guessing can delay a new login, but not end an existing session.
 */
export function createLoginLimiter() {
  let attempts = 0;
  let windowStart = 0;

  return {
    /** Returns 0 if a guess is allowed, otherwise the seconds to wait. */
    take(now: Date): number {
      if (attempts > 0 && now.getTime() - windowStart >= LOGIN_LOCKOUT_MS) attempts = 0;
      if (attempts >= MAX_LOGIN_ATTEMPTS) {
        return Math.ceil((windowStart + LOGIN_LOCKOUT_MS - now.getTime()) / 1000);
      }
      if (attempts === 0) windowStart = now.getTime();
      // Counted before the password check so parallel requests cannot slip past.
      attempts += 1;
      return 0;
    },
    reset(): void {
      attempts = 0;
    },
  };
}

export function readCookie(header: string | undefined, name: string): string | null {
  for (const part of header?.split(';') ?? []) {
    const separator = part.indexOf('=');
    if (separator > 0 && part.slice(0, separator).trim() === name) {
      return part.slice(separator + 1).trim();
    }
  }
  return null;
}
