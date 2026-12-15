/**
 * T1147 — the shared `store_busy` retry policy (web + mobile, written once).
 *
 * Contract §52: a request-path write that hits a busy store gets **one** busy
 * window (~5 s) and then answers `503 {code:"store_busy", retry_after_ms:1000}`
 * with `Retry-After: 1` — nothing was written, so the client may retry. That
 * shape is only useful if a client actually reads it. This module is that
 * reader, and it lives in the SDK so both the web console and the phone app
 * exercise the exact same policy through `HttpTransport`/`RelayTransport`.
 *
 * The rules (the card, verbatim):
 *   · **only** `code === "store_busy"` is retried automatically (1–2 times);
 *     every other 5xx stays a failure — a network/500 storm is not recoverable
 *     by sleeping;
 *   · the wait before retry N comes from the server's `retry_after_ms`, never
 *     from a constant sleep;
 *   · each retry is announced (`onRetry`) so the UI can say 「正在重试（第 N 次）」
 *     instead of going silent;
 *   · when the retries are exhausted, `onExhausted` hands the UI a `retry`
 *     closure so the user can press 「重试」 (the request was never applied).
 */

import { NiniApiError } from './errors.js';
import { sleep } from './util.js';

/** The only error code that may be retried automatically. */
export const STORE_BUSY_CODE = 'store_busy';
/** Total extra attempts after the first one: the card asks for 1–2. */
export const STORE_BUSY_MAX_RETRIES = 2;
/** Used only when the response carries no `retry_after_ms` (pre-§52 shape). */
export const STORE_BUSY_FALLBACK_DELAY_MS = 1_000;

export interface StoreBusyRetryEvent {
  /** 1-based retry number about to run (`1..maxRetries`). */
  attempt: number;
  maxRetries: number;
  /** The wait taken from the server's `retry_after_ms`. */
  retryAfterMs: number;
}

export interface StoreBusyExhaustedEvent {
  maxRetries: number;
  /** The last response's `retry_after_ms`, for the 「稍等 N 秒」 hint. */
  retryAfterMs: number;
  /** Press 「重试」: re-run the same request under the same policy. */
  retry: () => Promise<unknown>;
}

/** Transport-level observer hooks; the apps wire them to their store state. */
export interface StoreBusyHooks {
  onRetry?: (event: StoreBusyRetryEvent) => void;
  onExhausted?: (event: StoreBusyExhaustedEvent) => void;
  /** A retry cycle ended (recovered, exhausted, or another error won). */
  onSettled?: () => void;
}

export interface StoreBusyRetryOptions extends StoreBusyHooks {
  maxRetries?: number;
  /** Injected for deterministic unit tests. */
  sleep?: (ms: number) => Promise<void>;
}

/** The UI state both apps render: retrying attempt N, or failed + retry. */
export interface StoreBusyNoticeState {
  phase: 'retrying' | 'failed';
  /** For `retrying`: the retry about to run; for `failed`: maxRetries. */
  attempt: number;
  maxRetries: number;
  retryAfterMs: number;
  retry?: () => Promise<unknown>;
}

/** True only for the §52 recoverable shape (`code === "store_busy"`). */
export function isStoreBusyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; body?: unknown };
  if (record.code === STORE_BUSY_CODE) return true;
  const body = record.body;
  return (
    !!body &&
    typeof body === 'object' &&
    (body as { code?: unknown }).code === STORE_BUSY_CODE
  );
}

/**
 * The server's recommended wait, from `retry_after_ms` (body) or the
 * `retryAfterMs` field parsed from `Retry-After`. Never a fixed sleep unless
 * the response predates §52 and carries neither.
 */
export function storeBusyRetryAfterMs(error: unknown): number {
  if (error && typeof error === 'object') {
    const record = error as { retryAfterMs?: unknown; body?: unknown };
    if (
      typeof record.retryAfterMs === 'number' &&
      Number.isFinite(record.retryAfterMs) &&
      record.retryAfterMs >= 0
    ) {
      return record.retryAfterMs;
    }
    const body = record.body;
    if (body && typeof body === 'object') {
      const value = (body as { retry_after_ms?: unknown }).retry_after_ms;
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
    }
  }
  return STORE_BUSY_FALLBACK_DELAY_MS;
}

/** `retry_after_ms` → whole seconds for the readable hint (「稍等 1 秒」). */
export function retryAfterSeconds(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 1;
  return Math.max(1, Math.ceil(ms / 1_000));
}

/**
 * Run `run`, retrying **only** `store_busy` up to `maxRetries` times, waiting
 * `retry_after_ms` from each response before the next attempt.
 */
export async function retryOnStoreBusy<T>(
  run: () => Promise<T>,
  options: StoreBusyRetryOptions = {},
): Promise<T> {
  const maxRetries = Math.max(0, Math.trunc(options.maxRetries ?? STORE_BUSY_MAX_RETRIES));
  const wait = options.sleep ?? ((ms: number) => sleep(ms));
  let retries = 0;
  const manualRetry = (): Promise<unknown> => retryOnStoreBusy(run, options);

  for (;;) {
    try {
      const value = await run();
      if (retries > 0) options.onSettled?.();
      return value;
    } catch (error) {
      if (!isStoreBusyError(error)) {
        if (retries > 0) options.onSettled?.();
        throw error;
      }
      const retryAfterMs = storeBusyRetryAfterMs(error);
      if (retries >= maxRetries) {
        options.onExhausted?.({ maxRetries, retryAfterMs, retry: manualRetry });
        options.onSettled?.();
        throw error;
      }
      retries += 1;
      options.onRetry?.({ attempt: retries, maxRetries, retryAfterMs });
      await wait(retryAfterMs);
    }
  }
}

/**
 * Build the transport hooks that keep a UI notice state. Both apps call this
 * with their own state setter, so the state machine (retrying → failed → the
 * retry button clearing the notice) is shared instead of copied.
 */
export function createStoreBusyHooks(
  onChange: (state: StoreBusyNoticeState | null) => void,
): StoreBusyHooks {
  let current: StoreBusyNoticeState | null = null;
  const set = (next: StoreBusyNoticeState | null): void => {
    current = next;
    onChange(next);
  };
  return {
    onRetry: (event) => {
      set({
        phase: 'retrying',
        attempt: event.attempt,
        maxRetries: event.maxRetries,
        retryAfterMs: event.retryAfterMs,
      });
    },
    onExhausted: (event) => {
      set({
        phase: 'failed',
        attempt: event.maxRetries,
        maxRetries: event.maxRetries,
        retryAfterMs: event.retryAfterMs,
        retry: () => {
          set(null);
          return event.retry();
        },
      });
    },
    onSettled: () => {
      if (current?.phase === 'retrying') set(null);
    },
  };
}

/** Convenience for tests / apps that want to annotate an existing error. */
export function storeBusyRetryAfterOf(error: unknown): number | undefined {
  return error instanceof NiniApiError || isStoreBusyError(error)
    ? storeBusyRetryAfterMs(error)
    : undefined;
}
