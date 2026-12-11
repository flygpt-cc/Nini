/**
 * T666 — a **deletion** on the phone, through the same three rules a rename and
 * a pin already follow (`local/writes.ts`): optimistic row → durable intent →
 * settle or roll back.
 *
 * What was wrong before this file
 * -------------------------------
 * `StoreProvider.deleteSession` sent `DELETE /api/sessions/{id}` and only then
 * dropped the row. Two consequences the user can see:
 *
 *   - **offline, a delete did nothing** (no request, no record) while a rename
 *     was at least remembered as an intent;
 *   - **a retry had no key**: a second tap was a second delete with a new
 *     identity, and the "did it land?" question had no answer after a kill.
 *
 * The shape of the fix is deliberately the *existing* one:
 *
 *   1. **One intent per session, by construction.** `client_request_id` is
 *      `delete:<session_id>` — derived, never random. A second tap (or a replay
 *      after a restart) cannot produce a second outbox row, and the idempotency
 *      key that reaches the service is stable. (A DELETE is idempotent anyway;
 *      the key is what makes the *client's* bookkeeping idempotent.)
 *   2. **The optimistic row is the tombstone**, i.e. exactly the document
 *      `session.deleted` projects (`{ id, deleted: 1 }`, `event-apply.ts`). The
 *      list read already filters tombstones, so the row disappears at the same
 *      instant the intent is durable — and the rollback target (`base`) is put
 *      back by the seam's `rejectWrite`, byte for byte.
 *   3. **Ack means two things**: the tombstone is written through that same
 *      entry (the waterline rules of `application/retention.ts` — 7 days +
 *      `applied_seq` 4096 — keep their single owner), and the body is drained
 *      with the package's cascade order (`messages`, then `parts[+vectors]`).
 *      This file never invents a retention rule; it runs one cascade earlier.
 *
 * What this file does **not** own: the transport (the caller sends and reports
 * failure), React, or the reducer. It is storage + bookkeeping, so the store's
 * delete path and the reconnect replay are the same code.
 */

import type { MobileLocalSeam } from './seam';
import { ackLocalWrite, enqueueLocalWrite, rejectLocalWrite } from './writes';

/** The seam methods a delete needs (and nothing else — a fake stays tiny). */
export type SessionDeleteLayer = Pick<
  MobileLocalSeam,
  | 'readSession'
  | 'enqueueWrite'
  | 'ackWrite'
  | 'rejectWrite'
  | 'pendingDeletes'
  | 'deletedSessions'
  | 'tombstoneSession'
  | 'purgeSessionBody'
>;

/** The outbox kind a deletion is journalled under (already in `OUTBOX_KINDS`). */
export const SESSION_DELETE_KIND = 'delete' as const;

/**
 * The **derived** idempotency key of "delete this session".
 *
 * Derived rather than random on purpose: repeat taps, a replay after a restart
 * and the two code paths (online + reconnect) all name the same intent, which is
 * what makes "no second outbox row" true instead of hoped for.
 */
export function sessionDeleteRequestId(sessionId: string): string {
  return `delete:${sessionId}`;
}

/**
 * The tombstone document — byte for byte the row `session.deleted` projects.
 *
 * No `deleted_at` / `base_seq` is added here: the retention rules read the
 * row's own watermarks (`application/retention.ts`), and a second timestamp
 * would be a second truth about when the deletion happened.
 */
export function sessionTombstoneDoc(sessionId: string): Record<string, unknown> {
  return { id: sessionId, deleted: 1 };
}

export interface SessionDeleteIntent {
  session_id: string;
  client_request_id: string;
  local_id: string;
  /** The authoritative row before the intent — the rollback target. */
  base: Record<string, unknown> | null;
  /** `true` = an unconfirmed intent already existed; nothing new was written. */
  deduped: boolean;
}

/**
 * The stored session row as the rollback target.
 *
 * The **stored** document (with its envelope) is preferred over the reducer's
 * view: a synthesized base would drop `rev` / `server_seq` and restore a row
 * that no later merge can reconcile.
 */
export async function sessionDeleteBase(
  layer: SessionDeleteLayer | null,
  sessionId: string,
  fallback: Record<string, unknown> | null,
): Promise<Record<string, unknown> | null> {
  if (!layer) return fallback;
  try {
    const stored = await layer.readSession(sessionId);
    const session = stored?.session as Record<string, unknown> | undefined;
    if (session) return session;
  } catch {
    // A failed read only costs the envelope: the fallback row still rolls back.
  }
  return fallback;
}

/**
 * Persist the delete **before** the request: the tombstone row goes in first,
 * then the outbox entry (tail-first durability — a crash between them leaves a
 * hidden row, not a send nobody can reconcile).
 *
 * `null` = no local layer (or a failed local write): the caller falls back to
 * sending exactly as before, and reports a failure instead of pretending the
 * delete is durable.
 */
