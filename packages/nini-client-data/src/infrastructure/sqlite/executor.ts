/**
 * The one seam between "storage semantics" and "where does SQLite come from"
 * (infrastructure, shared by every SQLite adapter).
 *
 * Four platforms will run the **same** `schema.sql` and the same statement text:
 *
 *   Node / tests     the driver built into Node (synchronous, zero deps)
 *   Tauri desktop    `rusqlite`                  (Rust, synchronous)
 *   Browser          SQLite compiled to WASM     (asynchronous, OPFS)
 *   React Native     `expo-sqlite` / `op-sqlite` (asynchronous)
 *
 * So `SqliteStorage` owns the 11 `HostStorage` methods and every piece of
 * semantic glue (key mapping, host partitioning, cursors), and knows nothing
 * about drivers; a platform only implements the five calls below.
 *
 * Anything this interface does **not** have is a deliberate omission:
 *
 *   - no `prepare()` caching contract — an implementation may cache statements
 *     internally, but the caller cannot depend on it;
 *   - no row objects with column metadata — a row is a plain object;
 *   - no JSON or regular-expression helpers — SQL stays portable (the merge
 *     rules use only core functions: `length`, `coalesce`, `instr`, `char`), so
 *     a build without extensions behaves identically.
 *
 * `T | Promise<T>` on every method is not laziness: Node and Rust are
 * synchronous, WASM/RN are not, and forcing one shape makes the other lie.
 * `SqliteStorage` therefore `await`s every call — which costs nothing when the
 * value is already there.
 */

/** A value the driver can bind. `undefined` is never bound; use `null`. */
export type SqlValue = string | number | bigint | null | Uint8Array;

export interface SqlExecutor {
  /**
   * Run DDL / statements with no result. Several statements separated by `;`
   * are allowed and must be executed in order (this is how `schema.sql` runs).
   */
  exec(sql: string): void | Promise<void>;

  /** One row, or `undefined`. */
  get<T = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlValue[],
  ): T | undefined | Promise<T | undefined>;

  /** Every row of a result set, in the order the SQL asked for. */
  all<T = Record<string, unknown>>(sql: string, params?: readonly SqlValue[]): T[] | Promise<T[]>;

  /** A write; the number of affected rows. */
  run(sql: string, params?: readonly SqlValue[]): number | Promise<number>;

  /**
   * Run `fn` atomically: every statement inside is committed together or not at
   * all. A nested call reuses the outer transaction (a savepoint, or nothing at
   * all) — `fn` must never see a partially applied outer batch.
   */
  transaction<T>(fn: () => T | Promise<T>): T | Promise<T>;
}
