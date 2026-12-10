#!/usr/bin/env node
/**
 * `parts.identity_key` — materialised on the write path, merged instead of
 * throwing (design §3.7.1 / §3.10, ADR-0037 r4/r5, ADR-0043).
 *
 *   node packages/nini-client-data/scripts/part-identity.test.mjs
 *
 * Before this slice the unique+sparse index existed but **nothing wrote it**, so
 * "one bubble, two rows of the same text" (a live `prt_*` part and the
 * historical `oc_*` / `<message_id>:<n>` row for the same logical part) still
 * inserted twice. These cases pin the write path:
 *
 *   1. identity is recomputed from the protocol (`message_id` + type /
 *      `tool.call_id` / file ref), never from `id`;
 *   2. two ids for one identity collapse into **one row**, the first arrival
 *      keeps its `id`, and the loser is parked in `alias_ids`;
 *   3. a `tool` part without a `call_id` gets **no** identity — two of them stay
 *      two rows and are counted as degraded (never collapsed, never dropped);
 *   4. both write paths do this: `put()` and `commitEvents()` (events are the
 *      main `parts` producer);
 *   5. memory, IndexedDB and SQLite behave identically — IndexedDB through the
 *      real chained read-then-write inside one transaction with the double
 *      enforcing the unique index, SQLite through one UPSERT whose
 *      `ON CONFLICT(identity_key)` clause writes the merge (it never writes
 *      `id`/`storage_key`, which is how "the first arrival keeps its id" is a
 *      SQL guarantee rather than a convention).
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';

import { buildPackageWithSqlite, loadSqlitePackage } from './_build-sqlite.mjs';
import { createFakeIndexedDB } from './fake-indexeddb.mjs';
import { NOW, scope } from './contract.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

const outDir = buildPackageWithSqlite();
const {
  HOST0,
  IndexedDbStorage,
  MemoryStorage,
  NodeSqlExecutor,
  SqliteStorage,
  mergePartIdentity,
  partIdentityKey,
} = await loadSqlitePackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

/** A `parts` row shaped like the projection writes it (no `ordinal`: not protocol). */
const part = (id, overrides = {}) => ({
  id,
  account_id: 'acc_1',
  rev: 1,
  server_seq: 1,
  deleted: 0,
  updated_at: NOW,
  message_id: 'msg_1',
  session_id: 'ses_1',
  type: 'text',
  text: '',
  ...overrides,
});

const put = (store, key, doc) => ({ store, key, op: 'put', doc });

/**
 * One storage of each implementation. Every case runs against both: the merge
 * lives in two files (memory / IndexedDB) and drift between them is exactly how
 * a "single source of truth" stops being one.
 */
function implementations() {
  const memory = new MemoryStorage({ now: () => NOW });
  const indexeddb = new IndexedDbStorage({
    factory: createFakeIndexedDB(),
    databaseName: 'part-identity',
    now: () => NOW,
  });
  const sqlite = new SqliteStorage({
    executor: new NodeSqlExecutor({ path: ':memory:' }),
    now: () => NOW,
  });
  return [
    ['memory', memory],
    ['indexeddb', indexeddb],
    ['sqlite', sqlite],
  ];
}

async function withStorage(run) {
  for (const [label, base] of implementations()) {
    await base.open(scope);
    try {
      await run(label, base, base.for(HOST0));
    } finally {
      await base.close();
    }
  }
}

/* ------------------------------------------------------------- the key itself */

test('partIdentityKey reads the protocol fields, never the id', () => {
  const key = (doc) => partIdentityKey(HOST0, doc);

  assert.equal(
    key(part('prt_01JABC', { type: 'text' })),
    'h:host0\u0000m:msg_1\u0000t:text',
    'text: message + type',
  );
  assert.equal(key(part('prt_1', { type: 'reasoning' })), 'h:host0\u0000m:msg_1\u0000t:reasoning');
  assert.equal(
    key(part('prt_2', { type: 'tool', tool: { call_id: 'call_00_jJ8', name: 'bash' } })),
    'h:host0\u0000m:msg_1\u0000c:call_00_jJ8',
    'tool: message + call_id',
  );
  assert.equal(
    key(part('prt_3', { type: 'file', state: { path: '/tmp/a.png' } })),
    'h:host0\u0000m:msg_1\u0000o:/tmp/a.png',
    'file: message + path',
  );
  assert.equal(
    key(part('prt_4', { type: 'file', state: { name: 'a.png' } })),
    'h:host0\u0000m:msg_1\u0000o:a.png',
    'file: falls back to name',
  );
  assert.equal(
    key(part('prt_5', { type: 'file' })),
    'h:host0\u0000m:msg_1\u0000o:prt_5',
    'file: falls back to the id only as the last resort',
  );

  // The degraded branches: no identity at all, so the row is unique by `_id`.
  assert.equal(key(part('prt_6', { type: 'tool', tool: 'bash' })), null, 'a tool *name* is not a call id');
  assert.equal(key(part('prt_7', { type: 'tool', tool: { name: 'bash' } })), null, 'no call_id → null');
  assert.equal(key(part('prt_8', { type: 'tool', tool: { call_id: '' } })), null, 'empty call_id → null');
  assert.equal(key(part('prt_9', { message_id: '' })), null, 'no message → null');
  assert.equal(key(part('prt_10', { type: 'unknown' })), null, 'unknown type → null');

  // Two hosts never collide: the key is host-prefixed.
  assert.notEqual(
    partIdentityKey('host1', part('prt_a', { type: 'text' })),
    partIdentityKey('host2', part('prt_a', { type: 'text' })),
  );
  // Two ids never collide either: identity is not the id.
  assert.equal(
    key(part('prt_a', { type: 'text' })),
    key(part('oc_msg_1:0', { type: 'text' })),
    'the same logical part under two ids has one identity',
  );
});

