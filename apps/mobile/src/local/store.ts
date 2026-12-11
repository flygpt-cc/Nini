/**
 * Assembling `SqliteStorage` for the phone.
 *
 * Nothing here implements storage: `SqliteStorage` comes from
 * `@nini/client-data/sqlite-core` (the same class the desktop, the browser and
 * the Node tests run) and this file only chooses the **mobile** knobs the design
 * names:
 *
 *   - `searchIndex: MOBILE_SEGMENT` — 80 KB / 48 rows per index rebuild segment
 *     instead of the desktop 150 KB / 96 (§9.2: SQLCipher + a weaker CPU);
 *   - `searchScope: 'full'` — a phone indexes everything it has, so no
 *     `requestIndex` call is needed on open;
 *   - a reported quota hint for `quota()` (diagnostics). It is **not** a policy:
 *     the boot passes the user's effective cap (默认 1 GiB) so the number shown
 *     is the number the sweeps enforce; the eviction policy itself is owned by
 *     the composition layer, not here.
 *
 * `sqlite-core` rather than `sqlite`: the `sqlite` entry imports the Node driver
 * (`node:sqlite`), which a Metro bundle cannot resolve. It is the **same**
 * `SqliteStorage` — see `entries/sqlite-core.ts`.
 */

import {
  MOBILE_SEGMENT,
  SqliteStorage,
  type SearchIndexOptions,
  type SearchReconcileOptions,
  type SearchScope,
  type SqlExecutor,
} from '@nini/client-data/sqlite-core';

/**
 * The indexer's budget knobs for the phone, derived from the package's
 * `MOBILE_SEGMENT` (§9.2: 80 KB / 48 rows — SQLCipher + a weaker CPU).
 *
 * `MOBILE_SEGMENT` is the **derived asset**'s shape (`batchBytes` / `batchRows`);
 * `SearchIndexerOptions` names the same numbers `segmentBytes` / `segmentRows`.
 * Copying them here rather than re-typing 80 KB is what keeps one number.
 */
export const MOBILE_SEARCH_INDEX: SearchIndexOptions = {
  segmentBytes: MOBILE_SEGMENT.batchBytes,
  segmentRows: MOBILE_SEGMENT.batchRows,
};

/**
 * `quota()`'s reported ceiling for the phone cache — **diagnostics only**.
 *
 * This is the fallback for a caller that passes no `quotaBytes`; `boot.ts`
 * always passes the **effective cap** (the user's 本地容量, default
 * `SYNC_DEFAULT_MAX_BYTES` = 1 GiB), so in the running app `quota()` reports the
 * number the sweeps actually enforce. This constant is not a policy and no
 * eviction reads it.
 */
export const MOBILE_LOCAL_QUOTA_BYTES = 256 * 1024 * 1024;

export interface MobileSqliteStorageOptions {
  /** The driver — `createExpoSqlExecutor(db)` in production, a fake in tests. */
  executor: SqlExecutor;
  now?: () => string;
  searchScope?: SearchScope;
  searchIndex?: SearchIndexOptions;
  searchReconcile?: SearchReconcileOptions;
  quotaBytes?: number;
  /** Called by `close()`; the boot closes the expo handle here. */
  onClose?: () => void | Promise<void>;
}

/** The options object, as one function so a test can assert what is chosen. */
export function mobileSqliteStorageOptions(
  options: MobileSqliteStorageOptions,
): ConstructorParameters<typeof SqliteStorage>[0] {
  return {
    executor: options.executor,
    now: options.now,
    quotaBytes: options.quotaBytes ?? MOBILE_LOCAL_QUOTA_BYTES,
    searchScope: options.searchScope ?? 'full',
    searchIndex: options.searchIndex ?? MOBILE_SEARCH_INDEX,
    ...(options.searchReconcile ? { searchReconcile: options.searchReconcile } : {}),
    ...(options.onClose ? { onClose: options.onClose } : {}),
  };
}

/** `new SqliteStorage` with the mobile budget applied. */
export function createMobileSqliteStorage(options: MobileSqliteStorageOptions): SqliteStorage {
  return new SqliteStorage(mobileSqliteStorageOptions(options));
}
