/**
 * A Turso connection is one server-side stream. The server can drop it at any time
 * (idle, restart, move), and libsql then keeps failing on the dead stream forever.
 * This wrapper has the part of the database API the app and Drizzle use, and replaces
 * the connection when that happens.
 */

export interface RawStatement {
  raw(toggle?: boolean): RawStatement;
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface RawConnection {
  prepare(sql: string): RawStatement;
  exec(sql: string): unknown;
  close(): void;
}

type TransactionMode = '' | 'DEFERRED' | 'IMMEDIATE' | 'EXCLUSIVE';

// The server rejected the request without running it, so sending it again is safe.
const REFUSED = /stream not found|stream expired|stream_expired|invalid baton/i;
// Any protocol failure leaves the stream unusable, even if the outcome is unknown.
const BROKEN = /hrana|stream not found|stream expired|stream_expired|invalid baton/i;

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export function createReconnectingDatabase(connect: () => RawConnection) {
  let connection: RawConnection | null = null;
  let inTransaction = false;

  function open(): RawConnection {
    if (connection === null) {
      const next = connect();
      // Connection settings are lost with the stream, so apply them every time.
      next.exec('PRAGMA foreign_keys = ON');
      connection = next;
    }
    return connection;
  }

  function discard(): void {
    const old = connection;
    connection = null;
    // If the stream is still alive, free its write lock now instead of waiting for a timeout.
    if (inTransaction) {
      try {
        old?.exec('ROLLBACK');
      } catch {
        // The stream is gone, and the server has dropped the transaction with it.
      }
    }
    try {
      old?.close();
    } catch {
      // It is already dead.
    }
  }

  function execute<T>(sql: string, action: (current: RawConnection) => T): T {
    const verb = /^\s*(begin|commit|rollback)\b/i.exec(sql)?.[1]?.toLowerCase();
    // Inside a transaction the earlier statements are lost with the stream, so no retry.
    const canRetry = !inTransaction;
    try {
      let result: T;
      try {
        result = action(open());
      } catch (error) {
        if (BROKEN.test(messageOf(error))) discard();
        if (!canRetry || !REFUSED.test(messageOf(error))) throw error;
        result = action(open());
      }
      if (verb === 'begin') inTransaction = true;
      if (verb === 'commit' || verb === 'rollback') inTransaction = false;
      return result;
    } catch (error) {
      // A failed COMMIT or a dead stream ends the transaction.
      if (verb === 'commit' || verb === 'rollback' || connection === null) inTransaction = false;
      throw error;
    }
  }

  function prepare(sql: string) {
    let raw = false;
    // Prepared on use: a statement belongs to one connection and cannot outlive it.
    const use = <T>(action: (statement: RawStatement) => T): T =>
      execute(sql, (current) => {
        const statement = current.prepare(sql);
        if (raw) statement.raw(true);
        return action(statement);
      });
    const wrapper = {
      raw(toggle = true) {
        raw = toggle;
        return wrapper;
      },
      run: (...params: unknown[]) => use((statement) => statement.run(...params)),
      get: (...params: unknown[]) => use((statement) => statement.get(...params)),
      all: (...params: unknown[]) => use((statement) => statement.all(...params)),
    };
    return wrapper;
  }

  function exec(sql: string): void {
    execute(sql, (current) => current.exec(sql));
  }

  function transaction<A extends unknown[], R>(fn: (...args: A) => R) {
    const wrap =
      (mode: TransactionMode) =>
      (...args: A): R => {
        exec(`BEGIN ${mode}`);
        try {
          const result = fn(...args);
          // The stream died and the caller swallowed the error: nothing was saved.
          if (!inTransaction) throw new Error('Database connection lost during a transaction');
          exec('COMMIT');
          return result;
        } catch (error) {
          if (inTransaction) {
            try {
              exec('ROLLBACK');
            } catch {
              // Report the original failure, not the rollback's.
            }
          }
          throw error;
        }
      };
    return Object.assign(wrap(''), {
      deferred: wrap('DEFERRED'),
      immediate: wrap('IMMEDIATE'),
      exclusive: wrap('EXCLUSIVE'),
    });
  }

  return {
    prepare,
    exec,
    transaction,
    pragma(source: string): unknown[] {
      return prepare(`PRAGMA ${source}`).all();
    },
    close: discard,
  };
}
