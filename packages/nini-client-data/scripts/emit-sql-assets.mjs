#!/usr/bin/env node
/**
 * Generate the SQLite artefacts from `schema.sql` — the one hand-written source
 * of truth for the local database.
 *
 *   node packages/nini-client-data/scripts/emit-sql-assets.mjs
 *
 * Outputs:
 *   src/infrastructure/sqlite/migrate-v2-v3.sql  the offline v2 → v3 rebuild (step 1 of a v2 upgrade)
 *   src/infrastructure/sqlite/migrate-v3-v4.sql  the offline v3 → v4 wipe rebuild
 *   src/infrastructure/sqlite/sql-assets.ts      SCHEMA_SQL / MIGRATE_V2_V3_* / MIGRATE_V3_V4_*
 *
 * Why generated: `applySchema` must run exactly the DDL that ships as a file
 * (Rust will `include_str!` the same file next slice), and the offline migration
 * must rebuild the *same* tables. Keeping three hand-written copies is how a
 * "single source of truth" quietly becomes three. `storage-sqlite` tests assert
 * both artefacts are in sync with `schema.sql`, so a forgotten regeneration fails
 * the suite instead of shipping a drifted schema.
 *
 * No pragma is emitted anywhere: `journal_mode`/`synchronous`/`busy_timeout` are
 * per-executor connection settings (`src/infrastructure/sqlite/pragmas.ts`),
 * because the browser VFS (`opfs-sahpool`) does not support WAL. The one pragma
 * that stays is `PRAGMA user_version`, a stored value, in the migration step.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const sqliteDir = path.join(here, '..', 'src', 'infrastructure', 'sqlite');

/** The 17 stores a v2 → v3 upgrade deletes and recreates (IDB `REBUILT_STORES`). */
export const REBUILT_TABLES = [
  'sessions',
  'messages',
  'parts',
  'session_runtime',
  'turns',
  'history',
  'permissions',
  'queue_items',
  'stream_cursors',
  'drafts',
  'read_cursors',
  'scroll_anchors',
  'favorites',
  'recent_sessions',
  'outbox',
  'user_actions',
  'mismatches',
];

/** The four stores a rebuild must preserve — deleting `keys` would be fatal. */
export const RETAINED_TABLES = ['keys', 'meta', 'user_prefs', 'projects'];

/**
 * The four search-side tables (design §5.2). They are **new in v4**, so a v3 file
 * cannot have them — the v3 → v4 wipe drops them anyway (`IF EXISTS`), because a
 * half-migrated or re-run file must not keep a stale ledger around.
 */
export const SEARCH_TABLES = ['search_sessions', 'search_dirty', 'search_docs', 'search_slots'];

/**
 * The **18** tables a v3 → v4 upgrade wipes: the 17 above **plus `hosts`**.
 *
 * `hosts` is the one that is easy to miss, and it is a P0 if missed: v3 already
 * has `hosts` (`git show 90564fa:…/schema.sql`, the block above
 * `-- 3. stamp the version` in `migrate-v2-v3.sql`) but **without `slot`**, and
 * v4 puts `CREATE UNIQUE INDEX … ON hosts(slot) WHERE slot >= 0` right beside
 * it. Leave the v3 table in place and that CREATE INDEX throws inside
 * `applySchema()`'s transaction on every `open()` — the app never starts — while
 * `ALTER TABLE … ADD COLUMN` is exactly what §5.0 forbids. So the registry is
 * rebuilt with the data tables; only `keys` / `meta` / `user_prefs` / `projects`
 * survive (§5.4).
 */
export const WIPED_TABLES_V4 = [...REBUILT_TABLES, 'hosts'];

/**
 * Dropped by the v3 → v4 wipe and not recreated from this list: `parts_fts`
 * (created by `applyCapabilities()`, §5.3) and the four `search_*` tables (the
 * DDL below recreates them, but they are dropped explicitly so a stale ledger
 * cannot outlive the rebuild).
 */
export const DROPPED_ONLY_V4 = ['parts_fts', ...SEARCH_TABLES];

export function readSchemaSql() {
  return readFileSync(path.join(sqliteDir, 'schema.sql'), 'utf8');
}

/**
 * The DDL body of `schema.sql`: everything from the first statement on. The
 * file's leading comment block is documentation for humans, not something a
 * driver should be asked to execute.
 */
