/**
 * Prompt-queue helpers (contract §28).
 *
 * The service keeps a per-session FIFO of prompts sent while a turn is running.
 * The wire is intentionally loose (older services ignore `queue`, newer ones add
 * `priority`/`promote`), so everything that can quietly go missing is parsed
 * here and normalised before it reaches the store or the queue bar.
 */

import { num, rec, str } from './parse';
import type { QueueAttachmentMeta, QueueItem } from './types';

/** Contract §28.1: the FIFO holds at most this many prompts. */
export const QUEUE_MAX = 10;

/** How much of a queued prompt the bar shows before an ellipsis. */
export const QUEUE_TEXT_LIMIT = 60;

function parseAttachment(raw: unknown): QueueAttachmentMeta | null {
  const value = rec(raw);
  const meta: QueueAttachmentMeta = {};
  const name = str(value.name);
  const mime = str(value.mime);
  const size = num(value.size, NaN);
  if (name) meta.name = name;
  if (mime) meta.mime = mime;
  if (Number.isFinite(size)) meta.size = size;
  return Object.keys(meta).length > 0 ? meta : null;
}

/** Tolerant parser for one `QueueItem` (event or `GET /queue` row). */
export function parseQueueItem(raw: unknown): QueueItem | null {
  const value = rec(raw);
  const queueId = str(value.queue_id) || str(value.queueId);
  if (!queueId) return null;
  const item: QueueItem = {
    queue_id: queueId,
    position: num(value.position, 0),
    text: str(value.text),
  };
  const created = str(value.created_at) || str(value.createdAt);
  if (created) item.created_at = created;
  const attachments = Array.isArray(value.attachments)
    ? value.attachments
        .map(parseAttachment)
        .filter((entry): entry is QueueAttachmentMeta => entry !== null)
    : [];
  if (attachments.length > 0) item.attachments = attachments;
  return item;
}

/** Parsed `QueueItem` list in server order (positions 1..n). */
export function normalizeQueue(items: QueueItem[]): QueueItem[] {
  return [...items]
    .sort((a, b) => (a.position || 0) - (b.position || 0))
    .map((item, index) => ({ ...item, position: index + 1 }));
}

/**
 * Insert (or update) one item at the position the service reported.
 *
 * This is what makes `priority:true` land at the head: the 202 / `prompt.queued`
 * payload carries `position:1`, so the item goes before the existing head
 * instead of being appended and then re-sorted back behind it. Existing items
 * shift down and everything is renumbered 1..n.
 */
export function insertQueueItem(current: QueueItem[], item: QueueItem): QueueItem[] {
  const without = current.filter((entry) => entry.queue_id !== item.queue_id);
  const rawPosition = item.position > 0 ? item.position : without.length + 1;
  const index = Math.max(0, Math.min(without.length, rawPosition - 1));
  const next = [...without.slice(0, index), item, ...without.slice(index)];
  return next.map((entry, position) => ({ ...entry, position: position + 1 }));
}

/** Parse a `{items:[…]}` payload (or a bare array) into a normalised queue. */
export function parseQueueItems(raw: unknown): QueueItem[] {
  const list = Array.isArray(raw) ? raw : rec(raw).items;
  if (!Array.isArray(list)) return [];
  return normalizeQueue(
    list.map(parseQueueItem).filter((entry): entry is QueueItem => entry !== null),
  );
}

/**
 * Apply an ordering payload to the queue we already hold.
 *
 * The service sends two shapes for "here is the new order":
 *  - `queue.reordered` / `POST …/promote` carry a bare list of **queue ids**
 *    (`["q_2", "q_1"]`) — text/attachments are not repeated, so the client
 *    reorders what it already has;
 *  - a full `{items:[{queue_id, position, text, …}]}` payload is also accepted.
 *
 * Returns `null` when `raw` is not an array (caller should re-read `GET /queue`).
 * An empty id list is a no-op rather than "clear everything".
 */
