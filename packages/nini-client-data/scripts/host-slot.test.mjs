#!/usr/bin/env node
/**
 * `host_slot` resolution — the slot registry, the write-path cache, and the
 * statement budget (`T622`, design §5.1.1 / §7.2 / §13.6).
 *
 *   node packages/nini-client-data/scripts/host-slot.test.mjs
 *
 * The card has one hard gate and it is not "does search work" but **"is the
 * write path still free"**. So the tests are ordered by that:
 *
 *   1. **statements** — a `put('parts', 500 rows)` for a host whose slot is
 *      already resolved must send exactly the statements it sent before v4
 *      (one identity probe + one INSERT). No per-row `SELECT`, no second
 *      transaction, no per-batch re-resolution. This is the test the whole card
 *      exists for; the numbers in the assertions were measured on HEAD `eeb0580`
 *      *before* the resolver landed (see the comment on the test).
 *   2. **allocation** — first host 0, second 1, third 2; the allocator lives in
 *      `hosts` and the number never moves.
 *   3. **degradation** — a full slot space gives `SLOT_NONE` (`-1`), the business
 *      row is still written, the host is still listed, and the event fires
 *      (C15: a failed index must never fail a write).
 *   4. **invalidation** — `deleteHost` / `wipeScope` / `noteHostSlot` are the
 *      only ways the cached number can change, and each is asserted.
 *   5. **the constraint** — `parts.host_slot` is `NOT NULL` and `applySchema()`
 *      is still idempotent (it runs on every `open()`).
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';

import { buildPackageWithSqlite, loadSqlitePackage } from './_build-sqlite.mjs';
import { countStatements } from './emit-sql-assets.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

const outDir = buildPackageWithSqlite();
const {
  MAX_SLOTS,
  SLOT_NONE,
  HostRegistry,
  NodeSqlExecutor,
  SqliteStorage,
  applySchema,
  createNodeSqliteStorage,
  SCHEMA_SQL,
} = await loadSqlitePackage(outDir);

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nini-host-slot-'));
let fileCounter = 0;
const freshPath = () => path.join(tmp, `db-${(fileCounter += 1)}.db`);
const NOW = '2026-12-10T00:00:00.000Z';
const now = () => NOW;
const scope = { server_id: 'srv_slot', user_id: 'usr_slot', account_key: 'slot0001' };

test.after(() => {
  rmSync(outDir, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

/** One `text` part. `message_id` must differ per row or the identity merges them. */
const part = (id, messageId, extra = {}) => ({
  id,
  message_id: messageId,
  type: 'text',
  text: `text of ${id}`,
  ...extra,
});

const put = (store, key, doc) => ({ store, key, op: 'put', doc });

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
  const reset = () => {
    calls.exec.length = 0;
    calls.get.length = 0;
    calls.all.length = 0;
    calls.run.length = 0;
  };
  return { calls, executor: wrap, reset };
}

const opened = async (options = {}) => {
  const storage = new SqliteStorage({
    executor: new NodeSqlExecutor({ path: ':memory:' }),
    now,
    ...options,
  });
  await storage.open(scope);
  return storage;
};

/** Every statement that had to touch the allocator's table (`get` **and** `all`). */
const hostStatements = (calls) => ({
  selects: [...calls.get, ...calls.all].filter((sql) => /FROM hosts\b/.test(sql)).length,
  inserts: calls.run.filter((call) => /INSERT INTO hosts\b/.test(call.sql)).length,
});

const rawSlot = async (storage, host) =>
  (await storage.executor.get('SELECT slot FROM hosts WHERE host_id = ?', [host]))?.slot;

const rawPartSlots = async (storage, host) =>
  (
    await storage.executor.all('SELECT host_slot FROM parts WHERE host_id = ? ORDER BY storage_key', [
      host,
    ])
  ).map((row) => row.host_slot);

/* ============================ 1. the statement budget (the hard gate) */

