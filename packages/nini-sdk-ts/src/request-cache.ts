/**
 * Request hygiene: in-flight merge, short-TTL cache, abort, and the one GET
 * retry the contract allows.
 *
 * Three rules, in the order they matter:
 *
 * 1. **Never send the same GET twice at the same time.** Two components that
 *    mount together (React StrictMode double-invokes effects), a reconnect and
 *    a panel refresh, or the user clicking the same session twice all want the
 *    same bytes. The second caller joins the first request's promise.
 * 2. **Reuse a just-finished GET for a moment.** `snapshot` / `messages` /
 *    `sessions` / `files` live 3 s, `/api/info` 5 s. Long enough to swallow a
 *    remount, short enough that the UI is never meaningfully stale.
 *    `cache:false` turns both this and the merge off for one call.
 * 3. **Abort must not leak.** When the last waiter aborts, the underlying
 *    request is cancelled; when one waiter aborts while another still waits,
 *    only that caller is rejected. Either way no unhandled rejection escapes.
 *
 * Writes are never merged, never cached, never retried (see `retry.ts`).
 */

import { NiniApiError } from './errors.js';
import { bumpStat } from './stats.js';
import { retryOnStoreBusy, type StoreBusyHooks } from './store-busy.js';
import { sleep } from './util.js';

/** Per-call knobs accepted by `Transport.request`. */
export interface RequestOptions {
  /** Cancel this call (component unmount, session switch, app backgrounded). */
  signal?: AbortSignal;
  /**
   * `false` disables both the in-flight merge and the short-TTL cache for this
   * call. Defaults to `true`; writes are never merged/cached regardless.
   */
  cache?: boolean;
}

/** Thrown when a caller's `AbortSignal` fires; never surfaced as a toast. */
export class RequestAbortedError extends Error {
  readonly code = 'aborted';

  constructor(message = '请求已取消') {
    super(message);
    this.name = 'AbortError';
  }
}

export function isAbortError(error: unknown): boolean {
  if (error instanceof RequestAbortedError) return true;
  if (!error || typeof error !== 'object') return false;
  const record = error as { name?: unknown; code?: unknown };
  return record.name === 'AbortError' || record.code === 'aborted';
}

/** Only `GET` (and `HEAD`) may be merged, cached or retried. */
export function isReadMethod(method: string): boolean {
  const verb = method.toUpperCase();
  return verb === 'GET' || verb === 'HEAD';
}

/**
 * Cache TTL by path, most specific first. Anything not listed is merged while
 * in flight but never cached: a stale `GET /api/sessions/{id}` or a file content
 * read right after an edit would be worse than one extra request.
 */
const CACHE_TTL: Array<{ pattern: RegExp; ttlMs: number }> = [
  { pattern: /^\/api\/sessions\/[^/?]+\/(snapshot|messages)(\?|$)/, ttlMs: 3_000 },
  { pattern: /^\/api\/sessions(\?|$)/, ttlMs: 3_000 },
  { pattern: /^\/api\/files\/(tree|content|diff)(\?|$)/, ttlMs: 3_000 },
  { pattern: /^\/api\/info(\?|$)/, ttlMs: 5_000 },
];

export function cacheTtlFor(path: string): number {
  for (const entry of CACHE_TTL) if (entry.pattern.test(path)) return entry.ttlMs;
  return 0;
}

/** Stable key: `GET /api/x?y=1` and the same body map to the same entry. */
export function requestKey(method: string, path: string, body?: unknown): string {
  let serialized = '';
  if (body !== undefined) {
    try {
      serialized = JSON.stringify(body);
    } catch {
      serialized = String(body);
    }
  }
  return `${method.toUpperCase()} ${path} ${serialized}`;
}

interface PendingEntry {
  promise: Promise<unknown>;
  controller: AbortController;
  waiters: number;
}

/** Upper bound on cached responses; entries are tiny (one page each). */
const CACHE_MAX_ENTRIES = 64;
const DEFAULT_RETRY_DELAY_MS = 250;

export interface CoalesceOptions {
  /** One extra attempt for a timeout-like GET error (never for writes). */
  retry?: boolean;
}

export class RequestCoalescer {
  private readonly pending = new Map<string, PendingEntry>();
  private readonly cache = new Map<string, { at: number; value: unknown }>();

  /**
   * T1147: `store_busy` retry hooks (shared policy in `store-busy.ts`). Both
   * transports pass the client's observer hooks here, so the UI sees every
   * retry and can offer the manual retry once the budget is spent.
   */
  constructor(private readonly storeBusyHooks: StoreBusyHooks = {}) {}

