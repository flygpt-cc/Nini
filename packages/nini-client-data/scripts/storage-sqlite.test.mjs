#!/usr/bin/env node
/**
 * `storage-sqlite` on **real SQLite** (Node's built-in driver).
 *
 *   node packages/nini-client-data/scripts/storage-sqlite.test.mjs
 *
 * Three jobs, in this order of importance:
 *
 *   1. **The same contract.** `runStorageContract('sqlite', …)` runs the exact
 *      assertions `storage.test.mjs` (memory) and `storage-indexeddb.test.mjs`
 *      (IndexedDB) run — twice: on `:memory:` and on a real file. A `StoragePort`
 *      that passes only one variant is not a port.
 *   2. **The SQL is the schema.** Table/index inventory against `STORE_NAMES`,
 *      the `parts` order asserted with a raw SQL query (never a TypeScript
 *      sort), `identity_key` uniqueness asserted by letting SQLite reject a
 *      duplicate, `deleteHost`/`wipeScope` counting rows directly, and the
 *      v2 → v3 rebuild exercised on a hand-built v2 file.
 *   3. **One store, four drivers.** Only `SqlExecutor` is platform-specific, so
 *      the batch shape is asserted through a recording executor: 5000 parts must
 *      be ~10 statements, not 5000.
 *
 * Windows where the SQLite behaviour differs from the IndexedDB implementation
 * are asserted as findings, not smoothed over — see the slice report.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';

import { buildPackageWithSqlite, loadSqlitePackage } from './_build-sqlite.mjs';
import {
  buildMigrateV2ToV3Sql,
  buildMigrateV3ToV4Sql,
  buildSchemaSql,
  countStatements,
  RETAINED_TABLES,
  REBUILT_TABLES,
  SEARCH_TABLES,
  sqliteDir,
  VECTOR_TABLES,
  WIPED_TABLES_V4,
} from './emit-sql-assets.mjs';
import { createFakeIndexedDB } from './fake-indexeddb.mjs';
import {
  NOW,
  messageDoc,
  partDoc,
  runStorageContract,
  scope,
  sessionDoc,
  SCHEMA_VERSION as CONTRACT_SCHEMA_VERSION,
} from './contract.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

const outDir = buildPackageWithSqlite();
const {
  HOST0,
  KEY_PATHS,
  NodeSqlExecutor,
  SqliteStorage,
  STORE_NAMES,
  applySchema,
  mergePartIdentity,
  partSeqOf,
  createNodeSqliteStorage,
  DATA_EPOCH_KEY,
  SCHEMA_SQL,
  MIGRATE_V2_V3_BODY,
  MIGRATE_V2_V3_SQL,
  MIGRATE_V3_V4_BODY,
  MIGRATE_V3_V4_SQL,
  PRAGMAS,
  SQLITE_SCHEMA_VERSION,
  // The other two implementations, for the "one version, three ends" assertion.
  DB_VERSION,
  SCHEMA_VERSION,
  IndexedDbStorage,
  MemoryStorage,
} = await loadSqlitePackage(outDir);

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nini-sqlite-db-'));
let fileCounter = 0;
const freshPath = () => path.join(tmp, `db-${(fileCounter += 1)}.db`);
const now = () => NOW;

test.after(() => {
  rmSync(outDir, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

const opened = async (target) => {
  const storage = createNodeSqliteStorage({ path: target, now });
  await storage.open(scope);
  return storage;
};

const put = (store, key, doc) => ({ store, key, op: 'put', doc });
const ids = (rows) => rows.map((row) => row.id);

/**
 * The table names `schema.sql` declares, parsed out of the authoritative file.
 * Used so the "which tables exist" assertion (and the table/index counts) are
 * derived, not a literal list that has to be edited every time a table lands
 * (v5 added two and this suite needed no hand-maintained table list).
 */
