/**
 * Prompt queue state (contract §28) — pure, no React, no `react-native` import.
 *
 * A busy session keeps its waiting prompts server-side. The phone renders that
 * FIFO above the composer, and the *events* are the only source of truth:
 *
 *   prompt.queued    {queue_id, position, text, attachments, created_at}
 *   prompt.dequeued  {queue_id, position, message_id}      (the head ran)
 *   queue.reordered  {items: [queue_id, ...], reason}      (promote)
 *   queue.cleared    {reason, items: [{queue_id, text}]}    (remove / abort)
 *
 * Every reducer here is idempotent: a reconnect replays `since=` and the 202
 * response of a prompt we already saw as an event must not paint two rows.
 */

/** One waiting prompt, as `GET /sessions/{id}/queue` and the events report it. */
export interface QueueItem {
  queue_id: string;
  /** 1-based place in the FIFO. Recomputed on every reduce (display truth). */
  position: number;
  text: string;
  attachments?: unknown[];
  created_at?: string;
}

/** The service's cap (§28): the 11th prompt answers `429 queue_full`. */
export const QUEUE_MAX_ITEMS = 10;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** One wire item (or event payload) → `QueueItem`; `null` without an id. */
export function queueItemFrom(raw: unknown): QueueItem | null {
  const record = asRecord(raw);
  const id = asString(record.queue_id) ?? asString(record.id);
  if (!id) return null;
  const position = asNumber(record.position);
  const attachments = Array.isArray(record.attachments) ? record.attachments : undefined;
  return {
    queue_id: id,
    position: position !== null && position >= 1 ? Math.floor(position) : 0,
    text: typeof record.text === 'string' ? record.text : '',
    ...(attachments ? { attachments } : {}),
    ...(asString(record.created_at) ? { created_at: asString(record.created_at) as string } : {}),
  };
}

/** Renumber `position` to the painted order, so `#1` is always the head. */
export function recountQueue(items: QueueItem[]): QueueItem[] {
  return items.map((item, index) =>
    item.position === index + 1 ? item : { ...item, position: index + 1 },
  );
}

/**
 * Normalise a list from the wire: `GET` returns `{items:[...]}`, and a service
 * that has never queued anything returns `{}` (older builds) — both become `[]`.
 */
export function normalizeQueueItems(raw: unknown): QueueItem[] {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(asRecord(raw).items)
      ? (asRecord(raw).items as unknown[])
      : [];
  const seen = new Set<string>();
  const items: QueueItem[] = [];
  for (const entry of list) {
    const item = queueItemFrom(entry);
    if (!item || seen.has(item.queue_id)) continue;
    seen.add(item.queue_id);
    items.push(item);
  }
  // A missing/duplicate position must not scramble the FIFO: stable sort.
  items.sort(
    (a, b) => (a.position || Number.MAX_SAFE_INTEGER) - (b.position || Number.MAX_SAFE_INTEGER),
  );
  return recountQueue(items);
}

/** Insert or replace one item at its server position (idempotent replay). */
export function withQueueItem(items: QueueItem[], item: QueueItem): QueueItem[] {
  const without = items.filter((entry) => entry.queue_id !== item.queue_id);
  const position =
    item.position >= 1 && item.position <= without.length + 1 ? item.position - 1 : without.length;
  const next = without.slice();
  next.splice(position, 0, item);
  return recountQueue(next);
}

/** Order by an explicit id list (`queue.reordered`); unknown ids stay at the tail. */
export function reorderQueue(items: QueueItem[], ids: string[]): QueueItem[] {
  if (ids.length === 0) return recountQueue(items);
  const remaining = new Map(items.map((item) => [item.queue_id, item]));
  const next: QueueItem[] = [];
  for (const id of ids) {
    const item = remaining.get(id);
    if (!item) continue;
    remaining.delete(id);
    next.push(item);
  }
  for (const item of items) if (remaining.has(item.queue_id)) next.push(item);
  return recountQueue(next);
}

function idsFrom(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const ids: string[] = [];
  for (const entry of raw) {
    const id = typeof entry === 'string' ? entry : asString(asRecord(entry).queue_id);
    if (id) ids.push(id);
  }
  return ids;
}

/**
 * Apply one queue event to the visible list.
 *
 * `null` means "this is not a queue event" so the reducer can fall through to
 * the other cases (forward compatibility: an unknown `queue.*` name is ignored).
 */
export function applyQueueEvent(
  current: QueueItem[],
  type: string,
  data: unknown,
): QueueItem[] | null {
  const payload = asRecord(data);
  switch (type) {
    case 'prompt.queued': {
      // The service sends the row flat; accept `{item: …}` too (defensive).
      const item = queueItemFrom(payload.item ?? payload.entry ?? payload);
      return item ? withQueueItem(current, item) : current;
    }
    case 'prompt.dequeued': {
      const id = asString(payload.queue_id) ?? asString(asRecord(payload.item).queue_id) ?? null;
      if (!id) return current;
      return recountQueue(current.filter((entry) => entry.queue_id !== id));
    }
    case 'queue.reordered':
      return reorderQueue(current, idsFrom(payload.items ?? payload.queue_ids ?? payload.order));
    case 'queue.cleared': {
      const raw = payload.items ?? payload.cleared;
      // "clear all" (abort) arrives with the dropped rows; an empty/absent list
      // still means the queue is gone, so the bar disappears instead of lying.
      if (!Array.isArray(raw)) return [];
      const ids = idsFrom(raw);
      if (ids.length === 0) return [];
      return recountQueue(current.filter((entry) => !ids.includes(entry.queue_id)));
    }
    default:
      return null;
  }
}

/** The shape the reducer forwards: an event envelope's type/session/data. */
export interface QueueEventLike {
  type: string;
  session?: string | null;
  data?: unknown;
}

/**
 * Apply one event to the per-session map. `null` = not a queue event, so the
 * reducer falls through to its other cases. Sessions stay isolated: two open
 * tabs cannot cross-write each other's FIFO.
 */
export function applyQueueEventTo(
  queues: Record<string, QueueItem[]>,
  event: QueueEventLike,
): Record<string, QueueItem[]> | null {
  const sessionId =
    typeof event.session === 'string' && event.session
      ? event.session
      : asString(asRecord(event.data).session_id);
  if (!sessionId) return null;
  const next = applyQueueEvent(queues[sessionId] ?? [], event.type, event.data);
  if (next === null) return null;
  return { ...queues, [sessionId]: next };
}

/**
 * Text for one queue row: whitespace collapsed (a multiline draft must stay one
 * line at 390pt), capped at 50 characters with an ellipsis. Counted in code
 * points so an emoji is not sliced in half.
 */
export function queueTextPreview(text: string, max = 50): string {
  const flat = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  const points = Array.from(flat);
  if (points.length <= max) return flat;
  return `${points.slice(0, max).join('')}…`;
}

/**
 * Is there anything to reconcile with `GET /sessions/{id}/queue`?
 *
 * §28 keeps the FIFO in **daemon memory**, so a restart empties it while this
 * app still holds the optimistic rows — the "ghost row" the user then sees and
 * cannot delete. A resume / reconnect only needs the read when either side still
 * believes there is a queue: rows painted here, or a non-zero `queue_len` on the
 * session row (prompts another client queued). An idle app sends nothing.
 */
export function queueNeedsReconcile(localRows: number, queueLen: number): boolean {
  return localRows > 0 || queueLen > 0;
}
