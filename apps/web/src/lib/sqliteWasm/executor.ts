/**
 * The browser `SqlExecutor`: one `SqlExecutor` on the main thread, one worker
 * that owns the OPFS database (`worker.ts`), and a **single queue** in between.
 *
 * Why a single queue, when the worker already answers one message at a time
 * ---------------------------------------------------------------
 * Because a transaction is explicit state that some caller owns between two
 * `await`s (`sqlite/executor.ts` explains why there is no `transaction(fn)`).
 * Two independent senders would mean a `run()` from one of them could land
 * between somebody else's `BEGIN` and `COMMIT`. So every call goes through
 * `enqueue()`, which posts the next request only after the previous answer
 * arrived. Serial by construction, not by hope.
 *
 * Why the queue must be able to die
 * ---------------------------------
 * A worker can crash (OOM, a wasm trap, a terminated tab) or simply never answer
 * a statement that is wedged in the VFS. A promise that waits forever is worse
 * than an error: the storage layer's write gate would stay closed and the UI
 * would look frozen. So a crash, an `error` event or a per-request timeout calls
 * `fail()`, which **rejects the in-flight request and everything queued behind
 * it**, terminates the worker, and rejects every later call with the same error.
 * The executor is then permanently dead — honestly so — instead of half alive.
 *
 * What it does not do
 * -------------------
 * No retry, no restart, no pragma handling (the worker chooses its own), no
 * `prepare()` caching (a cached statement is a worker-side object; the wire has
 * no handle for it). `batch` is the one extension beyond `SqlExecutor`, with the
 * desktop `db_batch` shape, because the storage layer will want it in T653.
 */

import type { SqlExecutor, SqlValue } from '@nini/client-data/sqlite/executor';

import {
  assertDatabaseName,
  type SqlBatchStatement,
  type SqlFailure,
  type SqlOpenInfo,
  type SqlRequest,
  type SqlResponse,
  type SqlResultResponse,
  type SqlWireValue,
} from './protocol';
import {
  describeUnsupportedEnvironment,
  detectSqliteWasmEnvironment,
  type SqliteWasmEnvironment,
} from './environment';
import { probeSqlite, type SqliteProbeReport } from './probe';

/** The minimum of a DOM `Worker` this executor uses (a fake satisfies it in tests). */
export interface SqliteWasmWorkerLike {
  postMessage(message: unknown): void;
  terminate(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: { message?: string }) => void) | null;
  onmessageerror?: ((event: unknown) => void) | null;
}

export interface SqliteWasmExecutorOptions {
  /** Logical database name, e.g. `nini-client-<accountKey>`; also the OPFS file name. */
  readonly database: string;
  /** Injected by the node test; defaults to a module `Worker` on `worker.ts`. */
  readonly workerFactory?: () => SqliteWasmWorkerLike;
  /** Injected by the node test; defaults to `detectSqliteWasmEnvironment()`. */
  readonly environment?: SqliteWasmEnvironment;
  /** Per-request budget (a wedged statement must not hang the queue). */
  readonly timeoutMs?: number;
  /** Boot budget: wasm fetch + pool install on a cold profile. */
  readonly bootTimeoutMs?: number;
}

/** A request without its `id`: the executor assigns ids as it enqueues. */
type RequestInit = SqlRequest extends infer T
  ? T extends SqlRequest
    ? Omit<T, 'id'>
    : never
  : never;

interface Queued {
  readonly request: SqlRequest;
  readonly settle: (response: SqlResultResponse) => void;
  readonly fail: (error: Error) => void;
}