test('mergePartIdentity keeps the existing id, the longer text, and the loser as an alias', () => {
  const existing = part('prt_01JABC', { text: 'he', tool: { call_id: 'c1' }, state: { status: 'running' } });
  const incoming = part('oc_msg_1:0', { text: 'hello world', state: null, tool: null, rev: 7 });
  const merged = mergePartIdentity(existing, incoming, 'h:host0\u0000m:msg_1\u0000t:text');

  assert.equal(merged.id, 'prt_01JABC', 'the primary key never flips');
  assert.equal(merged.text, 'hello world', 'the longer text wins');
  assert.equal(merged.rev, 7, 'the newer row carries the counters');
  assert.deepEqual(merged.state, { status: 'running' }, 'a null does not erase state');
  assert.deepEqual(merged.tool, { call_id: 'c1' }, 'a null does not erase tool');
  assert.deepEqual(merged.alias_ids, ['oc_msg_1:0']);

  // Idempotent: merging the same duplicate twice does not grow the alias list.
  const again = mergePartIdentity(merged, incoming, 'h:host0\u0000m:msg_1\u0000t:text');
  assert.deepEqual(again.alias_ids, ['oc_msg_1:0']);
  // A shorter snapshot never truncates a longer streamed text.
  const shorter = mergePartIdentity(
    part('prt_x', { text: 'hello world' }),
    part('oc_x:0', { text: 'hello' }),
    'k',
  );
  assert.equal(shorter.text, 'hello world');
});

/* ------------------------------------------------------- ① one identity, one row */

test('two ids for one identity collapse into one row; the first id stays and the loser becomes an alias', async () => {
  await withStorage(async (label, base, view) => {
    // first arrival: the live part (a streaming `prt_*` id)
    await view.put('parts', [part('prt_01JABC', { text: 'hello wor' })]);
    const first = await view.get('parts', 'prt_01JABC');
    assert.equal(
      first.identity_key,
      'h:host0\u0000m:msg_1\u0000t:text',
      `${label}: the key is materialised on write`,
    );

    // second arrival: the historical row for the same part, different id
    await view.commitEvents([put('parts', 'oc_msg_1:0', part('oc_msg_1:0', { text: 'hello world', rev: 2 }))], 2);

    const rows = await view.scan('parts');
    assert.equal(rows.length, 1, `${label}: one bubble → one row`);
    assert.equal(rows[0].id, 'prt_01JABC', `${label}: the first arrival keeps the id`);
    assert.equal(rows[0].storage_key, 'host0:prt_01JABC', `${label}: same physical key`);
    assert.equal(rows[0].text, 'hello world', `${label}: the longer text wins`);
    assert.deepEqual(rows[0].alias_ids, ['oc_msg_1:0'], `${label}: the loser id is remembered`);
    assert.equal(
      rows[0].identity_key,
      'h:host0\u0000m:msg_1\u0000t:text',
      `${label}: the surviving row owns the identity`,
    );

    assert.deepEqual(
      {
        part_identity_degraded_total: base.stats.part_identity_degraded_total,
        part_identity_merged_total: base.stats.part_identity_merged_total,
      },
      { part_identity_degraded_total: 0, part_identity_merged_total: 1 },
      `${label}: the merge is counted`,
    );

    // The row lives under the surviving id only; `alias_ids` is the record of
    // the other one (resolving it to this row is `local-collection`'s job).
    assert.equal(await view.get('parts', 'oc_msg_1:0'), undefined, `${label}: no second row`);
    assert.equal(await view.count('parts'), 1, `${label}: one row holds the identity`);
  });
});

test('a text part and a reasoning part of one message stay two rows (identity carries the type)', async () => {
  await withStorage(async (label, base, view) => {
    await view.put('parts', [
      part('prt_t', { type: 'text', text: 'answer' }),
      part('prt_r', { type: 'reasoning', text: 'thinking' }),
    ]);
    assert.equal(await view.count('parts'), 2, `${label}: text and reasoning never merge`);
    assert.equal(base.stats.part_identity_merged_total, 0, `${label}: nothing collided`);
  });
});

