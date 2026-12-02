/**
 * Retry policy — **only idempotent calls may be retried automatically**.
 *
 * The rule is the whole file: a timeout tells you nothing about whether the
 * server applied the request. Retrying a non-idempotent write is how one user
 * click becomes two messages, two sessions or two file writes, so the SDK
 * refuses to treat a timeout as "try again" unless the call is provably safe:
 *
 * | call                              | retried? | why                                  |
 * | --------------------------------- | -------- | ------------------------------------ |
 * | `GET` / `HEAD`                    | yes      | no server-side effect                |
 * | `POST …/prompt`                   | yes *iff* `client_request_id` is set | server answers a replay with the original `message_id` (24 h window) |
 * | `POST /api/permissions/{id}`      | yes      | the decision is applied once; later calls report the current state |
 * | `POST /api/sessions`              | **no**   | a retry would mint a second session  |
 * | `POST …/abort`                    | **no**   | server-side idempotent, but not on the contract's safe list; retry explicitly |
 * | `PUT /api/files/content`          | **no**   | a retry can clobber a concurrent edit |
 * | `DELETE`, `POST /api/pty`, …      | **no**   | destructive or non-repeatable        |
 *
 * The retry budget is deliberately tiny (one extra attempt): retries exist to
 * paper over a dropped packet, not to hide a broken service.
 */

import { NiniApiError } from './errors.js';
import { sleep } from './util.js';

export const RETRY_POLICY = {
  /** Total attempts, including the first one. */
  maxAttempts: 2,
  /** Backoff before attempt 2, 3, … (ms). */
  baseDelayMs: 250,
  /** Error codes that mean "the request may or may not have been applied". */
  retryableCodes: ['rpc_timeout', 'network_error', 'timeout'] as const,
} as const;

const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD']);

/** `POST …/prompt` is only safe when the body carries an idempotency key. */
function isIdempotentPrompt(path: string, body: unknown): boolean {
  if (!/^\/api\/sessions\/[^/]+\/prompt$/.test(path)) return false;
  if (!body || typeof body !== 'object') return false;
  const key = (body as Record<string, unknown>).client_request_id;
  return typeof key === 'string' && key.trim().length > 0;
}

const PERMISSION_DECISION = /^\/api\/permissions\/[^/]+$/;

/**
 * True when replaying this exact request cannot change the outcome.
 *
 * `body` matters for prompts: without `client_request_id` a retry creates a
 * second user message, so the answer is `false`.
 */
export function isRetrySafe(method: string, path: string, body?: unknown): boolean {
  const verb = method.toUpperCase();
  if (IDEMPOTENT_METHODS.has(verb)) return true;
  if (verb !== 'POST') return false;
  if (isIdempotentPrompt(path, body)) return true;
  return PERMISSION_DECISION.test(path);
}

/** A timeout/unreachable error: the request may still have been applied. */
export function isTimeoutLike(error: unknown): boolean {
  if (error instanceof NiniApiError) {
    if (error.status === 0) return true;
    return (RETRY_POLICY.retryableCodes as readonly string[]).includes(error.code);
  }
  return false;
}

export interface RetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  /** Injected for tests. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Run `run` again **only** while it fails with a timeout-like error.
 *
 * Callers must check {@link isRetrySafe} first: this helper does not know what
 * the request does, it only knows how to pace another attempt.
 */
export async function retryOnTimeout<T>(
  run: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? RETRY_POLICY.maxAttempts);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? RETRY_POLICY.baseDelayMs);
  const wait = options.sleep ?? ((ms: number) => sleep(ms));

  let attempt = 1;
  for (;;) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= maxAttempts || !isTimeoutLike(error)) throw error;
      await wait(baseDelayMs * attempt);
      attempt += 1;
    }
  }
}
