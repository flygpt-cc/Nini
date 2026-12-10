import { SCHEMA_VERSION } from '../../kernel/schema-version';
import type { SqlExecutor } from './executor';
import { atomically } from './executor';
import { MIGRATE_V2_V3_BODY, MIGRATE_V3_V4_BODY, SCHEMA_SQL } from './sql-assets';

/**
 * Schema lifecycle for the SQLite adapters (infrastructure, platform-neutral).
 *
 * The SQL is **not** re-derived here: `schema.sql` is the source of truth and
 * `scripts/emit-sql-assets.mjs` embeds it (and the two rebuilds) into
 * `sql-assets.ts`. This module only decides *when* to run which script, over
 * whatever `SqlExecutor` the platform provided, and stamps the version the same
 * way IndexedDB does (`meta.schema_version`, as a **number**).
 *
 * It never touches a connection pragma: `journal_mode`/`synchronous`/
 * `busy_timeout` belong to the executor that opened the database
 * (`sqlite/pragmas.ts`) — the browser VFS does not support WAL, so a pragma in
 * the shared SQL would be a platform branch in the one artefact every platform
 * runs.
 *
 * Four states, and the ladder is ordered because a v2 file has to pass through
 * both rebuilds:
 *
 *   fresh        → `schema.sql`, stamp 5
 *   v2 (legacy)  → `migrate-v2-v3.sql` (drop the 17 data tables, keep
 *                  keys/meta/user_prefs/projects, stamp 3) **then**
 *                  `migrate-v3-v4.sql`, stamp 5
 *   v3           → `migrate-v3-v4.sql` (drop the 18 host tables — the 17 data
 *                  tables **plus `hosts`** — and the derived search/vector
 *                  side, keep the four account-wide stores, `meta.data_epoch
 *                  += 1`, stamp 5)
 *   v4           → `schema.sql` again (add-only: every statement is IF NOT
 *                  EXISTS, so the v5 vector tables are created and the rows are
 *                  kept), stamp 5
 *
 * Why v2 goes through both steps instead of one: the v2 → v3 script is also the
 * *offline* artefact an operator may have already run (it ships as a `.sql`
 * file), and it carries the one thing v4 does not need to repeat — rebuilding
 * `meta` so its `value` column gets INTEGER affinity. Running the two in
 * sequence keeps that file's contract intact; the second wipe is DDL-only over
 * tables the first wipe just emptied.
 *
 * Why v4 → v5 is **not** a wipe: v4 was the version whose DDL became fully
 * `CREATE … IF NOT EXISTS`, so a newer additive rung (v5 adds only the two
 * vector tables, no column and no index) is exactly `applySchema()`. Only v2
 * and v3 changed key paths / columns that an add-only DDL cannot express, and
 * only those two may destroy rows.
 *
 * A newer database is never touched: an old build opening a v6 file must fail
 * loudly rather than delete the newer data.
 */

/**
 * The SQLite shape this build speaks. Re-exported under the historical name so
 * existing imports keep working; the **value** is the one shared
 * `SCHEMA_VERSION` (`kernel/schema-version.ts`), never a literal of its own.
 */
export const SQLITE_SCHEMA_VERSION = SCHEMA_VERSION;

/** The key IndexedDB writes into `meta` — same name, same value, same type. */
export const SCHEMA_VERSION_KEY = 'schema_version';

/**
 * The "every host history is stale" counter (§13.6). Not a version: a derived
 * predicate `needs_resync(host) := hosts.data_epoch < meta.data_epoch`, so the
 * act of setting and clearing it uses one carrier and cannot leave a flag
 * behind for one host and not another. Bumped by the v3 → v4 rebuild and by
 * `wipeScope()`; absent on a fresh database, where it reads as 0 and no host
 * has any history to resync anyway.
 */
export const DATA_EPOCH_KEY = 'data_epoch';

export interface EnsureSchemaOptions {
  /**
   * Run the rebuilds when the database is older (v2 or v3). Default `true`: it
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
  /** `true` when at least one rebuild ran (v2 → v3 and/or v3 → v4). */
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

/** The `CREATE TABLE` text of `table`, or `null` when the table does not exist. */
async function tableSql(exec: SqlExecutor, table: string): Promise<string | null> {
  const row = await exec.get<{ sql: unknown }>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
    [table],
  );
  return typeof row?.sql === 'string' ? row.sql : null;
}

/**
 * The version an **unstamped** file is shaped for, read from the DDL itself.
 *
 * Why this exists (P0-1): `applySchema()` may only hold `CREATE … IF NOT
 * EXISTS`, so a v3 `hosts` table in the way of `CREATE UNIQUE INDEX … ON
 * hosts(slot)` makes `open()` throw — for ever, on every start. A file with a
 * `schema_version` row never reaches this: the stamp decides. But a file whose
 * stamp is missing (a state the v2 slice could produce, and any future
 * interrupted upgrade) must be *recognised*, not assumed to be fresh:
 *
 *   - no `sessions` table            → `null`, a fresh database;
 *   - `sessions` without the v3 key   → 2 (v2 key path, raw ids);
 *   - `hosts` exists without `slot`   → 3 (the v4 partition column is missing);
 *   - otherwise                      → `null` (already v4-shaped, or empty).
 *
 * The v3 case is the one that matters here: it turns "unopenable database" back
 * into "one extra wipe", which is what §5.4 already does for a stamped v3 file.
 */
