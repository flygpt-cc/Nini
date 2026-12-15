#!/usr/bin/env node
/**
 * `SqliteStorage` predicate pushdown — the proof that the read-path change is a
 * **performance** change and not a semantic one.
 *
 *   node packages/nini-client-data/scripts/storage-sqlite-pushdown.test.mjs
 *
 * `#scan` / `#count` used to read the whole host partition (`WHERE host_id = ?`)
 * and filter in JS, so `loadSession` read all 120k parts to return 599. Now the
 * `equals` keys that are *materialised copies of a document field* become SQL
 * predicates, which turns that read into `parts_host_session (host_id=?,
 * session_id=?)`.
 *
 * Three independent things are asserted here:
 *
 *   1. **Equivalence.** For every query below — `equals` single- and multi-key,
 *      a non-materialised field, a derived column, an `equals` on `null`, a
 *      `prefix`, `limit` 0 / 2, `includeDeleted` — the pushed-down result, the
 *      forced JS-only result (`pushdown: false`) and an **independent oracle**
 *      (all rows + a second implementation of the `ScanQuery` rules) are
 *      element-wise equal, in the same order. `scan` and `count` both.
 *   2. **The statement.** A recording executor shows exactly which predicates
 *      reached SQL: the materialised ones did, the derived/non-column/`null`/
 *      `prefix` ones did not, no `LIMIT` ever appears, and `parts` keeps its
 *      `ORDER BY`.
 *   3. **The plan.** `EXPLAIN QUERY PLAN` on the *captured* statement (not a
 *      hand-written paraphrase) reports `USING INDEX parts_host_session` /
 *      `messages_host_session_created`; the same read with `pushdown: false`
 *      reports no `session_id` at all — the full-partition scan this slice
 *      removed. The fixture has **no** `ANALYZE` stats, on purpose: that is the
 *      state a real database is in (`schema.sql` never analyzes) and the state
 *      in which the planner needs the explicit `INDEXED BY`.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';

import { buildPackageWithSqlite, loadSqlitePackage } from './_build-sqlite.mjs';
import { NOW, scope } from './contract.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

const outDir = buildPackageWithSqlite();
const { HOST0, KEY_PATHS, NodeSqlExecutor, SqliteStorage } = await loadSqlitePackage(outDir);

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nini-pushdown-'));
const dbPath = path.join(tmp, 'pushdown.db');
const now = () => NOW;

test.after(() => {
  rmSync(outDir, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

/* ------------------------------------------------------------------- seed */

const T1 = '2026-12-10T00:00:01.000Z';
const T2 = '2026-12-10T00:00:02.000Z';
const T3 = '2026-12-10T00:00:03.000Z';

function base(extra) {
  return { account_id: 'acc_1', rev: 1, server_seq: 1, deleted: 0, updated_at: NOW, ...extra };
}

const sessions = [
  base({ id: 'ses_a', title: 'hello', status: 'idle', agent_id: 'agent_1', pinned_at: null, updated_at: T1 }),
  base({ id: 'ses_b', title: 'hello', status: 'running', agent_id: 'agent_2', pinned_at: T2, updated_at: T2 }),
  base({ id: 'ses_c', title: 'other', status: 'idle', agent_id: 'agent_1', pinned_at: null, updated_at: T3 }),
  // A tombstone: `includeDeleted` must still decide it, and no pushdown may
  // resurrect it.
  base({ id: 'ses_dead', title: 'hello', status: 'idle', agent_id: 'agent_1', pinned_at: null, deleted: 1 }),
];

const message = (id, sessionId, seq, createdAt, deleted = 0) =>
  base({ id, session_id: sessionId, role: 'user', seq, created_at: createdAt, deleted });

const messages = [
  message('msg_a1', 'ses_a', 1, T1),
  message('msg_a2', 'ses_a', 2, T2),
  message('msg_a3', 'ses_a', 3, T3),
  message('msg_merge', 'ses_a', 4, T3),
  message('msg_ord', 'ses_a', 5, T3),
  message('msg_a_dead', 'ses_a', 6, T3, 1),
  message('msg_b1', 'ses_b', 1, T1),
  message('msg_b2', 'ses_b', 2, T2),
  message('msg_c1', 'ses_c', 1, T1),
];

const part = (id, messageId, sessionId, extra = {}) =>
  base({ id, message_id: messageId, session_id: sessionId, type: 'text', text: `text of ${id}`, ...extra });