export interface SqliteWasmExecutor extends SqlExecutor {
  /** The name this executor was asked to open. */
  readonly database: string;
  /** What the page could do (see `environment.ts`); `supported === false` ⇒ `ready` rejects. */
  readonly environment: SqliteWasmEnvironment;
  /** Resolves once the worker booted **and** the database is open. Rejects when unsupported. */
  readonly ready: Promise<SqlOpenInfo>;
  /** `all`/`run`/`exec`/`begin`/`commit`/`rollback`, plus one batch in one transaction. */
  batch(statements: readonly SqlBatchStatement[]): Promise<number>;
  /** Engine / cipher / FTS5 facts, measured (see `probe.ts`). */
  probe(): Promise<SqliteProbeReport>;
  /** Close the connection, release the pool and terminate the worker. Idempotent. */
  close(): Promise<void>;
}

/** The page cannot run the OPFS executor at all (missing capability, not a bug). */
export class SqliteWasmUnsupportedError extends Error {
  readonly environment: SqliteWasmEnvironment;

  constructor(environment: SqliteWasmEnvironment) {
    super(`sqlite wasm/OPFS is unsupported here: ${describeUnsupportedEnvironment(environment)}`);
    this.name = 'SqliteWasmUnsupportedError';
    this.environment = environment;
  }
}

/** The worker crashed, timed out, or refused to boot; the executor is dead. */
export class SqliteWasmWorkerError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SqliteWasmWorkerError';
  }
}

/** A call after `close()` — a programming error, not an environment one. */
export class SqliteWasmClosedError extends Error {
  constructor(database: string) {
    super(`sqlite wasm executor for ${JSON.stringify(database)} is closed`);
    this.name = 'SqliteWasmClosedError';
  }
}

const DEFAULT_OPERATION_TIMEOUT_MS = 30_000;
const DEFAULT_BOOT_TIMEOUT_MS = 60_000;

