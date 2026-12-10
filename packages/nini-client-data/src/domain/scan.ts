import type { ScanQuery } from './types';
import { isTombstone } from './types';

/**
 * `ScanQuery` evaluation, shared by every StoragePort implementation so that
 * memory / IndexedDB / SQLite cannot drift on filtering semantics.
 *
 * Skeleton-slice note: implementations currently read the store and filter
 * here. Index-accelerated execution (`orderBy` / `before` keyset paging) lands
 * with `query-engine`; filtering semantics will not change.
 */
export function matchesQuery(
  doc: Record<string, unknown>,
  keyPath: string,
  query?: ScanQuery,
): boolean {
  if (!query?.includeDeleted && isTombstone(doc)) return false;
  if (query?.equals) {
    for (const [field, expected] of Object.entries(query.equals)) {
      if (doc[field] !== expected) return false;
    }
  }
  if (query?.prefix !== undefined) {
    const key = doc[keyPath];
    if (typeof key !== 'string' || !key.startsWith(query.prefix)) return false;
  }
  return true;
}

export function applyLimit<T>(rows: T[], query?: ScanQuery): T[] {
  if (query?.limit === undefined) return rows;
  if (!Number.isInteger(query.limit) || query.limit < 0) {
    throw new Error('ScanQuery.limit must be a non-negative integer');
  }
  return rows.slice(0, query.limit);
}
