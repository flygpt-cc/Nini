/**
 * The wire contract between `executor.ts` (main thread) and `worker.ts` (the
 * dedicated worker that owns the database).
 *
 * Why a worker at all
 * -------------------
 * `opfs-sahpool` only works inside a worker: it acquires synchronous access
 * handles there, and the main thread cannot. The worker therefore owns the
 * connection, and the main thread may only *ask* — which is exactly the shape
 * `SqlExecutor` already has (`T | Promise<T>`).
 *
 * Why one message per operation, with an `id`
 * ---------------------------
 * The executor keeps a single queue and never has more than one request in
 * flight (see `executor.ts`), so ordering is already guaranteed by the sender.
 * The `id` is not for multiplexing: it is how a late answer (after a timeout or
 * a worker restart) is recognised as stale instead of settling the wrong
 * promise.
 *
 * What is **not** here
 * --------------------
 * No `transaction(fn)` callback, no `prepare()` handle, no pragma management.
 * Those are the same omissions as `SqlExecutor` (see
 * `packages/nini-client-data/src/infrastructure/sqlite/executor.ts`), for the
 * same reason: the transaction is explicit state the caller owns, so an `await`
 * in the middle of it cannot let somebody else's statement in.
 */

/** A value that can cross `postMessage` and be bound by the worker. */
export type SqlWireValue = string | number | bigint | null | Uint8Array;

/** One statement of a `batch` request. Mirrors the desktop `db_batch` shape. */
export interface SqlBatchStatement {
  readonly sql: string;
  readonly params?: readonly SqlWireValue[];
}

/**
 * Every request the main thread may send. `open` is always the first one (the
 * database name is a runtime decision, not something a worker URL can carry).
 */
export type SqlRequest =
  | { readonly id: number; readonly op: 'open'; readonly database: string }
  | { readonly id: number; readonly op: 'exec'; readonly sql: string }
  | {
      readonly id: number;
      readonly op: 'all';
      readonly sql: string;
      readonly params: readonly SqlWireValue[];
    }
  | {
      readonly id: number;
      readonly op: 'get';
      readonly sql: string;
      readonly params: readonly SqlWireValue[];
    }
  | {
      readonly id: number;
      readonly op: 'run';
      readonly sql: string;
      readonly params: readonly SqlWireValue[];
    }
  | { readonly id: number; readonly op: 'batch'; readonly statements: readonly SqlBatchStatement[] }
  | { readonly id: number; readonly op: 'begin' }
  | { readonly id: number; readonly op: 'commit' }
  | { readonly id: number; readonly op: 'rollback' }
  | { readonly id: number; readonly op: 'close' };

/** What the worker actually opened — evidence, not input. */
export interface SqlOpenInfo {
  /** Logical name the caller asked for (`nini-client-<accountKey>`). */
  readonly database: string;
  /** The path inside the pool (`/<database>.sqlite3`). */
  readonly filename: string;
  readonly sqliteVersion: string;
  /** The VFS the connection reports (`opfs-sahpool`). */
  readonly vfs: string;
  /** `delete` on this VFS; never `wal` (see `sqlite/pragmas.ts`). */
  readonly journalMode: string;
  /** The pragmas this executor chose for the browser VFS, in order. */
  readonly pragmas: readonly string[];
}

/** A failure flattened for `postMessage`: an `Error` would lose `name`/`code`. */
export interface SqlFailure {
  readonly name: string;
  readonly message: string;
  /** `SQLite3Error.resultCode`, when the driver gave one. */
  readonly code?: number;
}

/**
 * `ready` / `fatal` are unsolicited (they belong to the worker's own boot);
 * `result` / `error` answer a request and echo its `id`.
 */
export type SqlResponse =
  | { readonly type: 'ready'; readonly sqliteVersion: string }
  | { readonly type: 'fatal'; readonly failure: SqlFailure }
  | {
      readonly type: 'result';
      readonly id: number;
      /** `get`: the row, or `null` when there was none. */
      readonly row?: unknown;
      /** `all`: every row. */
      readonly rows?: unknown[];
      /** `run` / `batch`: affected rows. */
      readonly changes?: number;
      /** `open`: what was opened. */
      readonly opened?: SqlOpenInfo;
    }
  | { readonly type: 'error'; readonly id: number; readonly failure: SqlFailure };

/** The success half of `SqlResponse` — what a caller sees once errors rejected. */
export type SqlResultResponse = Extract<SqlResponse, { type: 'result' }>;

/**
 * Database names are turned into OPFS paths, so they are validated rather than
 * escaped: `nini-client-<accountKey>` is the only shape anybody uses, and a name
 * that would climb out of the pool directory is a bug, not a feature.
 */
const DATABASE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;

export function assertDatabaseName(database: string): void {
  if (!DATABASE_NAME.test(database)) {
    throw new Error(
      `invalid sqlite database name ${JSON.stringify(database)}: expected ${DATABASE_NAME}`,
    );
  }
}

/** `nini-client-abc` → `/nini-client-abc.sqlite3` (a path inside the pool). */
export function databaseFilename(database: string): string {
  assertDatabaseName(database);
  return `/${database}.sqlite3`;
}
