/**
 * The OPFS worker: the only place in the console where a SQLite connection
 * exists.
 *
 * `opfs-sahpool` is a worker-only VFS — it keeps synchronous access handles to
 * the pool's files, which the main thread is not allowed to have. So the worker
 * boots SQLite WASM, installs the pool, opens the requested database and then
 * answers one request at a time (`protocol.ts`).
 *
 * Three deliberate choices:
 *
 *   1. **`opfs-sahpool`, never WAL.** The pool cannot do WAL, and the pragma
 *      list is chosen here, not inherited from `schema.sql` or from Node (see
 *      `packages/nini-client-data/src/infrastructure/sqlite/pragmas.ts`).
 *      `temp_store = MEMORY` is a browser-only call: every pool slot is a real
 *      OPFS file handle held open for the session, and temp files would eat
 *      slots that the databases themselves need.
 *   2. **Transactions are the worker's own state**, mirroring `NodeSqlExecutor`:
 *      `BEGIN IMMEDIATE` at depth 0, `SAVEPOINT` deeper, and `rollback()` at
 *      depth 0 is a no-op. That is what lets `SqliteStorage` call `rollback()`
 *      unconditionally in a `finally`.
 *   3. **A failed request never kills the connection.** Every error is reported
 *      as an `error` response; only a failed *boot* is `fatal`. The main thread
 *      then decides to tear the worker down (see `executor.ts`) — and it is the
 *      messenger that terminates, not this file.
 *
 * The worker is started by `executor.ts` through
 * `new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })`, so
 * Vite emits it (and the `.wasm` it imports) as its own asset: the built `dist`
 * is self-contained and the desktop shell — which serves the same `dist` — needs
 * no dev server.
 */

import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import type { BindingSpec, Database, SAHPoolUtil, Sqlite3Static } from '@sqlite.org/sqlite-wasm';

import {
  databaseFilename,
  type SqlBatchStatement,
  type SqlFailure,
  type SqlOpenInfo,
  type SqlRequest,
  type SqlResponse,
  type SqlWireValue,
} from './protocol';

/**
 * The pragmas this executor applies to a browser connection, in order.
 *
 * Not exported: the main thread reads the applied list back from
 * `SqlOpenInfo.pragmas`, and nothing else may assume this list (importing this
 * module would boot a worker).
 */
const BROWSER_PRAGMAS: readonly string[] = [
  // The pool is single-writer and synchronous; the timeout only matters if a
  // second tab ever gets hold of the same pool directory.
  'PRAGMA busy_timeout = 5000',
  // Explicit "no WAL": `opfs-sahpool` cannot do it (`sqlite/pragmas.ts`).
  'PRAGMA journal_mode = DELETE',
  // Temp b-trees would each take a pool slot (a real OPFS handle).
  'PRAGMA temp_store = MEMORY',
];