export function buildSchemaSql() {
  const lines = readSchemaSql().split('\n');
  const at = lines.findIndex((line) => /^CREATE\s+(TABLE|INDEX|UNIQUE)/i.test(line));
  if (at < 0) throw new Error('schema.sql: no CREATE statement found');
  return `${lines.slice(at).join('\n').trimEnd()}\n`;
}

/**
 * The statements a v2 → v3 rebuild runs, **without** the surrounding
 * `BEGIN`/`COMMIT`: the runtime drives them through `SqlExecutor.begin()` /
 * `commit()` so an async driver never sees a transaction split across awaits.
 */
export function buildMigrateV2ToV3Body() {
  const drops = REBUILT_TABLES.map((table) => `DROP TABLE IF EXISTS ${table};`).join('\n');
  return [
    '-- 0. `meta` survives the rebuild, so its v2 column affinity (TEXT) would',
    "--    turn the numeric schema_version into the string '3'. SQLite cannot alter",
    '--    a column type, so rebuild the (tiny) table around the same rows. This',
    '--    keeps `meta.schema_version === 3` true on a migrated file, exactly as on',
    '--    a fresh one.',
    'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);',
    'CREATE TABLE IF NOT EXISTS meta_v3 (key TEXT PRIMARY KEY, value INTEGER NOT NULL);',
    'DELETE FROM meta_v3;',
    'INSERT INTO meta_v3 (key, value) SELECT key, value FROM meta;',
    'DROP TABLE meta;',
    'ALTER TABLE meta_v3 RENAME TO meta;',
    '',
    '-- 1. drop the 17 rebuilt stores (v2 key path is the raw business key)',
    drops,
    '',
    '-- 2. recreate them from schema.sql — the *current* DDL, so these tables',
    '--    already carry the v4 columns while the version stamped below is 3: this',
    '--    file is step 1 of a v2 upgrade and the runtime continues with',
    '--    `migrate-v3-v4.sql` inside the same `open()`.',
    buildSchemaSql().trimEnd(),
    '',
    '-- 3. stamp the version. `meta` is the runtime contract (IndexedDB writes the',
    '--    same key, as the number 3); `user_version` is the one a bare sqlite3',
    '--    shell can see without knowing the meta table.',
    "INSERT INTO meta (key, value) VALUES ('schema_version', 3)",
    '  ON CONFLICT(key) DO UPDATE SET value = excluded.value;',
    'PRAGMA user_version = 3;',
    '',
  ].join('\n');
}

/** The shipped offline script: the body above, runnable as one file. */
export function buildMigrateV2ToV3Sql() {
  return [
    '-- client-data · SQLite v2 → v3, offline (rebuild, not in place)',
    '-- ---------------------------------------------------------------------------',
    '-- GENERATED from schema.sql — edit schema.sql and re-run',
    '--   node packages/nini-client-data/scripts/emit-sql-assets.mjs',
    '--',
    '-- Behaviour matches the IndexedDB v3 upgrade exactly: every host-scoped',
    '-- store is dropped and recreated (v3 changes their key path, so there is no',
    '-- in-place conversion), while the four account-wide stores stay untouched.',
    '-- `keys` must survive: deleting it would make the existing ciphertext',
    '-- undecryptable. Run against a stopped database; it is idempotent.',
    '--',
    '-- NOTE (schema v4): the DDL embedded at step 2 is the *current* schema, so the',
    '-- tables it creates already carry the v4 columns; the version it stamps is',
    '-- still 3. That is deliberate: this file is step 1 of a v2 upgrade, and the',
    '-- runtime continues with `migrate-v3-v4.sql` in the same `open()`. A v2 file',
    '-- therefore wipes twice (both DDL-only, both empty by construction) and lands',
    '-- at v4 — see `ensureSchema` in `migrate.ts`.',
    '--',
    '-- No pragma is set here: `journal_mode` etc. belong to the driver that opens',
    '-- the file (a browser VFS may not support WAL at all). The runtime path runs',
    '-- these same statements through `SqlExecutor.begin()/commit()`.',
    '-- ---------------------------------------------------------------------------',
    '',
    'BEGIN IMMEDIATE;',
    '',
    buildMigrateV2ToV3Body().trimEnd(),
    '',
    'COMMIT;',
    '',
  ].join('\n');
}

