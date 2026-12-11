/**
 * `@nini/client-data/sqlite` → the SQLite `StoragePort` for Node / desktop.
 *
 * `SqliteStorage` itself is platform-neutral (it only knows `SqlExecutor`); this
 * entry supplies the driver that ships with Node and wires the lifecycle, so a
 * caller gets a working port in one line:
 *
 *   const storage = createNodeSqliteStorage({ path: '/tmp/nini.db' });
 *   await storage.open(scope);
 *
 * The same object runs on Tauri (`rusqlite`), WASM/OPFS and React Native once
 * that platform provides its own `SqlExecutor` — see `sqlite/executor.ts`.
 *
 * The `.sql` this package ships is exported too, so a migration drill (or the
 * Rust side, next slice) runs exactly what ships rather than a paraphrase:
 *
 *   import { SCHEMA_SQL, MIGRATE_V2_V3_SQL } from '@nini/client-data/sqlite';
 */

import { SqliteStorage } from '../infrastructure/storage-sqlite';
import type { SearchIndexOptions, SearchScope, SearchReconcileOptions } from '../infrastructure/storage-sqlite';
import { NodeSqlExecutor } from '../infrastructure/sqlite/executor-node';
import type { HostSlotEvent } from '../application/host-registry';

export type { SqliteStorageOptions, SearchIndexOptions, SearchScope, SearchReconcileOptions, SearchReconcileStats } from '../infrastructure/storage-sqlite';
export { SqliteStorage } from '../infrastructure/storage-sqlite';
/** T651: the Web `onDemand` ceiling — the app shell hands it to `SqliteStorage`. */
export { SEARCH_INDEX_BUDGET_BYTES } from '../infrastructure/storage-sqlite';

/**
 * The derived-asset indexer and its budget/scheduler constants (§9). Exported so
 * a platform entry can pick the mobile budget (`MOBILE_SEGMENT`) and so a test
 * can inject a `SearchIndexClock` / event sink without reaching into `src/`.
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

export type { NodeSqlExecutorOptions } from '../infrastructure/sqlite/executor-node';
export { NodeSqlExecutor } from '../infrastructure/sqlite/executor-node';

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
 * Connection pragmas belong to the driver, not to the SQL: the browser build
 * opens an OPFS VFS that does not support WAL. Exported so a future WASM/RN
 * executor starts from the same table instead of re-inventing one.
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

export { partSeqOf } from '../infrastructure/sqlite/part-seq';

/**
 * The search partition constants (`host-registry`, §5.1.1): `SLOT_NONE = -1` is
 * the value `parts.host_slot` / `hosts.slot` carry when a host has no slot, and
 * `MAX_SLOTS = 1024` is the per-account slot space. Exported so a test (or the
 * contract) can assert against the same constants the allocator uses instead of
 * a literal `-1`.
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

export interface NodeSqliteStorageOptions {
  /** `':memory:'` (default) or a file path. */
  path?: string;
  now?: () => string;
  quotaBytes?: number;
  autoMigrate?: boolean;
  /** Forwarded to the driver: `PRAGMA journal_mode = WAL` etc. */
  pragmas?: boolean;
  /** `[0, maxSlots)` for the slot allocator; default `MAX_SLOTS` (§7.2). */
  maxSlots?: number;
  /** Observability for the slot allocator (§5.1.1); default: silent. */
  onHostSlotEvent?: (event: HostSlotEvent) => void;
  /** §6.2 product switch; `off` probes but never creates/indexes the FTS table. */
  searchScope?: SearchScope;
  /**
   * Indexer budget/scheduler overrides. `mobile` runs `{ segmentBytes: 80 KB,
   * segmentRows: 48, yieldMs: 50 }`; the desktop default is 150 KB / 96 rows.
   */
  searchIndex?: SearchIndexOptions;
  /** Reconciler scheduler (D13 period, batch size, injected clock). */
  searchReconcile?: SearchReconcileOptions;
}

/**
 * A `SqliteStorage` on Node's built-in SQLite, owning its driver: `close()`
 * closes the database handle.
 */
export function createNodeSqliteStorage(options: NodeSqliteStorageOptions = {}): SqliteStorage {
  const executor = new NodeSqlExecutor({ path: options.path, pragmas: options.pragmas });
  return new SqliteStorage({
    executor,
    now: options.now,
    quotaBytes: options.quotaBytes,
    autoMigrate: options.autoMigrate,
    maxSlots: options.maxSlots,
    onHostSlotEvent: options.onHostSlotEvent,
    searchScope: options.searchScope,
    searchIndex: options.searchIndex,
    searchReconcile: options.searchReconcile,
    onClose: () => executor.close(),
  });
}