test('slot: a warm host writes 500 rows in exactly the pre-v4 statement count', async () => {
  // Before the resolver existed, `put('parts', 500 rows)` for a host sent:
  //   1 × SELECT identity_key … IN (500 ids)   (`#accountIdentities`)
  //   1 × INSERT INTO parts (500 tuples)       (`#write`, chunked at 500)
  // = 2 statements. Measured on HEAD `eeb0580` (see the report): all=1, run=1.
  // The resolver must not add a single one of them: no per-row SELECT, no
  // per-batch `SELECT hosts` once the number is known.
  const driver = new NodeSqlExecutor({ path: ':memory:' });
  const { calls, executor, reset } = recording(driver);
  const storage = new SqliteStorage({ executor, now });
  await storage.open(scope);
  const view = storage.for('host0');

  // Cold: this one call pays for the allocation, and only this one.
  await view.put('parts', [part('oc_msg_cold:0', 'oc_msg_cold')]);
  assert.equal(await rawSlot(storage, 'host0'), 0, 'the cold write assigned slot 0');

  reset();
  const rows = Array.from({ length: 500 }, (_, n) =>
    part(`oc_msg_big_${n}:0`, `oc_msg_big_${n}`, { text: `text ${n}` }),
  );
  await view.put('parts', rows);

  assert.deepEqual(
    hostStatements(calls),
    { selects: 0, inserts: 0 },
    'a resolved host must not talk to `hosts` at all while writing parts',
  );
  assert.equal(calls.all.length, 1, 'exactly one identity probe, as before v4');
  assert.equal(calls.run.length, 1, 'exactly one INSERT, as before v4 (chunk = 500)');
  assert.match(calls.run[0].sql, /^INSERT INTO parts/, 'and it is the parts upsert');
  assert.equal(await view.count('parts'), 501, 'the batch landed');

  // A second batch is identical: the cache is not "warm once per open" magic.
  reset();
  await view.put(
    'parts',
    Array.from({ length: 500 }, (_, n) =>
      part(`oc_msg_more_${n}:0`, `oc_msg_more_${n}`, { text: `more ${n}` }),
    ),
  );
  assert.deepEqual(hostStatements(calls), { selects: 0, inserts: 0 }, 'second batch: still zero');
  assert.equal(calls.all.length + calls.run.length, 2, 'still 1 probe + 1 INSERT');
  await storage.close();
});

test('slot: the cold path is 4 statements once per host, never per row', async () => {
  const driver = new NodeSqlExecutor({ path: ':memory:' });
  const { calls, executor, reset } = recording(driver);
  const storage = new SqliteStorage({ executor, now });
  await storage.open(scope);
  const view = storage.for('host0');

  reset();
  await view.put('parts', [part('oc_msg_0:0', 'oc_msg_0')]);
  // SELECT slot (miss) → SELECT min free → INSERT INTO hosts → SELECT slot again
  assert.deepEqual(hostStatements(calls), { selects: 3, inserts: 1 }, 'one allocation, 4 statements');
  assert.equal(calls.run.filter((call) => /^INSERT INTO parts/.test(call.sql)).length, 1);

  reset();
  await view.put('parts', [part('oc_msg_1:0', 'oc_msg_1')]);
  assert.deepEqual(hostStatements(calls), { selects: 0, inserts: 0 }, 'and never again');
  await storage.close();
});