export function applyQueueOrder(current: QueueItem[], raw: unknown): QueueItem[] | null {
  if (!Array.isArray(raw)) return null;
  if (raw.every((entry) => typeof entry === 'string')) {
    const ids = raw as string[];
    if (ids.length === 0) return current;
    const byId = new Map(current.map((item) => [item.queue_id, item]));
    const ordered: QueueItem[] = [];
    for (const id of ids) {
      const item = byId.get(id);
      if (item) ordered.push(item);
    }
    const seen = new Set(ids);
    for (const item of current) if (!seen.has(item.queue_id)) ordered.push(item);
    // Renumber to the NEW order — sorting by the stale `position` would undo it.
    return ordered.map((item, index) => ({ ...item, position: index + 1 }));
  }
  return parseQueueItems(raw);
}

/** What `POST …/prompt` answered: a started turn (200) or a queued prompt (202). */
export interface PromptWireResult {
  queued: boolean;
  message_id?: string;
  queue_id?: string;
  position?: number;
  /** §36: `steer` (accepted mid-turn) or `turn` (idle-race degradation). */
  delivered?: 'steer' | 'turn';
  /** §36: always `accepted` on a steer response (never a fake "injected"). */
  delivery_state?: string;
  turn_id?: string;
  /** break: `true` on either exit; `queued_next` separates 200 from 202. */
  aborted?: boolean;
  queued_next?: boolean;
  kept_partial?: boolean;
}

/** Normalise the prompt response; a missing `queued` means a normal turn (200). */
export function parsePromptResponse(raw: unknown): PromptWireResult {
  const value = rec(raw);
  const result: PromptWireResult = { queued: value.queued === true };
  const messageId = str(value.message_id);
  const queueId = str(value.queue_id);
  const position = num(value.position, NaN);
  if (messageId) result.message_id = messageId;
  if (queueId) result.queue_id = queueId;
  if (Number.isFinite(position)) result.position = position;
  const delivered = str(value.delivered);
  if (delivered === 'steer' || delivered === 'turn') result.delivered = delivered;
  const deliveryState = str(value.delivery_state);
  if (deliveryState) result.delivery_state = deliveryState;
  const turnId = str(value.turn_id);
  if (turnId) result.turn_id = turnId;
  if (typeof value.aborted === 'boolean') result.aborted = value.aborted;
  if (typeof value.queued_next === 'boolean') result.queued_next = value.queued_next;
  if (typeof value.kept_partial === 'boolean') result.kept_partial = value.kept_partial;
  return result;
}

/** `429 queue_full` (contract §28.1) — the draft must be kept, not discarded. */
export function isQueueFull(status?: number, code?: string): boolean {
  return status === 429 || code === 'queue_full';
}

/**
 * `DELETE …/queue/{id}` answered "there is no such row" — which is *success*.
 *
 * The FIFO is daemon **memory** (`runtime._prompt_queues`), so a restart empties
 * it while this tab still holds the optimistic rows. The next `×` then answers
 * `404 queue_item_not_found` (`unknown queue item q_…`), and painting that as a
 * failure would keep a row nobody owns on screen forever. A transport failure
 * (`status 0`) is *not* proof the row is gone, so it stays an error.
 */
export function isQueueItemGone(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { status?: unknown; code?: unknown; message?: unknown };
  // Only a real HTTP 404 counts: `status 0` / `rpc_*` are the socket, not the row.
  if (record.status !== 404) return false;
  const code = typeof record.code === 'string' ? record.code : '';
  const message = typeof record.message === 'string' ? record.message : '';
  return (
    code === 'queue_item_not_found' ||
    code === 'not_found' ||
    /unknown queue item/i.test(message)
  );
}

/**
 * Is there anything to reconcile with `GET /queue`?
 *
 * §28 keeps the FIFO in daemon memory and ships `queue_len` on the session row.
 * A reconnect / foreground / resync only needs the read when **either** side
 * still believes there is a queue: the client holds rows (ghosts after a
 * restart) or the service reports `queue_len > 0` (rows another client added).
 * An idle conversation therefore keeps its existing read count.
 */
export function queueNeedsReconcile(localRows: number, queueLen: number): boolean {
  return localRows > 0 || queueLen > 0;
}

/** First `max` grapheme-ish characters + `…`; never splits a surrogate pair. */
export function truncateQueueText(text: string, max = QUEUE_TEXT_LIMIT): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return `${chars.slice(0, max).join('')}…`;
}