async function detectUnstampedVersion(exec: SqlExecutor): Promise<number | null> {
  const sessions = await tableSql(exec, 'sessions');
  if (sessions === null) return null;
  if (!sessions.includes('storage_key')) return 2;
  const hosts = await tableSql(exec, 'hosts');
  if (hosts !== null && !/\bslot\b/.test(hosts)) return 3;
  return null;
}

/** Fresh database (or an idempotent top-up): create everything and stamp the shared version. */
export async function applySchema(exec: SqlExecutor): Promise<void> {
  await atomically(exec, async () => {
    await exec.exec(SCHEMA_SQL);
    await stampVersion(exec);
  });
}

/**
 * Offline v2 → v3 rebuild — the same statements `migrate-v2-v3.sql` holds,
 * driven through `begin()`/`commit()` so an async driver cannot leak a statement
 * into or out of the transaction. Leaves the file stamped **3**; the caller
 * (`ensureSchema`) continues with `migrateV3ToV4`.
 */
export async function migrateV2ToV3(exec: SqlExecutor): Promise<void> {
  await atomically(exec, async () => {
    await exec.exec(MIGRATE_V2_V3_BODY);
  });
}

/**
 * Offline v3 → v4 wipe rebuild — the same statements `migrate-v3-v4.sql` holds.
 *
 * Drop the 18 host tables (the 17 data tables **plus `hosts`**) and the search
 * side, keep `keys`/`meta`/`user_prefs`/`projects`, recreate the v4 DDL, bump
 * `meta.data_epoch` and stamp 4. A single transaction: a v3 file that fails
 * halfway must not be left between shapes.
 */
export async function migrateV3ToV4(exec: SqlExecutor): Promise<void> {
  await atomically(exec, async () => {
    await exec.exec(MIGRATE_V3_V4_BODY);
  });
}

export async function stampVersion(exec: SqlExecutor): Promise<void> {
  // The value is the **number** `SQLITE_SCHEMA_VERSION`, not the string '5':
  // `meta.value` is INTEGER and every implementation stores a number (IndexedDB
  // and memory do too), so a strict `===` holds. The number all three adapters
  // stamp — `SCHEMA_VERSION` in `kernel/schema-version.ts` is the single source,
  // and the port contract asserts it instead of taking a per-implementation
  // parameter.
  await exec.run(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [SCHEMA_VERSION_KEY, SQLITE_SCHEMA_VERSION],
  );
  // `user_version` is the one a bare `sqlite3` shell can read without knowing
  // the meta table; `meta.schema_version` is the runtime contract.
  await exec.exec(`PRAGMA user_version = ${SQLITE_SCHEMA_VERSION}`);
}

/**
 * Bring an opened database to the shared `SCHEMA_VERSION`. Called once from
 * `SqliteStorage.open()`; safe to call on an already-current file, and safe to
 * call twice in a row (that is the §5.0 invariant — nothing here is
 * non-idempotent on a current file).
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

  // A file with no version stamp is recognised by its shape (§ P0-1 above); a
  // file with a stamp is taken at its word — except that an unstamped v3 file
  // must not be mistaken for fresh, or `applySchema()` would throw on the v3
  // `hosts` table it cannot ALTER.
  const at = previousVersion ?? (await detectUnstampedVersion(exec)) ?? SQLITE_SCHEMA_VERSION;

  // Only v2 and v3 need a **destructive** rebuild: they changed key paths /
  // columns (v3 key path, `parts.host_slot`, `hosts.slot`) that an add-only DDL
  // cannot express (`ALTER TABLE … ADD COLUMN` is non-idempotent, §5.0). v4 and
  // every later rung are additive, so a v4 file gains the v5 vector tables by
  // simply running `schema.sql` again — no data touched, no epoch bump.
  if (at <= 3) {
    if (!autoMigrate) {
      throw new Error(
        `SqliteStorage: database is at schema v${at} — run src/infrastructure/sqlite/migrate-v${at === 2 ? '2-v3' : '3-v4'}.sql (or open with { autoMigrate: true })`,
      );
    }
    // v2 has to pass through the v2 → v3 script first: it is the one that gives
    // `meta.value` INTEGER affinity, and it ships as its own offline artefact.
    if (at <= 2) await migrateV2ToV3(exec);
    await migrateV3ToV4(exec);
    // No `applySchema()` on this path: the v3 → v4 body already ends with the
    // same DDL `schema.sql` holds (asserted by the "one source" test) and stamps
    // the shared version, so a second pass would only re-run every CREATE.
    return { version: SQLITE_SCHEMA_VERSION, previousVersion, migrated: true };
  }

  // v4 → v5 (and any future additive rung), and the healing re-open of a current
  // file: `schema.sql` is pure `CREATE … IF NOT EXISTS`, so this creates only
  // the missing tables (the two vector tables, on a v4 file), re-stamps the
  // version, and leaves every row in place.
  await applySchema(exec);
  return { version: SQLITE_SCHEMA_VERSION, previousVersion, migrated: false };
}