test('slot: one resolve per batch even when a store switch splits the batch', async () => {
  const driver = new NodeSqlExecutor({ path: ':memory:' });
  const { calls, executor, reset } = recording(driver);
  const storage = new SqliteStorage({ executor, now });
  await storage.open(scope);
  const view = storage.for('host0');

  // Cold batch: parts, a switch to sessions (flushes), parts again. Two `#write`
  // calls for `parts`, one host, therefore **one** allocation.
  reset();
  await view.commitEvents(
    [
      put('parts', 'oc_msg_a:0', part('oc_msg_a:0', 'oc_msg_a')),
      put('parts', 'oc_msg_b:0', part('oc_msg_b:0', 'oc_msg_b')),
      put('sessions', 'ses_a', { id: 'ses_a', updated_at: NOW }),
      put('parts', 'oc_msg_c:0', part('oc_msg_c:0', 'oc_msg_c')),
    ],
    1,
  );
  assert.deepEqual(hostStatements(calls), { selects: 3, inserts: 1 }, 'exactly one allocation');

  reset();
  await view.commitEvents(
    [
      put('parts', 'oc_msg_d:0', part('oc_msg_d:0', 'oc_msg_d')),
      put('sessions', 'ses_a', { id: 'ses_a', updated_at: NOW, title: 'x' }),
      put('parts', 'oc_msg_e:0', part('oc_msg_e:0', 'oc_msg_e')),
    ],
    2,
  );
  assert.deepEqual(hostStatements(calls), { selects: 0, inserts: 0 }, 'cached: no host statement at all');
  await storage.close();
});

/* ======================================= 2. allocation is 0, 1, 2, and sticks */

test('slot: hosts are numbered in registration order and the number is 0, not NULL', async () => {
  const storage = await opened();
  assert.equal(MAX_SLOTS, 1024, 'the design constant, exported for tests and the contract');
  assert.equal(SLOT_NONE, -1, 'SLOT_NONE is -1, never NULL');

  await storage.for('host0').commitEvents([put('parts', 'oc_m:0', part('oc_m:0', 'oc_m'))], 1);
  assert.deepEqual(await rawPartSlots(storage, 'host0'), [0], 'first host: host_slot = 0, not NULL');

  await storage.for('host1').commitEvents([put('parts', 'oc_n:0', part('oc_n:0', 'oc_n'))], 1);
  assert.deepEqual(await rawPartSlots(storage, 'host1'), [1], 'second host: 1');

  await storage.for('host2').commitEvents([put('parts', 'oc_o:0', part('oc_o:0', 'oc_o'))], 1);
  assert.deepEqual(await rawPartSlots(storage, 'host2'), [2], 'third host: 2');

  const hosts = await storage.executor.all('SELECT host_id, slot, data_epoch FROM hosts ORDER BY slot');
  assert.deepEqual(
    hosts.map((row) => [row.host_id, row.slot]),
    [
      ['host0', 0],
      ['host1', 1],
      ['host2', 2],
    ],
    'the registry carries the allocation, one row per host',
  );
  for (const row of hosts) assert.equal(row.data_epoch, 0, 'a new host starts at data_epoch 0 (§13.6)');
  await storage.close();
});

test('slot: the first commitEvents writes the *assigned* number, not the DEFAULT -1', async () => {
  // The `DEFAULT -1` on `parts.host_slot` must never be what makes a write pass:
  // if the resolver were unwired, every row would still land (with -1) and the
  // suite would stay green while search silently lost the whole host. So this
  // test pins the two facts a missing resolver cannot fake: the `hosts` row
  // exists, and the column holds the number that row carries.
  const storage = await opened();
  await storage
    .for('host0')
    .commitEvents([put('parts', 'oc_first:0', part('oc_first:0', 'oc_first'))], 1);

  const hosts = await storage.executor.all('SELECT host_id, slot FROM hosts ORDER BY slot');
  assert.deepEqual(
    hosts.map((row) => [row.host_id, row.slot]),
    [['host0', 0]],
    'a resolver that never ran would leave `hosts` empty and the row at DEFAULT -1',
  );
  const [row] = await storage.executor.all(
    'SELECT host_id, host_slot FROM parts WHERE host_id = ?',
    ['host0'],
  );
  assert.equal(row.host_slot, 0, 'the row carries the assigned slot');
  assert.notEqual(row.host_slot, SLOT_NONE, 'and not the DEFAULT -1 (that is the degradation path)');
  assert.equal(row.host_slot, hosts[0].slot, 'column, registry and cache agree on one number');
  assert.equal(storage.slotOf('host0'), 0);
  await storage.close();
});

