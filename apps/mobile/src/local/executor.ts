/**
 * The phone's `SqlExecutor` — `expo-sqlite` against the **encrypted** database.
 *
 * `@nini/client-data`'s `SqliteStorage` owns every storage rule and only asks
 * for the six driver calls in `sqlite/executor.ts`; this file is the React
 * Native driver, nothing else. In particular it does **not** re-implement keys,
 * host partitioning or cursors: those live in the package and are shared with
 * Node, Tauri and the browser.
 *
 * ## Why `begin`/`commit`/`rollback` (and not `withTransactionAsync`)
 *
 * expo-sqlite documents that `withTransactionAsync` is **not** exclusive: another
 * async task can interleave statements into the open transaction. The package's
 * executor interface was written for exactly that trap — the caller owns an
 * explicit transaction and `SqliteStorage` serialises the whole block behind one
 * gate — so this driver maps `begin()` to `BEGIN IMMEDIATE` over the *same*
 * connection. No callback is ever handed to the driver.
 *
 * `rollback()` must be safe with nothing open (it is a `finally` backstop), so a
 * "no transaction is active" rejection is swallowed; every other error is real
 * and re-thrown.
 *
 * ## Values
 *
 * `SqlValue` (`string | number | bigint | null | Uint8Array`) is narrowed to
 * what expo-sqlite can bind. A `bigint` outside the safe-integer range is
 * refused instead of rounded (a silently rounded row id is a wrong row), and
 * `undefined` never reaches the driver (a nullable column must be `null`).
 */

import type { SqlExecutor, SqlValue } from '@nini/client-data/sqlite-core';
import type { SQLiteBindValue, SQLiteDatabase } from 'expo-sqlite';

/** One statement of {@link ExpoSqlExecutor.batch}. */
export interface ExpoBatchStatement {
  sql: string;
  params?: readonly SqlValue[];
}

/**
 * `SqlExecutor` plus the one extra call the desktop driver also exposes: several
 * statements in one transaction. Not part of the package interface (the storage
 * layer writes through `begin`/`exec`/`commit`), but useful for a mirror batch
 * where one round trip beats N.
 */
export interface ExpoSqlExecutor extends SqlExecutor {
  batch(statements: readonly ExpoBatchStatement[]): Promise<number>;
  readonly db: SQLiteDatabase;
}

/** `SqlValue[]` → expo-sqlite bind values, refusing what cannot round-trip. */
export function toBindValues(params: readonly SqlValue[] | undefined): SQLiteBindValue[] {
  const out: SQLiteBindValue[] = [];
  for (const value of params ?? []) {
    if (value === null) {
      out.push(null);
    } else if (typeof value === 'string' || typeof value === 'number') {
      if (typeof value === 'number' && !Number.isFinite(value)) {
        throw new Error(`non-finite number ${value} cannot be bound to SQLite`);
      }
      out.push(value);
    } else if (typeof value === 'bigint') {
      if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
        throw new Error(`integer ${value} does not fit a JavaScript safe integer`);
      }
      out.push(Number(value));
    } else if (value instanceof Uint8Array) {
      out.push(value);
    } else {
      // The type says this cannot happen; a caller that ignored it gets a name.
      throw new Error(`unsupported SQL parameter: ${Object.prototype.toString.call(value)}`);
    }
  }
  return out;
}

/** `true` for the "nothing to roll back" answers of SQLite / SQLCipher. */
export function isNoTransaction(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no transaction is active/i.test(message);
}

export function createExpoSqlExecutor(db: SQLiteDatabase): ExpoSqlExecutor {
  return {
    db,

    async exec(sql: string): Promise<void> {
      await db.execAsync(sql);
    },

    async get<T = Record<string, unknown>>(
      sql: string,
      params?: readonly SqlValue[],
    ): Promise<T | undefined> {
      const row = await db.getFirstAsync<T>(sql, toBindValues(params));
      return row ?? undefined;
    },

    async all<T = Record<string, unknown>>(
      sql: string,
      params?: readonly SqlValue[],
    ): Promise<T[]> {
      return db.getAllAsync<T>(sql, toBindValues(params));
    },

    async run(sql: string, params?: readonly SqlValue[]): Promise<number> {
      const result = await db.runAsync(sql, toBindValues(params));
      return result.changes;
    },

    async begin(): Promise<void> {
      // `IMMEDIATE` takes the write lock up front, so a read-then-write inside
      // the block cannot be interleaved by another connection.
      await db.execAsync('BEGIN IMMEDIATE');
    },

    async commit(): Promise<void> {
      await db.execAsync('COMMIT');
    },

    async rollback(): Promise<void> {
      try {
        await db.execAsync('ROLLBACK');
      } catch (error) {
        if (!isNoTransaction(error)) throw error;
      }
    },

    async batch(statements: readonly ExpoBatchStatement[]): Promise<number> {
      if (statements.length === 0) return 0;
      await db.execAsync('BEGIN IMMEDIATE');
      let changed = 0;
      try {
        for (const statement of statements) {
          if (statement.params === undefined) {
            await db.execAsync(statement.sql);
            continue;
          }
          const result = await db.runAsync(statement.sql, toBindValues(statement.params));
          changed += result.changes;
        }
        await db.execAsync('COMMIT');
        return changed;
      } catch (error) {
        await db.execAsync('ROLLBACK').catch(() => undefined);
        throw error;
      }
    },
  };
}
