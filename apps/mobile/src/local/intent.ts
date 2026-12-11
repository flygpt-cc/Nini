/**
 * T701 — the three session mutations (rename / pin / delete) as **one intent
 * policy** over the seam's write rules.
 *
 * ## One queue, not three
 *
 * All three intents live in the package's `Outbox` — the journal T666 already
 * writes a deletion into. That is a decision, not an accident:
 *
 *   - **the queue is already one**, and it is the only durable record of user
 *     intent in the app (`§7`): a second table would mean two answers to "what
 *     did the user ask for" and a merge order nobody owns;
 *   - **order is the seam's `local_seq`**, a monotonic counter stamped when the
 *     intent is enqueued and stored in `payload.$local.seq` (see
 *     `local/seam.ts::nextLocalSeq`). Replaying the queue in that order is what
 *     makes "rename, then pin, then delete" reach the service in that order —
 *     per *session*, which is the only order that can matter (two different
 *     sessions commute);
 *   - **one identity per intent**: `rename:<sid>:<random>` / `pin:<sid>:<random>`
 *     are minted once and stored *before* the request, so a crash between "tap"
 *     and "answered" replays the same request instead of inventing a second
 *     one. Deletion keeps its **derived** key `delete:<sid>` (T666): a delete is
 *     "this session is gone", so two taps are one intent — and a repeat tap can
 *     never produce a second tombstone.
 *
 * A repeat rename while offline is therefore **two intents in order**, not one
 * overwritten value — a FIFO replay applies each exactly once and the last one
 * wins server-side. That is deliberately simpler than "latest value wins in a
 * single row": overwriting a pending intent would have to answer "which
 * request is in flight for the old payload", and the answer decides whether the
 * newer value is lost. Ordering answers it for free.
 *
 * ## Local first, and still one authority
 *
 * The optimistic row is written by the seam *before* the outbox entry
 * (tail-first: a crash between them leaves a row with no send, never a send
 * nobody can reconcile). The local database is a **copy**: after a settle the
 * server's row is what is written, and the only thing layered on top is the
 * *unacknowledged* intents still in the queue (`pendingOverlay`). That is the
 * one place where "local" and "server" could become two truths, and this is how
 * it stays one: server row + outstanding intent = the row on screen.
 *
 * Storage + policy only: no transport, no React, no timers.
 */

import type { LocalPendingWrite, MobileLocalSeam } from './seam';
import { ackLocalWrite, newLocalRequestId, rejectLocalWrite } from './writes';

/** The kinds this module settles; `delete` borrows `local/delete.ts`. */
export type SessionIntentKind = 'rename' | 'pin' | 'delete';

/** The seam calls a settle/rollback/overlay needs (and nothing else). */
export type SessionIntentLayer = Pick<
  MobileLocalSeam,
  'readSession' | 'enqueueWrite' | 'ackWrite' | 'rejectWrite' | 'pendingWrites' | 'writeSession'
>;

export interface SessionIntentInput {
  kind: 'rename' | 'pin';
  sessionId: string;
  /** `rename`: the normalized title (1..200). */
  title?: string;
  /** `pin`: the requested state. */
  pinned?: boolean;
  /** `pin`: the instant the optimistic row shows (`null` clears it). */
  pinnedAt?: string | null;
}

export interface SessionIntentHandle {
  kind: 'rename' | 'pin';
  session_id: string;
  local_id: string;
  client_request_id: string;
  /** `true` = the same intent already existed and nothing new was written. */
  deduped: boolean;
  /** The fields this intent changes — dispatch exactly these, not a guess. */
  patch: Record<string, unknown>;
  /** The authoritative row before the intent (rollback target), if any. */
  base: Record<string, unknown> | null;
}

function isoNow(): string {
  return new Date().toISOString();
}

/**
 * `local_id` (how ack/reject address the intent) and its idempotency key.
 *
 * Rename/pin are random-suffixed because each tap is a distinct intent (see the
 * header); delete is derived (`delete:<sid>`) and lives in `local/delete.ts`.
 */
export function sessionIntentLocalId(
  kind: 'rename' | 'pin',
  sessionId: string,
): string {
  return `${kind}:${sessionId}:${newLocalRequestId()}`;
}

/**
 * The optimistic fields of one stored intent, or `null` when the payload cannot
 * be read (an intent whose value is gone must not paint a guess).
 */
export function intentPatch(
  kind: string,
  payload: Record<string, unknown>,
): Record<string, unknown> | null {
  if (kind === 'rename') {
    const title = payload.title;
    return typeof title === 'string' && title ? { title } : null;
  }
  if (kind === 'pin') {
    // The instant is recorded in the payload, not recomputed at replay time: the
    // pin belongs to when the user tapped, and a replayed pin must keep it.
    const at = payload.pinned_at;
    if (payload.pinned === false) return { pinned_at: null };
    if (typeof at === 'string' && at) return { pinned_at: at };
    return payload.pinned === true ? { pinned_at: null } : null;
  }
  if (kind === 'delete') return { deleted: 1 };
  return null;
}