test('slot: an already-assigned slot is never renumbered by a re-registration', async () => {
  const storage = await opened();
  const view = storage.for('host0');
  await view.commitEvents([put('parts', 'oc_m:0', part('oc_m:0', 'oc_m'))], 1);
  // Re-write the same part (same slot) and a new one: still 0.
  await view.commitEvents(
    [
      put('parts', 'oc_m:0', part('oc_m:0', 'oc_m', { text: 'longer text of oc_m:0' })),
      put('parts', 'oc_m:1', part('oc_m:1', 'oc_m_other')),
    ],
    2,
  );
  assert.deepEqual(await rawPartSlots(storage, 'host0'), [0, 0], 'both rows keep slot 0');
  assert.equal(await rawSlot(storage, 'host0'), 0);
  await storage.close();
});

/* ================================== 3. degradation: full space must not throw */

test('slot: a full slot space degrades to SLOT_NONE and the write still lands (C15)', async () => {
  const events = [];
  const storage = await opened({ maxSlots: 2, onHostSlotEvent: (event) => events.push(event) });

  for (const host of ['host0', 'host1', 'host2']) {
    // Each write must succeed; the third one simply cannot be indexed.
    await storage
      .for(host)
      .commitEvents([put('parts', `oc_${host}:0`, part(`oc_${host}:0`, `oc_${host}`))], 1);
  }

  assert.deepEqual(await rawPartSlots(storage, 'host0'), [0]);
  assert.deepEqual(await rawPartSlots(storage, 'host1'), [1]);
  assert.deepEqual(await rawPartSlots(storage, 'host2'), [SLOT_NONE], 'no slot left → -1, not an error');

  const third = await storage.for('host2').scan('parts');
  assert.equal(third.length, 1, 'the business row is readable: losing it would be worse than not indexing it');
  assert.equal(third[0].id, 'oc_host2:0');

  const unindexable = await storage.executor.get(
    'SELECT count(*) AS n FROM parts WHERE host_slot = -1',
  );
  assert.equal(unindexable.n, 1, 'D8 will count these rows: `host_slot = -1` is a real state');

  assert.deepEqual(events, [
    { type: 'host_slot_exhausted', host_id: 'host2', max_slots: 2 },
  ], 'the downgrade is observable — a silent one is the defect (§5.1.1)');

  // Sticky: a second write for the same host neither allocates nor re-events.
  await storage
    .for('host2')
    .commitEvents([put('parts', 'oc_host2:1', part('oc_host2:1', 'oc_host2_second'))], 2);
  assert.deepEqual(await rawPartSlots(storage, 'host2'), [SLOT_NONE, SLOT_NONE]);
  assert.equal(events.length, 1, 'still one event, not one per write');
  await storage.close();
});

test('slot: two SLOT_NONE hosts coexist — the unique index is partial', async () => {
  // `hosts_slot` is `WHERE slot >= 0`; without the predicate the second
  // unindexable host would collide with the first and `commitEvents` would throw.
  const storage = await opened({ maxSlots: 0 });
  await storage.for('host0').commitEvents([put('parts', 'oc_x:0', part('oc_x:0', 'oc_x'))], 1);
  await storage.for('host1').commitEvents([put('parts', 'oc_y:0', part('oc_y:0', 'oc_y'))], 1);

  const rows = await storage.executor.all('SELECT host_id, slot FROM hosts ORDER BY host_id');
  assert.deepEqual(
    rows.map((row) => [row.host_id, row.slot]),
    [
      ['host0', -1],
      ['host1', -1],
    ],
    'both hosts are registered as not-indexable, and neither insert failed',
  );
  assert.equal(await storage.for('host0').count('parts'), 1);
  assert.equal(await storage.for('host1').count('parts'), 1);
  await storage.close();
});

/* ============================================ 4. cache invalidation (the three) */

