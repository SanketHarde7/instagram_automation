import BetterSqlite3 from 'better-sqlite3';
import Libsql from 'libsql';
import { createReconnectingDatabase } from './remote.js';

export interface RemoteDatabase {
  readonly url: string;
  readonly authToken: string;
}

/**
 * Local files use better-sqlite3; a hosted Turso database uses libsql, which has the
 * same synchronous API. libsql is deliberately not used for local files: its close()
 * keeps the file open while prepared statements are waiting for garbage collection,
 * which on Windows blocks deleting or replacing the database.
 *
 * libsql ships its own type declarations, so this is the one place where they are
 * joined to the Drizzle types the rest of the app uses.
 */
export function openSqlite(
  location: string | RemoteDatabase,
  options: { readonly?: boolean; fileMustExist?: boolean } = {},
): BetterSqlite3.Database {
  if (typeof location === 'string') return new BetterSqlite3(location, options);
  const remote = createReconnectingDatabase(
    () =>
      new Libsql(location.url, {
        authToken: location.authToken,
      } as Libsql.Options),
  );
  return remote as unknown as BetterSqlite3.Database;
}
