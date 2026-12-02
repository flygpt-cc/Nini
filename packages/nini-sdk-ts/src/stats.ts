/**
 * Request counters — the single source of truth behind `window.__niniStats`
 * (web) and the mobile dev log.
 *
 * Why module-level instead of per-transport: a reconnect builds a *new*
 * `HttpTransport` / `RelayTransport`, and the number the user cares about
 * ("did opening this conversation really cost one request?") must not reset
 * every time the socket blips. Metrics are therefore cumulative for the JS
 * runtime; tests call {@link resetRequestStats} in `beforeEach`.
 *
 * | counter      | bumped when                                                        |
 * | ------------ | ------------------------------------------------------------------ |
 * | `requests`   | a request actually leaves the client (retries count, cache hits don't) |
 * | `deduped`    | a GET joined an in-flight identical request instead of sending one  |
 * | `cached`     | a GET was answered from the short-TTL cache                         |
 * | `aborted`    | a caller's AbortSignal cancelled a request                          |
 * | `wsConnects` | a WebSocket connect was attempted (reconnects included)             |
 */

export interface RequestStats {
  /** Network attempts that left the client (a retried GET counts twice). */
  requests: number;
  /** GETs merged into an in-flight identical request. */
  deduped: number;
  /** GETs answered from the short-TTL cache. */
  cached: number;
  /** Requests cancelled by a caller AbortSignal. */
  aborted: number;
  /** WebSocket connect attempts (the first one and every reconnect). */
  wsConnects: number;
}

export type RequestStatKey = keyof RequestStats;

const counters: RequestStats = {
  requests: 0,
  deduped: 0,
  cached: 0,
  aborted: 0,
  wsConnects: 0,
};

/** Copy of the counters (safe to hand to `console.log` / `JSON.stringify`). */
export function requestStats(): RequestStats {
  return { ...counters };
}

export function bumpStat(key: RequestStatKey, by = 1): void {
  counters[key] += by;
}

/** Tests only: zero the counters so assertions are order-independent. */
export function resetRequestStats(): void {
  counters.requests = 0;
  counters.deduped = 0;
  counters.cached = 0;
  counters.aborted = 0;
  counters.wsConnects = 0;
}
