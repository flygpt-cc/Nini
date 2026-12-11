/**
 * `GET /api/search/recent` — the newest-first page a federated search merges.
 *
 * The endpoint exists so that several machines can be merged on **one** total
 * order, `(createdAt DESC, messageId ASC)`, where `createdAt` is the *message's*
 * time (`messages.created_at`, not the matching part's). Two properties make
 * that possible, and this module only carries them:
 *
 * 1. `next` is `{t, messageId}` — the **same** key the page is sorted by — so
 *    the next page resumes strictly after the last row the caller rendered;
 * 2. the anchor is compared **as a string** by the server, so `beforeT` must be
 *    echoed **byte for byte** from `next.t` (or from `items[].createdAt`). This
 *    module never reformats a timestamp: `…10.412Z` and `…10.412000+00:00` are
 *    the same instant but different strings, and rewriting one into the other
 *    moves the page boundary.
 *
 * `order` is **not** assumed. A daemon that predates the route answers 404
 * (`unsupported`), but an older one that silently ignores the ordering answers
 * `200` with its bm25 page; merging that into a time axis makes the list
 * "neither by time nor by relevance". Callers must check `order === 'recent'`
 * (the aggregation layer maps anything else to `unsupported`, T673 §12).
 */

/** One hit of a newest-first page: the bm25 hit plus its message time. */
export interface SearchRecentHit {
  sessionId: string;
  messageId: string;
  snippet: string;
  score: number;
  /**
   * `messages.created_at` **as the server stores it** (ISO-8601 text). Keep it
   * verbatim: it is the string the server will compare a `beforeT` against.
   */
  createdAt: string;
  [key: string]: unknown;
}

/** The page boundary: the last row this page kept, in merge order. */
export interface SearchRecentAnchor {
  t: string;
  messageId: string;
}

/** Why a page was answered on a slow path (`degraded` is limited to these). */
export type SearchDegradedReason = 'short_query' | 'no_fts5' | 'like_fallback';

/**
 * Body of `GET /api/search/recent`.
 *
 * `degraded` means "answered, but not through the index" (the hit set is still
 * complete); `partial` means "this page cannot be complete" (`unavailable`: the
 * store has no `parts` — *not* "no hits"). The two are hard boundaries and a
 * caller must not treat one as the other (T673 §5.2).
 */
export interface SearchRecentPage {
  /**
   * The service's own answer order. `'recent'` is the only value that may be
   * merged into a time axis; anything else means the machine could not honour
   * the request and must be reported as `unsupported`.
   */
  order: string;
  items: SearchRecentHit[];
  hasMore: boolean;
  /** `null` on the last page; `hasMore && next === null` means "cannot page". */
  next: SearchRecentAnchor | null;
  degraded: boolean;
  degradedReason?: SearchDegradedReason | string;
  partial: boolean;
  partialReason?: string;
  /** Index high-water mark (informational; never invalidates a time anchor). */
  epoch?: string;
  /** `search_index_meta.built_upto` (informational). */
  builtUpto?: number;
  [key: string]: unknown;
}

/** Arguments of {@link SearchRecentQuery} — only `q` is required. */
export interface SearchRecentQuery {
  q: string;
  /** Page size; the service clamps `1..50` (default 20). */
  limit?: number;
  /** The previous page's `next.t`, **verbatim**. Omit for the newest page. */
  beforeT?: string | null;
  /** The previous page's `next.messageId`. Must accompany `beforeT`. */
  beforeMessageId?: string | null;
}

/**
 * A service answer → {@link SearchRecentPage}.
 *
 * Missing booleans default to `false` and a missing item array to `[]`, so a
 * caller can read the flags without a presence check. `order` is taken from the
 * wire as a plain string **on purpose** (see the module doc): defaulting it to
 * `'recent'` would hide the one field the merge layer must branch on.
 */
export function normalizeSearchRecentPage(raw: unknown): SearchRecentPage {
  const record =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const page: SearchRecentPage = {
    order: typeof record.order === 'string' ? record.order : '',
    items: Array.isArray(record.items) ? (record.items as SearchRecentHit[]) : [],
    hasMore: record.hasMore === true,
    next: normalizeAnchor(record.next),
    degraded: record.degraded === true,
    partial: record.partial === true,
  };
  if (typeof record.degradedReason === 'string' && record.degradedReason) {
    page.degradedReason = record.degradedReason;
  }
  if (typeof record.partialReason === 'string' && record.partialReason) {
    page.partialReason = record.partialReason;
  }
  if (typeof record.epoch === 'string' && record.epoch) page.epoch = record.epoch;
  if (typeof record.builtUpto === 'number' && Number.isFinite(record.builtUpto)) {
    page.builtUpto = record.builtUpto;
  }
  return page;
}

/** `{t, messageId}` or `null`; a half-filled anchor is no anchor at all. */
export function normalizeAnchor(raw: unknown): SearchRecentAnchor | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const t = typeof record.t === 'string' ? record.t : '';
  const messageId = typeof record.messageId === 'string' ? record.messageId : '';
  if (!t || !messageId) return null;
  return { t, messageId };
}
