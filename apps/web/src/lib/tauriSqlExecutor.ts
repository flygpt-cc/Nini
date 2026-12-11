/**
 * The desktop `SqlExecutor`: Tauri IPC → `nini-client-db` (`rusqlite` + SQLCipher).
 *
 * `SqliteStorage` (`@nini/client-data`) owns every piece of storage semantics and
 * only asks for six driver calls (see `sqlite/executor.ts`). On the desktop those
 * six calls are the `db_*` commands registered by `apps/desktop/src-tauri`:
 *
 * | `SqlExecutor`            | command      |
 * | ------------------------ | ------------ |
 * | `all`                    | `db_all`     |
 * | `run`                    | `db_run`     |
 * | `exec`                   | `db_exec`    |
 * | `batch`                  | `db_batch`   |
 * | `begin/commit/rollback`  | `db_exec` with `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` |
 * | (boot self-check)        | `db_cipher`  |
 *
 * Two things this file is deliberately careful about:
 *
 *   1. **The value ABI is the crate's**, not JSON's. `nini-client-db` has no
 *      driver-side `Date`/`BigInt` support: a `BLOB` travels as
 *      `{"$b64": "<base64>"}` in both directions (`src/value.rs` is the
 *      authority), and a JSON number must fit `i64`. Passing a `Uint8Array` or a
 *      2^63 integer straight through IPC would fail *in Rust* with
 *      `UnsupportedParameter` / `IntegerOutOfRange` — the conversions live here so
 *      the failure is a local, readable `Error` with the command name in it.
 *   2. **Nothing is swallowed.** Every rejection is re-thrown as an `Error` that
 *      names the command and keeps the original as `cause`. The one exception is
 *      `rollback()` when no transaction is open: the `SqlExecutor` contract says
 *      that call must be safe (it is a `finally` backstop), and SQLite answers
 *      "cannot rollback - no transaction is active".
 *
 * The database file path is **not** known here: the Rust side decides
 * (`app_data_dir()/client-data.sqlite3`) and the key lives in the macOS Keychain.
 * The web layer never sees either.
 */

import type { SqlExecutor, SqlValue } from '@nini/client-data/sqlite';

/** The shape of Tauri's `invoke` (`withGlobalTauri` exposes it on `window`). */
export interface TauriInvoke {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
}

/** One statement of `db_batch`, the wire shape of `nini_client_db::Statement`. */
export interface TauriBatchStatement {
  sql: string;
  params?: readonly SqlValue[];
}

/**
 * Is this the Tauri webview? (`window.__TAURI_INTERNALS__` is the v2 marker; the
 * `__TAURI__.core.invoke` and `__NINI_DESKTOP__.shell === 'tauri'` checks keep
 * older shells and the e2e fakes working.)
 */
export function isTauriRuntime(host?: unknown): boolean {
  const scope = (host ?? (typeof window === 'undefined' ? undefined : window)) as
    | {
        __TAURI_INTERNALS__?: unknown;
        __TAURI__?: { core?: { invoke?: unknown } };
        __NINI_DESKTOP__?: { shell?: string };
      }
    | undefined;
  if (!scope) return false;
  if (scope.__TAURI_INTERNALS__ !== undefined) return true;
  if (typeof scope.__TAURI__?.core?.invoke === 'function') return true;
  return scope.__NINI_DESKTOP__?.shell === 'tauri';
}

/**
 * The bridge to `invoke`, or `null` in a plain browser. `__TAURI_INTERNALS__` is
 * preferred (that is what Tauri v2 ships); `__TAURI__.core` is the public global
 * `withGlobalTauri` exposes.
 */
