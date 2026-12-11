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
 *   - `applyPinPage` folds one `GET /api/sessions` response into the local
 *     lists, but a response that started *before* a local pin intent can no
 *     longer overwrite that intent (see `pinVersion` below);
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

/**
 * One `GET /api/sessions` page, narrowed to what the pin fold reads.
 *
 * `pinned` is **optional on purpose** (contract §32): a pre-§32 service omits
 * the key, and a degraded response may too. Absent means "no news", never
 * "nothing is pinned" — see `applyPinPage` (R1).
 */
export interface PinPageLike<S extends PinRow> {
  items?: readonly S[] | null;
  pinned?: readonly S[] | null;
}

/** Result of folding one page: the next lists + whether the block was applied. */
export interface PinPageResult<S extends PinRow> extends PinLists<S> {
  /** `true` only when the response's pin block replaced the local one. */
  appliedPins: boolean;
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
export function pinIdsOf(rows: readonly { id: string }[]): string[] {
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
 * The pin block, reconciled against the rows we hold (T680).
 *
 * The bug this fixes: the block (`pinnedIds`) and the row's `pinned_at` are two
 * copies of the same fact, and the block used to win outright
 * (`state.pinnedIds.length > 0 ? state.pinnedIds : local.pinnedIds`). One
 * unpin on another client updated the row — locally and over the wire — while a
 * block the client already held kept the id, so the row rendered under `置顶`
 * with `pinned_at: null`; the row menu reads the *row* and therefore offered
 * 「置顶」, and clicking it posted the same pin a second time. Visually nothing
 * looked broken; the state was.
 *
 * Three rules, one direction — the row is the truth:
 *
 *   - `pinned_at` is a non-empty string ⇒ the id **must be** in the block (this
 *     is also what keeps a >50 overflow pin, which the service leaves in
 *     `items`, in the pin group);
 *   - `pinned_at === null` ⇒ the id **must not be** in the block;
 *   - `pinned_at` missing (`undefined`) ⇒ *unknown*, so the id keeps the
 *     membership it already had — never added, never dropped. An unknown row
 *     must not throw away a real pin (a response that says nothing about a row
 *     is not a response that says it is unpinned).
 *
 * `unknownPinnedIds` lets a caller pass that "the source never said" evidence
 * for rows whose `pinned_at` was already normalised to `null` on the way in
 * (`parseSession` folds a missing key to `null`, contract §32's "absent = not
 * pinned" for the wire); the local read path carries it for the raw rows.
 *
 * Order is always `pinned_at DESC`, `updated_at DESC`, `id` (`comparePinned`),
 * so the block is a total order even when the caller's list was not.
 */
export function reconcilePinList<S extends PinRow>(
  pinnedIds: readonly string[],
  sessions: Record<string, S | undefined>,
  unknownPinnedIds?: ReadonlySet<string>,
): string[] {
  const wasMember = new Set<string>(pinnedIds ?? []);
  const rows: S[] = [];
  for (const [id, row] of Object.entries(sessions)) {
    if (!row) continue;
    const at = row.pinned_at;
    if (typeof at === 'string' && at.length > 0) {
      rows.push(row);
      continue;
    }
    const unknown = at === undefined || unknownPinnedIds?.has(id) === true;
    if (unknown && wasMember.has(id)) rows.push(row);
    // A known `null` / `''` means "not pinned" ⇒ out of the block.
  }
  return rows.sort(comparePinned).map((row) => row.id);
}

/**
 * Re-derive the pin index from the sessions we hold.
 *
 * Same rule as `reconcilePinList`: every row carrying `pinned_at` is in the
 * block, and rows whose `pinned_at` was cleared drop out (an `undefined` row
 * keeps its membership — see above). The order is always `pinned_at DESC` —
 * the same order the service promises.
 */
export function pinListAfterUpdate<S extends PinRow>(
  pinnedIds: string[],
  sessions: Record<string, S | undefined>,
): string[] {
  return reconcilePinList(pinnedIds, sessions);
}

/**
 * Fold one list response into the local session/pin lists.
 *
 * `requestVersion` is the store's `pinVersion` when the request was *sent*;
 * `currentVersion` is the same counter when the response lands. Every local
 * pin/unpin intent bumps it, so `currentVersion !== requestVersion` means "the
 * user changed a pin while this page was in flight" and the response is stale
 * with respect to pinning.
 *
 * Three rules (the bug this fixes: a stale page dropping the pin block):
 *
 *   R1 missing `pinned` never clears the block — an absent key is not `[]`;
 *   R2 a stale response merges the session rows but keeps the local block, so
 *      ids the user pinned after the request stay pinned;
 *   R3 in that same stale case the row's `pinned_at` is local, so the response
 *      cannot null out a pin the user just made.
 *
 * A version-equal response is authoritative: it applies the service block, so
 * an unpin made on another device still lands (the `session.updated` event is a
 * separate, always-authoritative path).
 */
export function applyPinPage<S extends PinRow>(
  current: PinLists<S>,
  page: PinPageLike<S>,
  requestVersion: number,
  currentVersion: number,
): PinPageResult<S> {
  const stalePins = currentVersion !== requestVersion;
  const hasBlock = Array.isArray(page.pinned);
  const sessions: Record<string, S> = { ...current.sessions };

  // The paged rows always merge. The block rows are extra (the service keeps
  // pinned sessions out of `items`), so they only join when the block itself is
  // authoritative — a stale response must not smuggle a pre-intent pin back in.
  const incoming: S[] = [];
  for (const row of Array.isArray(page.items) ? page.items : []) {
    if (row && typeof row.id === 'string') incoming.push(row);
  }
  if (hasBlock && !stalePins) {
    for (const row of page.pinned as readonly S[]) {
      if (row && typeof row.id === 'string') incoming.push(row);
    }
  }

  const seen = new Set<string>();
  for (const row of incoming) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    const local = sessions[row.id];
    // A newer local row (an event edited the title while this page was in
    // flight) wins; otherwise the response is the fresher copy.
    let next: S = local && local.updated_at > row.updated_at ? local : row;
    if (stalePins && local) {
      // R3: pin fields belong to the local intent, not the stale page.
      next = { ...next, pinned_at: local.pinned_at ?? null } as S;
    }
    sessions[row.id] = next;
  }

  let pinnedIds: string[];
  let appliedPins = false;
  if (!hasBlock) {
    pinnedIds = current.pinnedIds; // R1: no key ⇒ keep the local block
  } else if (stalePins) {
    pinnedIds = current.pinnedIds; // R2: a pre-intent block cannot roll it back
  } else {
    pinnedIds = pinIdsOf(page.pinned as readonly S[]);
    appliedPins = true;
  }
  return { sessions, pinnedIds, appliedPins };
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
