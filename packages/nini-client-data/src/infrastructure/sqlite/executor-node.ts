/// <reference path="../../../types/node-sqlite.d.ts" />
import { DatabaseSync } from 'node:sqlite';

import type { SqlExecutor, SqlValue } from './executor';

/**
 * `SqlExecutor` on the SQLite that ships with Node (infrastructure, Node only).
 *
 * This is the **only** file in `src/infrastructure/` that knows the driver
 * exists; everything else talks to `SqlExecutor`. Porting to Tauri (`rusqlite`),
 * WASM or React Native means writing one of these, not a second `SqliteStorage`.
 *
 * `node:sqlite.DatabaseSync` is synchronous and backed by the SQLite C library
 * itself (no WASM, no native addon), which is why `commitEvents` can hold
 * `BEGIN IMMEDIATE … COMMIT` across a whole 5000-row batch with no async gap.
 *
 * Transactions: `transaction()` opens `BEGIN IMMEDIATE` (write lock taken up
 * front, so two connections cannot interleave a read-then-write) and nested
 * calls use a savepoint. The callback may be async — the commit happens after it
 * settles, never between two of its statements.
 */
export interface NodeSqlExecutorOptions {
  /** `':memory:'` (default) or a file path. */
  path?: string;
  /** Run `PRAGMA journal_mode = WAL` etc. Default `true`; `:memory:` ignores WAL. */
  pragmas?: boolean;
}

export class NodeSqlExecutor implements SqlExecutor {
  readonly #db: DatabaseSync;
  #depth = 0;

  constructor(options: NodeSqlExecutorOptions = {}) {
    this.#db = new DatabaseSync(options.path ?? ':memory:');
    if (options.pragmas ?? true) {
      // `journal_mode` cannot change inside a transaction; nothing is open yet.
      this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
    }
  }

  exec(sql: string): void {
    this.#db.exec(sql);
  }

  get<T = Record<string, unknown>>(sql: string, params: readonly SqlValue[] = []): T | undefined {
    const row = this.#db.prepare(sql).get(...params);
    return row as T | undefined;
  }

  all<T = Record<string, unknown>>(sql: string, params: readonly SqlValue[] = []): T[] {
    return this.#db.prepare(sql).all(...params) as T[];
  }

  run(sql: string, params: readonly SqlValue[] = []): number {
    return Number(this.#db.prepare(sql).run(...params).changes);
  }

  async transaction<T>(fn: () => T | Promise<T>): Promise<T> {
    const nested = this.#depth > 0;
    const savepoint = `sp_${this.#depth}`;
    this.#db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
    this.#depth += 1;
    try {
      const result = await fn();
      this.#depth -= 1;
      this.#db.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT');
      return result;
    } catch (error) {
      this.#depth -= 1;
      try {
        this.#db.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
      } catch {
        // SQLite already aborted the transaction itself (e.g. a constraint it
        // escalated); the original error is the one worth reporting.
      }
      throw error;
    }
  }

  /** `page_count * page_size` — the on-disk size of this database. */
  usageBytes(): number {
    const pages = Number(this.#db.prepare('PRAGMA page_count').get()?.page_count ?? 0);
    const size = Number(this.#db.prepare('PRAGMA page_size').get()?.page_size ?? 0);
    return pages * size;
  }

  /** Release the file handle / memory. */
  close(): void {
    this.#db.close();
  }
}
