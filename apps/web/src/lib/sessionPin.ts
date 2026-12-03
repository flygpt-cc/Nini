/**
 * Session pinning — the pure part (contract §32).
 *
 * The service owns the truth: `GET /api/sessions` carries a separate `pinned[]`
 * block (`pinned_at DESC, updated_at DESC`, never paginated) and every pin/unpin
 * changes one `Session.pinned_at`. The console only mirrors that:
 *
 *   - `pinnedIds` is the ordered pin block (ids only — the row objects live in
 *     `sessions`, so an event update never leaves a stale copy behind);
 *   - `applyPinIntent` is the optimistic step (stamp `pinned_at` now, move the
 *     id to the head); rolling back is the same call with the previous value;
 *   - `pinListAfterUpdate` re-derives the order after an authoritative session
 *     (`POST/DELETE /pin` response or a `session.updated` event);
 *   - `insertByUpdatedAt` puts an unpinned session back into the timeline at the
 *     position its `updated_at` earns (never blindly at the head).
 *
 * Dependency-free, so the node test imports it directly.
 */

/** The fields the pin index needs (no SDK types ⇒ importable from node). */
export interface PinRow {
  id: string;
  updated_at: string;
  pinned_at?: string | null;
}

export interface PinLists<S extends PinRow> {
  sessions: Record<string, S>;
  pinnedIds: string[];
}

/** `pinned_at` as a non-empty ISO string, or `null` when not pinned. */
export function pinnedAtOf(row: { pinned_at?: unknown } | undefined): string | null {
  const value = row?.pinned_at;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Newest pin first; `updated_at` then id break ties (a total order). */
export function comparePinned(
  a: { id: string; updated_at: string; pinned_at?: string | null },
  b: { id: string; updated_at: string; pinned_at?: string | null },
): number {
  const left = pinnedAtOf(a) ?? '';
  const right = pinnedAtOf(b) ?? '';
  if (left !== right) return left < right ? 1 : -1;
  if (a.updated_at !== b.updated_at) return a.updated_at < b.updated_at ? 1 : -1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Pin-block order for a set of rows (does not mutate the input). */
export function sortPinned<T extends PinRow>(rows: T[]): T[] {
  return rows.filter((row) => pinnedAtOf(row) !== null).sort(comparePinned);
}

/** The ids the service sent in `pinned[]`, in the order it sent them. */
export function pinIdsOf(rows: Array<{ id: string }>): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    ids.push(row.id);
  }
  return ids;
}

/**
 * Re-derive the pin index from the sessions we hold.
 *
 * Every row carrying `pinned_at` is in the block (this is also what keeps a
 * >50 overflow pin, which the service leaves in `items`, in the pin group), and
 * rows whose `pinned_at` was cleared drop out. The order is always
 * `pinned_at DESC` — the same order the service promises.
 */
export function pinListAfterUpdate<S extends PinRow>(
  pinnedIds: string[],
  sessions: Record<string, S | undefined>,
): string[] {
  const candidates = new Set(pinnedIds ?? []);
  for (const [id, session] of Object.entries(sessions)) {
    if (session && pinnedAtOf(session)) candidates.add(id);
  }
  return [...candidates]
    .filter((id) => {
      const session = sessions[id];
      return Boolean(session && pinnedAtOf(session));
    })
    .sort((a, b) => comparePinned(sessions[a] as S, sessions[b] as S));
}

/**
 * One optimistic pin/unpin: stamp the instant (or clear it) and re-derive the
 * block order. Callers keep the *previous* lists to roll back with.
 */
export function applyPinIntent<S extends PinRow>(
  lists: PinLists<S>,
  id: string,
  pinnedAt: string | null,
): PinLists<S> {
  const current = lists.sessions[id];
  if (!current) return lists;
  const sessions = { ...lists.sessions, [id]: { ...current, pinned_at: pinnedAt } };
  return { sessions, pinnedIds: pinListAfterUpdate(lists.pinnedIds, sessions) };
}

/**
 * Put `id` into a newest-first id list at the slot its `updated_at` earns.
 * An id that is already listed is left where it is (idempotent).
 */
export function insertByUpdatedAt<S extends PinRow>(
  order: string[],
  sessions: Record<string, S | undefined>,
  id: string,
): string[] {
  if (order.includes(id)) return order;
  const stamp = sessions[id]?.updated_at ?? '';
  const index = order.findIndex((other) => (sessions[other]?.updated_at ?? '') < stamp);
  const next = [...order];
  next.splice(index === -1 ? order.length : index, 0, id);
  return next;
}
