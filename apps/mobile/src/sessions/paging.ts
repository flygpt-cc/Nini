/**
 * Session-list paging (docs/PROJECTS.md → "Paging").
 *
 * The cursor is opaque (`next_before`): never rebuild it from `updated_at`.
 * One page in, one state out — the only place that decides "keep going / stop"
 * and "which rows are new", so phone and iPad cannot drift, and
 * `scripts/session-groups.test.mjs` can pin the termination rules.
 *
 * No imports: node's type stripping loads this file directly.
 */

export interface SessionLike {
  id: string;
}

/** The wire page, after the SDK unwraps it (`SessionsPage` is compatible). */
export interface SessionPageLike<T extends SessionLike> {
  items?: T[] | null;
  hasMore?: boolean;
  nextBefore?: string | null;
}

export interface MergedSessionPage<T extends SessionLike> {
  /** Rows not already known — duplicates inside the page are dropped too. */
  fresh: T[];
  /** True only while the server still has rows *and* gave a usable cursor. */
  hasMore: boolean;
  /** Cursor for the next request; `null` ends the list. */
  cursor: string | null;
}

/**
 * Merge one page against the ids already loaded.
 *
 * Termination is deliberately conservative: `has_more=true` without a
 * `next_before` cursor (or with an empty page) must stop, otherwise a buggy or
 * older service would make the list request the same page forever.
 */
export function mergeSessionPage<T extends SessionLike>(
  page: SessionPageLike<T> | null | undefined,
  knownIds: Iterable<string> = [],
): MergedSessionPage<T> {
  const known = new Set(knownIds);
  const fresh: T[] = [];
  const rows = Array.isArray(page?.items) ? page!.items! : [];
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || known.has(row.id)) continue;
    known.add(row.id);
    fresh.push(row);
  }
  const cursor = typeof page?.nextBefore === 'string' && page.nextBefore ? page.nextBefore : null;
  const hasMore = page?.hasMore === true && cursor !== null && rows.length > 0;
  return { fresh, hasMore, cursor };
}

/** Cursor + end flag for a first page (refresh / resync), ignoring known ids. */
export function resetFromPage<T extends SessionLike>(
  page: SessionPageLike<T> | null | undefined,
): MergedSessionPage<T> {
  return mergeSessionPage(page, []);
}
