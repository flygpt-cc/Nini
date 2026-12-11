/**
 * `@nini/client-data/sqlite-core` → the **driver-free** half of the SQLite port.
 *
 * `./sqlite` is the Node entry, and it necessarily imports `NodeSqlExecutor`
 * (which imports `node:sqlite`). A Metro/React Native (or any non-Node) bundle
 * cannot resolve that module, so "give me `SqliteStorage` and the SQL
 * artefacts" must be importable without also importing the Node driver. That is
 * the only difference between the two entries: this file re-exports the **same**
 * modules — there is no second `SqliteStorage`, no copied SQL, no second
 * schema-version number (that would be exactly the "one number per adapter"
 * drift `kernel/schema-version.ts` exists to prevent).
 *
 * A platform supplies its own `SqlExecutor`:
 *
 *   React Native   `expo-sqlite` / `op-sqlite`   (asynchronous)
 *   Tauri desktop  `rusqlite`                    (synchronous)
 *   Browser        SQLite compiled to WASM/OPFS  (asynchronous)
 *
 * and inherits every storage-semantics method from `SqliteStorage`.
 */

import { SqliteStorage } from '../infrastructure/storage-sqlite';
import type { SqliteStorageOptions } from '../infrastructure/storage-sqlite';
import type { SqlExecutor } from '../infrastructure/sqlite/executor';

export type { SqliteStorageOptions, SearchIndexOptions, SearchScope, SearchReconcileOptions, SearchReconcileStats } from '../infrastructure/storage-sqlite';
export { SqliteStorage } from '../infrastructure/storage-sqlite';
/** T651: the `onDemand` byte ceiling (the Web end's 64 MB product constant). */
export { SEARCH_INDEX_BUDGET_BYTES } from '../infrastructure/storage-sqlite';

/**
 * The derived-asset indexer and its budget/scheduler constants (§9). Mobile
 * passes `MOBILE_SEGMENT` (`80 KB` / `48 rows`) rather than the desktop default.
 */
export type {
  AssetSourceRow,
  DerivedAsset,
  SearchIndexClock,
  SearchIndexEvent,
  SearchIndexerOptions,
  SearchIndexStats,
} from '../infrastructure/sqlite/search-indexer';
export {
  DESKTOP_SEGMENT,
  FTS_ASSET,
  FTS_LOCAL_BITS,
  MOBILE_SEGMENT,
  SEARCH_INDEX_DEFAULTS,
  SYSTEM_SEARCH_INDEX_CLOCK,
  SearchIndexer,
  SearchSlotMismatchError,
  deriveFtsRowId,
} from '../infrastructure/sqlite/search-indexer';

/**
 * The reconciler (D3/D10/D11/D12/D13). `reconcileDiff` is the pure C17
 * set-difference; the storage methods (`runReconcile`, `runReconcileSweep`,
 * `reconcileAllHosts`) drive it against the database.
 */
export type {
  ReconcileDiffOptions,
  ReconcileDiffResult,
  ReconcileHostOptions,
  ReconcileHostResult,
  SweepOrphanSlotsOptions,
  SweepOrphanSlotsResult,
} from '../infrastructure/sqlite/search-reconcile';
export {
  RECONCILE_DEFAULT_N,
  RECONCILE_DELETE_CHUNK,
  RECONCILE_SLOT_MISMATCH_RATIO,
  RECONCILE_SLOT_SPAN,
  reconcileDiff,
  reconcileHost,
  sweepOrphanSlots,
} from '../infrastructure/sqlite/search-reconcile';

export type { SqlExecutor, SqlValue } from '../infrastructure/sqlite/executor';
export { atomically } from '../infrastructure/sqlite/executor';

/**
 * The search port's vocabulary. Exported here (and not only from the package
 * root) because a platform entry is the thing that *runs* search: an app that
 * imports `sqlite-core` for `SqliteStorage` should not need a second import to
 * name the result it gets back.
 */
export type {
  SearchCapability,
  SearchDegradedReason,
  SearchHit,
  SearchQuery,
  SearchResult,
} from '../domain/ports';

/**
 * Connection pragmas belong to the driver, not to the SQL: the browser build
 * opens an OPFS VFS that does not support WAL. Exported so a platform executor
 * starts from the same table instead of re-inventing one.
 */
export { PRAGMAS, pragmasFor } from '../infrastructure/sqlite/pragmas';

export type { EnsureSchemaOptions, EnsureSchemaResult } from '../infrastructure/sqlite/migrate';
export {
  DATA_EPOCH_KEY,
  SCHEMA_VERSION_KEY,
  SQLITE_SCHEMA_VERSION,
  applySchema,
  ensureSchema,
  looksLikeLegacySchema,
  migrateV2ToV3,
  migrateV3ToV4,
  readSchemaVersion,
  stampVersion,
} from '../infrastructure/sqlite/migrate';

export { SCHEMA_VERSION } from '../kernel/schema-version';

export { partSeqOf } from '../infrastructure/sqlite/part-seq';

/**
 * The search partition constants (`host-registry`, §5.1.1): `SLOT_NONE = -1` is
 * the value `parts.host_slot` / `hosts.slot` carry when a host has no slot, and
 * `MAX_SLOTS = 1024` is the per-account slot space.
 */
export type { HostSlotEvent } from '../application/host-registry';
export { MAX_SLOTS, SLOT_NONE } from '../application/host-registry';
export type { HostRegistryOptions, HostRegistryStats, HostSlotResolution } from '../application/host-registry';
export { HostRegistry, ensureHostSlot, registerHost } from '../application/host-registry';

/**
 * The SQL artefacts, embedded from `schema.sql` (see
 * `scripts/emit-sql-assets.mjs`): the DDL, the two rebuilds without their
 * BEGIN/COMMIT wrapper (what the runtime drives), and the offline scripts as
 * shipped (`migrate-v2-v3.sql` / `migrate-v3-v4.sql`, wrapper included).
 */
export {
  MIGRATE_V2_V3_BODY,
  MIGRATE_V2_V3_SQL,
  MIGRATE_V3_V4_BODY,
  MIGRATE_V3_V4_SQL,
  SCHEMA_SQL,
} from '../infrastructure/sqlite/sql-assets';

/**
 * The one-line factory a platform entry uses: `SqliteStorage` plus the
 * caller's own driver. The close hook stays with the caller (only it knows
 * whether closing the executor is right), exactly like `createNodeSqliteStorage`.
 */
export interface PlatformSqliteStorageOptions extends Omit<SqliteStorageOptions, 'executor'> {
  executor: SqlExecutor;
}

export function createPlatformSqliteStorage(options: PlatformSqliteStorageOptions): SqliteStorage {
  return new SqliteStorage(options);
}