  /**
   * Run `exec` under the hygiene rules. `exec` receives the signal it must pass
   * to the underlying call so an abort can actually cancel the work.
   */
  async run<T>(
    method: string,
    path: string,
    body: unknown,
    options: RequestOptions | undefined,
    exec: (signal: AbortSignal) => Promise<T>,
    coalesce: CoalesceOptions = {},
  ): Promise<T> {
    const signal = options?.signal;
    if (signal?.aborted) {
      bumpStat('aborted');
      throw new RequestAbortedError();
    }

    const read = isReadMethod(method);
    const retry = read && coalesce.retry === true;

    if (!read || options?.cache === false) {
      // Writes (and opted-out reads): straight through, still cancellable.
      return await this.call(exec, signal, retry);
    }

    const key = requestKey(method, path, body);
    const ttl = cacheTtlFor(path);
    if (ttl > 0) {
      const hit = this.cache.get(key);
      if (hit) {
        if (Date.now() - hit.at < ttl) {
          bumpStat('cached');
          return hit.value as T;
        }
        this.cache.delete(key);
      }
    }

    let entry = this.pending.get(key);
    if (entry) {
      bumpStat('deduped');
    } else {
      entry = this.create(key, exec, ttl, retry);
    }
    entry.waiters += 1;
    return await this.await<T>(entry, key, signal);
  }

  /** Drop cached responses and in-flight bookkeeping (tests). */
  clear(): void {
    this.cache.clear();
    this.pending.clear();
  }

  private create<T>(
    key: string,
    exec: (signal: AbortSignal) => Promise<T>,
    ttl: number,
    retry: boolean,
  ): PendingEntry {
    const controller = new AbortController();
    const entry: PendingEntry = { promise: Promise.resolve(), controller, waiters: 0 };
    const promise = (async () => {
      try {
        const value = await this.call(exec, controller.signal, retry);
        if (ttl > 0) {
          this.cache.set(key, { at: Date.now(), value });
          this.pruneCache();
        }
        return value;
      } finally {
        if (this.pending.get(key) === entry) this.pending.delete(key);
      }
    })();
    // Every waiter may abort; the entry promise itself must never surface as an
    // unhandled rejection when nobody is left to observe it.
    promise.catch(() => {});
    entry.promise = promise;
    this.pending.set(key, entry);
    return entry;
  }

  private async call<T>(
    exec: (signal: AbortSignal) => Promise<T>,
    signal: AbortSignal | undefined,
    retry: boolean,
  ): Promise<T> {
    const attempt = async (): Promise<T> => {
      if (signal?.aborted) throw new RequestAbortedError();
      // A request only leaves the client here, so this is where it is counted —
      // a cache hit or a merge never reaches this line.
      bumpStat('requests');
      return await exec(signal ?? new AbortController().signal);
    };
    const run = (): Promise<T> => retryOnStoreBusy(attempt, this.storeBusyHooks);

    try {
      return await run();
    } catch (error) {
      // The single allowed retry: a read that timed out. Same method, same path,
      // same body — retrying a *write* is what turns one click into two turns.
      if (!retry || !isTimeoutLikeError(error) || signal?.aborted) throw error;
      await sleep(DEFAULT_RETRY_DELAY_MS, signal);
      if (signal?.aborted) {
        bumpStat('aborted');
        throw new RequestAbortedError();
      }
      return await run();
    }
  }

  private await<T>(entry: PendingEntry, key: string, signal?: AbortSignal): Promise<T> {
    if (!signal) return entry.promise as Promise<T>;

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        entry.waiters -= 1;
        bumpStat('aborted');
        // Last waiter gone: cancel the work instead of letting it run to
        // completion for nobody. (Otherwise the remaining callers need it.)
        if (entry.waiters <= 0) {
          if (this.pending.get(key) === entry) this.pending.delete(key);
          entry.controller.abort();
        }
        reject(new RequestAbortedError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      (entry.promise as Promise<T>).then(
        (value) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          entry.waiters -= 1;
          resolve(value);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          entry.waiters -= 1;
          reject(error);
        },
      );
    });
  }

  private pruneCache(): void {
    if (this.cache.size <= CACHE_MAX_ENTRIES) return;
    const now = Date.now();
    for (const [key, entry] of this.cache) {
      if (now - entry.at > 10_000) this.cache.delete(key);
    }
    while (this.cache.size > CACHE_MAX_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }
}

/** A timeout/unreachable error: the request may or may not have been applied. */
function isTimeoutLikeError(error: unknown): boolean {
  if (!(error instanceof NiniApiError)) return false;
  if (error.status === 0) return error.code !== 'aborted';
  return error.code === 'timeout' || error.code === 'rpc_timeout';
}
