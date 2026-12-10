import type { StoreName } from './types';

/**
 * query-model (domain layer, order 1) — design §4.4 / §9.1.
 *
 * Pure vocabulary and comparators for the read model. Nothing here reads a
 * store; `application/query-engine` turns these rules into snapshots. Keeping
 * the ordering/keyset rules in one module means the Web and mobile adapters
 * cannot drift on "what order is a transcript in" (§4.4):
 *
 *   - transcript      canonical `messages` by `(created_at, id)`;
 *   - pending rows    `pending_writes` by `local_key` (ULID), never merged into
 *                     the canonical comparator and never paged (§4.4, I8);
 *   - parts           by `(message_id, ordinal, id)`;
 *   - sessions        `pinned` block + `updated_at desc, id` (§4.4);
 *   - everything else `updated_at desc, id`.
 */

/** Collections the read model can answer. Pseudo-collections have no store. */
export type QueryStore = StoreName | 'transcript' | 'pending_writes';

/** Stores hydrated by `QueryEngine.hydrate()` (pseudo-collections excluded). */
export const QUERY_HYDRATE_STORES: readonly StoreName[] = [
  'sessions',
  'messages',
  'parts',
  'session_runtime',
  'turns',
  'history',
  'permissions',
  'queue_items',
  'outbox',
];

export interface OrderBy {
  field: string;
  dir: 'asc' | 'desc';
}

export interface QuerySpec {
  store: QueryStore;
  /** Equality filters only — the indexable subset of §9.1. */
  where?: Readonly<Record<string, unknown>>;
  orderBy?: OrderBy;
  limit?: number;
  /**
   * Opaque keyset cursor: returns the **next page** — rows strictly *after* the
   * row the cursor was produced from, in the resolved order. `null`/`undefined`
   * starts at the head. Pair it with `QueryResult.cursor` (last item); a
   * malformed cursor yields an empty page rather than restarting, so paging can
   * never duplicate rows. Build it with `encodeCursor`.
   */
  before?: string | null;
}

export interface QueryResult<T = Record<string, unknown>> {
  store: QueryStore;
  items: T[];
  /** Matched rows before `limit`. */
  total: number;
  has_more: boolean;
  /** Cursor of the last canonical item; `null` when the page is empty. */
  cursor: string | null;
  /** Version signature the snapshot was computed at (cache invalidation). */
  version: string;
}

export interface PendingRow {
  local_key: string;
  session_id: string | null;
  kind: string;
  status: string;
  text: string | null;
  payload: unknown;
  server_message_id: string | null;
  created_at_local: string;
  [extra: string]: unknown;
}

/**
 * Transcript page = canonical window + the pending tail. `pending` is exposed
 * separately *and* appended to `items` (rendering order) — it is never sorted
 * together with canonical rows and never counted in `total` / `has_more`.
 */
export interface TranscriptResult<T = Record<string, unknown>> extends QueryResult<T> {
  canonical_count: number;
  pending_count: number;
  pending: PendingRow[];
  /** `history.oldest_seq` for the session, if the history row exists. */
  oldest_seq: number | null;
}

/** §4.4 session order: pinned first (`pinned_at desc`), then `updated_at desc`. */
export function defaultOrderBy(store: QueryStore): OrderBy {
  switch (store) {
    case 'messages':
    case 'transcript':
      return { field: 'created_at', dir: 'asc' };
    case 'parts':
      return { field: 'ordinal', dir: 'asc' };
    case 'pending_writes':
      return { field: 'local_key', dir: 'asc' };
    case 'sessions':
    case 'recent_sessions':
      return { field: 'updated_at', dir: 'desc' };
    default:
      return { field: 'updated_at', dir: 'desc' };
  }
}

/** Code-unit comparison: transcript order must not depend on the locale. */
export function compareStrings(a: unknown, b: unknown): number {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/**
 * `(created_at, id)` — the one canonical transcript comparator (§4.4). A new
 * message is binary-inserted here; updates never reorder.
 */
export function compareTranscript(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): number {
  return compareStrings(a.created_at, b.created_at) || compareStrings(a.id, b.id);
}

/** `(message_id, ordinal, id)` for parts. */
export function compareParts(a: Record<string, unknown>, b: Record<string, unknown>): number {
  return (
    compareStrings(a.message_id, b.message_id) ||
    Number(a.ordinal ?? 0) - Number(b.ordinal ?? 0) ||
    compareStrings(a.id, b.id)
  );
}

/** Pending rows always sort by `local_key`, never by time (§4.4, I8). */
export function comparePending(a: PendingRow, b: PendingRow): number {
  return compareStrings(a.local_key, b.local_key);
}

/** Generic total order for one `OrderBy`, with `id` as the stable tiebreak. */
export function compareByOrder(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  orderBy: OrderBy,
): number {
  const left = a[orderBy.field];
  const right = b[orderBy.field];
  let primary: number;
  if (typeof left === 'number' && typeof right === 'number') {
    primary = left - right;
  } else {
    primary = compareStrings(left, right);
  }
  if (orderBy.dir === 'desc') primary = -primary;
  if (primary !== 0) return primary;
  return compareStrings(a.id, b.id);
}

/** Keyset cursor: `[sortValue, id]` JSON — opaque to callers. */
export function encodeCursor(value: unknown, id: unknown): string {
  return JSON.stringify([value ?? null, String(id ?? '')]);
}

export interface DecodedCursor {
  value: unknown;
  id: string;
}

export function decodeCursor(cursor: string): DecodedCursor | null {
  if (typeof cursor !== 'string' || !cursor) return null;
  try {
    const parsed = JSON.parse(cursor) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    return { value: parsed[0], id: String(parsed[1] ?? '') };
  } catch {
    return null;
  }
}

/**
 * Rows strictly after `cursor` in the resolved order (the next page). A
 * malformed cursor yields an empty page rather than silently restarting at the
 * head, so a paging bug can never duplicate rows.
 */
export function rowsAfter<T extends Record<string, unknown>>(
  rows: T[],
  cursor: string,
  orderBy: OrderBy,
): T[] {
  const decoded = decodeCursor(cursor);
  if (!decoded) return [];
  const cursorRow: Record<string, unknown> = { id: decoded.id, [orderBy.field]: decoded.value };
  return rows.filter((row) => compareByOrder(row, cursorRow, orderBy) > 0);
}

/** Equality filter on the indexable subset (§9.1). */
export function matchesWhere(
  doc: Record<string, unknown>,
  where?: Readonly<Record<string, unknown>>,
): boolean {
  if (!where) return true;
  for (const [field, expected] of Object.entries(where)) {
    if (!Object.is(doc[field], expected)) return false;
  }
  return true;
}

/** Validate a spec's limit once, at the edge. */
export function assertLimit(limit: number | undefined): void {
  if (limit === undefined) return;
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error('QuerySpec.limit must be a non-negative integer');
  }
}

/** Deterministic spec key for caching and subscription bookkeeping. */
export function specKey(spec: QuerySpec): string {
  return JSON.stringify({
    store: spec.store,
    where: spec.where ?? null,
    orderBy: spec.orderBy ?? null,
    limit: spec.limit ?? null,
    before: spec.before ?? null,
  });
}