const declaredTablesOf = (sql) =>
  [...sql.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map((match) => match[1]);

/** Wraps a driver so a test can assert *how* the storage talked to SQLite. */
function recording(executor) {
  const calls = { exec: [], get: [], all: [], run: [] };
  const wrap = {
    exec: (sql) => {
      calls.exec.push(sql);
      return executor.exec(sql);
    },
    get: (sql, params) => {
      calls.get.push(sql);
      return executor.get(sql, params);
    },
    all: (sql, params) => {
      calls.all.push(sql);
      return executor.all(sql, params);
    },
    run: (sql, params) => {
      calls.run.push({ sql, params: params?.length ?? 0 });
      return executor.run(sql, params);
    },
    begin: () => executor.begin(),
    commit: () => executor.commit(),
    rollback: () => executor.rollback(),
  };
  return { calls, executor: wrap };
}

/* ============================================================ 1. the contract */

runStorageContract(
  'sqlite:memory',
  () => new SqliteStorage({ executor: new NodeSqlExecutor({ path: ':memory:' }), now }),
  HOST0,
);
runStorageContract(
  'sqlite:file',
  () => new SqliteStorage({ executor: new NodeSqlExecutor({ path: freshPath() }), now }),
  HOST0,
);

/* ================================================= 2. schema.sql is the schema */

test('sqlite: schema.sql materialises exactly the tables and indexes it declares (v5 adds two index-less tables)', async () => {
  const storage = await opened(':memory:');
  const db = storage.executor;

  const tables = (await db.all(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ))
    .map((row) => row.name)
    // `parts_fts` and its five shadow tables are created by
    // `applyCapabilities()` (T618), not by `schema.sql`: they only exist when
    // this build probes FTS5 + trigram. They are asserted separately below.
    .filter((name) => !name.startsWith('parts_fts'));
  assert.deepEqual(
    tables,
    declaredTablesOf(SCHEMA_SQL).sort(),
    'exactly the tables schema.sql declares — one per STORE_NAME + four search-side + two vector tables, nothing extra',
  );

  const indexes = await db.all(
    "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  );
  assert.equal(
    indexes.length,
    countStatements(SCHEMA_SQL).indexes,
    'every CREATE INDEX in schema.sql exists (v5 adds no index: 25 shared read + hosts.slot + two search_docs)' +
      ' — parts(host_id, message_id) was removed on measurement (T628), see schema.sql',
  );

  const unique = indexes.filter((row) => /^CREATE UNIQUE INDEX/i.test(String(row.sql))).map((row) => row.name);
  assert.deepEqual(
    unique,
    ['hosts_slot', 'parts_identity_key', 'search_docs_storage_key'],
    'three UNIQUE indexes: the part identity, the rowid map, and the slot (partial)',
  );

  // Indexes that deliberately do *not* start with `host_id`: a UNIQUE column
  // that must be global (`parts.identity_key`, `search_docs.storage_key`) and the
  // slot allocator (`hosts.slot`, whose UNIQUE-ness is the slot, not the host).
  const notHostPrefixed = new Set(['hosts_slot', 'parts_identity_key', 'search_docs_storage_key']);
  for (const index of indexes) {
    if (notHostPrefixed.has(index.name)) continue;
    // Every read index is host-prefixed: one host never scans another's rows.
    assert.match(
      String(index.sql),
      /\(\s*host_id\s*,/,
      `${index.name} must start with host_id — got: ${index.sql}`,
    );
  }
  assert.match(
    String(indexes.find((row) => row.name === 'parts_identity_key').sql),
    /ON parts\(identity_key\)/,
    'unique on the identity column',
  );

  const partColumns = (await db.all('PRAGMA table_info(parts)')).map((row) => row.name);
  for (const column of ['host_slot', 'part_seq', 'identity_key', 'text', 'state', 'tool', 'alias_ids']) {
    assert.ok(partColumns.includes(column), `parts.${column} is a column`);
  }
  const hostColumns = (await db.all('PRAGMA table_info(hosts)')).map((row) => row.name);
  assert.deepEqual(hostColumns, ['host_id', 'slot', 'data_epoch', 'deleting_at', 'doc'], 'the v4 registry shape');

  // The split table is not here on purpose (§5.3): it needs an FTS5 build with
  // trigram tokenisation, which `applyCapabilities()` probes for. On this build
  // (node:sqlite) the probe passes, so `open()` — not `schema.sql` — created it.
  assert.equal(
    (await db.get("SELECT name FROM sqlite_master WHERE name = 'parts_fts'")).name,
    'parts_fts',
    'open() creates parts_fts after the probe; schema.sql itself never mentions it',
  );
  assert.equal(
    Number((await db.get('SELECT count(*) AS n FROM parts_fts')).n),
    0,
    'a freshly opened database has an empty index, not a stale one',
  );

  assert.equal(
    (await db.get("SELECT value FROM meta WHERE key = 'schema_version'")).value,
    SQLITE_SCHEMA_VERSION,
  );
  assert.equal((await db.get('PRAGMA user_version')).user_version, SQLITE_SCHEMA_VERSION);

  // v5: the two vector tables exist and carry the composite primary keys the
  // design needs (a re-embed under a new model is a *new* row, so `model` is
  // part of the key). Asserted through the pragmas, not the DDL text.
  const partVectorPk = (await db.all('PRAGMA table_info(part_vectors)'))
    .filter((row) => Number(row.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((row) => row.name);
  assert.deepEqual(partVectorPk, ['storage_key', 'model'], 'part_vectors PK is (storage_key, model)');
  const sessionVectorPk = (await db.all('PRAGMA table_info(session_vector)'))
    .filter((row) => Number(row.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((row) => row.name);
  assert.deepEqual(
    sessionVectorPk,
    ['host_id', 'session_id', 'model'],
    'session_vector PK is (host_id, session_id, model)',
  );
  for (const table of VECTOR_TABLES) {
    const columns = (await db.all(`PRAGMA table_info(${table})`)).map((row) => row.name);
    for (const column of ['model', 'dim', 'vec', 'norm']) {
      assert.ok(columns.includes(column), `${table}.${column} is a column`);
    }
    assert.equal(Number((await db.get(`SELECT count(*) AS n FROM ${table}`)).n), 0, `${table} starts empty`);
  }
  await storage.close();
});

test('sqlite: parts has no dead (host_id, message_id) index, and the transcript read still pins parts_host_session', async () => {
  // The two halves of T628's decision, as a regression tooth:
  //
  //   * the index is gone from `schema.sql`, so a fresh database must not have
  //     it — no read path filters `parts` by `message_id`, and dropping it
  //     bought +7.7% hot-cache append throughput (measured; the evidence file
  //     is `index-toggles.json` in the workstation repo, path in `schema.sql`);
  //   * the read path that *does* exist still pins `parts_host_session`, so a
  //     future index cannot quietly win the transcript plan again.
  const inner = new NodeSqlExecutor({ path: ':memory:' });
  const recorder = recording(inner);
  const storage = new SqliteStorage({ executor: recorder.executor, now });
  await storage.open(scope);

  assert.deepEqual(
    await inner.all("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'parts_host_message'"),
    [],
    'parts_host_message must not exist: it invited the wrong plan and only cost write throughput',
  );

  await storage.for(HOST0).put('parts', [partDoc('prt_plan:0', 'msg_plan', 'hello', 0)]);
  recorder.calls.all.length = 0;
  await storage.for(HOST0).scan('parts', { equals: { session_id: 'ses_1' } });

  // The statement the storage actually issued — not one rewritten in the test.
  const transcriptSql = recorder.calls.all.find((sql) => /\bFROM parts\b/.test(sql));
  assert.ok(transcriptSql, `the transcript read must reach SQL — got: [${recorder.calls.all.join(' | ')}]`);
  assert.ok(
    transcriptSql.includes('FROM parts INDEXED BY parts_host_session WHERE host_id = ? AND session_id = ?'),
    `the session index is pinned, not left to the planner: ${transcriptSql}`,
  );

  const plan = (await inner.all(`EXPLAIN QUERY PLAN ${transcriptSql}`, [HOST0, 'ses_1']))
    .map((row) => String(row.detail))
    .join(' | ');
  assert.match(plan, /USING (COVERING )?INDEX parts_host_session/, plan);
  assert.ok(!plan.includes('parts_host_message'), `the removed index cannot appear in a plan: ${plan}`);

  await storage.close();
});

test('index parity: IndexedDB and SQLite expose the same 25 indexes, column for column', async () => {
  // The two ends used to disagree: SQLite created these eight host-prefixed
  // indexes while IndexedDB did not, so a Web build paid a full store scan for
  // every `history` / `drafts` / `favorites` … read. v4 closes that (§14.11).
  //
  // The comparison is by **column list**, not by name: SQLite names an index
  // `drafts_host_session` and IndexedDB names the same index `host_session`, so
  // a name check would prove nothing. A typo on either side changes the columns
  // and goes red here.

  const sqliteSide = new Map();
  const storage = await opened(':memory:');
  const db = storage.executor;
  for (const store of STORE_NAMES) {
    // `hosts` is the SQLite-only search partition (`hosts_slot`); it has no IDB
    // index and is asserted separately above.
    if (store === 'hosts') continue;
    const columns = [];
    for (const entry of await db.all(`PRAGMA index_list(${store})`)) {
      // `origin === 'c'` = produced by CREATE INDEX. Leave out the implicit
      // primary-key index (`origin === 'pk'`), which IndexedDB has no analogue of.
      if (entry.origin !== 'c') continue;
      const info = await db.all(`PRAGMA index_info(${entry.name})`);
      columns.push(info.map((column) => column.name).join(','));
    }
    sqliteSide.set(store, columns.sort());
  }
  await storage.close();

  const factory = createFakeIndexedDB();
  const indexedDb = new IndexedDbStorage({ factory, now, databaseName: 'index-parity' });
  await indexedDb.open(scope);
  await indexedDb.close();
  const persisted = factory.inspect('index-parity');

  assert.equal(persisted.version, DB_VERSION, 'the IndexedDB database is at DB_VERSION');
  assert.equal(DB_VERSION, SCHEMA_VERSION, 'DB_VERSION is the shared SCHEMA_VERSION');

  let total = 0;
  for (const [store, sqliteColumns] of sqliteSide) {
    const idbColumns = (persisted.stores[store].indexes ?? [])
      .map((index) => (Array.isArray(index.keyPath) ? index.keyPath : [index.keyPath]).join(','))
      .sort();
    assert.deepEqual(
      idbColumns,
      sqliteColumns,
      `${store}: IndexedDB and SQLite must index the same columns` +
        ` — idb: [${idbColumns.join(' | ')}] sqlite: [${sqliteColumns.join(' | ')}]`,
    );
    total += idbColumns.length;
  }
  assert.equal(total, 25, '25 read indexes across the stores, identical on both ends');
});

test('schema version: memory, IndexedDB and SQLite all stamp the same SCHEMA_VERSION', async () => {
  // §14.11, the whole point of `kernel/schema-version.ts`: three implementations,
  // one number. Each end is opened independently and asked what it wrote.

  const memory = new MemoryStorage({ now });
  await memory.open(scope);
  const memoryVersion = (await memory.for(HOST0).get('meta', 'schema_version')).value;
  await memory.close();

  const factory = createFakeIndexedDB();
  const indexedDb = new IndexedDbStorage({ factory, now, databaseName: 'version-parity' });
  await indexedDb.open(scope);
  const indexedDbVersion = (await indexedDb.for(HOST0).get('meta', 'schema_version')).value;
  const persisted = factory.inspect('version-parity');
  const indexedDbRow = persisted.stores.meta.docs.find((row) => row.key === 'schema_version');
  await indexedDb.close();

  const sqlite = await opened(':memory:');
  const sqliteVersion = (
    await sqlite.executor.get("SELECT value FROM meta WHERE key = 'schema_version'")
  ).value;
  await sqlite.close();

  assert.deepEqual(
    [memoryVersion, indexedDbVersion, sqliteVersion],
    [SCHEMA_VERSION, SCHEMA_VERSION, SCHEMA_VERSION],
    'all three ends agree with SCHEMA_VERSION',
  );
  assert.deepEqual(
    [memoryVersion, indexedDbVersion, sqliteVersion],
    [memoryVersion, memoryVersion, memoryVersion],
    'and therefore with each other',
  );
  assert.equal(typeof memoryVersion, 'number', 'the stamp is a number, never the string "4"');
  assert.equal(indexedDbRow.value, SCHEMA_VERSION, 'IndexedDB persisted the number, not a string');

  // The harness reads the same constant from its source; a fork between the two
  // is exactly the drift this test exists to catch.
  assert.equal(SCHEMA_VERSION, CONTRACT_SCHEMA_VERSION);
  // Both adapters' exported aliases are the same digit, not their own copies.
  assert.equal(DB_VERSION, SCHEMA_VERSION);
  assert.equal(SQLITE_SCHEMA_VERSION, SCHEMA_VERSION);
  assert.equal(persisted.version, SCHEMA_VERSION, 'the IndexedDB store version is the stamp');
});

test('sqlite: applySchema() runs twice without throwing (every statement is IF NOT EXISTS)', async () => {
  // `applySchema()` is `open()`'s whole DDL path and runs on every open. A
  // non-idempotent statement would make the *second* open throw — the trap this
  // test exists to keep closed (design §5.0: this is the invariant v4 was
  // reviewed on three times).
  const executor = new NodeSqlExecutor({ path: freshPath() });
  await applySchema(executor);
  await applySchema(executor);

  const indexes = await executor.all(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'",
  );
  assert.equal(
    indexes.length,
    countStatements(SCHEMA_SQL).indexes,
    'a second run neither duplicates nor drops an index',
  );
  assert.equal(
    (await executor.get("SELECT value FROM meta WHERE key = 'schema_version'")).value,
    SQLITE_SCHEMA_VERSION,
    'the version is the shared number',
  );
  assert.equal((await executor.get('PRAGMA user_version')).user_version, SQLITE_SCHEMA_VERSION);
  const hostSlot = (await executor.all('PRAGMA table_info(parts)')).filter((row) => row.name === 'host_slot');
  assert.equal(hostSlot.length, 1, 'host_slot appears exactly once — no duplicate column from a second pass');
});

test('sqlite: the embedded SQL, the committed .sql files and the schema are one source', () => {
  // Guards the codegen: editing schema.sql without re-running the emitter would
  // otherwise ship a database that cannot be reproduced from the repository.
  assert.equal(SCHEMA_SQL, buildSchemaSql(), 'sql-assets.ts matches schema.sql');
  assert.equal(MIGRATE_V2_V3_SQL, buildMigrateV2ToV3Sql(), 'sql-assets.ts matches the rebuild');
  assert.equal(
    readFileSync(path.join(sqliteDir, 'migrate-v2-v3.sql'), 'utf8'),
    buildMigrateV2ToV3Sql(),
    'the offline script on disk is the generated one',
  );
  assert.match(MIGRATE_V2_V3_SQL, /BEGIN IMMEDIATE;/, 'the offline script is one transaction');
  assert.doesNotMatch(MIGRATE_V2_V3_BODY, /\bBEGIN\b|\bCOMMIT\b/, 'the runtime body has no wrapper');
  assert.ok(MIGRATE_V2_V3_SQL.includes(MIGRATE_V2_V3_BODY.trimEnd()), 'the file is the body + wrapper');

  // The v3 → v4 script, same three-way assertion (embedded = generated = on disk).
  assert.equal(MIGRATE_V3_V4_SQL, buildMigrateV3ToV4Sql(), 'sql-assets.ts matches the v4 rebuild');
  assert.equal(
    readFileSync(path.join(sqliteDir, 'migrate-v3-v4.sql'), 'utf8'),
    buildMigrateV3ToV4Sql(),
    'the offline v4 script on disk is the generated one',
  );
  assert.match(MIGRATE_V3_V4_SQL, /BEGIN IMMEDIATE;/, 'the v4 script is one transaction');
  assert.doesNotMatch(MIGRATE_V3_V4_BODY, /\bBEGIN\b|\bCOMMIT\b/, 'the runtime v4 body has no wrapper');
  assert.ok(MIGRATE_V3_V4_SQL.includes(MIGRATE_V3_V4_BODY.trimEnd()), 'the v4 file is the body + wrapper');

  // No pragma *statement* in the shared DDL: the browser VFS (opfs-sahpool) does
  // not support WAL, so one here would be a platform branch in the one artefact
  // every platform runs. `PRAGMA user_version` stays, but only in the migration.
  const schemaFile = readFileSync(path.join(sqliteDir, 'schema.sql'), 'utf8');
  const statementsOf = (sql) =>
    sql
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('--'));
  // Comment-free text, for scans where a *word* in a comment is not a statement
  // (the DDL documents SQLite with `PRAGMA table_info`, for example).
  const codeOnlyOf = (sql) => sql.replace(/--[^\n]*/g, '');
  for (const [what, sql] of [
    ['schema.sql', schemaFile],
    ['SCHEMA_SQL', SCHEMA_SQL],
  ]) {
    assert.equal(
      statementsOf(sql).some((line) => /^pragma\b/i.test(line)),
      false,
      `${what} must contain no pragma statement`,
    );
    // §5.0, asserted on the artefact itself: not one statement may be
    // non-repeatable. `IF NOT EXISTS` on every CREATE, and nothing else.
    const creates = statementsOf(sql).filter((line) => /^create\b/i.test(line));
    assert.ok(creates.length > 0, `${what} has DDL`);
    for (const line of creates) {
      assert.match(line, /^CREATE (?:UNIQUE )?(?:TABLE|INDEX) IF NOT EXISTS /i, `${what}: ${line}`);
    }
    const illegal = statementsOf(sql).filter((line) =>
      /^(alter|drop|update|insert|delete|replace|vacuum|create trigger)\b/i.test(line),
    );
    assert.deepEqual(illegal, [], `${what} holds no migration statement (design §5.0)`);
  }
  const migratePragmas = codeOnlyOf(MIGRATE_V2_V3_BODY).match(/PRAGMA[^;]*/gi) ?? [];
  assert.deepEqual(
    migratePragmas.map((pragma) => pragma.trim().toUpperCase()),
    ['PRAGMA USER_VERSION = 3'],
    'user_version is the only pragma in the v2 script, and it is a stored value',
  );
  const migrateV4Pragmas = codeOnlyOf(MIGRATE_V3_V4_BODY).match(/PRAGMA[^;]*/gi) ?? [];
  assert.deepEqual(
    migrateV4Pragmas.map((pragma) => pragma.trim().toUpperCase()),
    [`PRAGMA USER_VERSION = ${SCHEMA_VERSION}`],
    'user_version is the only pragma in the v3 → v4 script too, and it is the shared version',
  );
  // Pragmas live with the executor, one list per VFS.
  assert.deepEqual(PRAGMAS.file, [
    'PRAGMA journal_mode = WAL',
    'PRAGMA synchronous = NORMAL',
    'PRAGMA busy_timeout = 5000',
  ]);
  assert.deepEqual(PRAGMAS.memory, ['PRAGMA busy_timeout = 5000']);

  // v2 → v3 keeps `hosts` (IDB v2 had no registry, so it is a *create* there);
  // v3 → v4 wipes it, because the v3 table has no `slot` column (§5.4 — the P0).
  assert.deepEqual(WIPED_TABLES_V4, [...REBUILT_TABLES, 'hosts'], 'the 18 drop list is the 17 + hosts');
  for (const store of STORE_NAMES) {
    const rebuilt = !RETAINED_TABLES.includes(store) && store !== 'hosts';
    assert.equal(
      MIGRATE_V2_V3_SQL.includes(`DROP TABLE IF EXISTS ${store};`),
      rebuilt,
      rebuilt ? `${store} is rebuilt by v2 → v3` : `${store} is retained by v2 → v3`,
    );
    // v3 → v4 drops every host table, `hosts` included, and retains exactly the
    // four account-wide stores.
    const wiped = !RETAINED_TABLES.includes(store);
    assert.equal(
      MIGRATE_V3_V4_SQL.includes(`DROP TABLE IF EXISTS ${store};`),
      wiped,
      wiped ? `${store} is wiped by v3 → v4` : `${store} is retained by v3 → v4`,
    );
  }
  for (const table of SEARCH_TABLES) {
    assert.ok(MIGRATE_V3_V4_SQL.includes(`DROP TABLE IF EXISTS ${table};`), `${table} is dropped too`);
  }
  assert.ok(MIGRATE_V3_V4_SQL.includes('DROP TABLE IF EXISTS parts_fts;'), 'parts_fts is dropped if present');
  assert.equal(
    MIGRATE_V2_V3_SQL.includes('DROP TABLE IF EXISTS keys;'),
    false,
    'the ciphertext stays decryptable across both rebuilds',
  );
  // The rebuild creates the current DDL, not a paraphrase: the v4 body carries
  // the same statement text `schema.sql` does, which is why `ensureSchema` may
  // skip `applySchema()` after a migration.
  assert.ok(MIGRATE_V3_V4_BODY.includes(SCHEMA_SQL.trimEnd()), 'the v4 body ends with the schema.sql DDL');
});

/* ================================================ 3. parts order, asserted in SQL */

test('sqlite: `<message>:2` sorts before `<message>:10` in SQL, not in a JS sort', async () => {
  const storage = await opened(':memory:');
  const view = storage.for(HOST0);
  const MSG = 'oc_msg_x';
  // One message, many parts: parallel tool calls (A15 allows exactly one *text*
  // part per message, so a text fixture here would merge, not order).
  const tool = (n) => ({ type: 'tool', tool: { call_id: `call_${n}`, name: 'bash' } });
  await view.put('parts', [
    partDoc(`${MSG}:10`, MSG, 'ten', 10, 1, tool(10)),
    partDoc(`${MSG}:2`, MSG, 'two', 2, 1, tool(2)),
    partDoc(`${MSG}:1`, MSG, 'one', 1, 1, tool(1)),
    partDoc(`${MSG}:0`, MSG, 'zero', 0, 1, tool(0)),
    // No `<message>:<n>` shape: no seq at all, so it sorts after the numbered
    // rows and falls back to plain id order (`prt_…` > `oc_…`).
    partDoc('prt_01JABCDEFGH', MSG, 'live', 0, 1, { type: 'reasoning' }),
  ]);

  // The query a Rust/mobile reader would issue — deliberately *raw*, so this
  // cannot pass because TypeScript re-sorted the array afterwards.
  const rows = await storage.executor.all(
    `SELECT id, part_seq FROM parts WHERE host_id = ?1
     ORDER BY message_id, part_seq IS NULL, part_seq, id`,
    [HOST0],
  );

  assert.deepEqual(
    rows.map((row) => row.id),
    [`${MSG}:0`, `${MSG}:1`, `${MSG}:2`, `${MSG}:10`, 'prt_01JABCDEFGH'],
  );
  assert.deepEqual(
    rows.map((row) => row.part_seq),
    [0, 1, 2, 10, null],
    'the seq is a column; the `prt_` row has none',
  );

  // And the adapter's own read path agrees with the domain comparator.
  assert.deepEqual(ids(await view.scan('parts')), rows.map((row) => row.id));
  await storage.close();
});

test('sqlite: part_seq is anchored to message_id — a foreign prefix stays NULL', async () => {
  // `comparePartSeq` has no opinion when the prefixes differ (`oc_a:10` vs
  // `oc_b:2` order by id, not by 10 > 2), so the materialised seq must not
  // claim one. Anchoring on `message_id` is what keeps the two in step.
  assert.equal(partSeqOf('oc_msg_x', 'oc_msg_x:2'), 2);
  assert.equal(partSeqOf('oc_msg_x', 'oc_msg_x:10'), 10);
  assert.equal(partSeqOf('oc_msg_x', 'oc_msg_x:007'), 7);
  assert.equal(partSeqOf('oc_msg_x', 'oc_a:10'), null, 'different prefix → no seq');
  assert.equal(partSeqOf('oc_msg_x', 'prt_01JABCDEFGH'), null, 'no suffix → no seq');
  assert.equal(partSeqOf('oc_msg_x', 'oc_msg_x'), null, 'no digits → no seq');
  assert.equal(partSeqOf(undefined, 'oc_msg_x:2'), null, 'no message → no seq');

  const storage = await opened(':memory:');
  const view = storage.for(HOST0);
  await view.put('parts', [
    partDoc('oc_b:2', 'oc_msg_x', 'b', 0, 1, { type: 'reasoning' }),
    partDoc('oc_a:10', 'oc_msg_x', 'a', 0, 1, { type: 'tool', tool: { call_id: 'c1' } }),
  ]);
  assert.deepEqual(ids(await view.scan('parts')), ['oc_a:10', 'oc_b:2'], 'id order, like comparePartSeq');
  const seqs = await storage.executor.all('SELECT id, part_seq FROM parts ORDER BY id');
  assert.deepEqual(seqs.map((row) => row.part_seq), [null, null]);
  await storage.close();
});

/* ==================================== 4. identity_key: unique + merge, in one UPSERT */

test('sqlite: one identity, one row — the loser id is parked in alias_ids', async () => {
  const storage = await opened(':memory:');
  const view = storage.for(HOST0);
  await view.put('parts', [partDoc('prt_01JABC', 'msg_1', 'hello wor', 0)]);
  await view.commitEvents(
    [put('parts', 'oc_msg_1:0', partDoc('oc_msg_1:0', 'msg_1', 'hello world', 0, 2))],
    2,
  );

  const rows = await view.scan('parts');
  assert.equal(rows.length, 1, 'one bubble → one row');
  assert.equal(rows[0].id, 'prt_01JABC', 'the first arrival keeps the id');
  assert.equal(rows[0].storage_key, 'host0:prt_01JABC', 'and therefore its physical key');
  assert.equal(rows[0].text, 'hello world', 'the longer text wins');
  assert.deepEqual(rows[0].alias_ids, ['oc_msg_1:0']);
  assert.equal(rows[0].identity_key, 'h:host0\u0000m:msg_1\u0000t:text');
  // `stats` now also carries the `semantic` block (T625 round 2); the identity
  // counters are still exactly the two this test exists for.
  assert.deepEqual(
    {
      part_identity_degraded_total: storage.stats.part_identity_degraded_total,
      part_identity_merged_total: storage.stats.part_identity_merged_total,
    },
    {
      part_identity_degraded_total: 0,
      part_identity_merged_total: 1,
    },
  );
  assert.equal(await view.count('parts'), 1);

  // The uniqueness is enforced by SQLite, not by our willingness to merge: a
  // second row with the same identity is rejected by the index.
  // The executor may be synchronous (Node) or not (WASM/RN), so wrap the call.
  await assert.rejects(
    async () =>
      storage.executor.run(
      `INSERT INTO parts (storage_key, host_id, id, message_id, session_id, part_seq, identity_key, text, state, tool, alias_ids, doc)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['host0:rogue', 'host0', 'rogue', 'msg_1', 'ses_1', null, rows[0].identity_key, 'x', null, null, null, '{}'],
      ),
    /UNIQUE constraint failed/,
    'parts.identity_key really is UNIQUE',
  );
  await storage.close();
});

test('sqlite: the SQL merge agrees with mergePartIdentity field for field', async () => {
  // The merge is written twice on purpose (domain function for memory/IDB, SQL
  // for every SQLite platform), so the two must be compared, not assumed equal.
  const existing = partDoc('prt_01JABC', 'msg_1', 'he', 0, 1, {
    tool: { call_id: 'c1' },
    state: { status: 'running' },
  });
  const incoming = partDoc('oc_msg_1:0', 'msg_1', 'hello world', 0, 7, {
    rev: 7,
    state: null,
    tool: null,
  });

  const storage = await opened(':memory:');
  const view = storage.for(HOST0);
  await view.put('parts', [existing]);
  await view.put('parts', [incoming]);
  const row = await view.get('parts', 'prt_01JABC');

  const expected = mergePartIdentity(
    { ...existing, storage_key: 'host0:prt_01JABC', host_id: HOST0 },
    { ...incoming, identity_key: 'h:host0\u0000m:msg_1\u0000t:text' },
    'h:host0\u0000m:msg_1\u0000t:text',
  );
  assert.equal(row.id, expected.id, 'id: first arrival');
  assert.equal(row.text, expected.text, 'text: longer wins');
  assert.equal(row.rev, expected.rev, 'rev: the newer row');
  assert.deepEqual(row.state, expected.state, 'state: null does not erase it');
  assert.deepEqual(row.tool, expected.tool, 'tool: null does not erase it');
  assert.deepEqual(row.alias_ids, expected.alias_ids, 'the loser id becomes an alias');

  // Idempotent: the same duplicate twice does not grow the alias list.
  await view.put('parts', [incoming]);
  assert.deepEqual((await view.get('parts', 'prt_01JABC')).alias_ids, ['oc_msg_1:0']);
  assert.equal(storage.stats.part_identity_merged_total, 2, 'still counted per arrival');
  await storage.close();
});

test('sqlite: a tool part without a call_id gets no row in the unique index', async () => {
  const storage = await opened(':memory:');
  const view = storage.for(HOST0);
  await view.put('parts', [
    partDoc('prt_a', 'msg_1', '', 0, 1, { type: 'tool', tool: { name: 'bash' } }),
    partDoc('prt_b', 'msg_1', '', 0, 1, { type: 'tool', tool: 'bash' }),
    partDoc('prt_c', 'msg_1', '', 0, 1, { type: 'tool', tool: { call_id: '' } }),
  ]);

  // SQLite treats NULLs as distinct inside a UNIQUE index — the exact semantics
  // of IndexedDB's `{ unique: true, sparse: true }`. Three parallel tool calls
  // therefore stay three rows.
  assert.equal(await view.count('parts'), 3);
  assert.equal(storage.stats.part_identity_degraded_total, 3);
  assert.equal(storage.stats.part_identity_merged_total, 0);
  const column = await storage.executor.get('SELECT count(identity_key) AS n FROM parts');
  assert.equal(Number(column.n), 0, 'the column is NULL, never ""');
  for (const row of await view.scan('parts')) {
    assert.equal('identity_key' in row, false, 'and the document has no such field');
  }
  await storage.close();
});

test('sqlite: a duplicate inside one commitEvents batch merges too', async () => {
  const storage = await opened(':memory:');
  const view = storage.for(HOST0);
  await view.commitEvents(
    [
      put('parts', 'oc_msg_1:0', partDoc('oc_msg_1:0', 'msg_1', 'hi', 0)),
      put('parts', 'prt_live', partDoc('prt_live', 'msg_1', 'hi there', 0)),
    ],
    1,
  );
  const rows = await view.scan('parts');
  assert.equal(rows.length, 1, 'same identity in one batch → one row');
  assert.equal(rows[0].id, 'oc_msg_1:0', 'the first write in the batch wins');
  assert.equal(rows[0].text, 'hi there', 'the longer text wins');
  assert.deepEqual(rows[0].alias_ids, ['prt_live']);
  assert.equal(storage.stats.part_identity_merged_total, 1, 'counted once');
  await storage.close();
});

/* ============================== 4b. the serial gate (no interleaved transactions) */

test('sqlite: concurrent writers never share a transaction (serial gate)', async () => {
  const driver = new NodeSqlExecutor({ path: freshPath() });
  let depth = 0;
  let maxDepth = 0;
  // Yield on begin, which is what an async driver (WASM / RN) does: without the
  // gate the next caller's statements would land inside this transaction.
  const executor = {
    exec: (sql) => driver.exec(sql),
    get: (sql, params) => driver.get(sql, params),
    all: (sql, params) => driver.all(sql, params),
    run: (sql, params) => driver.run(sql, params),
    begin: async () => {
      await Promise.resolve();
      driver.begin();
      depth += 1;
      maxDepth = Math.max(maxDepth, depth);
    },
    commit: async () => {
      driver.commit();
      depth -= 1;
    },
    rollback: async () => {
      driver.rollback();
      if (depth > 0) depth -= 1;
    },
  };
  const storage = new SqliteStorage({ executor, now });
  await storage.open(scope);
  const view = storage.for(HOST0);

  // Five batches at once: one statement each, plus a shared cursor row.
  await Promise.all(
    Array.from({ length: 5 }, (_, n) =>
      view.commitEvents(
        [put('sessions', `ses_${n}`, sessionDoc(n + 1, { id: `ses_${n}` }))],
        n + 1,
      ),
    ),
  );

  assert.equal(maxDepth, 1, 'at most one transaction open at any moment');
  assert.equal(await view.count('sessions'), 5, 'every batch landed');
  assert.equal((await view.getCursor()).persisted_seq, 5, 'the watermark is the highest seq');
  await storage.close();
});

/* ==================================== 5. batch shape: 5000 rows, ~10 statements */

test('sqlite: 5000 parts land in ≤ 11 statements (chunked at 500 rows), timed', async () => {
  const driver = new NodeSqlExecutor({ path: freshPath() });
  const { calls, executor } = recording(driver);
  const storage = new SqliteStorage({ executor, now });
  await storage.open(scope);
  const view = storage.for(HOST0);

  const TOTAL = 5000;
  const mutations = [];
  for (let n = 0; n < TOTAL; n += 1) {
    const message = `oc_msg_${n}`;
    mutations.push(
      put(
        'parts',
        `${message}:0`,
        partDoc(`${message}:0`, message, `text ${n}`, 0, n, { session_id: 'ses_big' }),
      ),
    );
  }
  calls.run.length = 0;
  calls.all.length = 0;
  const started = process.hrtime.bigint();
  await view.commitEvents(mutations, TOTAL);
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;

  assert.equal(await view.count('parts'), TOTAL, 'every row landed');
  const inserts = calls.run.filter((call) => call.sql.startsWith('INSERT INTO parts'));
  assert.ok(
    inserts.length <= 11,
    `expected ≤ 11 batch statements for ${TOTAL} rows, saw ${inserts.length}`,
  );
  for (const insert of inserts) {
    const tuples = (insert.sql.match(/\(\?,/g) ?? []).length / 1;
    assert.ok(tuples <= 500, `a statement carried ${tuples} rows; the chunk cap is 500`);
  }
  // Identity accounting is one probe per 500 identities, never one per row.
  const probes = calls.all.filter((sql) => sql.includes('identity_key IN ('));
  assert.equal(probes.length, 10, '5000 distinct identities → 10 probes of 500');

  // Order is still the SQL order, first to last.
  const [first] = await view.scan('parts', { limit: 1 });
  assert.equal(first.message_id, 'oc_msg_0');
  console.log(
    `\n  sqlite batch: ${TOTAL} parts in ${inserts.length} INSERT statements, ` +
      `${probes.length} identity probes, ${elapsedMs.toFixed(0)} ms\n`,
  );
  await storage.close();
});

test('sqlite: the batch stays ordered when a delete interrupts it', async () => {
  const storage = await opened(':memory:');
  const view = storage.for(HOST0);
  await view.commitEvents([put('sessions', 'ses_a', sessionDoc(1, { id: 'ses_a' }))], 1);
  await view.commitEvents(
    [
      put('sessions', 'ses_a', sessionDoc(2, { id: 'ses_a', title: 'after delete' })),
      { store: 'sessions', key: 'ses_a', op: 'delete' },
      put('sessions', 'ses_a', sessionDoc(3, { id: 'ses_a', title: 'recreated' })),
    ],
    2,
  );
  const row = await view.get('sessions', 'ses_a');
  assert.equal(row.title, 'recreated', 'the last write of the batch wins');
  assert.equal((await view.getCursor()).persisted_seq, 2);
  await storage.close();
});

/* ============================================ 6. deleteHost leaves the other host */

test('sqlite: deleteHost(A) removes A\'s rows and cursor only', async () => {
  const storage = await opened(freshPath());
  const hostA = storage.for(HOST0);
  const hostB = storage.for('host1');

  await hostA.put('hosts', [{ host_id: HOST0 }, { host_id: 'host1' }]);
  await hostA.put('sessions', [sessionDoc(1, { id: 'ses_a' })]);
  await hostA.put('messages', [messageDoc('msg_a', 1, NOW, { id: 'msg_a' })]);
  await hostA.commitEvents([], 11);
  await hostB.put('sessions', [sessionDoc(2, { id: 'ses_b' })]);
  await hostB.commitEvents([], 42);

  const before = {
    sessions: (await hostB.scan('sessions')).length,
    cursor: (await hostB.getCursor()).persisted_seq,
  };

  const result = await storage.deleteHost(HOST0);
  // sessions + messages + A's cursor row, plus the registry row: a cursor is
  // data too, and it belongs to the host that produced it.
  assert.equal(result.deleted, 4, '3 data rows + the registry row');

  assert.deepEqual(await hostA.scan('sessions'), []);
  assert.deepEqual(await hostA.scan('messages'), []);
  assert.equal(await hostA.getCursor(), undefined, 'A\'s cursor went with A');

  assert.equal((await hostB.scan('sessions')).length, before.sessions, 'B\'s rows are untouched');
  assert.equal((await hostB.getCursor()).persisted_seq, before.cursor, 'B\'s cursor is untouched');
  assert.deepEqual(await storage.hosts(), ['host1'], 'only A left the registry');
  await storage.close();
});

/* ==================================================== 7. wipeScope keeps identity */

test('sqlite: wipeScope empties the data stores but keeps the account-wide four', async () => {
  const storage = await opened(':memory:');
  const view = storage.for(HOST0);
  await view.put('keys', [{ key_id: 'k1', wrapped: 'ciphertext' }]);
  await view.put('hosts', [{ host_id: HOST0 }]);
  await view.put('sessions', [sessionDoc(1)]);
  await view.put('user_prefs', [{ scope_key: 'global', theme: 'dark' }]);
  await view.put('projects', [{ id: 'proj_1', name: 'demo' }]);
  await view.commitEvents([], 7);

  await storage.wipeScope();

  const remaining = {};
  const hostScoped = new Set();
  for (const store of STORE_NAMES) {
    remaining[store] = Number(
      (await storage.executor.get(`SELECT count(*) AS n FROM ${store}`)).n,
    );
    // The schema decides, not a list in the test: a `host_id` column *is* the
    // definition of "this store belongs to a host partition".
    const columns = (await storage.executor.all(`PRAGMA table_info(${store})`)).map((row) => row.name);
    // `hosts` is the registry: its `host_id` is its own primary key, not a
    // partition column, so it is not part of the 17.
    if (store !== 'hosts' && columns.includes('host_id')) hostScoped.add(store);
  }
  assert.equal(hostScoped.size, 17, '14 keyed + outbox/user_actions/mismatches');
  for (const store of hostScoped) {
    assert.equal(remaining[store], 0, `${store} is data and must be empty`);
  }
  assert.equal(remaining.hosts, 0, 'the registry is data too');
  assert.equal(remaining.user_prefs, 1, 'prefs are account-wide and survive');
  assert.equal(remaining.projects, 1, 'projects are account-wide and survive');

  // Identity survives: §6.6 deletes the key (step 2) *before* the wipe (step 3),
  // so the storage layer must not be the one that makes the ciphertext
  // undecryptable. `meta` carries the schema version the next open() reads.
  assert.equal(remaining.keys, 1, 'keys survive a wipe');
  assert.equal(Number((await storage.executor.get("SELECT count(*) AS n FROM keys WHERE key_id = 'k1'")).n), 1);
  assert.equal(
    (await storage.executor.get("SELECT value FROM meta WHERE key = 'schema_version'")).value,
    SQLITE_SCHEMA_VERSION,
    'the schema version is the shared number, the version SQLite migrates to',
  );
  assert.equal(await view.getCursor(), undefined, 'the cursor is data');

  // Still usable.
  await view.commitEvents([put('sessions', 'ses_2', sessionDoc(2, { id: 'ses_2' }))], 8);
  assert.equal((await view.getCursor()).persisted_seq, 8);
  await storage.close();
});

/* ================================================== 8. restart read-back (file) */

test('sqlite: rows and cursor survive close() and reopen of the same file', async () => {
  const file = freshPath();
  const first = await opened(file);
  await first.for(HOST0).commitEvents(
    [
      put('sessions', 'ses_1', sessionDoc(4)),
      put('messages', 'msg_1', messageDoc('msg_1', 4, NOW)),
      put('parts', 'oc_msg_1:0', partDoc('oc_msg_1:0', 'msg_1', 'hi', 0)),
    ],
    4,
  );
  const sizeBefore = (await first.quota()).usageBytes;
  await first.close();

  const second = await opened(file);
  const view = second.for(HOST0);
  assert.equal((await view.getCursor()).persisted_seq, 4);
  const bundle = await view.loadSession('ses_1');
  assert.equal(bundle.session.id, 'ses_1');
  assert.deepEqual(ids(bundle.parts), ['oc_msg_1:0']);
  assert.ok((await second.quota()).usageBytes >= sizeBefore, 'quota() reads SQLite page counters');
  await second.close();
});

/* ==================================================== 9. offline v2 → v3 rebuild */

/** A v2 database as IndexedDB / `user_version = 2` would have left it. */
function buildV2Database(file) {
  const driver = new NodeSqlExecutor({ path: file, pragmas: false });
  driver.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, updated_at TEXT, doc TEXT NOT NULL);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, created_at TEXT, doc TEXT NOT NULL);
    CREATE TABLE parts (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, ordinal INTEGER, doc TEXT NOT NULL);
    CREATE TABLE keys (key_id TEXT PRIMARY KEY, doc TEXT NOT NULL);
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE user_prefs (scope_key TEXT PRIMARY KEY, doc TEXT NOT NULL);
    CREATE TABLE projects (id TEXT PRIMARY KEY, doc TEXT NOT NULL);
    PRAGMA user_version = 2;
  `);
  driver.run("INSERT INTO sessions VALUES ('ses_v2','2026-01-01','{}')");
  driver.run("INSERT INTO messages VALUES ('msg_v2','ses_v2','2026-01-01','{}')");
  driver.run("INSERT INTO parts VALUES ('p_v2','msg_v2','ses_v2',0,'{}')");
  driver.run("INSERT INTO keys VALUES ('k1','wrapped')");
  driver.run("INSERT INTO user_prefs VALUES ('global','{}')");
  driver.run("INSERT INTO projects VALUES ('proj_1','{}')");
  driver.run("INSERT INTO meta VALUES ('schema_version','2')");
  driver.close();
}

test('sqlite: a v2 file is rebuilt through v3 and lands at the current version, keeping keys/meta/user_prefs/projects', async () => {
  const file = freshPath();
  buildV2Database(file);

  // `open()` runs both rebuilds (autoMigrate defaults to true): v2 → v3 first
  // (it is the one that gives `meta.value` INTEGER affinity, and it ships as its
  // own offline script), then v3 → v4.
  const storage = await opened(file);
  const db = storage.executor;

  for (const store of ['sessions', 'messages', 'parts']) {
    assert.equal(Number((await db.get(`SELECT count(*) AS n FROM ${store}`)).n), 0, `${store} rebuilt empty`);
  }
  for (const store of ['keys', 'user_prefs', 'projects']) {
    assert.equal(Number((await db.get(`SELECT count(*) AS n FROM ${store}`)).n), 1, `${store} preserved`);
  }
  assert.equal(
    (await db.get("SELECT value FROM meta WHERE key = 'schema_version'")).value,
    SQLITE_SCHEMA_VERSION,
  );
  assert.equal((await db.get('PRAGMA user_version')).user_version, SQLITE_SCHEMA_VERSION);
  assert.equal(
    Number((await db.get("SELECT value FROM meta WHERE key = 'data_epoch'")).value),
    1,
    'the wipe bumps the resync epoch exactly once',
  );
  const columns = (await db.all('PRAGMA table_info(sessions)')).map((row) => row.name);
  assert.ok(columns.includes('storage_key'), 'the v3 key path is in place');

  // Usable immediately, and the second open is a no-op (the epoch does not move).
  await storage.for(HOST0).put('sessions', [sessionDoc(1)]);
  assert.equal((await storage.for(HOST0).scan('sessions')).length, 1);
  await storage.close();
  const again = await opened(file);
  assert.equal((await again.for(HOST0).scan('sessions')).length, 1, 'a v4 database is never rebuilt again');
  assert.equal(Number((await again.executor.get("SELECT value FROM meta WHERE key = 'data_epoch'")).value), 1);
  await again.close();
});

test('sqlite: autoMigrate:false refuses to guess, and names the offline script', async () => {
  const file = freshPath();
  buildV2Database(file);
  const storage = new SqliteStorage({
    executor: new NodeSqlExecutor({ path: file }),
    now,
    autoMigrate: false,
  });
  await assert.rejects(storage.open(scope), /migrate-v2-v3\.sql/);
  await assert.rejects(storage.open(scope), /schema v2/);
});

/* ============================================= 9b. offline v3 → v4 wipe rebuild */

/**
 * A **v3** database, verbatim: the 22 stores as they shipped at `90564fa`
 * (`git show 90564fa:…/schema.sql`), including a `hosts` table that has
 * `(host_id, doc)` and **no `slot`**.
 *
 * This is a frozen fixture on purpose. Building it with today's
 * `migrate-v2-v3.sql` would not do: that script now embeds the *current* DDL, so
 * `hosts` would already have `slot` and the test would pass even if the
 * migration forgot to drop it — exactly the P0 it exists to catch (§5.4).
 */
const V3_SCHEMA_SQL = `
CREATE TABLE sessions (storage_key TEXT PRIMARY KEY, host_id TEXT NOT NULL, id TEXT, updated_at TEXT, pinned_at TEXT, agent_id TEXT, parent_id TEXT, status TEXT, doc TEXT NOT NULL);
CREATE INDEX sessions_host_updated ON sessions(host_id, updated_at);
CREATE INDEX sessions_host_pinned ON sessions(host_id, pinned_at);
CREATE INDEX sessions_host_agent_updated ON sessions(host_id, agent_id, updated_at);
CREATE INDEX sessions_host_parent ON sessions(host_id, parent_id);
CREATE INDEX sessions_host_status ON sessions(host_id, status);
CREATE TABLE messages (storage_key TEXT PRIMARY KEY, host_id TEXT NOT NULL, id TEXT, session_id TEXT, created_at TEXT, seq INTEGER, doc TEXT NOT NULL);
CREATE INDEX messages_host_session_created ON messages(host_id, session_id, created_at, id);
CREATE INDEX messages_host_session_seq ON messages(host_id, session_id, seq);
CREATE TABLE parts (storage_key TEXT PRIMARY KEY, host_id TEXT NOT NULL, id TEXT, message_id TEXT, session_id TEXT, part_seq INTEGER, identity_key TEXT, text TEXT, state TEXT, tool TEXT, alias_ids TEXT, doc TEXT NOT NULL);
CREATE INDEX parts_host_message ON parts(host_id, message_id);
CREATE INDEX parts_host_session ON parts(host_id, session_id);
CREATE UNIQUE INDEX parts_identity_key ON parts(identity_key);
CREATE TABLE session_runtime (storage_key TEXT PRIMARY KEY, host_id TEXT NOT NULL, session_id TEXT, phase TEXT, doc TEXT NOT NULL);
CREATE INDEX session_runtime_host_session ON session_runtime(host_id, session_id);
CREATE TABLE turns (storage_key TEXT PRIMARY KEY, host_id TEXT NOT NULL, message_id TEXT, session_id TEXT, started_at TEXT, doc TEXT NOT NULL);
CREATE INDEX turns_host_session_started ON turns(host_id, session_id, started_at);
CREATE TABLE history (storage_key TEXT PRIMARY KEY, host_id TEXT NOT NULL, session_id TEXT, snapshot_seq INTEGER, doc TEXT NOT NULL);
CREATE INDEX history_host_session ON history(host_id, session_id);
CREATE TABLE permissions (storage_key TEXT PRIMARY KEY, host_id TEXT NOT NULL, id TEXT, session_id TEXT, status TEXT, expires_at TEXT, doc TEXT NOT NULL);
CREATE INDEX permissions_host_session_status ON permissions(host_id, session_id, status);
CREATE INDEX permissions_host_expires ON permissions(host_id, expires_at);
CREATE TABLE queue_items (storage_key TEXT PRIMARY KEY, host_id TEXT NOT NULL, id TEXT, session_id TEXT, position INTEGER, doc TEXT NOT NULL);
CREATE INDEX queue_items_host_session_position ON queue_items(host_id, session_id, position);
CREATE TABLE stream_cursors (storage_key TEXT PRIMARY KEY, host_id TEXT NOT NULL, stream_id TEXT, applied_seq INTEGER, persisted_seq INTEGER, rebuild_epoch INTEGER, mode TEXT, server_id TEXT, gap_from INTEGER, gap_to INTEGER, updated_at TEXT, doc TEXT NOT NULL);
CREATE TABLE drafts (storage_key TEXT PRIMARY KEY, host_id TEXT NOT NULL, session_id TEXT, updated_at TEXT, doc TEXT NOT NULL);
CREATE INDEX drafts_host_session ON drafts(host_id, session_id);
CREATE TABLE read_cursors (storage_key TEXT PRIMARY KEY, host_id TEXT NOT NULL, session_id TEXT, updated_at TEXT, doc TEXT NOT NULL);
CREATE INDEX read_cursors_host_session ON read_cursors(host_id, session_id);
CREATE TABLE scroll_anchors (storage_key TEXT PRIMARY KEY, host_id TEXT NOT NULL, anchor_key TEXT, updated_at TEXT, doc TEXT NOT NULL);
CREATE INDEX scroll_anchors_host_anchor ON scroll_anchors(host_id, anchor_key);
CREATE TABLE favorites (storage_key TEXT PRIMARY KEY, host_id TEXT NOT NULL, message_id TEXT, session_id TEXT, created_at TEXT, doc TEXT NOT NULL);
CREATE INDEX favorites_host_session_created ON favorites(host_id, session_id, created_at);
CREATE TABLE recent_sessions (storage_key TEXT PRIMARY KEY, host_id TEXT NOT NULL, session_id TEXT, opened_at TEXT, doc TEXT NOT NULL);
CREATE INDEX recent_sessions_host_opened ON recent_sessions(host_id, opened_at);
CREATE TABLE outbox (client_request_id TEXT PRIMARY KEY, host_id TEXT NOT NULL, status TEXT, next_retry_at TEXT, session_id TEXT, doc TEXT NOT NULL);
CREATE INDEX outbox_host_status_retry ON outbox(host_id, status, next_retry_at);
CREATE INDEX outbox_host_session ON outbox(host_id, session_id);
CREATE TABLE user_actions (id TEXT PRIMARY KEY, host_id TEXT NOT NULL, kind TEXT, created_at TEXT, doc TEXT NOT NULL);
CREATE INDEX user_actions_host_kind_created ON user_actions(host_id, kind, created_at);
CREATE TABLE mismatches (id TEXT PRIMARY KEY, host_id TEXT NOT NULL, store TEXT, entity_id TEXT, created_at TEXT, doc TEXT NOT NULL);
CREATE INDEX mismatches_host_store_entity ON mismatches(host_id, store, entity_id);
CREATE INDEX mismatches_host_created ON mismatches(host_id, created_at);
CREATE TABLE keys (key_id TEXT PRIMARY KEY, doc TEXT NOT NULL);
CREATE TABLE meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE TABLE user_prefs (scope_key TEXT PRIMARY KEY, updated_at TEXT, doc TEXT NOT NULL);
CREATE TABLE projects (id TEXT PRIMARY KEY, updated_at TEXT, doc TEXT NOT NULL);
CREATE TABLE hosts (host_id TEXT PRIMARY KEY, doc TEXT NOT NULL);
`;

/** A v3 file with live data in every layer a wipe has to get right. */
function buildV3Database(file) {
  const driver = new NodeSqlExecutor({ path: file, pragmas: false });
  driver.exec(V3_SCHEMA_SQL);

  // The fixture must really be v3 — otherwise this test stops testing the P0.
  const hostsColumns = driver.all('PRAGMA table_info(hosts)').map((row) => row.name);
  assert.deepEqual(hostsColumns, ['host_id', 'doc'], 'the v3 registry has no slot column');
  assert.equal(
    driver.get("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'search_%'").n,
    0,
    'v3 has no search tables',
  );

  driver.run(
    "INSERT INTO sessions (storage_key, host_id, id, updated_at, status, doc) VALUES ('h1:ses_1','h1','ses_1','2026-12-01','idle','{}')",
  );
  driver.run(
    "INSERT INTO messages (storage_key, host_id, id, session_id, created_at, seq, doc) VALUES ('h1:msg_1','h1','msg_1','ses_1','2026-12-01',1,'{}')",
  );
  driver.run(
    "INSERT INTO parts (storage_key, host_id, id, message_id, session_id, part_seq, identity_key, text, state, tool, alias_ids, doc) VALUES ('h1:prt_1','h1','prt_1','msg_1','ses_1',0,'h:h1','hello',NULL,NULL,NULL,'{}')",
  );
  driver.run(
    "INSERT INTO favorites (storage_key, host_id, message_id, session_id, created_at, doc) VALUES ('h1:msg_1','h1','msg_1','ses_1','2026-12-01','{}')",
  );
  driver.run("INSERT INTO hosts (host_id, doc) VALUES ('h1','{\"machine_id\":\"m_1\"}')");
  driver.run(
    "INSERT INTO stream_cursors (storage_key, host_id, stream_id, applied_seq, persisted_seq, rebuild_epoch, mode, updated_at, doc) VALUES ('h1','h1','global',7,7,0,'live','2026-12-01','{}')",
  );
  driver.run("INSERT INTO keys VALUES ('k1','cipher:v3:wrapped')");
  driver.run("INSERT INTO user_prefs VALUES ('global','2026-12-01','{\"theme\":\"dark\"}')");
  driver.run("INSERT INTO projects VALUES ('proj_1','2026-12-01','{}')");
  driver.run("INSERT INTO meta VALUES ('schema_version', 3)");
  driver.run("INSERT INTO meta VALUES ('device_id', 'dev_v3')");
  driver.run("INSERT INTO meta VALUES ('data_epoch', 0)");
  driver.exec('PRAGMA user_version = 3');
  driver.close();
}

test('sqlite: a v3 file is wiped to the current version — 18 host tables + search side, keys kept, hosts rebuilt with slot', async () => {
  const file = freshPath();
  buildV3Database(file);

  const storage = await opened(file);
  const db = storage.executor;

  // ① the business half is gone — the wipe is the migration contract (§5.4).
  for (const store of REBUILT_TABLES) {
    assert.equal(Number((await db.get(`SELECT count(*) AS n FROM ${store}`)).n), 0, `${store} wiped`);
  }
  assert.equal(Number((await db.get('SELECT count(*) AS n FROM hosts')).n), 0, 'hosts is wiped too (the 18th)');

  // ② the account-wide half survives. `keys` above all: the ciphertext must stay
  //    decryptable. `meta` keeps `device_id` but must lose nothing silently.
  assert.equal((await db.get('SELECT doc FROM keys WHERE key_id = ?', ['k1'])).doc, 'cipher:v3:wrapped');
  assert.equal(
    (await db.get('SELECT doc FROM user_prefs WHERE scope_key = ?', ['global'])).doc,
    '{"theme":"dark"}',
  );
  assert.equal(Number((await db.get('SELECT count(*) AS n FROM projects')).n), 1);
  assert.equal(
    (await db.get("SELECT value FROM meta WHERE key = 'device_id'")).value,
    'dev_v3',
    'the migration never rewrites unrelated meta rows',
  );

  // ③ the version stamp, both carriers, as numbers.
  assert.equal(
    (await db.get("SELECT value FROM meta WHERE key = 'schema_version'")).value,
    SQLITE_SCHEMA_VERSION,
  );
  assert.equal((await db.get('PRAGMA user_version')).user_version, SQLITE_SCHEMA_VERSION);
  assert.equal(SQLITE_SCHEMA_VERSION, SCHEMA_VERSION);

  // ④ `meta.data_epoch += 1`: every host history is now stale (§13.6), so
  //    `needs_resync(host) := hosts.data_epoch < meta.data_epoch` is true for the
  //    hosts that get registered from now on.
  assert.equal((await db.get(`SELECT value FROM meta WHERE key = '${DATA_EPOCH_KEY}'`)).value, 1);

  // ⑤ the two partition columns exist — `hosts` was rebuilt, not patched.
  const hostsColumns = (await db.all('PRAGMA table_info(hosts)')).map((row) => row.name);
  assert.ok(hostsColumns.includes('slot'), 'hosts.slot exists (the reason hosts is in the wipe list)');
  assert.ok(hostsColumns.includes('data_epoch'), 'hosts.data_epoch exists (the resync predicate)');
  const partColumns = (await db.all('PRAGMA table_info(parts)')).map((row) => row.name);
  assert.ok(partColumns.includes('host_slot'), 'parts.host_slot exists');

  // ⑥ `hosts_slot` is a **partial** unique index: real slots are unique, SLOT_NONE
  //    (-1) repeats. Asserted through the pragma, not the DDL text.
  const hostsIndexes = await db.all('PRAGMA index_list(hosts)');
  const slotIndex = hostsIndexes.find((row) => row.name === 'hosts_slot');
  assert.ok(slotIndex, 'hosts_slot exists');
  assert.equal(Number(slotIndex.partial), 1, 'hosts_slot is partial (`WHERE slot >= 0`)');
  assert.equal(Number(slotIndex.unique), 1, 'and unique where it applies');
  await db.run("INSERT INTO hosts (host_id, slot, doc) VALUES ('a', -1, '{}'), ('b', -1, '{}')");
  await assert.rejects(
    async () => db.run("INSERT INTO hosts (host_id, slot, doc) VALUES ('c', 0, '{}'), ('d', 0, '{}')"),
    /UNIQUE constraint failed: hosts\.slot/,
    'a second host may not take an assigned slot',
  );

  // ⑦ the search side exists, empty. `parts_fts` is absent **from the migration
  //    SQL** (asserted at the top of this suite); once `open()` has probed, this
  //    build is FTS5-capable, so the table exists and is empty.
  for (const table of SEARCH_TABLES) {
    assert.equal(Number((await db.get(`SELECT count(*) AS n FROM ${table}`)).n), 0, `${table} starts empty`);
  }
  assert.equal(
    (await db.get("SELECT name FROM sqlite_master WHERE name = 'parts_fts'")).name,
    'parts_fts',
    'open() creates parts_fts after the probe (T618); the migration does not',
  );
  assert.equal(Number((await db.get('SELECT count(*) AS n FROM parts_fts')).n), 0, 'and it starts empty');
  // `search_sessions` is not seeded: the working set comes from `enumerateAll()`.
  assert.equal(Number((await db.get('SELECT count(*) AS n FROM search_sessions')).n), 0);

  // ⑧ usable immediately, and a second open does not rebuild (nor bump the epoch).
  await storage.for(HOST0).commitEvents([put('sessions', 'ses_new', sessionDoc(1, { id: 'ses_new' }))], 1);
  assert.equal((await storage.for(HOST0).scan('sessions')).length, 1);
  await storage.close();

  const second = await opened(file);
  assert.equal((await second.for(HOST0).scan('sessions')).length, 1, 'a current file is never wiped twice');
  assert.equal(
    Number((await second.executor.get(`SELECT value FROM meta WHERE key = '${DATA_EPOCH_KEY}'`)).value),
    1,
    'the epoch does not move on a plain open',
  );
  await second.close();

  // ⑨ idempotence of the DDL path itself: a third open is still a no-op, and
  //    `applySchema()` twice on a live v4 file throws nothing (§5.0).
  const third = await opened(file);
  await applySchema(third.executor);
  await applySchema(third.executor);
  assert.equal((await third.for(HOST0).scan('sessions')).length, 1);
  assert.equal((await third.executor.get('PRAGMA user_version')).user_version, SQLITE_SCHEMA_VERSION);
  await third.close();
});

/* ===================================== 9c. offline v4 → v5 (additive, no wipe) */

/**
 * A **v4** database: every v4 table, no v5 vector table, `user_version = 4`.
 *
 * Built from the current DDL and then the two v5-only tables are dropped — that
 * is exactly a v4 file, because v5 added only those two tables (no column, no
 * index, no change to any existing table). Seeded with live rows in every layer
 * a mistaken wipe would destroy.
 */
function buildV4Database(file) {
  const driver = new NodeSqlExecutor({ path: file, pragmas: false });
  driver.exec(buildSchemaSql());
  driver.exec('DROP TABLE IF EXISTS part_vectors; DROP TABLE IF EXISTS session_vector;');

  driver.run(
    "INSERT INTO sessions (storage_key, host_id, id, updated_at, status, doc) VALUES ('h1:ses_1','h1','ses_1','2026-12-01','idle','{}')",
  );
  for (let i = 0; i < 30; i += 1) {
    driver.run(
      `INSERT INTO messages (storage_key, host_id, id, session_id, created_at, seq, doc)
       VALUES ('h1:msg_${i}','h1','msg_${i}','ses_1','2026-12-01',${i},'{}')`,
    );
    driver.run(
      `INSERT INTO parts (storage_key, host_id, id, message_id, session_id, part_seq, identity_key, text, doc)
       VALUES ('h1:prt_${i}','h1','prt_${i}','msg_${i}','ses_1',0,NULL,'text ${i}','{}')`,
    );
  }
  driver.run("INSERT INTO keys VALUES ('k1','cipher:v4:wrapped')");
  driver.run("INSERT INTO hosts (host_id, slot, data_epoch, doc) VALUES ('h1', 0, 1, '{}')");
  driver.run("INSERT INTO meta VALUES ('schema_version', 4)");
  driver.run("INSERT INTO meta VALUES ('data_epoch', 1)");
  driver.run("INSERT INTO meta VALUES ('device_id', 'dev_v4')");
  driver.exec('PRAGMA user_version = 4');
  driver.close();
}

test('sqlite: a v4 file gains the two vector tables additively — no row lost, no epoch bump', async () => {
  const file = freshPath();
  buildV4Database(file);

  // It really is a v4 file: the two v5 tables are absent before `open()`.
  const before = new NodeSqlExecutor({ path: file, pragmas: false });
  assert.equal(
    Number(
      before.get(
        "SELECT count(*) AS n FROM sqlite_master WHERE name IN ('part_vectors','session_vector')",
      ).n,
    ),
    0,
    'a v4 file has no vector tables yet',
  );
  assert.equal(before.get('PRAGMA user_version').user_version, 4);
  const messagesBefore = Number(before.get('SELECT count(*) AS n FROM messages').n);
  const partsBefore = Number(before.get('SELECT count(*) AS n FROM parts').n);
  before.close();
  assert.equal(messagesBefore, 30, 'the fixture really holds dozens of rows');

  // `open()` must take the **additive** path for a v4 file (applySchema), not the
  // wipe ladder: only v2/v3 need a destructive rebuild.
  const storage = await opened(file);
  const db = storage.executor;

  // ① nothing was wiped: the rows are exactly the rows that were there.
  assert.equal(Number((await db.get('SELECT count(*) AS n FROM messages')).n), messagesBefore);
  assert.equal(Number((await db.get('SELECT count(*) AS n FROM parts')).n), partsBefore);
  assert.equal((await db.get('SELECT doc FROM keys WHERE key_id = ?', ['k1'])).doc, 'cipher:v4:wrapped');
  assert.equal((await db.get("SELECT value FROM meta WHERE key = 'device_id'")).value, 'dev_v4');

  // ② the two new tables exist and start empty.
  for (const table of VECTOR_TABLES) {
    assert.equal(Number((await db.get(`SELECT count(*) AS n FROM ${table}`)).n), 0, `${table} created empty`);
  }

  // ③ both version carriers are at the shared number.
  assert.equal(
    (await db.get("SELECT value FROM meta WHERE key = 'schema_version'")).value,
    SQLITE_SCHEMA_VERSION,
  );
  assert.equal((await db.get('PRAGMA user_version')).user_version, SQLITE_SCHEMA_VERSION);

  // ④ add-only means the resync epoch did not move (a wipe would have bumped it).
  assert.equal(Number((await db.get("SELECT value FROM meta WHERE key = 'data_epoch'")).value), 1);
  await storage.close();

  // ⑤ a second open also keeps every row — guards against the ladder re-running
  //    the wipe because a stamp drifted.
  const again = await opened(file);
  assert.equal(Number((await again.executor.get('SELECT count(*) AS n FROM messages')).n), messagesBefore);
  assert.equal((await again.executor.get('PRAGMA user_version')).user_version, SQLITE_SCHEMA_VERSION);
  await again.close();
});

test('sqlite: a v3 file whose version stamp is missing is recognised by shape, not treated as fresh', async () => {
  // P0-1, the failure this card exists to keep closed: a v3 `hosts` table has no
  // `slot` column, and `schema.sql` may not ALTER it. If an unstamped v3 file were
  // taken for fresh, `applySchema()` would throw `no such column: slot` on *every*
  // open — an app that never starts. The shape probe turns that into one wipe.
  const file = freshPath();
  buildV3Database(file);

  const unstamp = new NodeSqlExecutor({ path: file, pragmas: false });
  unstamp.run("DELETE FROM meta WHERE key = 'schema_version'");
  unstamp.exec('PRAGMA user_version = 0');
  unstamp.close();

  const storage = await opened(file);
  assert.equal((await storage.executor.get('PRAGMA user_version')).user_version, SQLITE_SCHEMA_VERSION);
  assert.equal(
    (await storage.executor.get("SELECT value FROM meta WHERE key = 'schema_version'")).value,
    SQLITE_SCHEMA_VERSION,
    'the stamp is written back',
  );
  const hostsColumns = (await storage.executor.all('PRAGMA table_info(hosts)')).map((row) => row.name);
  assert.ok(hostsColumns.includes('slot'), 'hosts was rebuilt at v4+, not left at v3');
  assert.equal(Number((await storage.executor.get('SELECT count(*) AS n FROM sessions')).n), 0, 'and it wiped');
  // The rebuild recreates the *current* DDL, so the two v5 vector tables exist
  // (empty) even though this file started at v3.
  for (const table of VECTOR_TABLES) {
    assert.equal(Number((await storage.executor.get(`SELECT count(*) AS n FROM ${table}`)).n), 0, `${table} exists, empty`);
  }
  await storage.close();
});

test('sqlite: autoMigrate:false on a v3 file names migrate-v3-v4.sql, not the v2 script', async () => {
  const file = freshPath();
  buildV3Database(file);
  const storage = new SqliteStorage({
    executor: new NodeSqlExecutor({ path: file }),
    now,
    autoMigrate: false,
  });
  await assert.rejects(storage.open(scope), /migrate-v3-v4\.sql/);
  await assert.rejects(storage.open(scope), /schema v3/);
  // And it left the v3 file alone: no half-migrated shape.
  const probe = new NodeSqlExecutor({ path: file, pragmas: false });
  assert.equal((await probe.get('PRAGMA user_version')).user_version, 3);
  assert.equal(Number((await probe.get('SELECT count(*) AS n FROM sessions')).n), 1, 'nothing was wiped');
  probe.close();
});

/* ======================================================= 10. transaction atomicity */

test('sqlite: a rejected commitEvents leaves neither data nor cursor', async () => {
  const storage = await opened(':memory:');
  const view = storage.for(HOST0);
  await view.commitEvents([put('sessions', 'ses_1', sessionDoc(1))], 1);

  await assert.rejects(
    view.commitEvents(
      [put('sessions', 'ses_2', sessionDoc(2)), { store: 'sessions', key: 'ses_3', op: 'put' }],
      2,
    ),
    /without a document/,
  );

  assert.deepEqual(ids(await view.scan('sessions')), ['ses_1'], 'the batch rolled back');
  assert.equal((await view.getCursor()).persisted_seq, 1, 'the cursor did not move');

  await assert.rejects(view.commitEvents([], -1), /non-negative integer/);
  await assert.rejects(view.commitEvents([], 1.5), /non-negative integer/);
  await storage.close();
});

/* ============================================================= 11. surface parity */

test('sqlite: storage_key / host_id conventions match the other two implementations', async () => {
  const storage = await opened(':memory:');
  const view = storage.for(HOST0);
  await view.put('sessions', [sessionDoc(1, { id: 'ses_1' })]);
  await view.put('user_prefs', [{ scope_key: 'global', theme: 'dark' }]);
  await view.commitEvents([], 3);

  const row = await view.get('sessions', 'ses_1');
  assert.equal(row.storage_key, `${HOST0}:ses_1`);
  assert.equal(row.host_id, HOST0);
  assert.equal(row.id, 'ses_1', 'the protocol key stays raw');

  const pref = await view.get('user_prefs', 'global');
  assert.equal(pref.host_id, undefined, 'user_prefs is account-wide');
  assert.equal(pref.storage_key, undefined);

  const [cursorRow] = await view.scan('stream_cursors');
  assert.equal(cursorRow.storage_key, HOST0, 'the cursor key is the host, no colon');
  assert.equal(cursorRow.stream_id, 'global');

  assert.equal(KEY_PATHS.sessions, 'storage_key');
  assert.equal(KEY_PATHS.stream_cursors, 'storage_key');
  const cursorColumns = (await storage.executor.all('PRAGMA table_info(stream_cursors)')).map((row) => row.name);
  assert.ok(cursorColumns.includes('storage_key'), 'the cursor is keyed by host, not by business key');
  await storage.close();
});

/* ================================================== 12. statement cache (T631b) */

test('executor: the statement cache is keyed by SQL, bounded at 64, and dropped on close', async () => {
  // T631b: `prepare()` was ~5–7 µs of every `run`/`get`/`all`, which on a 64 µs
  // single-row `put('parts')` was the difference between +25 % and the 5 % gate.
  // The cache is keyed by the SQL text: the same text is compiled once, however
  // many times it is executed.
  const executor = new NodeSqlExecutor({ path: ':memory:' });
  executor.exec('CREATE TABLE t (a INTEGER, b TEXT)');

  executor.run('INSERT INTO t (a, b) VALUES (?, ?)', [1, 'one']);
  executor.run('INSERT INTO t (a, b) VALUES (?, ?)', [2, 'two']);
  assert.equal(executor.statementCacheSize, 1, 'one entry for two runs of the same text');

  executor.all('SELECT a FROM t ORDER BY a');
  assert.equal(executor.statementCacheSize, 2, 'a second text is a second entry');

  // 100 distinct texts: the cache must stop at 64 and keep serving correctly.
  for (let i = 0; i < 100; i += 1) executor.all(`SELECT ${i} AS n`);
  assert.equal(executor.statementCacheSize, 64, 'bounded: 100 texts, 64 entries');
  assert.equal(Number(executor.get('SELECT 99 AS n').n), 99, 'the newest text is still served');

  executor.close();
  assert.equal(
    executor.statementCacheSize,
    0,
    'close() drops the cache: no statement outlives the connection',
  );
});

test('executor: a cached statement never serves a stale schema after a table is rebuilt', async () => {
  // The card's schema scenario, with the real driver: compile, use, DROP, rebuild
  // with an extra column and different rows, then run the SAME text again. The
  // answer must come from the new table (SQLite recompiles a v2 statement on a
  // schema-cookie change; where a build instead surfaces SQLITE_SCHEMA the
  // retry in `#withSchemaHealing` covers it — the test below drives that path).
  const executor = new NodeSqlExecutor({ path: ':memory:' });
  executor.exec('CREATE TABLE t (a INTEGER, b TEXT)');
  executor.run('INSERT INTO t (a, b) VALUES (?, ?)', [1, 'before']);
  assert.equal(executor.all('SELECT a FROM t').length, 1);

  executor.exec('DROP TABLE t');
  executor.exec('CREATE TABLE t (a INTEGER, b TEXT, c TEXT)');
  executor.run('INSERT INTO t (a, b) VALUES (?, ?)', [2, 'after']);

  const rows = executor.all('SELECT a, b FROM t').map((row) => ({ ...row }));
  assert.deepEqual(
    rows,
    [{ a: 2, b: 'after' }],
    'the rebuilt table, not the rows from before the DROP',
  );

  const viaGet = executor.get('SELECT b FROM t WHERE a = ?', [2]);
  assert.equal(viaGet.b, 'after');
  executor.close();
});

test('executor: a schema-change error clears the cache and retries exactly once', async () => {
  const executor = new NodeSqlExecutor({ path: ':memory:' });
  executor.exec('CREATE TABLE t (a INTEGER)');
  executor.run('INSERT INTO t (a) VALUES (?)', [1]);
  assert.equal(executor.statementCacheSize, 1);

  // Drop the table under the compiled statement: the first attempt throws
  // `no such table` (a schema-change class), the retry is compiled fresh and
  // fails the same way because the table is really gone — so the caller sees the
  // original error, and the stale entry is provably gone.
  executor.exec('DROP TABLE t');
  assert.throws(() => executor.run('INSERT INTO t (a) VALUES (?)', [2]), /no such table: t/);
  assert.equal(executor.statementCacheSize, 0, 'the stale entry was discarded before the retry');

  // Put the table back: the same text now works, i.e. nothing was left poisoned.
  executor.exec('CREATE TABLE t (a INTEGER)');
  executor.run('INSERT INTO t (a) VALUES (?)', [3]);
  assert.equal(Number(executor.all('SELECT a FROM t')[0].a), 3);

  // Control: a business error is NOT a schema change, so the cache is untouched
  // (the healing must not become a "clear everything on any failure").
  executor.exec('CREATE TABLE u (a INTEGER PRIMARY KEY)');
  executor.run('INSERT INTO u (a) VALUES (?)', [1]);
  const before = executor.statementCacheSize;
  assert.throws(() => executor.run('INSERT INTO u (a) VALUES (?)', [1]), /UNIQUE|constraint/i);
  assert.equal(executor.statementCacheSize, before, 'a constraint error leaves the cache alone');
  executor.close();
});
