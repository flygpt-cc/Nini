/**
 * T666 — the reconnect side of a deletion: what a pending intent becomes when
 * the link comes back.
 *
 * A delete is journalled (`kind: 'delete'`, key `delete:<session_id>`) *before*
 * the request leaves the phone. If the phone is offline the request never
 * happens, and the intent simply stays `pending` — the row is already hidden, so
 * the user sees the deletion they asked for. On the next `server.hello` the
 * intent is replayed with the **same** `client_request_id`.
 *
 * Narrow on purpose:
 *
 *   - **only `delete`** is replayed here. A rename/pin rolls back on failure and
 *     therefore never sits in `pending` except across a kill mid-flight; folding
 *     them into this loop is a behaviour change for two operations that are not
 *     part of this card, and a half-done "generic replay" would be worse than an
 *     explicit one;
 *   - **a failed replay does not roll back.** The user asked for the deletion
 *     while offline; a flaky reconnect must not resurrect the row. The entry
 *     stays pending for the next hello (the outbox's own retry rule), and only
 *     the *interactive* path rolls back (see `local/delete.ts`).
 *   - **no transport.** `send` is injected, so the caller owns `DELETE
 *     /api/sessions/{id}` and its 404-is-success rule (`sessions/delete.ts`).
 */

import type { LocalPendingWrite, MobileLocalSeam } from './seam';

/** The seam call a replay needs. */
export type LocalReplayLayer = Pick<MobileLocalSeam, 'pendingWrites'>;

export interface LocalReplayRequest {
  client_request_id: string;
  session_id: string;
  kind: string;
  payload: Record<string, unknown>;
}

export interface LocalReplayDeps {
  layer: LocalReplayLayer | null;
  /** Perform the request; throw when it did not land. */
  send: (request: LocalReplayRequest) => Promise<unknown>;
  /** Confirm it locally (tombstone + body cascade). */
  settle: (sessionId: string) => Promise<unknown>;
  warn?: (message: string, detail?: unknown) => void;
}

export interface LocalReplayReport {
  /** `delete` intents found in `pending` / `inflight`. */
  attempted: number;
  confirmed: number;
  /** Sent, not landed: still pending, retried on the next reconnect. */
  failed: number;
  /** Pending writes of other kinds — not this module's business. */
  skipped: number;
}

function sessionIdOf(write: LocalPendingWrite): string | null {
  if (write.session_id) return write.session_id;
  const value = write.payload.session_id;
  return typeof value === 'string' && value ? value : null;
}

/**
 * Send every pending deletion once. Sequential on purpose: two deletes racing
 * would make the report per-intent meaningless, and the loop is a handful of
 * requests at most (one per session the user deleted while offline).
 */
export async function replayPendingDeletes(deps: LocalReplayDeps): Promise<LocalReplayReport> {
  const report: LocalReplayReport = { attempted: 0, confirmed: 0, failed: 0, skipped: 0 };
  if (!deps.layer) return report;
  let writes: LocalPendingWrite[];
  try {
    writes = await deps.layer.pendingWrites();
  } catch (error) {
    deps.warn?.('[nini-local] could not read pending writes; replay skipped', error);
    return report;
  }
  for (const write of writes) {
    if (write.kind !== 'delete') {
      report.skipped += 1;
      continue;
    }
    const sessionId = sessionIdOf(write);
    if (!sessionId) {
      // A delete intent without a target is unrecoverable: fail it loudly rather
      // than replaying a request nobody can name.
      report.skipped += 1;
      deps.warn?.('[nini-local] a delete intent has no session id', {
        client_request_id: write.client_request_id,
      });
      continue;
    }
    report.attempted += 1;
    try {
      await deps.send({
        client_request_id: write.client_request_id,
        session_id: sessionId,
        kind: write.kind,
        payload: write.payload,
      });
    } catch (error) {
      report.failed += 1;
      deps.warn?.('[nini-local] a pending delete did not land; it stays queued', error);
      continue;
    }
    try {
      await deps.settle(sessionId);
      report.confirmed += 1;
    } catch (error) {
      // The service already applied it; the local settle is retried by the next
      // event/replay. Count it as failed so the caller can log honestly.
      report.failed += 1;
      deps.warn?.('[nini-local] the delete landed but the local settle failed', error);
    }
  }
  return report;
}
