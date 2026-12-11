/**
 * The phone's write seam — every user intent is durable **before** it is sent
 * (T650's rule), through the package's own `Outbox`.
 *
 * Why the outbox and not just "optimistic UI + a retry on failure":
 *
 *   - the reducer's optimism lives in memory; killing the app between "tapped"
 *     and "HTTP answered" loses the intent entirely, and the user sees the old
 *     title come back with no explanation;
 *   - a retry without the same `client_request_id` is a second write, which is
 *     how a rename becomes two rows and a delete becomes a resurrection.
 *
 * The heavy lifting is the seam's `enqueueWrite/ackWrite/rejectWrite` (the same
 * three rules the Web/desktop path applies). This module only:
 *
 *   - keeps the store from having to know the layer's shape (nothing when the
 *     layer is off — local persistence is an optimisation, never a gate);
 *   - turns a layer failure into a warning, because the network request must
 *     still happen. A local write that fails means "no durable record", not
 *     "the user's action failed".
 */

import type { Session } from '../api/types';
import type { MobileLocalSeam } from './seam';

/** The three calls used here; narrow so a fake is small and no other method leaks. */
export type LocalWriteLayer = Pick<MobileLocalSeam, 'enqueueWrite' | 'ackWrite' | 'rejectWrite'>;

export type LocalWriteKind = 'rename' | 'pin' | 'delete';

export interface LocalWriteRequest {
  kind: LocalWriteKind;
  /** Temporary id the ack/reject address (the session id for these kinds). */
  localId: string;
  sessionId: string;
  clientRequestId: string;
  payload: Record<string, unknown>;
  /** The optimistic row(s) written before the send. */
  rows: Array<{ store: 'sessions'; doc: Record<string, unknown> }>;
  /** The authoritative row before the intent (rollback target). */
  base: Record<string, unknown> | null;
}

/** 16 hex characters from the platform CSPRNG; no `crypto.randomUUID` assumption. */
export function newLocalRequestId(): string {
  const source = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } })
    .crypto;
  if (typeof source?.getRandomValues !== 'function') {
    // Unreachable in the app (`index.ts` installs the polyfill and fails closed);
    // a timestamp is enough for an idempotency key that must not collide locally.
    return `t${Date.now().toString(16)}`;
  }
  const bytes = new Uint8Array(8);
  source.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Persist the intent (and its optimistic row) before the request. `null` means
 * "no local layer" — the caller sends exactly as before.
 */
export async function enqueueLocalWrite(
  layer: LocalWriteLayer | null,
  request: LocalWriteRequest,
  warn?: (message: string, detail?: unknown) => void,
): Promise<{ client_request_id: string; local_id: string; deduped: boolean } | null> {
  if (!layer) return null;
  try {
    const handle = await layer.enqueueWrite({
      kind: request.kind,
      local_id: request.localId,
      session_id: request.sessionId,
      client_request_id: request.clientRequestId,
      payload: request.payload,
      rows: request.rows,
      base: request.base,
    });
    return {
      client_request_id: handle.client_request_id,
      local_id: handle.local_id,
      deduped: handle.deduped,
    };
  } catch (error) {
    warn?.('[nini-local] could not persist the intent; sending without a durable record', error);
    return null;
  }
}

/** The server answered: replace the optimistic row (and drop the intent). */
export async function ackLocalWrite(
  layer: LocalWriteLayer | null,
  localId: string,
  ack: { rows?: Array<{ store: 'sessions'; doc: Record<string, unknown> }>; server_id?: string | null } = {},
  warn?: (message: string, detail?: unknown) => void,
): Promise<boolean> {
  if (!layer) return false;
  try {
    await layer.ackWrite(localId, ack);
    return true;
  } catch (error) {
    warn?.('[nini-local] ack failed; the optimistic row stays until the next settle', error);
    return false;
  }
}

/** The request failed: restore the pre-intent row (no half state survives). */
export async function rejectLocalWrite(
  layer: LocalWriteLayer | null,
  localId: string,
  reason: unknown,
  warn?: (message: string, detail?: unknown) => void,
): Promise<boolean> {
  if (!layer) return false;
  try {
    const result = await layer.rejectWrite(localId, reason);
    return result.restored;
  } catch (error) {
    warn?.('[nini-local] rollback failed; the next local read may show the intent', error);
    return false;
  }
}

/** The optimistic `sessions` document: the canonical row plus this one change. */
export function optimisticSessionDoc(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  return { ...base, ...patch };
}

/** A session row as the local store's `sessions` document (no envelope invented). */
export function sessionDocFromRow(
  session: Session | Record<string, unknown>,
): Record<string, unknown> {
  return { ...(session as Record<string, unknown>) };
}