/**
 * The statements a **v3 → v4** upgrade runs, **without** the surrounding
 * `BEGIN`/`COMMIT` (same reason as above: the runtime drives them through
 * `SqlExecutor.begin()` / `commit()`).
 *
 * The step is a wipe, not an in-place upgrade, and §5.4 says why: v4 needs two
 * columns (`parts.host_slot`, `hosts.slot`) and two of them can only be added by
 * `ALTER TABLE … ADD COLUMN`, which is non-idempotent and therefore banned from
 * `schema.sql` (§5.0). Rebuilding the 18 host tables makes the question
 * structurally disappear.
 *
 * What survives `keys` / `meta` / `user_prefs` / `projects` — `keys` above all:
 * dropping it makes every existing ciphertext permanently undecryptable (§6.6).
 *
 * `meta.data_epoch += 1` is the whole "this device needs a resync" signal
 * (§13.6): after the wipe every host's history is gone, so
 * `needs_resync(host) := hosts.data_epoch < meta.data_epoch` is true for every
 * host registered from now on, and `sync-engine` clears it per host after a
 * successful `resync(host)`. Absent → 1, present → +1, never a second key.
 *
 * `search_sessions` is **not** seeded here on purpose: the index starts empty and
 * its working set is built by `enumerateAll()` (§9.4), not by the migration.
 */
export function buildMigrateV3ToV4Body() {
  const wiped = WIPED_TABLES_V4.map((table) => `DROP TABLE IF EXISTS ${table};`).join('\n');
  const dropped = DROPPED_ONLY_V4.map((table) => `DROP TABLE IF EXISTS ${table};`).join('\n');
  return [
    '-- 0. `meta` survives, so the v3 column affinity (INTEGER) is already the one',
    '--    v4 wants; nothing to rebuild. `data_epoch` is bumped at the end.',
    '',
    '-- 1. drop the 18 host tables: the 17 data tables **plus `hosts`**.',
    '--    `hosts` is not optional: v3 has it without `slot`, and the v4 partial',
    '--    unique index on `hosts(slot)` cannot be created on that shape.',
    wiped,
    '',
    '-- 2. the search side: the FTS table (normally absent on v3 — it is created',
    '--    by `applyCapabilities()`, §5.3) and the four ledgers.',
    dropped,
    '',
    '-- 3. recreate everything at v4 (identical DDL to schema.sql — asserted by tests)',
    buildSchemaSql().trimEnd(),
    '',
    '-- 4. every host history is now stale: bump the epoch the resync predicate',
    '--    reads (§13.6). Absent → 1, present → +1.',
    "INSERT INTO meta (key, value) VALUES ('data_epoch', 1)",
    '  ON CONFLICT(key) DO UPDATE SET value = value + 1;',
    '',
    '-- 5. stamp the version. `meta` is the runtime contract (the number 4);',
    '--    `user_version` is what a bare sqlite3 shell can read without the meta',
    '--    table.',
    "INSERT INTO meta (key, value) VALUES ('schema_version', 4)",
    '  ON CONFLICT(key) DO UPDATE SET value = excluded.value;',
    'PRAGMA user_version = 4;',
    '',
  ].join('\n');
}

/** The shipped offline v3 → v4 script: the body above, runnable as one file. */
export function buildMigrateV3ToV4Sql() {
  return [
    '-- client-data · SQLite v3 → v4, offline (wipe rebuild, not in place)',
    '-- ---------------------------------------------------------------------------',
    '-- GENERATED from schema.sql — edit schema.sql and re-run',
    '--   node packages/nini-client-data/scripts/emit-sql-assets.mjs',
    '--',
    '-- v4 adds the search partition (`hosts.slot` + its partial unique index,',
    '-- `parts.host_slot`) and the four `search_*` tables, and none of that can be',
    '-- added in place: `ALTER TABLE … ADD COLUMN` is a non-idempotent statement and',
    '-- `schema.sql` may only hold `CREATE … IF NOT EXISTS` (design §5.0). So the 18',
    '-- host tables — the 17 data tables **plus `hosts`**, which v3 has without',
    '-- `slot` — are dropped and recreated.',
    '--',
    '-- `keys` / `meta` / `user_prefs` / `projects` survive untouched. `keys` above',
    '-- all: deleting it would make the existing ciphertext undecryptable.',
    '-- `meta.data_epoch` is bumped by one, which is the "this host needs a resync"',
    '-- signal (`needs_resync(host) := hosts.data_epoch < meta.data_epoch`); the',
    '-- server refills each host afterwards. `search_sessions` is not seeded: the',
    '-- index rebuilds from zero via `enumerateAll()`.',
    '--',
    '-- Run against a stopped database; it is idempotent (every DROP is IF EXISTS and',
    '-- every CREATE is IF NOT EXISTS). Re-running it wipes again and bumps',
    '-- `meta.data_epoch` once more, which only ever makes "needs a resync" more',
    '-- true — the runtime never re-runs it on a v4 file (`ensureSchema`). No pragma',
    '-- is set here: `journal_mode` etc.',
    '-- belong to the driver that opens the file, and `user_version` is a stored',
    '-- value, not a connection setting.',
    '-- ---------------------------------------------------------------------------',
    '',
    'BEGIN IMMEDIATE;',
    '',
    buildMigrateV3ToV4Body().trimEnd(),
    '',
    'COMMIT;',
    '',
  ].join('\n');
}

