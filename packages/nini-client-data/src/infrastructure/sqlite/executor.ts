/**
 * The one seam between "storage semantics" and "where does SQLite come from"
 * (infrastructure, shared by every SQLite adapter).
 *
 * Four platforms run the **same** `schema.sql` and the same statement text:
 *
 *   Node / tests     the driver built into Node        (synchronous)
 *   Tauri desktop    `rusqlite`                        (synchronous)
 *   Browser          SQLite compiled to WASM over OPFS  (asynchronous)
 *   React Native     `expo-sqlite` / `op-sqlite`       (asynchronous)
 *
 * So `SqliteStorage` owns the 11 `HostStorage` methods and every piece of
 * semantic glue (key mapping, host partitioning, cursors), and knows nothing
 * about drivers; a platform only implements the calls below.
 *
 * Why `begin` / `commit` / `rollback` and **not** `transaction(fn)`
 * ----------------------------------------------------------------
 * A callback-shaped `transaction(fn)` is only correct for a *synchronous*
 * driver. On an async driver the callback's `await` yields to the event loop
 * while the transaction is open, and another queued statement can then run
 * inside it (or the driver can commit underneath a statement that has not
 * finished). expo-sqlite documents this exact trap; a WASM driver has the same
 * shape. "It works on Node because Node is synchronous" is precisely the bug
 * that would arrive later, on the platforms nobody tests locally.
 *
 * So the transaction is explicit state, and the caller owns it:
 *
 *     await exec.begin();
 *     try {
 *       …statements…
 *       await exec.commit();
 *     } catch (error) {
 *       await exec.rollback();
 *       throw error;
 *     }
 *
 * `SqliteStorage` serialises those blocks behind one internal gate (one
 * transaction at a time, `rollback()` in `finally` as a backstop), so no second
 * caller can open a statement inside someone else's transaction.
 *
 * Anything else this interface does **not** have is deliberate:
 *
 *   - no `prepare()` caching contract — an implementation may cache statements
 *     internally, but the caller cannot depend on it;
 *   - no row objects with column metadata — a row is a plain object;
 *   - no pragma handling — `journal_mode` etc. belong to whoever opened the
 *     database (`sqlite/pragmas.ts`), because the browser VFS may not support
 *     WAL at all.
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

  /** Start a transaction. Nested calls may reuse the outer one. */
  begin(): void | Promise<void>;

  /** Commit the transaction opened by the matching `begin()`. */
  commit(): void | Promise<void>;

  /**
   * Undo everything since the matching `begin()`. Must be **safe to call when
   * nothing is open** (already committed or rolled back), because
   * `SqliteStorage` calls it from a `finally` as a backstop.
   */
  rollback(): void | Promise<void>;
}

/**
 * Run `fn` between `begin()` and `commit()`, rolling back on any throw.
 *
 * This helper exists so the three-call dance is written once. It is *not* a
 * `transaction(fn)` on the interface: the transaction is still explicit state
 * the caller owns, and `fn` here is never handed to a driver that could commit
 * underneath an `await`. `rollback()` runs in `finally` as a backstop and must
 * be a no-op after a successful commit.
 */
export async function atomically<T>(
  exec: SqlExecutor,
  fn: () => Promise<T>,
): Promise<T> {
  await exec.begin();
  try {
    const result = await fn();
    await exec.commit();
    return result;
  } finally {
    try {
      await exec.rollback();
    } catch {
      // A driver that already closed the transaction must not mask the real
      // error, nor turn a success into a failure.
    }
  }
}