export function createSqliteWasmExecutor(options: SqliteWasmExecutorOptions): SqliteWasmExecutor {
  const { database } = options;
  assertDatabaseName(database);
  const environment = options.environment ?? detectSqliteWasmEnvironment();
  const timeoutMs = options.timeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS;
  const bootTimeoutMs = options.bootTimeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS;

  let nextId = 1;
  let worker: SqliteWasmWorkerLike | null = null;
  let inFlight: { queued: Queued; timer: ReturnType<typeof setTimeout> } | null = null;
  const waiting: Queued[] = [];
  let failure: Error | null = null;
  let closed = false;
  let closing: Promise<void> | null = null;

  const boot = deferred<void>();
  void boot.promise.catch(() => undefined);

  let bootTimer: ReturnType<typeof setTimeout> | undefined;

  if (!environment.supported) {
    // No worker is created at all: an unsupported page must not even attempt the
    // boot, and every call rejects with the same explanatory error.
    failure = new SqliteWasmUnsupportedError(environment);
    boot.reject(failure);
  } else {
    try {
      worker = (options.workerFactory ?? defaultWorkerFactory)();
      worker.onmessage = handleMessage;
      worker.onerror = handleWorkerError;
      worker.onmessageerror = () => {
        fail(
          new SqliteWasmWorkerError('sqlite worker sent a message that could not be deserialised'),
        );
      };
      bootTimer = setTimeout(() => {
        fail(
          new SqliteWasmWorkerError(`sqlite worker did not become ready within ${bootTimeoutMs}ms`),
        );
      }, bootTimeoutMs);
    } catch (error) {
      failure =
        error instanceof Error
          ? new SqliteWasmWorkerError(`sqlite worker could not be created: ${error.message}`, {
              cause: error,
            })
          : new SqliteWasmWorkerError(`sqlite worker could not be created: ${String(error)}`);
      boot.reject(failure);
    }
  }

  const ready: Promise<SqlOpenInfo> = openDatabase();
  void ready.catch(() => undefined);

  /* ------------------------------------------------------------- queue core */

  function openDatabase(): Promise<SqlOpenInfo> {
    return (async () => {
      if (failure) throw failure;
      await boot.promise;
      const response = await enqueue({ op: 'open', database });
      if (!response.opened) {
        throw new SqliteWasmWorkerError('sqlite worker answered `open` without an SqlOpenInfo');
      }
      clearBootTimer();
      return response.opened;
    })();
  }

  function clearBootTimer(): void {
    if (bootTimer !== undefined) {
      clearTimeout(bootTimer);
      bootTimer = undefined;
    }
  }

  function enqueue(payload: RequestInit): Promise<SqlResultResponse> {
    if (failure) return Promise.reject(failure);
    if (closed) return Promise.reject(new SqliteWasmClosedError(database));
    return new Promise<SqlResultResponse>((resolve, reject) => {
      waiting.push({
        request: { ...payload, id: nextId++ } as SqlRequest,
        settle: resolve,
        fail: reject,
      });
      pump();
    });
  }

  /** Post the next request — only ever when nothing is in flight. */
  function pump(): void {
    if (inFlight || failure || closed) return;
    const next = waiting.shift();
    if (!next || !worker) return;
    const timer = setTimeout(() => {
      fail(
        new SqliteWasmWorkerError(
          `sqlite "${next.request.op}" got no answer within ${timeoutMs}ms`,
        ),
      );
    }, timeoutMs);
    inFlight = { queued: next, timer };
    try {
      worker.postMessage(next.request);
    } catch (error) {
      // Not clonable, or the worker is already gone: this one request fails and
      // the queue moves on (any real worker death arrives as `error`/`fatal`).
      clearTimeout(timer);
      inFlight = null;
      next.fail(
        error instanceof Error
          ? new SqliteWasmWorkerError(
              `sqlite ${next.request.op} could not be posted: ${error.message}`,
              {
                cause: error,
              },
            )
          : new SqliteWasmWorkerError(
              `sqlite ${next.request.op} could not be posted: ${String(error)}`,
            ),
      );
      pump();
    }
  }

  function handleMessage(event: { data: unknown }): void {
    const message = event.data as SqlResponse | null;
    if (!message || typeof message !== 'object') return;
    switch (message.type) {
      case 'ready':
        clearBootTimer();
        boot.resolve();
        return;
      case 'fatal':
        fail(toWorkerErrorFromFailure('boot', message.failure));
        return;
      case 'result': {
        const current = inFlight;
        if (!current || current.queued.request.id !== message.id) return;
        settleInFlight();
        current.queued.settle(message);
        pump();
        return;
      }
      case 'error': {
        const current = inFlight;
        if (!current || current.queued.request.id !== message.id) return;
        settleInFlight();
        current.queued.fail(toWorkerErrorFromFailure(current.queued.request.op, message.failure));
        pump();
        return;
      }
    }
  }

  function settleInFlight(): void {
    if (!inFlight) return;
    clearTimeout(inFlight.timer);
    inFlight = null;
  }

  function handleWorkerError(event: { message?: string }): void {
    fail(
      new SqliteWasmWorkerError(
        `sqlite worker crashed${event?.message ? `: ${event.message}` : ''}`,
      ),
    );
  }

  /** Kill the executor: the in-flight request and everything queued rejects. */
  function fail(error: Error): void {
    if (failure) return;
    failure = error;
    clearBootTimer();
    boot.reject(error);
    const dying = worker;
    worker = null;
    if (dying) {
      try {
        dying.terminate();
      } catch {
        /* already gone */
      }
    }
    const current = inFlight;
    inFlight = null;
    if (current) {
      clearTimeout(current.timer);
      current.queued.fail(error);
    }
    for (const queued of waiting.splice(0)) queued.fail(error);
  }

  /* ------------------------------------------------------------- SqlExecutor */

  const executor: SqliteWasmExecutor = {
    database,
    environment,
    ready,

    async exec(sql: string): Promise<void> {
      await ready;
      await enqueue({ op: 'exec', sql });
    },

    async all<T = Record<string, unknown>>(
      sql: string,
      params?: readonly SqlValue[],
    ): Promise<T[]> {
      await ready;
      const response = await enqueue({ op: 'all', sql, params: wireParams(params) });
      return (response.rows ?? []) as T[];
    },

    async get<T = Record<string, unknown>>(
      sql: string,
      params?: readonly SqlValue[],
    ): Promise<T | undefined> {
      await ready;
      const response = await enqueue({ op: 'get', sql, params: wireParams(params) });
      return response.row === null || response.row === undefined ? undefined : (response.row as T);
    },

    async run(sql: string, params?: readonly SqlValue[]): Promise<number> {
      await ready;
      const response = await enqueue({ op: 'run', sql, params: wireParams(params) });
      return response.changes ?? 0;
    },

    async batch(statements: readonly SqlBatchStatement[]): Promise<number> {
      await ready;
      const response = await enqueue({ op: 'batch', statements });
      return response.changes ?? 0;
    },

    async begin(): Promise<void> {
      await ready;
      await enqueue({ op: 'begin' });
    },

    async commit(): Promise<void> {
      await ready;
      await enqueue({ op: 'commit' });
    },

    /**
     * The contract says this is safe when nothing is open (`finally` backstop).
     * The worker is the authority on nesting, and answers `rollback` at depth 0
     * with a no-op — so the only special case here is a dead worker: there is
     * nothing left to undo, and throwing from a `finally` would mask the real
     * error.
     */
    async rollback(): Promise<void> {
      if (failure) return;
      if (closed) return;
      await ready;
      await enqueue({ op: 'rollback' });
    },

    async probe(): Promise<SqliteProbeReport> {
      await ready;
      return probeSqlite(executor);
    },

    close(): Promise<void> {
      closing ??= close();
      return closing;
    },
  };

  async function close(): Promise<void> {
    // Wait for the boot so `close()` right after construction cannot be
    // swallowed by the queue guard; a boot that failed has nothing to close.
    const opened = await ready.then(
      () => true,
      () => false,
    );
    if (opened && !failure && worker) {
      try {
        await enqueue({ op: 'close' });
      } catch {
        // The connection is going away either way.
      }
    }
    closed = true;
    const handle = worker;
    worker = null;
    if (handle) {
      try {
        handle.terminate();
      } catch {
        /* already gone */
      }
    }
  }

  return executor;
}

