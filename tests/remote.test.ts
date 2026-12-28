import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Libsql from 'libsql';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createReconnectingDatabase, type RawConnection } from '../src/db/remote.js';
import * as schema from '../src/db/schema.js';

const DEAD = 'Hrana(Api("status=404 Not Found, body={\\"error\\":\\"stream not found: a:1\\"}"))';

let directory: string;
let connections: number;
/** Errors the next statements will throw, in order. */
let failures: string[];
let database: ReturnType<typeof createReconnectingDatabase>;

// A real libsql file connection whose statements can be made to fail like a lost stream.
function connect(): RawConnection {
  connections += 1;
  const real = new Libsql(join(directory, 'remote.db')) as unknown as RawConnection;
  return {
    exec: (sql) => real.exec(sql),
    close: () => {
      real.close();
    },
    prepare: (sql) => {
      const failure = failures.shift();
      if (failure !== undefined) throw new Error(failure);
      return real.prepare(sql);
    },
  };
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'remote-'));
  connections = 0;
  failures = [];
  database = createReconnectingDatabase(connect);
  database.exec('CREATE TABLE t (n INTEGER)');
});

afterEach(() => {
  database.close();
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch {
    // libsql may release the file late on Windows.
  }
});

const rows = () => database.prepare('SELECT n FROM t').raw().all();

describe('reconnecting database', () => {
  it('replaces a dropped stream and runs the statement once', () => {
    failures = [DEAD];
    database.prepare('INSERT INTO t VALUES (?)').run(1);
    expect(rows()).toEqual([[1]]);
    expect(connections).toBe(2);
  });

  it('does not repeat a statement whose outcome is unknown, but recovers next time', () => {
    failures = ['Hrana(Http("connection reset"))'];
    expect(() => database.prepare('INSERT INTO t VALUES (1)').run()).toThrow(/connection reset/);
    expect(rows()).toEqual([]);
    expect(connections).toBe(2);
  });

  it('keeps the connection after an ordinary SQL error', () => {
    expect(() => database.prepare('SELECT * FROM missing').all()).toThrow();
    expect(rows()).toEqual([]);
    expect(connections).toBe(1);
  });

  it('fails the whole transaction when the stream dies inside it', () => {
    const run = database.transaction(() => {
      database.prepare('INSERT INTO t VALUES (1)').run();
      failures = [DEAD];
      database.prepare('INSERT INTO t VALUES (2)').run();
    });
    expect(run).toThrow(/stream not found/);
    expect(rows()).toEqual([]);
    database.transaction(() => database.prepare('INSERT INTO t VALUES (3)').run())();
    expect(rows()).toEqual([[3]]);
  });

  it('works with Drizzle, migrations and a drop between queries', () => {
    const db = drizzle(database as never, { schema });
    migrate(db, { migrationsFolder: 'src/db/migrations' });
    db.insert(schema.engineState).values({ id: 1 }).run();
    failures = [DEAD];
    expect(db.select().from(schema.engineState).get()?.status).toBe('stopped');
    failures = [DEAD];
    expect(db.update(schema.engineState).set({ shouldRun: true }).run().changes).toBe(1);
    db.transaction((tx) => {
      tx.insert(schema.settings).values({ key: 'k', value: 1 }).run();
    });
    expect(db.select().from(schema.settings).all()).toHaveLength(1);
  });
});