const parts = [
  part('prt_a1', 'msg_a1', 'ses_a'),
  part('prt_a1r', 'msg_a1', 'ses_a', { type: 'reasoning', text: 'thinking' }),
  part('prt_a2', 'msg_a2', 'ses_a'),
  part('prt_a2t', 'msg_a2', 'ses_a', {
    type: 'tool',
    text: null,
    tool: { call_id: 'call_1', name: 'bash' },
    state: { ok: true },
  }),
  part('prt_a3', 'msg_a3', 'ses_a'),
  // Two ids, one identity (`message + type`) → the second merges into the
  // first: `alias_ids` lives in the column, never in the document.
  part('oc_merge', 'msg_merge', 'ses_a', { text: 'short' }),
  part('prt_merge', 'msg_merge', 'ses_a', { text: 'a much longer text' }),
  // Part ids of the `<message>:<n>` shape — different types, so they stay two
  // rows: the SQL order must put `:2` before `:10` (`part_seq`, not text order).
  part('msg_ord:2', 'msg_ord', 'ses_a'),
  part('msg_ord:10', 'msg_ord', 'ses_a', { type: 'reasoning', text: 'second half' }),
  // A `file` part's identity falls back to its own id, so this tombstone gets a
  // key of its own and cannot merge into the text rows above.
  base({ id: 'prt_dead', message_id: 'msg_merge', session_id: 'ses_a', type: 'file', deleted: 1 }),
  part('prt_b1', 'msg_b1', 'ses_b'),
  part('prt_c1', 'msg_c1', 'ses_c'),
];

const turns = [base({ message_id: 'msg_a1', session_id: 'ses_a', started_at: T1 })];
const permissions = [
  base({ id: 'perm_1', session_id: 'ses_a', status: 'pending', expires_at: T2 }),
  base({ id: 'perm_2', session_id: 'ses_a', status: 'granted', expires_at: T3 }),
  base({ id: 'perm_3', session_id: 'ses_b', status: 'pending', expires_at: T1 }),
];
const queueItems = [
  base({ id: 'q_1', session_id: 'ses_a', position: 1 }),
  base({ id: 'q_2', session_id: 'ses_a', position: 2 }),
  base({ id: 'q_3', session_id: 'ses_b', position: 1 }),
];
const history = [
  base({ session_id: 'ses_a', snapshot_seq: 7 }),
  base({ session_id: 'ses_b', snapshot_seq: 8 }),
];
const drafts = [base({ session_id: 'ses_a', text: 'draft' })];
const outbox = [
  base({ client_request_id: 'req_1', session_id: 'ses_a', status: 'pending', next_retry_at: T2 }),
  base({ client_request_id: 'req_2', session_id: 'ses_b', status: 'acked', next_retry_at: T3 }),
];
const userActions = [base({ id: 'act_1', kind: 'pin', created_at: T1 })];
const mismatches = [base({ id: 'mis_1', store: 'parts', entity_id: 'prt_a1', created_at: T2 })];

const seedStorage = new SqliteStorage({ executor: new NodeSqlExecutor({ path: dbPath }), now });
await seedStorage.open(scope);
{
  const view = seedStorage.for(HOST0);
  await view.put('sessions', sessions);
  await view.put('messages', messages);
  await view.put('parts', parts);
  await view.put('turns', turns);
  await view.put('permissions', permissions);
  await view.put('queue_items', queueItems);
  await view.put('history', history);
  await view.put('drafts', drafts);
  await view.put('outbox', outbox);
  await view.put('user_actions', userActions);
  await view.put('mismatches', mismatches);

  // A second host, so `host_id = ?` is load-bearing rather than decorative.
  const zView = seedStorage.for('host1');
  await zView.put('sessions', [base({ id: 'ses_z', title: 'hello', status: 'idle', agent_id: 'agent_1', pinned_at: null })]);
  await zView.put('messages', [message('msg_z1', 'ses_z', 1, T1)]);
  await zView.put('parts', [part('prt_z1', 'msg_z1', 'ses_z')]);
}
await seedStorage.close();

/* ------------------------------------------------------------- the readers */

/**
 * An executor that records the read statements it forwards, so a test can say
 * *which predicates reached SQL* instead of trusting the TypeScript.
 *
 * Only `SELECT` is recorded: the schema DDL would drown the assertion, and the
 * storage never issues `EXPLAIN` itself.
 */