/**
 * `new Worker(new URL(...), { type: 'module' })` — written exactly like this
 * because that is the form Vite statically recognises, so `vite build` emits the
 * worker (and the `.wasm` it imports) as hashed assets. A string URL built at
 * runtime would work in dev and 404 in `dist`, which is the trap this line
 * avoids; `apps/desktop` serves the same `dist`.
 */
function defaultWorkerFactory(): SqliteWasmWorkerLike {
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  return worker as unknown as SqliteWasmWorkerLike;
}

function wireParams(params: readonly SqlValue[] | undefined): readonly SqlWireValue[] {
  return params ?? [];
}

/** A promise plus its settle functions (assigning them inside a callback narrows to `null`). */
function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  const box = {} as {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (error: unknown) => void;
  };
  box.promise = new Promise<T>((resolve, reject) => {
    box.resolve = resolve;
    box.reject = reject;
  });
  return box;
}

function toWorkerErrorFromFailure(op: string, failure: SqlFailure): Error {
  const error = new SqliteWasmWorkerError(
    `sqlite ${op} failed in the OPFS worker: ${failure?.message ?? 'unknown failure'}`,
  );
  // A driver name (`SQLite3Error`) is worth keeping — a caller may branch on it.
  // A bare `Error` from a boot failure is not: the useful name is this class.
  const name = failure?.name;
  if (typeof name === 'string' && name.length > 0 && name !== 'Error') {
    error.name = name;
  }
  if (typeof failure?.code === 'number') {
    (error as SqliteWasmWorkerError & { code?: number }).code = failure.code;
  }
  return error;
}
