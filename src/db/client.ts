import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from './schema.js';

export const PROD_DB_PATH = fileURLToPath(new URL('../../data/app.db', import.meta.url));
export const DRY_RUN_DB_PATH = fileURLToPath(new URL('../../data/dry-run.db', import.meta.url));
const MIGRATIONS_DIR = fileURLToPath(new URL('./migrations', import.meta.url));

/**
 * DRY_RUN uses an isolated SQLite file so simulated replies can never mark
 * real comments as replied in the production database.
 */
export function resolveDbPath(dryRun: boolean): string {
  return dryRun ? DRY_RUN_DB_PATH : PROD_DB_PATH;
}

export function createDb(path: string = PROD_DB_PATH) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });

  const sqlite = new Database(path);
  // WAL lets the UI read while the engine writes.
  sqlite.pragma('journal_mode = WAL');
  // FULL: the 'sending' mark must survive a power cut, or a reply could be sent twice.
  sqlite.pragma('synchronous = FULL');
  // SQLite ignores foreign keys unless this is switched on for each connection.
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('busy_timeout = 5000');

  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: MIGRATIONS_DIR });
  db.insert(schema.engineState).values({ id: 1 }).onConflictDoNothing().run();
  // Remove any previously saved advanced safety overrides so internal defaults always apply.
  sqlite
    .prepare(
      `DELETE FROM settings WHERE key IN (
        'poll_interval', 'full_sweep_interval', 'gap_growth', 'gap_max_cap',
        'post_cooldown_replies', 'post_cooldown_multiplier', 'recovery_success_count',
        'block_gap_multiplier', 'block_gap_hours', 'rate_limit_cooldown_default_min'
      )`,
    )
    .run();

  return { db, close: () => sqlite.close() };
}

export type Db = ReturnType<typeof createDb>['db'];
