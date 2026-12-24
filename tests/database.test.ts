import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { createDb } from '../src/db/client.js';
import { events } from '../src/db/schema.js';

const BASE_ENV = { IG_ACCESS_TOKEN: 't', IG_USER_ID: '1', IG_USERNAME: 'me' };

// The cloud driver (libsql) is exercised in memory, so no Turso account is needed.
const DRIVERS = [
  ['local file driver', ':memory:'],
  ['cloud driver', { url: ':memory:', authToken: '' }],
] as const;

describe('database layer', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'igdb-'));
  });
  afterEach(() => {
    // Fails on Windows if close() left the database file open.
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps data after closing and reopening', () => {
    const path = join(dir, 'app.db');
    const first = createDb(path);
    first.db.insert(events).values({ level: 'info', message: 'saved' }).run();
    first.close();

    const second = createDb(path);
    expect(second.db.select().from(events).all().map((e) => e.message)).toEqual(['saved']);
    second.close();
  });

  it.each(DRIVERS)('rolls back a failed transaction on the %s', (_name, location) => {
    const { db, close } = createDb(location);
    expect(() =>
      db.transaction((tx) => {
        tx.insert(events).values({ level: 'info', message: 'half' }).run();
        throw new Error('crash');
      }),
    ).toThrow('crash');
    expect(db.select().from(events).all()).toHaveLength(0);
    close();
  });

  it('rejects half a Turso configuration', () => {
    expect(() => loadEnv({ ...BASE_ENV, TURSO_DATABASE_URL: 'libsql://x' })).toThrow(/TURSO/);
    expect(() => loadEnv({ ...BASE_ENV, TURSO_AUTH_TOKEN: 'secret' })).toThrow(/TURSO/);
    expect(() => loadEnv(BASE_ENV)).not.toThrow();
  });
});