test('a later update under the surviving id keeps the alias history', async () => {
  await withStorage(async (label, base, view) => {
    await view.put('parts', [part('prt_live', { text: 'hel' })]);
    await view.put('parts', [part('oc_msg_1:0', { text: 'hello' })]);
    assert.deepEqual((await view.get('parts', 'prt_live')).alias_ids, ['oc_msg_1:0'], `${label}: merged`);

    // A streamed update by the surviving id: the new text applies, the alias
    // record must survive (otherwise one `part.updated` erases the evidence).
    await view.put('parts', [part('prt_live', { text: 'hello world', rev: 5 })]);
    const row = await view.get('parts', 'prt_live');
    assert.equal(row.text, 'hello world', `${label}: an update still updates`);
    assert.equal(row.rev, 5);
    assert.deepEqual(row.alias_ids, ['oc_msg_1:0'], `${label}: aliases are not dropped`);
    assert.equal(await view.count('parts'), 1);
    assert.equal(base.stats.part_identity_merged_total, 1, `${label}: an update is not a merge`);
  });
});

/* ------------------------------------------------------------- ② degraded tool */

test('a tool part without a call_id is not written to the index and is counted, never collapsed', async () => {
  await withStorage(async (label, base, view) => {
    await view.put('parts', [
      // Two parallel tool calls in one message, both missing `call_id`: the
      // `call_id ?? ''` bug would merge them and drop a call from the UI.
      part('prt_a', { type: 'tool', tool: { name: 'bash' }, text: '' }),
      part('prt_b', { type: 'tool', tool: 'bash', text: '' }),
      part('prt_c', { type: 'tool', tool: { call_id: '' }, text: '' }),
    ]);

    const rows = await view.scan('parts');
    assert.equal(rows.length, 3, `${label}: three calls → three rows (no collapse)`);
    for (const row of rows) {
      assert.equal('identity_key' in row, false, `${label}: sparse means the field is absent, not ''`);
    }
    assert.equal(base.stats.part_identity_degraded_total, 3, `${label}: every degraded row is counted`);
    assert.equal(base.stats.part_identity_merged_total, 0, `${label}: a degrade is not a merge`);
    assert.equal(await view.count('parts'), 3);

    // With a `call_id` the same type *does* get an identity, and two different
    // calls stay two rows.
    await view.put('parts', [
      part('prt_d', { type: 'tool', tool: { call_id: 'call_1' } }),
      part('prt_e', { type: 'tool', tool: { call_id: 'call_2' } }),
    ]);
    const toolRows = (await view.scan('parts')).filter((row) => row.identity_key !== undefined);
    assert.deepEqual(
      toolRows.map((row) => row.identity_key),
      ['h:host0\u0000m:msg_1\u0000c:call_1', 'h:host0\u0000m:msg_1\u0000c:call_2'],
      `${label}: one identity per tool call`,
    );
  });
});

/* ------------------------------------------------- both write paths, one batch */

test('a duplicate inside one commitEvents batch merges too (never trips the unique index)', async () => {
  await withStorage(async (label, base, view) => {
    await view.commitEvents(
      [
        put('parts', 'oc_msg_1:0', part('oc_msg_1:0', { text: 'hi' })),
        put('parts', 'prt_live', part('prt_live', { text: 'hi there' })),
      ],
      1,
    );
    const rows = await view.scan('parts');
    assert.equal(rows.length, 1, `${label}: same identity in one batch → one row`);
    assert.equal(rows[0].id, 'oc_msg_1:0', `${label}: the first write in the batch wins`);
    assert.equal(rows[0].text, 'hi there', `${label}: the longer text wins`);
    assert.deepEqual(rows[0].alias_ids, ['prt_live'], `${label}: the loser id is kept`);
    assert.equal(base.stats.part_identity_merged_total, 1, `${label}: counted once`);
  });
});

test('the index is fed, not empty: every persisted row carries its identity_key', async () => {
  const factory = createFakeIndexedDB();
  const name = 'part-identity-index';
  const base = new IndexedDbStorage({ factory, databaseName: name, now: () => NOW });
  await base.open(scope);
  const view = base.for(HOST0);
  await view.put('parts', [
    part('prt_t', { type: 'text', text: 'a' }),
    part('prt_r', { type: 'reasoning', text: 'b' }),
  ]);

  const schema = factory.inspect(name);
  const index = schema.stores.parts.indexes.find((entry) => entry.name === 'identity_key');
  assert.ok(index, 'parts.identity_key exists');
  assert.equal(index.unique, true, 'unique');
  assert.equal(index.sparse, true, 'sparse — a row without identity is simply not indexed');

  // §3.7.1 exit criterion: `countDistinct(identity_key) == count(*)`.
  const keys = schema.stores.parts.docs.map((doc) => doc.identity_key);
  assert.equal(keys.length, 2, 'two persisted rows');
  assert.equal(keys.filter((key) => typeof key === 'string').length, 2, 'both rows are indexed');
  assert.equal(new Set(keys).size, keys.length, 'distinct identities');

  // A row with no identity must be absent from the index, not indexed as ''.
  await view.put('parts', [part('prt_x', { type: 'tool', tool: 'bash' })]);
  const degraded = factory
    .inspect(name)
    .stores.parts.docs.find((doc) => doc.id === 'prt_x');
  assert.equal('identity_key' in degraded, false, 'no empty-string key, the field is absent');
  await base.close();
});
