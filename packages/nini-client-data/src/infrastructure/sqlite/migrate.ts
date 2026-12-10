import type { SqlExecutor } from './executor';
import { atomically } from './executor';
import { MIGRATE_V2_V3_BODY, SCHEMA_SQL } from './sql-assets';

/**
 * Schema lifecycle for the SQLite adapters (infrastructure, platform-neutral).
 *
 * The SQL is **not** re-derived here: `schema.sql` is the source of truth and
 * `scripts/emit-sql-assets.mjs` embeds it (and the offline v2 → v3 rebuild) into
 * `sql-assets.ts`. This module only decides *when* to run which script, over
 * whatever `SqlExecutor` the platform provided, and stamps the version the same
 * way IndexedDB v3 does (`meta.schema_version`, as the **number** 3).
 *
 * It never touches a connection pragma: `journal_mode`/`synchronous`/
 * `busy_timeout` belong to the executor that opened the database
 * (`sqlite/pragmas.ts`) — the browser VFS does not support WAL, so a pragma in
 * the shared SQL would be a platform branch in the one artefact every platform
 * runs.
 *
 * Three states, matching the IndexedDB upgrade:
 *
 *   fresh        → `schema.sql`, stamp 3
 *   v2 (legacy)  → the v2 → v3 rebuild (drop the 17 data tables, keep
 *                  keys/meta/user_prefs/projects), stamp 3
 *   v3           → `schema.sql` again (every statement is IF NOT EXISTS, so it
 *                  also heals a half-created database), stamp 3
 *
 * A newer database is never touched: an old build opening a v4 file must fail
 * loudly rather than delete the newer data.
 */

export const SQLITE_SCHEMA_VERSION = 3;

/** The key IndexedDB writes into `meta` — same name, same value, same type. */
export const SCHEMA_VERSION_KEY = 'schema_version';

export interface EnsureSchemaOptions {
  /**
   * Run the v2 → v3 rebuild when the database is still at v2. Default `true`: it
   * is the same wipe the IndexedDB upgrade does, and a mobile app cannot ask the
   * user to run SQL. `false` turns it into an error naming the offline script.
   */
  autoMigrate?: boolean;
}

export interface EnsureSchemaResult {
  /** Version the database is at once this resolves. */
  version: number;
  /** `null` for a database that did not exist yet. */
  previousVersion: number | null;
  /** `true` when the v2 → v3 rebuild ran. */
  migrated: boolean;
}

/** `meta.schema_version` as a number, or `null` when absent (fresh/v2). */
export async function readSchemaVersion(exec: SqlExecutor): Promise<number | null> {
  const meta = await exec.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'");
  if (!meta) return null;
  const row = await exec.get<{ value: unknown }>('SELECT value FROM meta WHERE key = ?', [
    SCHEMA_VERSION_KEY,
  ]);
  if (!row) return null;
  const value = Number(row.value);
  return Number.isFinite(value) ? value : null;
}

/**
 * A v2 database is recognisable by its key path: v3 added `storage_key`, v2
 * keyed `sessions` by `id`. Used when `meta.schema_version` is missing (a v2
 * file from before the version stamp) — otherwise a legacy store would be
 * treated as fresh and `CREATE INDEX … (host_id, …)` would fail on a table
 * that has no such column.
 */
export async function looksLikeLegacySchema(exec: SqlExecutor): Promise<boolean> {
  const row = await exec.get<{ sql: unknown }>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'",
  );
  const sql = row?.sql;
  if (typeof sql !== 'string' || sql === '') return false;
  return !sql.includes('storage_key');
}

/** Fresh database (or an idempotent top-up): create everything and stamp v3. */
export async function applySchema(exec: SqlExecutor): Promise<void> {
  await atomically(exec, async () => {
    await exec.exec(SCHEMA_SQL);
    await stampVersion(exec);
  });
}

/**
 * Offline v2 → v3 rebuild — the same statements `migrate-v2-v3.sql` holds,
 * driven through `begin()`/`commit()` so an async driver cannot leak a statement
 * into or out of the transaction.
 */
export async function migrateV2ToV3(exec: SqlExecutor): Promise<void> {
  await atomically(exec, async () => {
    await exec.exec(MIGRATE_V2_V3_BODY);
  });
}

export async function stampVersion(exec: SqlExecutor): Promise<void> {
  // The value is the **number** 3: IndexedDB stores a number and every
  // implementation must agree, so `meta.schema_version === 3` holds everywhere
  // (`meta.value` is an INTEGER column in `schema.sql`).
  await exec.run(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [SCHEMA_VERSION_KEY, SQLITE_SCHEMA_VERSION],
  );
  // `user_version` is the one a bare `sqlite3` shell can read without knowing
  // the meta table; `meta.schema_version` is the runtime contract.
  await exec.exec(`PRAGMA user_version = ${SQLITE_SCHEMA_VERSION}`);
}

/**
 * Bring an opened database to v3. Called once from `SqliteStorage.open()`;
 * safe to call on an already-current file.
 */
export async function ensureSchema(
  exec: SqlExecutor,
  options: EnsureSchemaOptions = {},
): Promise<EnsureSchemaResult> {
  const autoMigrate = options.autoMigrate ?? true;
  const previousVersion = await readSchemaVersion(exec);

  if (previousVersion !== null && previousVersion > SQLITE_SCHEMA_VERSION) {
    throw new Error(
      `SqliteStorage: database is at schema v${previousVersion}, this build speaks v${SQLITE_SCHEMA_VERSION} — refusing to downgrade (data would be lost)`,
    );
  }

  const legacy =
    previousVersion === null
      ? await looksLikeLegacySchema(exec)
      : previousVersion < SQLITE_SCHEMA_VERSION;

  if (legacy) {
    if (!autoMigrate) {
      throw new Error(
        `SqliteStorage: database is at schema v${previousVersion ?? 'unknown'} — run src/infrastructure/sqlite/migrate-v2-v3.sql (or open with { autoMigrate: true })`,
      );
    }
    await migrateV2ToV3(exec);
    return { version: SQLITE_SCHEMA_VERSION, previousVersion, migrated: true };
  }

  await applySchema(exec);
  return { version: SQLITE_SCHEMA_VERSION, previousVersion, migrated: false };
}
