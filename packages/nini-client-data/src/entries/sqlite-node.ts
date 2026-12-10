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
import { NodeSqlExecutor } from '../infrastructure/sqlite/executor-node';

export type { SqliteStorageOptions } from '../infrastructure/storage-sqlite';
export { SqliteStorage } from '../infrastructure/storage-sqlite';

export type { NodeSqlExecutorOptions } from '../infrastructure/sqlite/executor-node';
export { NodeSqlExecutor } from '../infrastructure/sqlite/executor-node';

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
    onClose: () => executor.close(),
  });
}