export function tauriInvokeBridge(host?: unknown): TauriInvoke | null {
  const scope = (host ?? (typeof window === 'undefined' ? undefined : window)) as
    | {
        __TAURI_INTERNALS__?: { invoke?: (...args: unknown[]) => Promise<unknown> };
        __TAURI__?: { core?: { invoke?: (...args: unknown[]) => Promise<unknown> } };
      }
    | undefined;
  const internals = scope?.__TAURI_INTERNALS__;
  if (typeof internals?.invoke === 'function') {
    return {
      invoke: <T>(command: string, args?: Record<string, unknown>) =>
        internals.invoke!(command, args) as Promise<T>,
    };
  }
  const core = scope?.__TAURI__?.core;
  if (typeof core?.invoke === 'function') {
    return {
      invoke: <T>(command: string, args?: Record<string, unknown>) =>
        core.invoke!(command, args) as Promise<T>,
    };
  }
  return null;
}

/**
 * A `SqlExecutor` over the desktop `db_*` commands.
 *
 * `invoke` is injectable so the node test can prove the SQL/payload shapes with a
 * fake bridge (no Tauri build, no keychain).
 *
 * `begin()` uses `BEGIN IMMEDIATE` — the same choice the Node driver makes: the
 * write lock is taken up front, so a read-then-write transaction cannot be
 * interleaved by the other webview sharing this connection.
 */
export interface TauriSqlExecutor extends SqlExecutor {
  /**
   * Several statements in **one** transaction (`db_batch`), returning the total
   * changed rows. Not part of `SqlExecutor` (the storage layer writes through
   * `begin`/`exec`/`commit`), but the command exists and is the cheapest way to
   * replay a mirror batch: one IPC round trip, one fsync.
   */
  batch(statements: readonly TauriBatchStatement[]): Promise<number>;
}

export function createTauriSqlExecutor(invoke: TauriInvoke): TauriSqlExecutor {
  const call = async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
    try {
      return await invoke.invoke<T>(command, args);
    } catch (error) {
      throw toCommandError(command, error);
    }
  };

  return {
    async exec(sql: string): Promise<void> {
      await call<null>('db_exec', { sql });
    },

    async get<T = Record<string, unknown>>(
      sql: string,
      params?: readonly SqlValue[],
    ): Promise<T | undefined> {
      const rows = await call<unknown[]>('db_all', { sql, params: encodeParams(params) });
      return rows.length > 0 ? (decodeRow(rows[0]) as T) : undefined;
    },

    async all<T = Record<string, unknown>>(sql: string, params?: readonly SqlValue[]): Promise<T[]> {
      const rows = await call<unknown[]>('db_all', { sql, params: encodeParams(params) });
      return rows.map((row) => decodeRow(row) as T);
    },

    async run(sql: string, params?: readonly SqlValue[]): Promise<number> {
      const changed = await call<number>('db_run', { sql, params: encodeParams(params) });
      // `u64` → JSON number; a single statement cannot change more than 2^53 rows
      // in practice, but reject rather than hand back a rounded count.
      if (!Number.isSafeInteger(changed)) {
        throw new Error(`tauri db_run returned a non-integer change count: ${String(changed)}`);
      }
      return changed;
    },

    async batch(statements: readonly TauriBatchStatement[]): Promise<number> {
      const stmts = statements.map((statement) => ({
        sql: statement.sql,
        params: encodeParams(statement.params),
      }));
      const changed = await call<number>('db_batch', { stmts });
      if (!Number.isSafeInteger(changed)) {
        throw new Error(`tauri db_batch returned a non-integer change count: ${String(changed)}`);
      }
      return changed;
    },

    async begin(): Promise<void> {
      await call<null>('db_exec', { sql: 'BEGIN IMMEDIATE' });
    },

    async commit(): Promise<void> {
      await call<null>('db_exec', { sql: 'COMMIT' });
    },

    async rollback(): Promise<void> {
      try {
        await call<null>('db_exec', { sql: 'ROLLBACK' });
      } catch (error) {
        // Contract: `rollback()` is a `finally` backstop and must be a no-op when
        // no transaction is open. Anything else is a real failure and re-throws.
        if (!isNoTransaction(error)) throw error;
      }
    },
  };
}