/** The bit of `DedicatedWorkerGlobalScope` this file uses (lib.dom has no worker scope). */
interface WorkerScope {
  postMessage(message: unknown): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

const scope = self as unknown as WorkerScope;

let sqlite3: Sqlite3Static | null = null;
let pool: SAHPoolUtil | null = null;
let db: Database | null = null;
/** Transaction nesting, exactly as `NodeSqlExecutor` tracks it. */
let depth = 0;

/**
 * Boot immediately, in parallel with the main thread's own start-up: the wasm
 * fetch is the slowest part, and the first `open` request will already be
 * waiting for it.
 */
const boot: Promise<void> = initialize();
// A boot failure is reported to the main thread as `fatal`; this keeps the
// rejection from also showing up as an unhandled one when no request follows.
void boot.catch(() => undefined);

scope.onmessage = (event: { data: unknown }): void => {
  const request = event.data as SqlRequest | null;
  if (!request || typeof request !== 'object' || typeof request.id !== 'number') return;
  // One at a time, in arrival order. The executor already serialises, so this
  // chain is belt-and-braces — and it is what makes `batch` a real transaction
  // even if a second sender appears.
  void dispatch(request);
};

let tail: Promise<void> = Promise.resolve();

function dispatch(request: SqlRequest): Promise<void> {
  const run = tail.then(() => execute(request));
  // Keep the chain alive when one request throws: `execute` reports and
  // resolves, so `tail` never rejects.
  tail = run.catch(() => undefined);
  return run;
}

async function execute(request: SqlRequest): Promise<void> {
  try {
    await boot;
    const payload = run(request);
    reply({ type: 'result', id: request.id, ...payload });
  } catch (error) {
    reply({ type: 'error', id: request.id, failure: toFailure(error) });
  }
}

/** The synchronous body of one request, once the connection is up. */
function run(request: SqlRequest): Partial<Extract<SqlResponse, { type: 'result' }>> {
  switch (request.op) {
    case 'open':
      return { opened: open(request.database) };
    case 'exec':
      connection().exec(request.sql);
      return {};
    case 'all':
      return { rows: connection().selectObjects(request.sql, binding(request.params)) };
    case 'get':
      return { row: connection().selectObject(request.sql, binding(request.params)) ?? null };
    case 'run':
      connection().exec(request.sql, execOptions(request.params));
      return { changes: connection().changes() };
    case 'batch':
      return { changes: runBatch(request.statements) };
    case 'begin':
      begin();
      return {};
    case 'commit':
      commit();
      return {};
    case 'rollback':
      rollback();
      return {};
    case 'close':
      closeDatabase();
      return {};
  }
}

function initialize(): Promise<void> {
  return (async () => {
    sqlite3 = await sqlite3InitModule();
    // The pool directory is named explicitly instead of relying on the
    // `.opfs-sahpool` default: an origin may host more than one engine, and only
    // one instance can use a directory at a time.
    pool = await sqlite3.installOpfsSAHPoolVfs({
      directory: 'nini-opfs-sahpool',
      initialCapacity: 6,
    });
    reply({ type: 'ready', sqliteVersion: sqlite3.version.libVersion });
  })().catch((error: unknown) => {
    reply({ type: 'fatal', failure: toFailure(error) });
    throw error;
  });
}

function open(database: string): SqlOpenInfo {
  if (db) throw new Error(`a database is already open in this worker (${db.filename})`);
  const engine = sqlite3;
  const poolUtil = pool;
  if (!engine || !poolUtil) throw new Error('sqlite worker booted without a pool');
  const filename = databaseFilename(database);
  const connection = new poolUtil.OpfsSAHPoolDb(filename);
  db = connection;
  depth = 0;
  for (const pragma of BROWSER_PRAGMAS) connection.exec(pragma);
  return {
    database,
    filename: connection.dbFilename() ?? filename,
    sqliteVersion: engine.version.libVersion,
    vfs: connection.dbVfsName() ?? poolUtil.vfsName,
    journalMode: String(connection.selectValue('PRAGMA journal_mode') ?? ''),
    pragmas: BROWSER_PRAGMAS,
  };
}

/**
 * `bind: []` is **not** harmless: the OO1 API rejects an empty binding list on a
 * statement that takes no parameters ("This statement has no bindable
 * parameters"), which would turn every parameterless `get` into an error. So an
 * empty list has to travel as "no bindings at all".
 */
function binding(params: readonly SqlWireValue[]): BindingSpec | undefined {
  return params.length > 0 ? params : undefined;
}

function execOptions(params: readonly SqlWireValue[]): { bind?: BindingSpec } {
  const bind = binding(params);
  return bind ? { bind } : {};
}

function connection(): Database {
  if (!db) throw new Error('no database is open in this worker');
  return db;
}

/** `BEGIN IMMEDIATE` at the outermost level; a savepoint when nested. */
function begin(): void {
  const handle = connection();
  handle.exec(depth > 0 ? `SAVEPOINT sp_${depth}` : 'BEGIN IMMEDIATE');
  depth += 1;
}

function commit(): void {
  if (depth === 0) return;
  depth -= 1;
  connection().exec(depth > 0 ? `RELEASE sp_${depth}` : 'COMMIT');
}

/** Safe at depth 0: this is the `finally` backstop in `atomically()`. */
function rollback(): void {
  if (depth === 0) return;
  depth -= 1;
  try {
    connection().exec(depth > 0 ? `ROLLBACK TO sp_${depth}; RELEASE sp_${depth}` : 'ROLLBACK');
  } catch {
    // SQLite may already have aborted the transaction (a constraint can do
    // that); the caller's original error is the one worth reporting.
  }
}

/**
 * `batch` runs in **one** transaction when the caller has none open, so a
 * half-batch cannot be left behind. Inside somebody else's transaction it simply
 * joins it — issuing `BEGIN` there would fail (and, worse, on a driver that
 * allowed nesting it would commit someone else's work).
 */
function runBatch(statements: readonly SqlBatchStatement[]): number {
  if (statements.length === 0) return 0;
  const handle = connection();
  const outer = depth === 0;
  if (outer) begin();
  let changes = 0;
  try {
    for (const statement of statements) {
      handle.exec(statement.sql, execOptions(statement.params ?? []));
      changes += handle.changes();
    }
    if (outer) commit();
    return changes;
  } catch (error) {
    if (outer) rollback();
    throw error;
  }
}

/**
 * Close the connection and give the pool's handles back.
 *
 * `pauseVfs()` is what makes the next worker (a reload, a second tab) able to
 * install the same pool without waiting for this one to be garbage collected.
 */
function closeDatabase(): void {
  if (db) {
    db.close();
    db = null;
  }
  depth = 0;
  if (pool) pool.pauseVfs();
}

function reply(message: SqlResponse): void {
  scope.postMessage(message);
}

function toFailure(error: unknown): SqlFailure {
  if (error instanceof Error) {
    const code = (error as Error & { resultCode?: unknown }).resultCode;
    return {
      name: error.name || 'Error',
      message: error.message,
      ...(typeof code === 'number' ? { code } : {}),
    };
  }
  return { name: 'Error', message: String(error) };
}