function recording(executor) {
  const selects = [];
  const wrap = {
    exec: (sql) => executor.exec(sql),
    get: (sql, params) => {
      if (/^\s*SELECT/i.test(sql)) selects.push({ sql, params: [...(params ?? [])] });
      return executor.get(sql, params);
    },
    all: (sql, params) => {
      if (/^\s*SELECT/i.test(sql)) selects.push({ sql, params: [...(params ?? [])] });
      return executor.all(sql, params);
    },
    run: (sql, params) => executor.run(sql, params),
    begin: () => executor.begin(),
    commit: () => executor.commit(),
    rollback: () => executor.rollback(),
  };
  return { selects, executor: wrap, raw: executor };
}

/** Two readers over the same file: the new path and the old one. */
function reader(pushdown) {
  const db = new NodeSqlExecutor({ path: dbPath });
  const rec = recording(db);
  const storage = new SqliteStorage({ executor: rec.executor, now, pushdown });
  return { storage, selects: rec.selects, db, rec };
}

const newReader = reader(true);
const oldReader = reader(false);
await newReader.storage.open(scope);
await oldReader.storage.open(scope);
const pushed = newReader.storage.for(HOST0);
const jsOnly = oldReader.storage.for(HOST0);

test.after(async () => {
  await newReader.storage.close();
  await oldReader.storage.close();
  newReader.db.close();
  oldReader.db.close();
});

/** The one SELECT a call issued, with its binds. */
async function capture(run, selects = newReader.selects) {
  const before = selects.length;
  const value = await run();
  const issued = selects.slice(before);
  assert.equal(issued.length, 1, 'one scan must issue exactly one read statement');
  return { ...issued[0], value };
}

/* ---------------------------------------------------------------- oracle */

/**
 * The `ScanQuery` rules, written a second time. Deliberately **not**
 * `matchesQuery`: an oracle that imports the code under test can only prove the
 * code agrees with itself.
 */
function referenceFilter(rows, keyPath, query) {
  const physicalPrefix = query?.prefix === undefined ? undefined : `${HOST0}:${query.prefix}`;
  let out = rows.filter((row) => (query?.includeDeleted ? true : row.deleted !== 1));
  if (query?.equals) {
    for (const [field, value] of Object.entries(query.equals)) {
      out = out.filter((row) => row[field] === value);
    }
  }
  if (physicalPrefix !== undefined) {
    out = out.filter(
      (row) => typeof row[keyPath] === 'string' && row[keyPath].startsWith(physicalPrefix),
    );
  }
  return out;
}

const where = (store, query) => `${store} ${JSON.stringify(query ?? null)}`;

async function assertEquivalentToBoth(store, query) {
  const keyPath = KEY_PATHS[store];
  // Every row of this host, tombstones included: the oracle's input.
  const all = await jsOnly.scan(store, { includeDeleted: true });
  const filtered = referenceFilter(all, keyPath, query);
  const expected = query?.limit === undefined ? filtered : filtered.slice(0, query.limit);

  const pushedRows = await pushed.scan(store, query);
  const jsOnlyRows = await jsOnly.scan(store, query);
  const at = where(store, query);

  assert.deepEqual(jsOnlyRows, expected, `JS-only scan differs from the oracle: ${at}`);
  assert.deepEqual(pushedRows, expected, `pushed-down scan differs from the oracle: ${at}`);
  assert.deepEqual(pushedRows, jsOnlyRows, `pushdown changed the result: ${at}`);

  // `count` has no `limit` (§ScanQuery): same filter, no slice.
  const pushedCount = await pushed.count(store, query);
  const jsOnlyCount = await jsOnly.count(store, query);
  assert.equal(pushedCount, filtered.length, `pushed-down count differs from the oracle: ${at}`);
  assert.equal(jsOnlyCount, filtered.length, `JS-only count differs from the oracle: ${at}`);

  return { rows: pushedRows, count: pushedCount };
}

/* ============================================ 1. equivalence, store by store */

test('pushdown: `parts` reads are identical to JS-only filtering and to the oracle', async () => {
  const cases = [
    undefined,
    { equals: { session_id: 'ses_a' } },
    { equals: { session_id: 'ses_a', message_id: 'msg_a1' } },
    { equals: { id: 'prt_a1' } },
    { equals: { session_id: 'ses_a', type: 'text' } },
    { equals: { session_id: 'ses_a', part_seq: 1 } },
    { equals: { session_id: 'ses_a', text: 'text of prt_a1' } },
    { equals: { session_id: 'ses_a', alias_ids: 'prt_merge' } },
    { equals: { session_id: null } },
    { equals: { session_id: 'ses_a' }, limit: 2 },
    { equals: { session_id: 'ses_a' }, limit: 0 },
    { equals: { session_id: 'ses_a' }, includeDeleted: true },
    { prefix: 'prt_' },
    { includeDeleted: true },
  ];
  for (const query of cases) await assertEquivalentToBoth('parts', query);
});