export async function enqueueSessionDelete(
  layer: SessionDeleteLayer | null,
  sessionId: string,
  base: Record<string, unknown> | null,
  warn?: (message: string, detail?: unknown) => void,
): Promise<SessionDeleteIntent | null> {
  if (!layer || !sessionId) return null;
  const localId = sessionDeleteRequestId(sessionId);
  const handle = await enqueueLocalWrite(
    layer,
    {
      kind: SESSION_DELETE_KIND,
      localId,
      sessionId,
      clientRequestId: localId,
      payload: { session_id: sessionId },
      rows: [{ store: 'sessions', doc: sessionTombstoneDoc(sessionId) }],
      base,
    },
    warn,
  );
  if (!handle) return null;
  return {
    session_id: sessionId,
    client_request_id: handle.client_request_id,
    local_id: handle.local_id,
    base,
    deduped: handle.deduped,
  };
}

export interface SessionDeleteSettlement {
  /** `false` = there was no local intent to settle (nothing was written). */
  acknowledged: boolean;
  /** Rows physically removed from the phone (`messages`, `parts`). */
  purged: { messages: number; parts: number };
}

/**
 * The server confirmed the deletion: the optimistic tombstone becomes the
 * settled one, and the body leaves the phone.
 *
 * Idempotent: settling twice writes the same tombstone and finds no body left
 * to drain, so a replay that overlaps a live ack cannot corrupt anything.
 */
export async function settleSessionDelete(
  layer: SessionDeleteLayer | null,
  sessionId: string,
  warn?: (message: string, detail?: unknown) => void,
): Promise<SessionDeleteSettlement> {
  const empty = { messages: 0, parts: 0 };
  if (!layer || !sessionId) return { acknowledged: false, purged: empty };
  const localId = sessionDeleteRequestId(sessionId);
  // The server's row for a deleted session **is** the tombstone: dropping the
  // optimistic row and writing the settled one is one step, not two.
  const acknowledged = await ackLocalWrite(layer, localId, { server_id: sessionId }, warn);
  try {
    await layer.tombstoneSession(sessionId);
  } catch (error) {
    warn?.('[nini-local] could not write the delete tombstone', error);
  }
  let purged = empty;
  try {
    purged = await layer.purgeSessionBody(sessionId);
  } catch (error) {
    // The tombstone is already durable: the package's out-of-order verification
    // drains a late body on a later sweep, so this is a warning, not a failure.
    warn?.('[nini-local] could not drain the deleted session body', error);
  }
  return { acknowledged, purged };
}

/**
 * The request failed (or there was no link and nothing durable): the row comes
 * back **and** the outbox records why. The entry is marked `failed` by the
 * seam's existing rule, so the next tap re-uses the same key instead of
 * inventing a second intent.
 */
export async function rollbackSessionDelete(
  layer: SessionDeleteLayer | null,
  sessionId: string,
  reason: unknown,
  warn?: (message: string, detail?: unknown) => void,
): Promise<boolean> {
  if (!layer || !sessionId) return false;
  return rejectLocalWrite(layer, sessionDeleteRequestId(sessionId), reason, warn);
}

/** What the local layer knows about deletions, for the store's ghost guard. */
export interface DeletedSessionsSnapshot {
  /** Unconfirmed intents (a rollback may still restore the row). */
  pending: string[];
  /** Settled tombstones (the durable "this was deleted" record). */
  settled: string[];
  /** Everything the list must not render: `pending ∪ settled`. */
  hidden: string[];
}

/**
 * The guard a frame cannot defeat: it does not ask the row whether it is
 * deleted (a replayed `session.updated` overwrites the tombstone — that is the
 * resurrection being stopped), it is told by the caller, which holds the
 * deletion in its own state.
 *
 *   - `pending` — only the tombstone is re-written. The body is **kept**: the
 *     intent may still roll back, and a purge cannot be undone.
 *   - settled — the tombstone is re-written and the body drained again with the
 *     same cascade the ack ran, so a late `message.created` cannot outlive it.
 *
 * Idempotent: re-asserting a settled deletion twice is one tombstone write and
 * an empty sweep.
 */
export type DeletedSessionState = 'deleted' | 'pending' | 'noop';

export interface ReassertOptions {
  /** `true` while the intent is still unconfirmed (from the store's own set). */
  pending?: boolean;
}

export async function reassertDeletedSession(
  layer: SessionDeleteLayer | null,
  sessionId: string,
  options: ReassertOptions = {},
  warn?: (message: string, detail?: unknown) => void,
): Promise<DeletedSessionState> {
  if (!layer || !sessionId) return 'noop';
  try {
    await layer.tombstoneSession(sessionId);
    if (options.pending === true) return 'pending';
    await layer.purgeSessionBody(sessionId);
    return 'deleted';
  } catch (error) {
    warn?.('[nini-local] could not re-assert the deleted session', error);
    return 'noop';
  }
}

/**
 * Seed for the store's ghost guard after boot (and on every reconnect): a
 * deletion has to survive a restart, and the database is where it does.
 */
export async function deletedSessionState(
  layer: SessionDeleteLayer | null,
): Promise<DeletedSessionsSnapshot> {
  const empty: DeletedSessionsSnapshot = { pending: [], settled: [], hidden: [] };
  if (!layer) return empty;
  try {
    const [pending, settled] = await Promise.all([
      layer.pendingDeletes(),
      layer.deletedSessions(),
    ]);
    return {
      pending: [...pending],
      settled: [...settled],
      hidden: [...new Set([...pending, ...settled])].sort(),
    };
  } catch {
    return empty;
  }
}