/** The DDL body with `--` comment lines removed — what a count should look at. */
export function countStatements(schemaSql) {
  const code = schemaSql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n');
  return {
    tables: (code.match(/CREATE TABLE IF NOT EXISTS/g) ?? []).length,
    indexes: (code.match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS/g) ?? []).length,
  };
}

export function buildSqlAssetsTs(schemaSql, migrateBody, migrateSql, migrateV3Body, migrateV3Sql) {
  const literal = (sql) => JSON.stringify(sql);
  const { tables, indexes } = countStatements(schemaSql);
  return [
    '/* eslint-disable */',
    '// GENERATED by `scripts/emit-sql-assets.mjs` — do not edit by hand.',
    '//',
    '// Source of truth: `schema.sql` (DDL; `migrate-v2-v3.sql` and `migrate-v3-v4.sql`',
    '// are derived from it).',
    '// The strings are embedded rather than read from disk so the adapter works',
    '// from `dist/`, from a bundler, and from a CommonJS build — the same `.sql`',
    '// files are compiled into the Rust crate next slice.',
    '',
    `/** DDL only: ${tables} tables + ${indexes} indexes. No pragma (they belong to the executor). */`,
    'export const SCHEMA_SQL =',
    `${literal(schemaSql)};`,
    '',
    '/**',
    ' * The v2 → v3 statements **without** BEGIN/COMMIT: the runtime wraps them in',
    ' * `SqlExecutor.begin()/commit()` so an async driver cannot leak a statement',
    ' * into or out of the transaction.',
    ' */',
    'export const MIGRATE_V2_V3_BODY =',
    `${literal(migrateBody)};`,
    '',
    '/** The offline script as shipped (`migrate-v2-v3.sql`), BEGIN/COMMIT included. */',
    'export const MIGRATE_V2_V3_SQL =',
    `${literal(migrateSql)};`,
    '',
    '/**',
    ' * The v3 → v4 statements **without** BEGIN/COMMIT (wipe rebuild: 18 host',
    ' * tables — the 17 data tables plus `hosts` — plus the search side). Same',
    ' * wrapping contract as `MIGRATE_V2_V3_BODY`.',
    ' */',
    'export const MIGRATE_V3_V4_BODY =',
    `${literal(migrateV3Body)};`,
    '',
    '/** The offline script as shipped (`migrate-v3-v4.sql`), BEGIN/COMMIT included. */',
    'export const MIGRATE_V3_V4_SQL =',
    `${literal(migrateV3Sql)};`,
    '',
  ].join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const schemaSql = buildSchemaSql();
  const migrateBody = buildMigrateV2ToV3Body();
  const migrateSql = buildMigrateV2ToV3Sql();
  const migrateV3Body = buildMigrateV3ToV4Body();
  const migrateV3Sql = buildMigrateV3ToV4Sql();
  writeFileSync(path.join(sqliteDir, 'migrate-v2-v3.sql'), migrateSql);
  writeFileSync(path.join(sqliteDir, 'migrate-v3-v4.sql'), migrateV3Sql);
  writeFileSync(
    path.join(sqliteDir, 'sql-assets.ts'),
    buildSqlAssetsTs(schemaSql, migrateBody, migrateSql, migrateV3Body, migrateV3Sql),
  );
  const { tables, indexes } = countStatements(schemaSql);
  console.log(
    `emit-sql-assets: schema.sql → migrate-v2-v3.sql (${REBUILT_TABLES.length} drops)` +
      ` + migrate-v3-v4.sql (${WIPED_TABLES_V4.length} drops + ${DROPPED_ONLY_V4.length} search/fts)` +
      ` + sql-assets.ts [${tables} tables, ${indexes} indexes]`,
  );
}
