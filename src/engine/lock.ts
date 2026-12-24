import { and, eq, isNull, lte, or } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { engineState } from '../db/schema.js';

// Longer than one Instagram request timeout, short enough to recover quickly after a crash.
export const LOCK_TTL_MS = 90_000;
export const LOCK_HEARTBEAT_MS = 20_000;
export const LOCK_RETRY_MS = 15_000;

/**
 * Takes or renews the single send lock. One UPDATE statement does both the check and
 * the write, so two copies of the app can never both succeed.
 */
export function acquireEngineLock(db: Db, owner: string, now: Date): boolean {
  const result = db
    .update(engineState)
    .set({ lockOwner: owner, lockExpiresAt: new Date(now.getTime() + LOCK_TTL_MS) })
    .where(
      and(
        eq(engineState.id, 1),
        or(
          isNull(engineState.lockOwner),
          eq(engineState.lockOwner, owner),
          lte(engineState.lockExpiresAt, now),
        ),
      ),
    )
    .run();
  return result.changes === 1;
}

export function releaseEngineLock(db: Db, owner: string): void {
  db.update(engineState)
    .set({ lockOwner: null, lockExpiresAt: null })
    .where(and(eq(engineState.id, 1), eq(engineState.lockOwner, owner)))
    .run();
}