test('pushdown: `messages` reads are identical to JS-only filtering and to the oracle', async () => {
  const cases = [
    undefined,
    { equals: { session_id: 'ses_b' } },
    { equals: { session_id: 'ses_b', seq: 2 } },
    { equals: { created_at: T1 } },
    { equals: { id: 'msg_a1' } },
    { equals: { session_id: 'ses_a' }, limit: 1 },
    { prefix: 'msg_' },
    { equals: { session_id: 'ses_a' }, includeDeleted: true },
    { includeDeleted: true, limit: 3 },
  ];
  for (const query of cases) await assertEquivalentToBoth('messages', query);
});

test('pushdown: `sessions` reads are identical to JS-only filtering and to the oracle', async () => {
  const cases = [
    undefined,
    { equals: { status: 'idle' } },
    { equals: { status: 'idle', agent_id: 'agent_1' } },
    { equals: { updated_at: T2 } },
    { equals: { title: 'hello' } },
    { equals: { pinned_at: null } },
    { equals: { pinned_at: T2 } },
    { equals: { status: 'idle' }, includeDeleted: true },
    { limit: 2 },
  ];
  for (const query of cases) await assertEquivalentToBoth('sessions', query);
});

test('pushdown: the other session-scoped stores behave the same way', async () => {
  const cases = [
    ['turns', { equals: { session_id: 'ses_a' } }],
    ['turns', { equals: { message_id: 'msg_a1', started_at: T1 } }],
    ['permissions', { equals: { session_id: 'ses_a', status: 'pending' } }],
    ['permissions', { equals: { session_id: 'ses_b' } }],
    ['queue_items', { equals: { session_id: 'ses_a', position: 2 } }],
    ['queue_items', { equals: { session_id: 'ses_a' } }],
    ['history', { equals: { session_id: 'ses_a' } }],
    ['history', { equals: { snapshot_seq: 8 } }],
    ['drafts', { equals: { session_id: 'ses_a' } }],
    // The three stores that carry `host_id` but keep their own primary key.
    ['outbox', { equals: { session_id: 'ses_a' } }],
    ['outbox', { equals: { status: 'acked' } }],
    ['user_actions', { equals: { kind: 'pin' } }],
    ['mismatches', { equals: { store: 'parts' } }],
    ['mismatches', { equals: { store: 'parts', entity_id: 'prt_a1' } }],
  ];
  for (const [store, query] of cases) await assertEquivalentToBoth(store, query);
});

/* ================================================ 2. what reached the SQL */

const PARTS_ORDER = 'ORDER BY message_id, part_seq IS NULL, part_seq, id';

test('pushdown: the materialised predicates reach SQL and the derived ones do not', async () => {
  const partsA = await capture(() => pushed.scan('parts', { equals: { session_id: 'ses_a' } }));
  assert.ok(
    partsA.sql.includes(' WHERE host_id = ? AND session_id = ?'),
    `host + session must be the WHERE clause: ${partsA.sql}`,
  );
  assert.ok(partsA.sql.includes(PARTS_ORDER), `parts keeps its SQL order: ${partsA.sql}`);
  assert.ok(
    partsA.sql.includes(`FROM parts INDEXED BY parts_host_session WHERE`),
    `the session index is pinned, not left to the planner: ${partsA.sql}`,
  );
  assert.deepEqual(partsA.params, [HOST0, 'ses_a']);

  // The SQL order is still the transcript order: `:2` before `:10`.
  const ordered = partsA.value.filter((doc) => doc.message_id === 'msg_ord').map((doc) => doc.id);
  assert.deepEqual(ordered, ['msg_ord:2', 'msg_ord:10']);

  const messagesB = await capture(() => pushed.scan('messages', { equals: { session_id: 'ses_b' } }));
  assert.ok(messagesB.sql.includes(' WHERE host_id = ? AND session_id = ?'), messagesB.sql);
  assert.ok(!messagesB.sql.includes('ORDER BY'), 'only `parts` orders in SQL');
  assert.deepEqual(messagesB.params, [HOST0, 'ses_b']);

  // A multi-key `equals` on columns pushes both.
  const multi = await capture(() =>
    pushed.scan('messages', { equals: { session_id: 'ses_b', seq: 2 } }),
  );
  assert.ok(multi.sql.includes('host_id = ? AND session_id = ? AND seq = ?'), multi.sql);
  assert.deepEqual(multi.params, [HOST0, 'ses_b', 2]);

  // `count` pushes the same predicates, otherwise it stays a full partition scan.
  const counted = await capture(() => pushed.count('parts', { equals: { session_id: 'ses_a' } }));
  assert.ok(counted.sql.includes(' WHERE host_id = ? AND session_id = ?'), counted.sql);
  assert.equal(counted.value, 8);
});