test('slot: put(hosts, {host_id}) no longer erases an assigned slot (the measured bug)', async () => {
  const storage = await opened();
  const view = storage.for('host0');
  await view.commitEvents([put('parts', 'oc_m:0', part('oc_m:0', 'oc_m'))], 1);
  assert.equal(await rawSlot(storage, 'host0'), 0);
  await storage.executor.run('UPDATE hosts SET data_epoch = 7 WHERE host_id = ?', ['host0']);

  // The generic upsert binds NULL for every column the document does not carry;
  // on HEAD that wrote `slot = NULL, data_epoch = NULL` and made the host look
  // unregistered again. `#upsertSql` now coalesces the allocator's columns.
  await view.put('hosts', [{ host_id: 'host0' }]);

  const row = await storage.executor.get('SELECT slot, data_epoch FROM hosts WHERE host_id = ?', [
    'host0',
  ]);
  assert.equal(row.slot, 0, 'the slot survives a re-registration');
  assert.equal(row.data_epoch, 7, 'so does the resync epoch');
  assert.deepEqual(await storage.hosts(), ['host0'], 'and the host is still listed');

  // …and the parts rows keep the same slot on the next write (cache + column).
  await view.commitEvents([put('parts', 'oc_m:1', part('oc_m:1', 'oc_m_second'))], 2);
  assert.deepEqual(await rawPartSlots(storage, 'host0'), [0, 0]);
  await storage.close();
});

test('slot: deleteHost drops the cached number and the next write re-allocates', async () => {
  const storage = await opened();
  await storage.for('host0').commitEvents([put('parts', 'oc_a:0', part('oc_a:0', 'oc_a'))], 1);
  await storage.for('host1').commitEvents([put('parts', 'oc_b:0', part('oc_b:0', 'oc_b'))], 1);
  assert.equal(storage.slotOf('host0'), 0);
  assert.equal(storage.slotOf('host1'), 1);

  await storage.deleteHost('host0');
  assert.equal(storage.slotOf('host0'), undefined, 'the cache is not allowed to outlive the row');
  assert.equal(await rawSlot(storage, 'host0'), undefined, 'the registry row is gone too');

  // Slot 0 is free again for this account, and host1 keeps its own number.
  await storage.for('host0').commitEvents([put('parts', 'oc_c:0', part('oc_c:0', 'oc_c'))], 1);
  assert.deepEqual(await rawPartSlots(storage, 'host0'), [0]);
  assert.deepEqual(await rawPartSlots(storage, 'host1'), [1]);
  assert.equal(storage.slotOf('host0'), 0);
  await storage.close();
});

test('slot: wipeScope clears the cache and the next write allocates from 0', async () => {
  const storage = await opened();
  await storage.for('host0').commitEvents([put('parts', 'oc_a:0', part('oc_a:0', 'oc_a'))], 1);
  await storage.for('host1').commitEvents([put('parts', 'oc_b:0', part('oc_b:0', 'oc_b'))], 1);

  await storage.wipeScope();
  assert.equal(storage.slotOf('host0'), undefined);
  assert.equal(storage.slotOf('host1'), undefined);
  assert.deepEqual(await storage.hosts(), [], 'the registry is wiped with the data');

  await storage.for('host1').commitEvents([put('parts', 'oc_c:0', part('oc_c:0', 'oc_c'))], 1);
  assert.deepEqual(await rawPartSlots(storage, 'host1'), [0], 'the freed space starts over');
  await storage.close();
});

