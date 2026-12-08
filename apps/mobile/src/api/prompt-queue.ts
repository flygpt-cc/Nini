/**
 * Prompt queue wire calls (contract §28) — the only place the app speaks the
 * queue endpoints.
 *
 * `POST …/prompt` grows two additive fields:
 *
 *   queue: true     busy → `202 {queued, queue_id, position}`, idle → normal turn
 *   priority: true  with `queue`: insert at the head of the FIFO
 *
 * A service that predates §28 ignores both fields and keeps answering
 * `409 session_busy`; that is *not* an error path here — it is reported back to
 * the caller, which falls back to the pre-§28 banner ("wait or abort").
 *
 * Filled queue → `429 queue_full` (the draft must survive: nothing is cleared).
 *
 * No React / `react-native` import, and only `sessionBusyFrom` + the pure queue
 * helpers come from source files — a node test compiles this file with `tsc`
 * and drives it through a fake client, which is exactly how the store calls it.
 */

import { sessionBusyFrom } from './session-busy';
import type { DeliveryMode } from '../composer/delivery';
import { normalizeQueueItems, type QueueItem } from '../queue/state';

/** The slice of `NiniClient` the queue calls need (easy to fake). */
export interface QueueClient {
  transport: {
    request<T = unknown>(method: string, path: string, body?: unknown): Promise<T>;
  };
}

export interface QueueClearedItem {
  queue_id: string;
  text: string;
}

/** What happened to one send. */
export type PromptOutcome =
  | { kind: 'sent'; messageId: string | null }
  | { kind: 'queued'; queueId: string; position: number }
  /** `delivered:"steer"` — a live turn accepted the message (§36). */
  | { kind: 'steer'; messageId: string; turnId: string | null }
  /**
   * `aborted:true` (§36 break). `queuedNext` splits the two exits without
   * reading the status code: `false` = 200 (the old turn retired, the new one
   * runs), `true` = 202 (the message waits at the head of the queue).
   */
  | { kind: 'break'; messageId: string; queuedNext: boolean; keptPartial: boolean }
  /** `409 session_busy` from a service without §28 (or a live turn). */
  | { kind: 'busy'; seconds: number }
  /** `429 queue_full`. */
  | { kind: 'full' }
  | { kind: 'failed'; error: unknown };

export interface SendPromptOptions {
  /** Ask the service to queue instead of 409 when a turn is running. */
  queue?: boolean;
  /** Front of the FIFO (the composer's `↑`). */
  priority?: boolean;
  /**
   * Contract §36 mid-turn delivery. Omitted = the pre-§36 body, byte for byte
   * (that is what a service without `prompt.steer` gets).
   */
  delivery?: DeliveryMode;
  /** Idempotency key; generated when omitted (retry across a stale 409). */
  clientRequestId?: string;
  /**
   * Image attachments (`docs/UPLOADS.md`): direct `{id,…}` objects or relay
   * `{data,…}` objects. Passed through untouched — the store never rewrites
   * a frozen attachment shape.
   */
  attachments?: unknown[];
}

export interface PromptResponse {
  queued?: unknown;
  queue_id?: unknown;
  position?: unknown;
  message_id?: unknown;
  /** §36: `steer` | `turn` (only on a 200 that ran or steered now). */
  delivered?: unknown;
  delivery_state?: unknown;
  turn_id?: unknown;
  aborted?: unknown;
  queued_next?: unknown;
  kept_partial?: unknown;
}

function sessionPath(sessionId: string, suffix: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}${suffix}`;
}

function newRequestId(): string {
  return `prompt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function bodyCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const outer = error as { code?: unknown; body?: unknown };
  if (typeof outer.code === 'string' && outer.code) return outer.code;
  const body = outer.body;
  if (body && typeof body === 'object') {
    const code = (body as { code?: unknown }).code;
    if (typeof code === 'string' && code) return code;
  }
  return null;
}

function statusOf(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null;
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' ? status : null;
}

/** `queue_full` / `session_busy` / `not_found` / `null` for anything else. */
export function queueErrorCode(error: unknown): 'queue_full' | 'session_busy' | 'not_found' | null {
  const code = bodyCode(error);
  if (code === 'queue_full') return 'queue_full';
  if (code === 'session_busy') return 'session_busy';
  if (code === 'queue_item_not_found' || code === 'not_found') return 'not_found';
  if (statusOf(error) === 429) return 'queue_full';
  if (statusOf(error) === 404) return 'not_found';
  return null;
}

/**
 * `DELETE /sessions/{id}/queue/{id}` answered "no such row" — which is success.
 *
 * The FIFO is daemon **memory** (`runtime._prompt_queues`): a restart empties it
 * while this app still holds the optimistic row, so the next `×` answers
 * `404 queue_item_not_found` (`unknown queue item q_…`). Painting that as a
 * failure would report a state the user already asked for.
 *
 * A transport failure (`status 0`, `rpc_*`) is not proof the row is gone and
 * stays an error — only the service saying "I don't have it" counts.
 */
export function isQueueItemGone(error: unknown): boolean {
  return statusOf(error) === 404 && queueErrorCode(error) === 'not_found';
}