test('pushdown: nothing that is not a verbatim doc column becomes a predicate', async () => {
  // `type` lives in `doc` only.
  const notAColumn = await capture(() =>
    pushed.scan('parts', { equals: { session_id: 'ses_a', type: 'text' } }),
  );
  assert.ok(!notAColumn.sql.includes('type = ?'), `type is not a column: ${notAColumn.sql}`);

  // `part_seq` is derived from `message_id` + `id` and is not a doc field.
  const derived = await capture(() => pushed.scan('parts', { equals: { part_seq: 1 } }));
  assert.ok(!derived.sql.includes('part_seq = ?'), `part_seq is derived: ${derived.sql}`);
  assert.deepEqual(derived.value, [], 'no hydrated document carries `part_seq`');

  // `alias_ids`: newline string in the column, array in the document.
  const alias = await capture(() => pushed.scan('parts', { equals: { alias_ids: 'prt_merge' } }));
  assert.ok(!alias.sql.includes('alias_ids = ?'), `alias_ids changes shape: ${alias.sql}`);

  // `text` is written by the merge, not copied from the arriving document.
  const mergeOwned = await capture(() => pushed.scan('parts', { equals: { text: 'short' } }));
  assert.ok(!mergeOwned.sql.includes('text = ?'), `the merge owns text: ${mergeOwned.sql}`);

  // `= NULL` is never true in SQL, while `doc[field] === null` can be.
  const nullEq = await capture(() => pushed.scan('sessions', { equals: { pinned_at: null } }));
  assert.ok(!nullEq.sql.includes('pinned_at'), `null equals stays in JS: ${nullEq.sql}`);
  assert.deepEqual(nullEq.value.map((doc) => doc.id).sort(), ['ses_a', 'ses_c']);

  // `prefix` is a key-range question; JS `startsWith` is case-sensitive and
  // LIKE is not, so it stays in JS rather than becoming a weaker SQL filter.
  const prefixed = await capture(() => pushed.scan('parts', { prefix: 'prt_' }));
  assert.ok(!/LIKE|GLOB/i.test(prefixed.sql), `prefix stays in JS: ${prefixed.sql}`);
  assert.ok(prefixed.sql.includes(' WHERE host_id = ?'), prefixed.sql);
  assert.ok(!prefixed.sql.includes('INDEXED BY'), 'the hint is only for a session range');

  // No predicate at all → the pre-change statement, unchanged (and no hint).
  const bare = await capture(() => pushed.scan('parts'));
  assert.ok(bare.sql.endsWith(`WHERE host_id = ? ${PARTS_ORDER}`), bare.sql);
  const bareMessages = await capture(() => pushed.scan('messages'));
  assert.ok(bareMessages.sql.endsWith('WHERE host_id = ?'), bareMessages.sql);

  // `pushdown: false` restores the old SQL byte for byte.
  const old = await capture(() => jsOnly.scan('parts', { equals: { session_id: 'ses_a' } }), oldReader.selects);
  assert.ok(old.sql.endsWith(`WHERE host_id = ? ${PARTS_ORDER}`), old.sql);
});

test('pushdown: no LIMIT and no OFFSET is ever pushed into SQL', async () => {
  for (const run of [
    () => pushed.scan('parts', { equals: { session_id: 'ses_a' }, limit: 2 }),
    () => pushed.scan('messages', { limit: 1 }),
    () => pushed.scan('sessions', { equals: { status: 'idle' }, limit: 1 }),
  ]) {
    const issued = await capture(run);
    assert.ok(
      !/\bLIMIT\b|\bOFFSET\b/i.test(issued.sql),
      `the slice is applied after the JS filter: ${issued.sql}`,
    );
  }
});

/* ============================================== 3. the plan the storage uses */

/** `EXPLAIN QUERY PLAN` of the **captured** statement, one line per step. */
function planOf(sql, params, db = newReader.db) {
  return db
    .all(`EXPLAIN QUERY PLAN ${sql}`, params)
    .map((row) => String(row.detail))
    .join(' | ');
}

