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

import { buildPackageWithSqlite, loadSqlitePackage } from './_build-sqlite.mjs';
import { buildMigrateV2ToV3Sql, buildSchemaSql, sqliteDir } from './emit-sql-assets.mjs';
import { NOW, messageDoc, partDoc, runStorageContract, scope, sessionDoc } from './contract.mjs';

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
  SCHEMA_SQL,
  MIGRATE_V2_V3_BODY,
  MIGRATE_V2_V3_SQL,
  PRAGMAS,
  SQLITE_SCHEMA_VERSION,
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

test('sqlite: schema.sql materialises exactly the 22 stores and 26 indexes (18 IDB + 8 host)', async () => {
  const storage = await opened(':memory:');
  const db = storage.executor;

  const tables = (await db.all(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  )).map((row) => row.name);
  assert.deepEqual(tables, [...STORE_NAMES].sort(), 'one table per STORE_NAME, nothing extra');

  const indexes = await db.all(
    "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  );
  assert.equal(
    indexes.length,
    26,
    '18 host-prefixed IDB read indexes + parts.identity_key + 8 SQLite-only host indexes',
  );

  const unique = indexes.filter((row) => /^CREATE UNIQUE INDEX/i.test(String(row.sql))).map((row) => row.name);
  assert.deepEqual(unique, ['parts_identity_key'], 'identity_key is the only UNIQUE index');

  for (const index of indexes) {
    if (index.name === 'parts_identity_key') {
      assert.match(String(index.sql), /ON parts\(identity_key\)/, 'unique on the identity column');
      continue;
    }
    // Every read index is host-prefixed: one host never scans another's rows.
    assert.match(
      String(index.sql),
      /\(\s*host_id\s*,/,
      `${index.name} must start with host_id — got: ${index.sql}`,
    );
  }

  const partColumns = (await db.all('PRAGMA table_info(parts)')).map((row) => row.name);
  for (const column of ['part_seq', 'identity_key', 'text', 'state', 'tool', 'alias_ids']) {
    assert.ok(partColumns.includes(column), `parts.${column} is a column`);
  }
  assert.equal((await db.get("SELECT value FROM meta WHERE key = 'schema_version'")).value, 3);
  assert.equal((await db.get('PRAGMA user_version')).user_version, SQLITE_SCHEMA_VERSION);
  await storage.close();
});

test('sqlite: every host-scoped store without an IDB index has its host index', async () => {
  // The eight SQLite-only indexes (schema.sql header): leading `host_id`, no
  // IndexedDB counterpart. Asserted through `PRAGMA index_list(<table>)` so a
  // typo in the DDL cannot silently leave a table unindexed again.
  const storage = await opened(':memory:');
  const db = storage.executor;
  const expected = {
    session_runtime: 'session_runtime_host_session',
    history: 'history_host_session',
    drafts: 'drafts_host_session',
    read_cursors: 'read_cursors_host_session',
    scroll_anchors: 'scroll_anchors_host_anchor',
    favorites: 'favorites_host_session_created',
    recent_sessions: 'recent_sessions_host_opened',
    user_actions: 'user_actions_host_kind_created',
  };
  for (const [table, index] of Object.entries(expected)) {
    const names = (await db.all(`PRAGMA index_list(${table})`)).map((row) => row.name);
    assert.ok(names.includes(index), `${table} must have ${index} — got: ${names.join(', ') || 'none'}`);
  }
  await storage.close();
});

test('sqlite: applySchema() runs twice without throwing (every statement is IF NOT EXISTS)', async () => {
  // `applySchema()` is `open()`'s whole DDL path and runs on every open. A
  // non-idempotent statement would make the *second* open throw — the trap this
  // test exists to keep closed.
  const executor = new NodeSqlExecutor({ path: freshPath() });
  await applySchema(executor);
  await applySchema(executor);

  const indexes = await executor.all(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'",
  );
  assert.equal(indexes.length, 26, 'a second run neither duplicates nor drops an index');
  assert.equal(
    (await executor.get("SELECT value FROM meta WHERE key = 'schema_version'")).value,
    3,
    'the version is still the number 3',
  );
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

  // No pragma *statement* in the shared DDL: the browser VFS (opfs-sahpool) does
  // not support WAL, so one here would be a platform branch in the one artefact
  // every platform runs. `PRAGMA user_version` stays, but only in the migration.
  const schemaFile = readFileSync(path.join(sqliteDir, 'schema.sql'), 'utf8');
  const statementsOf = (sql) =>
    sql
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('--'));
  for (const [what, sql] of [
    ['schema.sql', schemaFile],
    ['SCHEMA_SQL', SCHEMA_SQL],
  ]) {
    assert.equal(
      statementsOf(sql).some((line) => /^pragma\b/i.test(line)),
      false,
      `${what} must contain no pragma statement`,
    );
  }
  const migratePragmas = MIGRATE_V2_V3_BODY.match(/PRAGMA[^;]*/gi) ?? [];
  assert.deepEqual(
    migratePragmas.map((pragma) => pragma.trim().toUpperCase()),
    ['PRAGMA USER_VERSION = 3'],
    'user_version is the only pragma, and it is a stored value',
  );
  // Pragmas live with the executor, one list per VFS.
  assert.deepEqual(PRAGMAS.file, [
    'PRAGMA journal_mode = WAL',
    'PRAGMA synchronous = NORMAL',
    'PRAGMA busy_timeout = 5000',
  ]);
  assert.deepEqual(PRAGMAS.memory, ['PRAGMA busy_timeout = 5000']);
  for (const store of STORE_NAMES) {
    const rebuilt = !['keys', 'meta', 'user_prefs', 'projects', 'hosts'].includes(store);
    assert.equal(
      MIGRATE_V2_V3_SQL.includes(`DROP TABLE IF EXISTS ${store};`),
      rebuilt,
      rebuilt ? `${store} is rebuilt` : `${store} is retained`,
    );
  }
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
  assert.deepEqual({ ...storage.stats }, {
    part_identity_degraded_total: 0,
    part_identity_merged_total: 1,
  });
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
    3,
    'the schema version is the number 3, the same as IndexedDB',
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

test('sqlite: a v2 file is rebuilt to v3, keeping keys/meta/user_prefs/projects', async () => {
  const file = freshPath();
  buildV2Database(file);

  // `open()` runs the rebuild (autoMigrate defaults to true) — the same wipe the
  // IndexedDB v3 upgrade performs, because the v2 key path is the raw id.
  const storage = await opened(file);
  const db = storage.executor;

  for (const store of ['sessions', 'messages', 'parts']) {
    assert.equal(Number((await db.get(`SELECT count(*) AS n FROM ${store}`)).n), 0, `${store} rebuilt empty`);
  }
  for (const store of ['keys', 'user_prefs', 'projects']) {
    assert.equal(Number((await db.get(`SELECT count(*) AS n FROM ${store}`)).n), 1, `${store} preserved`);
  }
  assert.equal((await db.get("SELECT value FROM meta WHERE key = 'schema_version'")).value, 3);
  assert.equal((await db.get('PRAGMA user_version')).user_version, 3);
  const columns = (await db.all('PRAGMA table_info(sessions)')).map((row) => row.name);
  assert.ok(columns.includes('storage_key'), 'the v3 key path is in place');

  // Usable immediately, and the second open is a no-op.
  await storage.for(HOST0).put('sessions', [sessionDoc(1)]);
  assert.equal((await storage.for(HOST0).scan('sessions')).length, 1);
  await storage.close();
  const again = await opened(file);
  assert.equal((await again.for(HOST0).scan('sessions')).length, 1);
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
