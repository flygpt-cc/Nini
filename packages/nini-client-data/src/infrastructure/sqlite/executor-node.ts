/* eslint-disable-next-line @typescript-eslint/triple-slash-reference -- Deliberate: the package compiles with `"types": []` and keeps the `node:sqlite` surface in `types/` (outside `src/`), so `domain/*` and `application/*` never see a platform global; a reference is the only way in (there is no module to `import` under `types: []`), and only this file that talks to SQLite pulls it in. */
/// <reference path="../../../types/node-sqlite.d.ts" />
import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';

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
 *
 * Statement cache (T631b): `run` / `get` / `all` share one bounded cache of
 * compiled statements keyed by their SQL text. `prepare()` costs ~5–7 µs, which
 * on a 64 µs single-row `put('parts')` was a third of the call once the write
 * path started issuing two more statements. The cache does **not** change how
 * many statements are sent (the counting tests still see the same numbers); it
 * only stops re-compiling the same text. `exec` is not cached: it is the
 * multi-statement DDL path, it is rare, and a schema change is exactly when a
 * stale entry would be wrong.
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

/**
 * How many compiled statements stay alive. 64 covers every SQL string this
 * package issues on any hot path (the store upserts, the search ledgers, the
 * `meta` rows, each read shape) with room to spare; past that the cache is a
 * leak with extra steps.
 */
const STATEMENT_CACHE_LIMIT = 64;

/**
 * Errors that mean "the compiled statement outlived the schema it was compiled
 * against", not "the SQL is wrong".
 *
 * `sqlite3_prepare_v2` recompiles most stale statements transparently, so these
 * are the residue: a table dropped/recreated between compile and step, a column
 * removed, a `writable_schema` rebuild, or a driver that surfaces SQLITE_SCHEMA
 * (errcode 17) instead. Any of them is worth **one** clean retry with a freshly
 * compiled statement; a second failure is the real error.
 */
const SCHEMA_CHANGE =
  /database schema has changed|no such table|no such column|has no column named|SQLITE_SCHEMA/i;

/** One cached statement plus the mode it was compiled in (**`get`/`all` never read bigints** — see `#prepared`). */
interface CachedStatement {
  readonly statement: StatementSync;
  readonly readBigInts: boolean;
}

export class NodeSqlExecutor implements SqlExecutor {
  readonly #db: DatabaseSync;
  /** Insertion order is the LRU order: a hit is deleted and re-inserted at the end. */
  readonly #statements = new Map<string, CachedStatement>();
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
    const row = this.#withSchemaHealing(sql, false, (statement) => statement.get(...params));
    return row as T | undefined;
  }

  all<T = Record<string, unknown>>(sql: string, params: readonly SqlValue[] = []): T[] {
    return this.#withSchemaHealing(sql, false, (statement) => statement.all(...params)) as T[];
  }

  run(sql: string, params: readonly SqlValue[] = []): number {
    // **FTS5 poisons `last_insert_rowid` with a value > 2^53.** Measured here:
    // `DELETE FROM parts_fts …` on a `contentless_delete=1` table (5,000 rows)
    // fails with "Value is too large to be represented as a JavaScript number:
    // 9007336693694464" — not on a column read, but on the `last_insert_rowid`
    // that `StatementSync.run()` converts for *every* statement. The id is
    // connection-global, so once an FTS delete has set it, even the next plain
    // `UPDATE search_sessions …` throws unless its statement also reads bigints.
    //
    // So every `run()` statement is told to read bigints **once, when it is
    // compiled**: `run()` returns `changes` only, never a row, so no caller can
    // observe a bigint. `get` and `all` deliberately keep numbers — every column
    // this package reads is a safe integer by construction (search rowids ≤
    // 1023·2^40 + local) — which is why the cache remembers the mode and will
    // recompile rather than hand a numbers-mode statement to `run` (or the
    // reverse). Feature-detected: `setReadBigInts` is absent on old Node builds.
    const result = this.#withSchemaHealing(sql, true, (statement) => statement.run(...params));
    return Number(result.changes);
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
    const pages = Number(this.get<{ page_count: number }>('PRAGMA page_count')?.page_count ?? 0);
    const size = Number(this.get<{ page_size: number }>('PRAGMA page_size')?.page_size ?? 0);
    return pages * size;
  }

  /**
   * Forget every compiled statement. `close()` calls it so the cache never
   * outlives the connection, the schema-change retry calls it, and a test uses
   * it to prove the retry really discarded the stale entries.
   */
  clearStatementCache(): void {
    this.#statements.clear();
  }

  /** How many statements are cached right now (≤ `STATEMENT_CACHE_LIMIT`). */
  get statementCacheSize(): number {
    return this.#statements.size;
  }

  /** Release the file handle / memory. */
  close(): void {
    this.clearStatementCache();
    this.#db.close();
  }

  /**
   * The cached statement for `sql`, compiling and caching it on a miss.
   *
   * One `Map` is the whole LRU: insertion order is recency order, a hit is
   * `delete` + `set` to move it to the end, and an insert past the limit evicts
   * `keys().next()` — the least recently used. A statement text that is used in
   * both modes (`run` vs `get`/`all`) is a programming error, but the cache
   * still refuses to serve it wrong: it drops the entry and recompiles.
   */
  #prepared(sql: string, readBigInts: boolean): StatementSync {
    const hit = this.#statements.get(sql);
    if (hit && hit.readBigInts === readBigInts) {
      this.#statements.delete(sql);
      this.#statements.set(sql, hit);
      return hit.statement;
    }
    if (hit) this.#statements.delete(sql);
    const statement = this.#db.prepare(sql);
    if (readBigInts) {
      const configurable = statement as unknown as { setReadBigInts?: (value: boolean) => void };
      configurable.setReadBigInts?.(true);
    }
    this.#statements.set(sql, { statement, readBigInts });
    if (this.#statements.size > STATEMENT_CACHE_LIMIT) {
      const oldest = this.#statements.keys().next();
      if (!oldest.done) this.#statements.delete(oldest.value);
    }
    return statement;
  }

  /**
   * Run `use` with the cached statement, and **once** more with a fresh one if
   * the failure is a schema change.
   *
   * Why a retry and not "trust prepare_v2": a migration or `applySchema()` can
   * drop/recreate a table under a statement that is already compiled, and on
   * some builds the stale statement surfaces `SQLITE_SCHEMA` or `no such table`
   * instead of recompiling. Clearing the cache and compiling again is the
   * documented client behaviour; a second failure throws the **first** error, so
   * a genuine typo reads exactly like it did before the cache existed.
   */
  #withSchemaHealing<T>(
    sql: string,
    readBigInts: boolean,
    use: (statement: StatementSync) => T,
  ): T {
    try {
      return use(this.#prepared(sql, readBigInts));
    } catch (error) {
      if (!isSchemaChange(error)) throw error;
      this.clearStatementCache();
      try {
        return use(this.#prepared(sql, readBigInts));
      } catch {
        throw error;
      }
    }
  }
}

/** A schema-change-class error: the message taxonomy, or the `SQLITE_SCHEMA` code (17). */
function isSchemaChange(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as Error & { errcode?: number }).errcode;
  return code === 17 || SCHEMA_CHANGE.test(error.message);
}