/**
 * The stored row as the rollback target.
 *
 * The **stored** document (envelope included) beats the reducer's view: a
 * synthesized base would drop `rev` / `server_seq` and restore a row no later
 * merge can reconcile. `null` = not cached locally; the caller's reducer still
 * rolls back on screen.
 */
export async function sessionIntentBase(
  layer: SessionIntentLayer | null,
  sessionId: string,
): Promise<Record<string, unknown> | null> {
  if (!layer || !sessionId) return null;
  try {
    const stored = await layer.readSession(sessionId);
    return (stored?.session as Record<string, unknown> | undefined) ?? null;
  } catch {
    return null;
  }
}

/**
 * Persist a rename/pin **before** the request: the optimistic row first, then
 * the outbox entry (the seam's tail-first rule).
 *
 * `null` = no local layer, or the local write failed: the caller falls back to
 * "send and see" and reports a real failure if that fails too. A local layer is
 * an optimisation plus a durable record, never a gate.
 */
export async function enqueueSessionIntent(
  layer: SessionIntentLayer | null,
  input: SessionIntentInput,
  warn?: (message: string, detail?: unknown) => void,
): Promise<SessionIntentHandle | null> {
  if (!layer || !input.sessionId) return null;
  const patch =
    input.kind === 'rename'
      ? typeof input.title === 'string' && input.title
        ? { title: input.title }
        : null
      : { pinned_at: input.pinned === false ? null : (input.pinnedAt ?? isoNow()) };
  if (!patch) return null;
  const payload =
    input.kind === 'rename'
      ? { title: input.title }
      : { pinned: input.pinned !== false, pinned_at: patch.pinned_at };

  const base = await sessionIntentBase(layer, input.sessionId);
  const localId = sessionIntentLocalId(input.kind, input.sessionId);
  try {
    const handle = await layer.enqueueWrite({
      kind: input.kind,
      local_id: localId,
      session_id: input.sessionId,
      client_request_id: localId,
      payload,
      rows: base
        ? [{ store: 'sessions', doc: { ...base, ...patch } }]
        : [],
      base,
    });
    return {
      kind: input.kind,
      session_id: input.sessionId,
      local_id: handle.local_id,
      client_request_id: handle.client_request_id,
      deduped: handle.deduped,
      patch,
      base,
    };
  } catch (error) {
    warn?.('[nini-local] could not persist the intent', error);
    return null;
  }
}

/**
 * The still-unacknowledged intents of one session, folded in queue order
 * (`pendingWrites` is sorted by `local_seq`), later wins.
 *
 * This is the whole "one authority" rule: the server's row is the base, and the
 * only thing allowed on top is what the user asked for and the service has not
 * answered yet. Without it, a rename ack would overwrite the optimistic pin
 * sitting behind it in the queue (and the user would see their pin vanish while
 * it was still queued).
 */
export function pendingOverlay(
  writes: ReadonlyArray<LocalPendingWrite>,
  sessionId: string,
): Record<string, unknown> | null {
  let overlay: Record<string, unknown> | null = null;
  for (const write of writes) {
    if (write.session_id !== sessionId) continue;
    const patch = intentPatch(write.kind, write.payload);
    if (patch) overlay = { ...(overlay ?? {}), ...patch };
  }
  return overlay;
}

/**
 * Re-apply the queue's outstanding intents on top of the stored row.
 *
 * Idempotent (it writes the same fields again), and it never touches a
 * tombstone: a deletion is the end of the row, not a field to merge.
 */
export async function applyPendingOverlay(
  layer: SessionIntentLayer | null,
  sessionId: string,
  warn?: (message: string, detail?: unknown) => void,
): Promise<Record<string, unknown> | null> {
  if (!layer || !sessionId) return null;
  try {
    const [writes, stored] = await Promise.all([
      layer.pendingWrites(),
      layer.readSession(sessionId),
    ]);
    const current = stored?.session as Record<string, unknown> | undefined;
    if (!current || current.deleted === 1) return null;
    const overlay = pendingOverlay(writes, sessionId);
    if (!overlay) return null;
    const next = { ...current, ...overlay };
    await layer.writeSession({ session: next });
    return next;
  } catch (error) {
    warn?.('[nini-local] could not re-apply the queued intents', error);
    return null;
  }
}

/**
 * The service answered: the intent leaves the queue and **its** row becomes the
 * stored one (plus whatever is still queued behind it).
 *
 * `serverRow` is preferred over the response being absent because the stored
 * row is already the optimistic one — merging the server's fields over it and
 * writing the result back is what keeps the row from disappearing when a
 * service answers without a body.
 */
export async function settleSessionIntent(
  layer: SessionIntentLayer | null,
  input: {
    sessionId: string;
    localId: string;
    serverRow?: Record<string, unknown> | null;
  },
  warn?: (message: string, detail?: unknown) => void,
): Promise<Record<string, unknown> | null> {
  if (!layer || !input.sessionId) return null;
  const current =
    ((await layer.readSession(input.sessionId).catch(() => undefined))?.session as
      | Record<string, unknown>
      | undefined) ?? null;
  const merged = current
    ? { ...current, ...(input.serverRow ?? {}) }
    : (input.serverRow ?? null);
  const acknowledged = await ackLocalWrite(
    layer,
    input.localId,
    merged ? { rows: [{ store: 'sessions' as const, doc: merged }], server_id: input.sessionId } : {},
    warn,
  );
  if (!acknowledged) return null;
  // A row that is gone (or a 404 tombstone) is not re-painted by the overlay.
  if (merged && merged.deleted !== 1) return await applyPendingOverlay(layer, input.sessionId, warn);
  return merged;
}

