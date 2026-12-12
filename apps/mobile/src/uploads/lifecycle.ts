/**
 * Upload lifecycle — the state machine and the abort/timeout guard, pure.
 *
 * No React / `react-native` / `expo` import: `scripts/upload-lifecycle.test.mjs`
 * compiles this file alone and drives every transition without a device.
 *
 * The lifecycle one image walks:
 *
 *   idle ──start──▶ uploading ──success──▶ success (chip ready)
 *                      │  │
 *                      │  └─fail(timeout|error)─▶ failed (retryable)
 *                      └────abort──────────────▶ aborted (never reported as an error)
 *
 * A retry is just `start` again from `failed` (attempt counts up); `start` while
 * `uploading` is ignored, so a double tap cannot put two requests for the same
 * bytes in flight. Abort is its own terminal phase: the caller removes the chip
 * and shows no notice, which is how "abort" stays distinguishable from a real
 * failure all the way to the UI.
 *
 * `createUploadGuard` is the one place a request learns about its deadline: it
 * owns the `AbortController` handed to `fetch`, forwards an optional parent
 * signal (remove chip / cancel send), and remembers *why* it fired so `http.ts`
 * can throw `UploadTimeoutError` (retryable) instead of `UploadAbortError`
 * (silent).
 */

/** Default upload ceiling: 30 s. A 10 MiB raw-body upload on a weak link is
 * minutes, not seconds — 30 s is long enough to be worth waiting and short
 * enough that `busy` cannot pin the composer forever. Overridable per hook. */
export const DEFAULT_UPLOAD_TIMEOUT_MS = 30_000;

/** Where one image is in its upload lifecycle. */
export type UploadPhase = 'idle' | 'uploading' | 'success' | 'failed' | 'aborted';

/** Why an upload left `uploading` without a result. */
export type UploadFailureReason = 'timeout' | 'error';

export interface UploadLifecycle {
  phase: UploadPhase;
  /** 1-based count of upload attempts; retry increments it. */
  attempt: number;
  /** Failed states the UI offers 重试 for. Abort is never retryable-in-place. */
  retryable: boolean;
  reason?: UploadFailureReason;
}

export const initialUploadLifecycle: UploadLifecycle = {
  phase: 'idle',
  attempt: 0,
  retryable: false,
};

export type UploadEvent =
  | { type: 'start' }
  | { type: 'success' }
  | { type: 'fail'; reason: UploadFailureReason }
  | { type: 'timeout' }
  | { type: 'abort' }
  | { type: 'reset' };

/**
 * One transition. Unknown / out-of-order events are no-ops (same object back),
 * which is what keeps a late `success` from resurrecting an aborted chip and a
 * second `start` from racing the in-flight request.
 */
export function uploadReducer(state: UploadLifecycle, event: UploadEvent): UploadLifecycle {
  switch (event.type) {
    case 'start':
      if (state.phase === 'uploading') return state;
      return { phase: 'uploading', attempt: state.attempt + 1, retryable: false };
    case 'success':
      if (state.phase !== 'uploading') return state;
      return { phase: 'success', attempt: state.attempt, retryable: false };
    case 'fail':
      if (state.phase !== 'uploading') return state;
      return {
        phase: 'failed',
        attempt: state.attempt,
        retryable: true,
        reason: event.reason,
      };
    case 'timeout':
      if (state.phase !== 'uploading') return state;
      return { phase: 'failed', attempt: state.attempt, retryable: true, reason: 'timeout' };
    case 'abort':
      if (state.phase !== 'uploading') return state;
      return { phase: 'aborted', attempt: state.attempt, retryable: false };
    case 'reset':
      return initialUploadLifecycle;
    default:
      return state;
  }
}

/** Composer chip status for a phase — the hook's `PendingStatus` source. */
export type UploadChipStatus = 'preparing' | 'ready' | 'error' | 'aborted';

export function chipStatusFor(phase: UploadPhase): UploadChipStatus {
  switch (phase) {
    case 'success':
      return 'ready';
    case 'failed':
      return 'error';
    case 'aborted':
      return 'aborted';
    default:
      // idle → still preparing (the chip exists before `start` commits).
      return 'preparing';
  }
}

/** The request was cancelled by the user (chip removed / send cancelled). */
export class UploadAbortError extends Error {
  constructor(message = 'upload aborted') {
    super(message);
    this.name = 'UploadAbortError';
  }
}

/** The request hit the deadline. Retryable, and reported with its own copy. */
export class UploadTimeoutError extends Error {
  readonly code = 'timeout';

  constructor(message = `upload timed out after ${DEFAULT_UPLOAD_TIMEOUT_MS} ms`) {
    super(message);
    this.name = 'UploadTimeoutError';
  }
}

export type UploadFailureKind = 'aborted' | 'timeout' | 'error';

/**
 * Classify anything thrown by the prepare/upload chain. Abort is detected
 * first and by class *and* by the `AbortError` name, because a platform fetch
 * may reject with its own DOMException before `http.ts` rewraps it.
 */
export function classifyUploadFailure(error: unknown): UploadFailureKind {
  if (error instanceof UploadAbortError) return 'aborted';
  if (error instanceof UploadTimeoutError) return 'timeout';
  if (error && typeof error === 'object') {
    const name = (error as { name?: unknown }).name;
    const code = (error as { code?: unknown }).code;
    if (name === 'UploadAbortError' || name === 'AbortError' || code === 'aborted') return 'aborted';
    if (name === 'UploadTimeoutError' || code === 'timeout') return 'timeout';
  }
  return 'error';
}

export interface UploadGuardOptions {
  /** Milliseconds before the request is aborted; `<= 0` / non-finite disables. */
  timeoutMs?: number;
  /** Parent signal: remove chip / clear composer / cancel send aborts through it. */
  signal?: AbortSignal;
}

export interface UploadGuard {
  /** Hand this to `fetch({ signal })`. */
  signal: AbortSignal;
  /** True when the deadline fired (mutually exclusive with `cancelled`). */
  readonly timedOut: boolean;
  /** True when the parent signal aborted (the user cancelled). */
  readonly cancelled: boolean;
  /** Clear the timer and detach the parent listener. Always call in `finally`. */
  dispose(): void;
}

/**
 * One controller per request. The first cause to fire wins: an explicit cancel
 * can never later be reported as a timeout, and a timeout can never be reported
 * as a silent cancel.
 */
export function createUploadGuard(options: UploadGuardOptions = {}): UploadGuard {
  const controller = new AbortController();
  const parent = options.signal;
  let timedOut = false;
  let cancelled = false;

  const onParentAbort = () => {
    if (controller.signal.aborted) return;
    cancelled = true;
    controller.abort();
  };

  if (parent) {
    if (parent.aborted) onParentAbort();
    else parent.addEventListener('abort', onParentAbort);
  }

  const ms = options.timeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
  const timer =
    Number.isFinite(ms) && ms > 0
      ? setTimeout(() => {
          if (controller.signal.aborted) return;
          timedOut = true;
          controller.abort();
        }, ms)
      : null;

  return {
    signal: controller.signal,
    get timedOut() {
      return timedOut;
    },
    get cancelled() {
      return cancelled;
    },
    dispose() {
      if (timer !== null) clearTimeout(timer);
      parent?.removeEventListener('abort', onParentAbort);
    },
  };
}