test('pushdown: a session read searches the host+session index, not the partition', async () => {
  // Evidence that the plan below is the *un-analyzed* one: no stats exist.
  assert.equal(
    newReader.db.get("SELECT count(*) AS n FROM sqlite_master WHERE name = 'sqlite_stat1'").n,
    0,
    'the fixture must be in the same state as a real database: no ANALYZE',
  );

  const partsScan = await capture(() => pushed.scan('parts', { equals: { session_id: 'ses_a' } }));
  const partsPlan = planOf(partsScan.sql, partsScan.params);
  assert.match(partsPlan, /USING (COVERING )?INDEX parts_host_session/, partsPlan);

  const messagesScan = await capture(() => pushed.scan('messages', { equals: { session_id: 'ses_b' } }));
  const messagesPlan = planOf(messagesScan.sql, messagesScan.params);
  // Either `messages_host_session_*` index is the same `(host_id, session_id)`
  // range — which of the two the planner picks is not load-bearing, so the
  // assertion is on the pair the plan must pin. (It picks `_seq` here; the
  // benchmark's parts probe sees `_created` because that statement orders.)
  assert.match(
    messagesPlan,
    /USING (COVERING )?INDEX messages_host_session_(created|seq) \(host_id=\? AND session_id=\?\)/,
    messagesPlan,
  );

  // The old read (`pushdown: false`) never mentions the session at all: the
  // engine hands every row of the host partition to JS — the cost this slice
  // removed (120k rows for 599 on the benchmark corpus).
  const old = await capture(
    () => jsOnly.scan('parts', { equals: { session_id: 'ses_a' } }),
    oldReader.selects,
  );
  const oldPlan = planOf(old.sql, old.params, oldReader.db);
  assert.doesNotMatch(oldPlan, /session_id=\?/, oldPlan);

  // Both returned the same rows — the difference is how many the engine read.
  assert.deepEqual(old.value, partsScan.value);
});

/* ================================================ 4. `loadSession` end to end */

test('pushdown: loadSession returns the same bundle as JS-only filtering', async () => {
  for (const id of ['ses_a', 'ses_b', 'ses_c', 'ses_missing']) {
    assert.deepEqual(await pushed.loadSession(id), await jsOnly.loadSession(id), `loadSession(${id})`);
  }
  const bundle = await pushed.loadSession('ses_a');
  assert.equal(bundle.messages.length, 5, 'non-deleted messages of ses_a');
  assert.deepEqual(
    bundle.parts.map((doc) => doc.id),
    ['prt_a1', 'prt_a1r', 'prt_a2', 'prt_a2t', 'prt_a3', 'oc_merge', 'msg_ord:2', 'msg_ord:10'],
  );
  // The merged row: one id owns it, the other is an alias.
  const merged = bundle.parts.filter((doc) => doc.message_id === 'msg_merge' && doc.type === 'text');
  assert.equal(merged.length, 1);
  assert.equal(merged[0].id, 'oc_merge');
  assert.deepEqual(merged[0].alias_ids, ['prt_merge']);
});


test('T989: loadSession sends one session-scoped parts/messages read each (indexed, no extra hop)', async () => {
  const before = newReader.selects.length;
  const bundle = await pushed.loadSession('ses_a');
  const issued = newReader.selects.slice(before);
  const partsStatements = issued.filter((statement) => /\bFROM parts\b/.test(statement.sql));
  const messageStatements = issued.filter((statement) => /\bFROM messages\b/.test(statement.sql));
  assert.equal(partsStatements.length, 1, 'exactly one parts read');
  assert.equal(messageStatements.length, 1, 'exactly one messages read');
  assert.ok(
    partsStatements[0].sql.includes(
      'FROM parts INDEXED BY parts_host_session WHERE host_id = ? AND session_id = ?',
    ),
    partsStatements[0].sql,
  );
  assert.ok(
    messageStatements[0].sql.includes(' WHERE host_id = ? AND session_id = ?'),
    messageStatements[0].sql,
  );
  assert.deepEqual(partsStatements[0].params, [HOST0, 'ses_a']);
  assert.deepEqual(messageStatements[0].params, [HOST0, 'ses_a']);
  assert.match(
    planOf(partsStatements[0].sql, partsStatements[0].params),
    /USING (COVERING )?INDEX parts_host_session/,
  );
  assert.equal(issued.length, 5, '5 read statements: session + messages + parts + runtime + history');
  assert.ok(bundle);
});