/** The request failed for good: the stored row goes back, the queue records why. */
export async function rollbackSessionIntent(
  layer: SessionIntentLayer | null,
  localId: string,
  reason: unknown,
  warn?: (message: string, detail?: unknown) => void,
): Promise<boolean> {
  if (!layer || !localId) return false;
  return rejectLocalWrite(layer, localId, reason, warn);
}

/* ------------------------------------------------------------------ policy */

/**
 * What a failed request means for a durable intent.
 *
 *   - `pause` — the link is gone or the app is paused. **Not** a failure: the
 *     intent keeps its place and its attempt budget (a backgrounded phone must
 *     not burn 20 attempts).
 *   - `retry` — transient (network, 5xx, 429, timeout). The intent stays queued
 *     with an attempt + backoff (`local/seam.ts::deferWrite`).
 *   - `gone` — 404: the session no longer exists, which is the *goal* of a
 *     delete and the end of the line for a rename/pin. Settle, never retry.
 *   - `conflict` — 409: another writer got there first. The service wins.
 *   - `permanent` — the service refuses this shape of request (403/405/422/501,
 *     `rename_unsupported`, …). Replaying cannot help.
 */
export type WriteFailureVerdict = 'pause' | 'retry' | 'gone' | 'conflict' | 'permanent';

const PAUSE_CODES: ReadonlySet<string> = new Set([
  'aborted',
  'paused',
  'not_connected',
  'stale',
  'rpc_offline',
  'rpc_disconnected',
]);
const RETRY_CODES: ReadonlySet<string> = new Set([
  'network_error',
  'network_failed',
  'rpc_timeout',
  'timeout',
  'offline',
  'econnreset',
  'connectexception',
]);
const PERMANENT_CODES: ReadonlySet<string> = new Set([
  'invalid_title',
  'rename_unsupported',
  'forbidden',
  'unsupported',
  'unsupported_kind',
  'unauthorized',
]);

function statusOf(error: unknown): number | null {
  if (typeof error !== 'object' || error === null) return null;
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' ? status : null;
}

function codeOf(error: unknown): string {
  if (typeof error !== 'object' || error === null) return '';
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code.toLowerCase() : '';
}

/** `undefined` when the error carries a truthy `.retryable` getter (SDK shape). */
function retryableOf(error: unknown): boolean | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const value = (error as { retryable?: unknown }).retryable;
  return typeof value === 'boolean' ? value : undefined;
}

export function classifyWriteFailure(error: unknown): WriteFailureVerdict {
  const status = statusOf(error);
  const code = codeOf(error);
  if (PAUSE_CODES.has(code)) return 'pause';
  if (status === 404 || code === 'not_found') return 'gone';
  if (status === 409 || code.includes('conflict')) return 'conflict';
  // The SDK's own getter is the most informed opinion about the link (it knows
  // about `rpc_timeout` / `rpc_offline` / a 0 status). It is asked before the
  // generic 4xx rule, because a transport that says "retry me" is not a refusal.
  const retryable = retryableOf(error);
  if (retryable === true) return 'retry';
  // Any other 4xx is this request's problem, not the link's: 408 (timeout) and
  // 429 (slow down) are the two that a retry can actually change.
  if (status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return 'permanent';
  }
  if (PERMANENT_CODES.has(code)) return 'permanent';
  if (status === 0 || status === 429 || (status !== null && status >= 500)) return 'retry';
  if (RETRY_CODES.has(code)) return 'retry';
  // No status at all (a raw `Error('ConnectException')`, a thrown string): the
  // safe reading is "the link failed", not "the service refused" — keeping the
  // intent costs a replay; rolling it back throws away the user's change.
  return status === null ? 'retry' : 'permanent';
}

/**
 * The service's row from a 409/404 body, when it sent one.
 *
 * Shapes seen across the service and the SDK: `{session}`, `{details:{session}}`,
 * `{body:{session}}`, and the two nested (`{body:{details:{session}}}`). A bare
 * row is recognised by its `id`. Anything without one is "no row", so a settle
 * falls back to what is stored.
 */
export function authoritativeRowFrom(error: unknown): Record<string, unknown> | null {
  const seen = new Set<unknown>();
  const search = (value: unknown, depth: number): Record<string, unknown> | null => {
    if (!value || typeof value !== 'object' || depth < 0 || seen.has(value)) return null;
    seen.add(value);
    const record = value as Record<string, unknown>;
    if (typeof record.id === 'string' && record.id) return record;
    for (const key of ['session', 'details', 'body', 'error', 'data']) {
      const found = search(record[key], depth - 1);
      if (found) return found;
    }
    return null;
  };
  return search(error, 3);
}
