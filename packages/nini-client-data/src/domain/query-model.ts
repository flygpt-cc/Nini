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
 *   - parts           by `(message_id, part seq in id, id)` — no `ordinal`;
 *   - sessions        `pinned` block + `updated_at desc, id` (§4.4);
 *   - recent_sessions `opened_at desc, id` — a different store, not a session
 *                     row: it has no `updated_at` (`sqlite/schema.sql`);
 *   - everything else `updated_at desc, id`.
 */

/** Collections the read model can answer. Pseudo-collections have no store. */
export type QueryStore = StoreName | 'transcript' | 'pending_writes';

/**
 * Stores hydrated by `QueryEngine.hydrate()` (pseudo-collections excluded).
 *
 * Small, bounded stores only. `messages` and `parts` are the two big tables
 * (hundreds of MB in the desktop database) and are **not** hydrated: reading
 * them into a JS `Map` on every open was the P0 startup cost. They are read on
 * demand per session (`QueryEngine.readSessionPage` / `sessionPage` pushdown)
 * and the engine keeps only a bounded mirror of recently applied rows.
 */
export const QUERY_HYDRATE_STORES: readonly StoreName[] = [
  'sessions',
  'session_runtime',
  'turns',
  'history',
  'permissions',
  'queue_items',
  'outbox',
];

/** The large transcript stores read on demand instead of full hydration. */
export const QUERY_ON_DEMAND_STORES: readonly StoreName[] = ['messages', 'parts'];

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

/**
 * Default read order per collection (§4.4). `sessions` carries the pinned block
 * at the call site (`shadow-compare`); here it is the plain `updated_at desc`
 * tail. `recent_sessions` is a store of its own — its only time axis is
 * `opened_at`, it is **not** a `sessions` row.
 */
export function defaultOrderBy(store: QueryStore): OrderBy {
  switch (store) {
    case 'messages':
    case 'transcript':
      return { field: 'created_at', dir: 'asc' };
    case 'parts':
      // `parts` has no single sort field: the order is `compareParts`
      // (`message_id`, numeric seq inside the id, then `id`). This names the
      // leading term only so an `OrderBy`-shaped caller cannot silently fall
      // back to a plain `id` string compare — reads use `defaultComparator`.
      return { field: 'message_id', dir: 'asc' };
    case 'pending_writes':
      return { field: 'local_key', dir: 'asc' };
    case 'sessions':
      return { field: 'updated_at', dir: 'desc' };
    case 'recent_sessions':
      // Not a `sessions` row: the store materialises
      // `(storage_key, host_id, session_id, opened_at, doc)` and has **no
      // `updated_at`** (`sqlite/schema.sql` — "the only order this store has:
      // `opened_at` desc"). Sharing the `sessions` case made every row compare
      // `undefined` with `undefined`, an all-equal primary that silently fell
      // through to the `id` tiebreak: "recently opened" came back in id order
      // and looked perfectly sorted.
      return { field: 'opened_at', dir: 'desc' };
    default:
      return { field: 'updated_at', dir: 'desc' };
  }
}

/**
 * The default order of a collection **as a comparator** — what a read must
 * actually sort with.
 *
 * `parts` is the one collection whose order is not a field: the protocol has no
 * `ordinal`, so the canonical order is `(message_id, part seq in id, id)` and
 * only `compareParts` implements it (`:2` before `:10`). Everything else falls
 * back to `compareByOrder(defaultOrderBy(store))`.
 */
export function defaultComparator(
  store: QueryStore,
): (a: Record<string, unknown>, b: Record<string, unknown>) => number {
  if (store === 'parts') return compareParts;
  const orderBy = defaultOrderBy(store);
  return (a, b) => compareByOrder(a, b, orderBy);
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

/**
 * Trailing counter of an imported part id (`<message_id>:<n>`), see
 * `apps/nini-service/nini_service/importers/opencode.py`. Greedy `.*` so the
 * **last** colon wins when a message id itself contains one.
 */
const PART_SEQ = /^(.*):(\d+)$/;

function splitPartSeq(id: unknown): { prefix: string; digits: string } | null {
  if (typeof id !== 'string') return null;
  const match = PART_SEQ.exec(id);
  if (!match) return null;
  return { prefix: match[1], digits: match[2] };
}

/**
 * Exact digit-string comparison: length first, then code units. Deliberately
 * avoids `Number()` so a very long counter cannot lose precision (and `10`
 * still sorts after `9`).
 */
function compareDigitStrings(a: string, b: string): number {
  const left = a.replace(/^0+(?=\d)/, '');
  const right = b.replace(/^0+(?=\d)/, '');
  if (left.length !== right.length) return left.length < right.length ? -1 : 1;
  return compareStrings(left, right);
}

/**
 * Numeric tiebreak for parts keyed `<message_id>:<n>`: `:2` sorts before `:10`,
 * which plain string order gets backwards. Returns 0 — i.e. "no opinion" — when
 * either id lacks the `:<digits>` suffix or the prefixes differ, so random ids
 * like `prt_01J...` are never mistaken for a sequence number and the caller's
 * string compare stays in charge.
 */
export function comparePartSeq(a: unknown, b: unknown): number {
  const left = splitPartSeq(a);
  const right = splitPartSeq(b);
  if (!left || !right || left.prefix !== right.prefix) return 0;
  return compareDigitStrings(left.digits, right.digits);
}

/**
 * `(message_id, part seq, id)` — the one canonical parts comparator.
 *
 * `ordinal` is **not** part of the protocol (`Part` = id / message_id / type /
 * text / tool / state), so this comparator no longer references it — reading it
 * made the seq term always 0 and the order fall through to a string compare
 * that put `oc_msg_x:10` before `oc_msg_x:2`. The now-useless ordinal index on
 * `parts` is dropped by the schema-v3 rebuild (S0/2a).
 *
 * The final `compareStrings(id)` keeps the order total: `comparePartSeq`
 * declines (returns 0) whenever the ids are not the same `<prefix>:<n>` shape.
 */
export function compareParts(a: Record<string, unknown>, b: Record<string, unknown>): number {
  return (
    compareStrings(a.message_id, b.message_id) ||
    comparePartSeq(a.id, b.id) ||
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

/**
 * `parts` keyset: the cursor is `[message_id, id]` (`encodePartsCursor`) and the
 * next page is every row `compareParts` orders strictly after that pivot — the
 * same comparator the page was sorted with, so paging cannot skip or repeat.
 */
export function encodePartsCursor(doc: Record<string, unknown>): string {
  return encodeCursor(doc.message_id, doc.id);
}

export function partsRowsAfter<T extends Record<string, unknown>>(rows: T[], cursor: string): T[] {
  const decoded = decodeCursor(cursor);
  if (!decoded) return [];
  const pivot: Record<string, unknown> = { message_id: decoded.value, id: decoded.id };
  return rows.filter((row) => compareParts(row, pivot) > 0);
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