test('slot: HostRegistry.register is the standalone allocator and refreshes the storage cache', async () => {
  const driver = new NodeSqlExecutor({ path: ':memory:' });
  const { calls, executor, reset } = recording(driver);
  const storage = new SqliteStorage({ executor, now });
  await storage.open(scope);

  const seen = [];
  const registry = new HostRegistry({
    executor,
    now,
    maxSlots: 1,
    // The documented wiring: the registry allocates, the adapter caches.
    onSlot: (host, slot) => {
      seen.push([host, slot]);
      storage.noteHostSlot(host, slot);
    },
  });

  assert.equal(await registry.register('host0'), 0, 'first host gets 0');
  assert.equal(storage.slotOf('host0'), 0, 'the storage cache was refreshed by the registry');
  assert.equal(await registry.register('host1'), SLOT_NONE, 'the space is full — no throw, no wrap');
  assert.equal(await registry.register('host0'), 0, 'and an assigned number is sticky');
  assert.deepEqual(seen, [
    ['host0', 0],
    ['host1', -1],
    ['host0', 0],
  ]);
  assert.deepEqual(registry.stats, { host_registered_total: 3, host_slot_exhausted_total: 1 });

  // The registry wrote the `hosts` row in its own transaction; the first
  // business write for host0 now costs zero allocator statements.
  reset();
  await storage.for('host0').put('parts', [part('oc_r:0', 'oc_r')]);
  assert.deepEqual(hostStatements(calls), { selects: 0, inserts: 0 }, 'registry → cache → free write');
  assert.deepEqual(await rawPartSlots(storage, 'host0'), [0]);
  await storage.close();
});

/* ================================================== 5. the constraint itself */

test('slot: parts.host_slot is NOT NULL and applySchema() is still idempotent', async () => {
  const executor = new NodeSqlExecutor({ path: freshPath() });
  await applySchema(executor);
  await applySchema(executor);

  const column = (await executor.all('PRAGMA table_info(parts)')).find((row) => row.name === 'host_slot');
  assert.ok(column, 'host_slot is a column');
  assert.equal(column.notnull, 1, 'parts.host_slot is NOT NULL — the resolver, not NULL, is the fallback');
  assert.equal(String(column.dflt_value), '-1', 'DEFAULT -1: SLOT_NONE, never NULL');

  // A bind of NULL is rejected by SQLite itself, not just by the write path.
  assert.throws(
    () =>
      executor.run('INSERT INTO parts (storage_key, host_id, host_slot, doc) VALUES (?, ?, ?, ?)', [
        'host0:x',
        'host0',
        null,
        '{}',
      ]),
    /NOT NULL|constraint/i,
    'the column enforces the contract even for hand-written SQL',
  );

  // `hosts.slot` deliberately stays nullable: NULL = "never registered" and -1 =
  // "registered, not indexable" are different states (§5.1.1), and a plain
  // `put('hosts', …)` binds NULL for it.
  const hostColumn = (await executor.all('PRAGMA table_info(hosts)')).find((row) => row.name === 'slot');
  assert.equal(hostColumn.notnull, 0, 'hosts.slot stays NULLable on purpose');

  const indexes = await executor.all(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'",
  );
  assert.equal(
    indexes.length,
    countStatements(SCHEMA_SQL).indexes,
    'the second applySchema() neither duplicated nor dropped an index',
  );
});

test('slot: a file-backed storage keeps the cached number across reopen', async () => {
  const dbPath = freshPath();
  const first = createNodeSqliteStorage({ path: dbPath, now });
  await first.open(scope);
  await first.for('host0').put('parts', [part('oc_f:0', 'oc_f')]);
  await first.close();

  const second = createNodeSqliteStorage({ path: dbPath, now });
  await second.open(scope);
  assert.equal(second.slotOf('host0'), undefined, 'the cache is per process, not persisted');
  const driver = second.executor;
  const before = Number((await driver.get('SELECT count(*) AS n FROM hosts'))?.n ?? 0);
  await second.for('host0').put('parts', [part('oc_f:1', 'oc_f_second')]);
  const after = Number((await driver.get('SELECT count(*) AS n FROM hosts'))?.n ?? 0);
  assert.equal(before, 1);
  assert.equal(after, 1, 'the reopen found the existing row instead of allocating a second slot');
  assert.deepEqual(
    (await driver.all('SELECT host_slot FROM parts WHERE host_id = ? ORDER BY storage_key', ['host0']))
      .map((row) => row.host_slot),
    [0, 0],
    'both rows carry the number the first process assigned',
  );
  await second.close();
});
