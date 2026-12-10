#!/usr/bin/env node
/**
 * Generate the SQLite artefacts from `schema.sql` — the one hand-written source
 * of truth for the local database.
 *
 *   node packages/nini-client-data/scripts/emit-sql-assets.mjs
 *
 * Outputs:
 *   src/infrastructure/sqlite/migrate-v2-v3.sql  the offline v2 → v3 rebuild
 *   src/infrastructure/sqlite/sql-assets.ts      SCHEMA_SQL / MIGRATE_V2_V3_BODY / MIGRATE_V2_V3_SQL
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
    '-- 2. recreate them at v3 (identical DDL to schema.sql — asserted by tests)',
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

export function buildSqlAssetsTs(schemaSql, migrateBody, migrateSql) {
  const literal = (sql) => JSON.stringify(sql);
  const tables = (schemaSql.match(/CREATE TABLE IF NOT EXISTS/g) ?? []).length;
  const indexes = (schemaSql.match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS/g) ?? []).length;
  return [
    '/* eslint-disable */',
    '// GENERATED by `scripts/emit-sql-assets.mjs` — do not edit by hand.',
    '//',
    '// Source of truth: `schema.sql` (DDL; `migrate-v2-v3.sql` is derived from it).',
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
  ].join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const schemaSql = buildSchemaSql();
  const migrateBody = buildMigrateV2ToV3Body();
  const migrateSql = buildMigrateV2ToV3Sql();
  writeFileSync(path.join(sqliteDir, 'migrate-v2-v3.sql'), migrateSql);
  writeFileSync(path.join(sqliteDir, 'sql-assets.ts'), buildSqlAssetsTs(schemaSql, migrateBody, migrateSql));
  const tables = (schemaSql.match(/CREATE TABLE IF NOT EXISTS/g) ?? []).length;
  const indexes = (schemaSql.match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS/g) ?? []).length;
  console.log(
    `emit-sql-assets: schema.sql → migrate-v2-v3.sql (${REBUILT_TABLES.length} drops) + sql-assets.ts` +
      ` [${tables} tables, ${indexes} indexes]`,
  );
}