function classify(response: PromptResponse | null | undefined): PromptOutcome {
  const record = response && typeof response === 'object' ? response : {};
  // §36 break is the only outcome keyed on `aborted`; `queued_next` splits the
  // 200 / 202 exits (the status code is not part of the body the caller reads).
  if (record.aborted === true) {
    return {
      kind: 'break',
      messageId: typeof record.message_id === 'string' ? record.message_id : '',
      queuedNext: record.queued_next === true,
      keptPartial: record.kept_partial !== false,
    };
  }
  if (record.queued === true) {
    return {
      kind: 'queued',
      queueId: typeof record.queue_id === 'string' ? record.queue_id : '',
      position: typeof record.position === 'number' && record.position >= 1 ? record.position : 1,
    };
  }
  // `delivered:"turn"` is the idle-race degradation of a steer: an ordinary
  // turn, no chip, no `delivery_state` (§5) — it falls through to `sent`.
  if (record.delivered === 'steer') {
    return {
      kind: 'steer',
      messageId: typeof record.message_id === 'string' ? record.message_id : '',
      turnId: typeof record.turn_id === 'string' ? record.turn_id : null,
    };
  }
  return {
    kind: 'sent',
    messageId: typeof record.message_id === 'string' ? record.message_id : null,
  };
}

function classifyError(error: unknown): PromptOutcome {
  if (queueErrorCode(error) === 'queue_full') return { kind: 'full' };
  const busy = sessionBusyFrom(error);
  if (busy) return { kind: 'busy', seconds: busy.seconds };
  return { kind: 'failed', error };
}

/**
 * Send a prompt, preferring the queue.
 *
 * A *stale* `409 session_busy` (a status row nobody reset, `running_ms` 0) is
 * recovered once with `force-idle` + one retry — the pre-§28 behaviour is kept
 * so an older service does not turn a dead row into "wait or abort".
 */
export async function sendPromptWithQueue(
  client: QueueClient,
  sessionId: string,
  text: string,
  options: SendPromptOptions = {},
): Promise<PromptOutcome> {
  const body: Record<string, unknown> = {
    text,
    client_request_id: options.clientRequestId ?? newRequestId(),
  };
  if (options.attachments && options.attachments.length > 0) {
    body.attachments = options.attachments;
  }
  // §36: an explicit delivery replaces the §28 queue flag (the service resolves
  // `queue` itself for `delivery:"queue"`). Without `delivery` this function
  // produces the exact pre-§36 body — same keys, same order, same values.
  if (options.delivery) body.delivery = options.delivery;
  else if (options.queue !== false) body.queue = true;
  if (options.priority) body.priority = true;
  const path = sessionPath(sessionId, '/prompt');

  const attempt = () => client.transport.request<PromptResponse>('POST', path, body);

  try {
    return classify(await attempt());
  } catch (error) {
    const busy = sessionBusyFrom(error);
    if (!busy || !busy.stale) return classifyError(error);
  }
  try {
    await client.transport.request('POST', sessionPath(sessionId, '/force-idle'), {});
  } catch {
    // A live turn answers 409 here too; the retry below decides.
  }
  try {
    return classify(await attempt());
  } catch (error) {
    return classifyError(error);
  }
}

/**
 * `true` when the service took the draft — ran it now, accepted the steer, took
 * the break takeover, or accepted the draft into the FIFO. The composer clears
 * the input on this and only on this; `429` / `409` keep it.
 */
export function draftAccepted(outcome: PromptOutcome): boolean {
  return (
    outcome.kind === 'sent' ||
    outcome.kind === 'queued' ||
    outcome.kind === 'steer' ||
    outcome.kind === 'break'
  );
}

/** `GET /sessions/{id}/queue` — the reconnect / open fallback. */
export async function fetchQueue(client: QueueClient, sessionId: string): Promise<QueueItem[]> {
  const body = await client.transport.request<unknown>('GET', sessionPath(sessionId, '/queue'));
  return normalizeQueueItems(body);
}

/** `POST /sessions/{id}/queue/{id}/promote` — move one item to the head. */
export async function promoteQueueItem(
  client: QueueClient,
  sessionId: string,
  queueId: string,
): Promise<void> {
  await client.transport.request(
    'POST',
    sessionPath(sessionId, `/queue/${encodeURIComponent(queueId)}/promote`),
    {},
  );
}

/** `DELETE /sessions/{id}/queue/{id}` — drop one waiting prompt. */
export async function removeQueueItem(
  client: QueueClient,
  sessionId: string,
  queueId: string,
): Promise<void> {
  await client.transport.request(
    'DELETE',
    sessionPath(sessionId, `/queue/${encodeURIComponent(queueId)}`),
  );
}

/** `DELETE /sessions/{id}/queue` — drop every waiting prompt. */
export async function clearQueue(client: QueueClient, sessionId: string): Promise<void> {
  await client.transport.request('DELETE', sessionPath(sessionId, '/queue'));
}

/**
 * `POST /sessions/{id}/abort` → the dropped drafts.
 *
 * The SDK's `client.abort()` discards the body, but §28 puts `cleared` there,
 * so the abort goes through the transport directly to read it back.
 */
export async function abortWithCleared(
  client: QueueClient,
  sessionId: string,
): Promise<QueueClearedItem[]> {
  const body = await client.transport.request<{ cleared?: unknown }>(
    'POST',
    sessionPath(sessionId, '/abort'),
    {},
  );
  const cleared = body && typeof body === 'object' ? body.cleared : undefined;
  if (!Array.isArray(cleared)) return [];
  const items: QueueClearedItem[] = [];
  for (const entry of cleared) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as { queue_id?: unknown; text?: unknown };
    if (typeof record.queue_id !== 'string' || !record.queue_id) continue;
    items.push({
      queue_id: record.queue_id,
      text: typeof record.text === 'string' ? record.text : '',
    });
  }
  return items;
}