/**
 * `PRAGMA cipher_version` of the open store (`db_cipher`), or `null` when this is
 * not the desktop shell.
 *
 * The boot uses it as a self-check: a blank version means the binary is not
 * SQLCipher, and the local layer must not run over an unencrypted file. A reject
 * (e.g. `EncryptedStoreMismatch` from the Rust side) is *not* caught here — the
 * caller decides whether to warn or degrade.
 */
export async function tauriDbCipher(invoke?: TauriInvoke): Promise<string | null> {
  const bridge = invoke ?? tauriInvokeBridge();
  if (!bridge || !isTauriRuntime()) return null;
  try {
    return await bridge.invoke<string>('db_cipher');
  } catch (error) {
    throw toCommandError('db_cipher', error);
  }
}

/* ------------------------------------------------------------ value mapping */

/**
 * `SqlValue[]` → the crate's JSON ABI.
 *
 * `Uint8Array` becomes `{"$b64": …}` (the only object the crate accepts), and a
 * `bigint` is refused unless it fits `i64` — never silently converted.
 */
export function encodeParams(params: readonly SqlValue[] | undefined): unknown[] {
  return (params ?? []).map(encodeValue);
}

export function encodeValue(value: SqlValue): unknown {
  if (value === null) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number') {
    // JSON cannot carry NaN/±Inf and `JSON.stringify` would quietly turn them into
    // `null` — i.e. a different SQL value than the caller passed.
    if (!Number.isFinite(value)) {
      throw new Error(`non-finite number ${value} cannot be bound to SQLite over IPC`);
    }
    return value;
  }
  if (typeof value === 'bigint') {
    if (value < I64_MIN || value > I64_MAX) {
      throw new Error(`integer ${value} does not fit SQLite INTEGER (i64)`);
    }
    return Number(value);
  }
  if (value instanceof Uint8Array) {
    return { $b64: base64Encode(value) };
  }
  // The type says this cannot happen; a caller that ignored it gets a names error.
  throw new Error(`unsupported SQL parameter: ${Object.prototype.toString.call(value)}`);
}

/** One row from Rust → the shape the storage adapter expects (blobs decoded). */
export function decodeRow(row: unknown): Record<string, unknown> {
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw new Error(`tauri db_all returned a non-row value: ${JSON.stringify(row)}`);
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row as Record<string, unknown>)) {
    out[key] = isBlobEnvelope(value) ? base64Decode(value.$b64) : value;
  }
  return out;
}

function isBlobEnvelope(value: unknown): value is { $b64: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === '$b64' && typeof (value as { $b64: unknown }).$b64 === 'string';
}

const I64_MIN = -(2n ** 63n);
const I64_MAX = 2n ** 63n - 1n;

/* ------------------------------------------------------------- base64 codec */

/**
 * Base64 without a dependency. Both runtimes this file executes in (the Tauri
 * webview and Node ≥ 16, where the node test runs) have `btoa`/`atob`; the
 * chunking keeps a multi-MB vector on the stack (a spread would blow it).
 */
function base64Encode(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  const btoa = (globalThis as { btoa?: (input: string) => string }).btoa;
  if (typeof btoa !== 'function') throw new Error('base64 encoder unavailable in this runtime');
  return btoa(binary);
}

function base64Decode(text: string): Uint8Array {
  const atob = (globalThis as { atob?: (input: string) => string }).atob;
  if (typeof atob !== 'function') throw new Error('base64 decoder unavailable in this runtime');
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/* ------------------------------------------------------------------ errors */

function toCommandError(command: string, error: unknown): Error {
  if (error instanceof Error) {
    const wrapped = new Error(`tauri ${command} failed: ${error.message}`, { cause: error });
    wrapped.name = 'TauriSqlError';
    return wrapped;
  }
  // Tauri rejects with the command's `Err(String)` — a bare string, not an Error.
  const text = typeof error === 'string' ? error : JSON.stringify(error);
  const wrapped = new Error(`tauri ${command} failed: ${text}`, { cause: error });
  wrapped.name = 'TauriSqlError';
  return wrapped;
}

function isNoTransaction(error: unknown): boolean {
  return (
    error instanceof Error && /no transaction is active/i.test(error.message)
  );
}
