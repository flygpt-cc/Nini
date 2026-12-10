/* eslint-disable-next-line @typescript-eslint/triple-slash-reference -- Deliberate: the package compiles with `"types": []` and keeps the `node:sqlite` surface in `types/` (outside `src/`), so `domain/*` and `application/*` never see a platform global; a reference is the only way in (there is no module to `import` under `types: []`), and only this file that talks to SQLite pulls it in. */
/// <reference path="../../../types/node-sqlite.d.ts" />
import { DatabaseSync } from 'node:sqlite';

import type { SqlExecutor, SqlValue } from './executor';
import { pragmasFor } from './pragmas';

/**
 * `SqlExecutor` on the SQLite that ships with Node (infrastructure, Node only).
 *
 * This is the **only** file in `src/infrastructure/` that knows the driver
 * exists; everything else talks to `SqlExecutor`. Porting to Tauri (`rusqlite`),
 * WASM or React Native means writing one of these, not a second `SqliteStorage`.
 *
 * `DatabaseSync` is synchronous and backed by the SQLite C library itself (no
 * WASM, no native addon), which is why `begin()` … `commit()` can hold a whole
 * 5000-row batch with no async gap. The explicit transaction methods exist for
 * the *asynchronous* drivers (see `executor.ts`): this one would also work with
 * a callback, but the interface must be the one that is safe everywhere.
 *
 * Transactions: `begin()` takes the write lock up front (`BEGIN IMMEDIATE`) so
 * two connections cannot interleave a read-then-write; nested calls use
 * savepoints. `rollback()` is a **no-op when nothing is open**, which is what
 * lets the storage layer call it unconditionally in a `finally`.
 */
export interface NodeSqlExecutorOptions {
  /** `':memory:'` (default) or a file path. */
  path?: string;
  /**
   * Apply this executor's pragmas on construction (see `sqlite/pragmas.ts`).
   * Default `true`; a test that wants a pristine connection can turn it off.
   */
  pragmas?: boolean;
}

export class NodeSqlExecutor implements SqlExecutor {
  readonly #db: DatabaseSync;
  #depth = 0;

  constructor(options: NodeSqlExecutorOptions = {}) {
    const path = options.path ?? ':memory:';
    this.#db = new DatabaseSync(path);
    if (options.pragmas ?? true) {
      // Pragma per VFS, never in `schema.sql`: the browser build opens an OPFS
      // VFS that does not support WAL, and the same file must serve both.
      for (const pragma of pragmasFor(path)) this.#db.exec(pragma);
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
    const statement = this.#db.prepare(sql);
    // **FTS5 poisons `last_insert_rowid` with a value > 2^53.** Measured here:
    // `DELETE FROM parts_fts …` on a `contentless_delete=1` table (5,000 rows)
    // fails with "Value is too large to be represented as a JavaScript number:
    // 9007336693694464" — not on a column read, but on the `last_insert_rowid`
    // that `StatementSync.run()` converts for *every* statement. The id is
    // connection-global, so once an FTS delete has set it, even the next plain
    // `UPDATE search_sessions …` throws unless its statement also reads bigints.
    //
    // So every `run()` statement is told to read bigints: `run()` returns
    // `changes` only, never a row, so no caller can observe a bigint. `get` and
    // `all` deliberately keep numbers — every column this package reads is a
    // safe integer by construction (search rowids ≤ 1023·2^40 + local).
    // Feature-detected: `setReadBigInts` is absent on old Node builds.
    const configurable = statement as unknown as { setReadBigInts?: (value: boolean) => void };
    configurable.setReadBigInts?.(true);
    return Number(statement.run(...params).changes);
  }

  begin(): void {
    const nested = this.#depth > 0;
    this.#db.exec(nested ? `SAVEPOINT sp_${this.#depth}` : 'BEGIN IMMEDIATE');
    this.#depth += 1;
  }

  commit(): void {
    if (this.#depth === 0) return;
    this.#depth -= 1;
    this.#db.exec(this.#depth > 0 ? `RELEASE sp_${this.#depth}` : 'COMMIT');
  }

  /** Safe when nothing is open: the storage layer calls it from `finally`. */
  rollback(): void {
    if (this.#depth === 0) return;
    this.#depth -= 1;
    try {
      this.#db.exec(this.#depth > 0 ? `ROLLBACK TO sp_${this.#depth}; RELEASE sp_${this.#depth}` : 'ROLLBACK');
    } catch {
      // SQLite already aborted the transaction itself (e.g. a constraint it
      // escalated); the caller's original error is the one worth reporting.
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
