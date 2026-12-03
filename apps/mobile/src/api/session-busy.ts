/**
 * `409 session_busy` handling for the phone.
 *
 * The service answers a prompt while the previous turn is still running with
 * `409 {code:"session_busy", message, running_ms}`. Two jobs:
 *
 *  - turn that body into the copy the composer shows ("running for N s, wait or
 *    abort") instead of a bare `HTTP 409`;
 *  - tell a *stale* row (`running_ms` 0/missing — nothing is actually running)
 *    from a live turn, so only the stale case is recovered automatically with
 *    `force-idle` + one retry.
 *
 * No imports: node's type stripping runs this file directly in
 * `scripts/session-busy.test.mjs`.
 */

export interface SessionBusyInfo {
  /** Whole seconds the previous turn has been running. */
  seconds: number;
  /** Raw milliseconds from the body. */
  runningMs: number;
  /** No live turn behind the 409 → `force-idle` then retry once. */
  stale: boolean;
}

/** `null` when the error is not a `session_busy` refusal. */
export function sessionBusyFrom(error: unknown): SessionBusyInfo | null {
  if (!error || typeof error !== 'object') return null;
  const outer = error as { code?: unknown; body?: unknown };
  const body =
    outer.body && typeof outer.body === 'object'
      ? (outer.body as Record<string, unknown>)
      : ({} as Record<string, unknown>);
  const code =
    typeof outer.code === 'string'
      ? outer.code
      : typeof body.code === 'string'
        ? body.code
        : undefined;
  if (code !== 'session_busy') return null;
  const raw =
    typeof body.running_ms === 'number'
      ? body.running_ms
      : typeof body.runningMs === 'number'
        ? body.runningMs
        : 0;
  const runningMs = Number.isFinite(raw) ? Math.max(0, raw as number) : 0;
  return {
    seconds: Math.round(runningMs / 1000),
    runningMs,
    stale: runningMs <= 0,
  };
}

/** The two client calls `promptWithRecovery` needs (satisfied by `NiniClient`). */
export interface PromptTransport {
  prompt(sessionId: string, text: string): Promise<unknown>;
  transport: {
    request<T = void>(method: string, path: string, body?: unknown): Promise<T>;
  };
}

/**
 * Send a prompt; recover a *stale* busy row once, then give up.
 *
 * A live turn is **not** retried: the server would answer 409 again and the
 * caller shows the abort action instead. `force-idle` failing (409 for a live
 * turn, 404 for a deleted session) is ignored here — the retry decides.
 */
export async function promptWithRecovery(
  client: PromptTransport,
  sessionId: string,
  text: string,
): Promise<void> {
  try {
    await client.prompt(sessionId, text);
    return;
  } catch (error) {
    const busy = sessionBusyFrom(error);
    if (!busy || !busy.stale) throw error;
  }
  try {
    await client.transport.request(
      'POST',
      `/api/sessions/${encodeURIComponent(sessionId)}/force-idle`,
    );
  } catch {
    // force-idle 409s when a turn really is live; the retry below will tell.
  }
  await client.prompt(sessionId, text);
}
