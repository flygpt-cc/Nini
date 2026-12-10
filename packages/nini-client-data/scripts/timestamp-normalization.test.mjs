#!/usr/bin/env node
/**
 * Canonical timestamps — `kernel/timestamps` and the three write paths (T623).
 *
 *   node packages/nini-client-data/scripts/timestamp-normalization.test.mjs
 *
 * The defect this pins (measured on HEAD `65a840a`): `sortMessages` compares
 * `created_at` with `compareStrings`, and `messages_host_session_created` is a
 * TEXT index, but nothing required `created_at` to be a canonical instant. An
 * epoch number, a local-time string and an ISO string could therefore coexist
 * and sort silently wrong — no throw, no log, and the index order disagreed
 * with the JS order.
 *
 * Four jobs:
 *   1. `normalizeTimestamp` — every accepted shape (Z / offset / epoch s / ms /
 *      Date / with / without millis / date-only) and every rejected one;
 *   2. `normalizeTimestamps` — the shared write-entry policy (reject, T623-a)
 *      and that absent (`null`/`undefined`) timestamps pass through;
 *   3. **end to end on all three adapters** — five messages whose `created_at`
 *      formats *and* insertion order are scrambled must come back in true
 *      instant order, with the stored value canonicalized;
 *   4. **index consistency on SQLite** — `SELECT … ORDER BY created_at, id`
 *      (through `messages_host_session_created`) equals `sortMessages`, and an
 *      invalid value is refused before it can ever become a sort key.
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
  InvalidTimestampError,
  MemoryStorage,
  NodeSqlExecutor,
  SqliteStorage,
  createNodeSqliteStorage,
  isTimestampField,
  normalizeTimestamp,
  normalizeTimestamps,
  sortMessages,
} = await loadSqlitePackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

/* ================================================== 1. normalizeTimestamp */

test('normalizeTimestamp: every accepted shape becomes toISOString()', () => {
  const truth = '2025-01-01T00:00:00.000Z';
  const cases = [
    ['Date', new Date(truth), truth],
    ['ISO with Z and millis', truth, truth],
    ['ISO with Z, no millis', '2025-01-01T00:00:00Z', truth],
    ['ISO with +08:00 offset', '2025-01-01T08:00:00+08:00', truth],
    ['ISO with -05:00 offset', '2024-12-31T19:00:00-05:00', truth],
    ['ISO without a zone is read as UTC', '2025-01-01T00:00:00', truth],
    ['SQL date-time (space) is read as UTC', '2025-01-01 00:00:00', truth],
    ['date only', '2025-01-01', truth],
    ['epoch seconds (number)', 1735689600, truth],
    ['epoch seconds (string)', '1735689600', truth],
    ['epoch millis (number)', 1735689600000, truth],
    ['epoch millis (string)', '1735689600000', truth],
  ];
  for (const [label, input, expected] of cases) {
    const result = normalizeTimestamp(input);
    assert.equal(result.ok, true, label);
    assert.equal(result.value, expected, label);
    // The whole point: lexical order == instant order.
    assert.equal(new Date(result.value).toISOString(), result.value, `${label} round-trips`);
  }
});

test('normalizeTimestamp: an unrecognized value is a rejection, never the input', () => {
  const bad = [
    ['', 'empty'],
    ['   ', 'empty'],
    ['yesterday', 'not-a-timestamp'],
    ['2026-13-01', 'not-a-timestamp'],
    ['2026-02-30', 'not-a-timestamp'],
    ['2026-12-01T25:00:00Z', 'not-a-timestamp'],
    ['123', 'not-a-timestamp'],
    ['173568960000', 'not-a-timestamp'], // 12 digits: neither s nor ms
    [Number.NaN, 'not-a-timestamp'],
    [Number.POSITIVE_INFINITY, 'not-a-timestamp'],
    [true, 'not-a-timestamp'],
    [{}, 'not-a-timestamp'],
    [null, 'not-a-timestamp'],
  ];
  for (const [input, reason] of bad) {
    const result = normalizeTimestamp(input);
    assert.equal(result.ok, false, `${String(input)} is rejected`);
    assert.equal(result.reason, reason, `${String(input)} reason`);
    assert.equal('value' in result, false, 'a rejection carries no value');
  }
  // Date with an invalid time.
  assert.equal(normalizeTimestamp(new Date('nope')).ok, false);
});

test('isTimestampField: the suffix, not an allowlist', () => {
  for (const field of [
    'created_at',
    'updated_at',
    'opened_at',
    'started_at',
    'expires_at',
    'pinned_at',
    'next_retry_at',
    'deleting_at',
    'indexed_at',
    'marked_at',
    'slot_allocated_at',
  ]) {
    assert.equal(isTimestampField(field), true, field);
  }
  for (const field of ['id', 'at', '_at', 'createdAt', 'format', 'title']) {
    assert.equal(isTimestampField(field), false, field);
  }
});

/* ================================================= 2. normalizeTimestamps */

test('normalizeTimestamps: canonicalizes every *_at, leaves absent values alone', () => {
  const input = {
    id: 'm1',
    created_at: '2025-01-01 08:00:00',
    updated_at: 1735689600,
    pinned_at: null,
    expires_at: undefined,
    title: 'not a timestamp',
    nested: { created_at: 'untouched because it is not a top-level field' },
  };
  const output = normalizeTimestamps(input);
  assert.notEqual(output, input, 'a changed document is a copy, the caller is untouched');
  assert.equal(output.created_at, '2025-01-01T08:00:00.000Z');
  assert.equal(output.updated_at, '2025-01-01T00:00:00.000Z');
  assert.equal(output.pinned_at, null, 'null is absent, not invalid');
  assert.equal(output.expires_at, undefined);
  assert.equal(output.title, 'not a timestamp');
  assert.deepEqual(output.nested, input.nested);
  assert.equal(input.created_at, '2025-01-01 08:00:00', 'the input is never mutated');

  const alreadyCanonical = { id: 'm2', created_at: '2025-01-01T00:00:00.000Z' };
  assert.equal(normalizeTimestamps(alreadyCanonical), alreadyCanonical, 'no copy on the hot path');
});

test('normalizeTimestamps: rejects with the field and the original value', () => {
  assert.throws(
    () => normalizeTimestamps({ id: 'm1', created_at: 'yesterday' }),
    (error) => {
      assert.ok(error instanceof InvalidTimestampError, 'the error is discriminable');
      assert.equal(error.field, 'created_at');
      assert.equal(error.value, 'yesterday');
      assert.equal(error.reason, 'not-a-timestamp');
      assert.match(error.message, /created_at/);
      assert.match(error.message, /yesterday/);
      return true;
    },
  );
});

/* ============================================ 3–5. end to end, three ends */

/**
 * Five messages. True instant order (0 → 4):
 *   0 m_iso_ms       2025-01-01T00:00:00.000Z   (ISO, millis, Z)
 *   1 m_iso_no_ms    2025-01-01T00:00:01Z       (ISO, no millis, Z)
 *   2 m_local_space  2025-01-01 08:00:00        (no zone => UTC)
 *   3 m_offset       2025-01-01T16:00:02+08:00  (= 08:00:02Z)
 *   4 m_epoch_ms     1780272000000              (2026-06-01, epoch millis)
 *
 * Insertion order is scrambled, and a naive string sort is *also* wrong:
 *   - `1780272000000` starts with `1`, so it sorts first though it is last;
 *   - `2025-01-01 08:00:00` has a space where the ISO rows have `T`, so it
 *     sorts before them though it is later than two of them.
 * So an assertion on the true order proves neither insert order nor string
 * order leaked through.
 */
const SESSION = 'ses_1';
const CREATED = {
  m_iso_ms: '2025-01-01T00:00:00.000Z',
  m_iso_no_ms: '2025-01-01T00:00:01Z',
  m_local_space: '2025-01-01 08:00:00',
  m_offset: '2025-01-01T16:00:02+08:00',
  m_epoch_ms: 1780272000000,
};
const CANONICAL = {
  m_iso_ms: '2025-01-01T00:00:00.000Z',
  m_iso_no_ms: '2025-01-01T00:00:01.000Z',
  m_local_space: '2025-01-01T08:00:00.000Z',
  m_offset: '2025-01-01T08:00:02.000Z',
  m_epoch_ms: '2026-06-01T00:00:00.000Z',
};
const TRUE_ORDER = [
  'm_iso_ms',
  'm_iso_no_ms',
  'm_local_space',
  'm_offset',
  'm_epoch_ms',
];
const INSERT_ORDER = [
  'm_offset',
  'm_iso_ms',
  'm_epoch_ms',
  'm_local_space',
  'm_iso_no_ms',
];

const message = (id) => ({
  id,
  account_id: 'acc_1',
  rev: 1,
  server_seq: 1,
  deleted: 0,
  updated_at: NOW,
  session_id: SESSION,
  role: 'user',
  created_at: CREATED[id],
});

function assertTrueOrder(label, ids) {
  assert.deepEqual(ids, TRUE_ORDER, `${label}: conversation order is instant order`);
  assert.deepEqual(
    [...ids].sort(),
    [...INSERT_ORDER].sort(),
    `${label}: every row is present (nothing was dropped)`,
  );
  // Sanity: the raw strings would have come out in a different order, so the
  // canonicalization is what made the assertion pass.
  const rawStringOrder = [...INSERT_ORDER].sort((a, b) =>
    String(CREATED[a]) < String(CREATED[b]) ? -1 : 1,
  );
  assert.notDeepEqual(rawStringOrder, TRUE_ORDER, `${label}: a string sort would be wrong here`);
}

async function exerciseEndToEnd(label, view) {
  await view.put(
    'messages',
    INSERT_ORDER.map((id) => message(id)),
  );
  const bundle = await view.loadSession(SESSION);
  assert.ok(bundle, `${label}: the session loads`);
  assertTrueOrder(
    label,
    bundle.messages.map((row) => row.id),
  );
  for (const id of TRUE_ORDER) {
    const stored = await view.get('messages', id);
    assert.equal(stored.created_at, CANONICAL[id], `${label}: ${id} stored canonically`);
  }
}

test('memory: loadSession returns true instant order for mixed formats', async () => {
  const storage = new MemoryStorage({ now: () => NOW });
  await storage.open(scope);
  await exerciseEndToEnd('memory', storage.for(HOST0));
  await storage.close();
});

test('indexeddb: loadSession returns true instant order for mixed formats', async () => {
  const storage = new IndexedDbStorage({
    factory: createFakeIndexedDB(),
    now: () => NOW,
    databaseName: 'timestamp-order',
  });
  await storage.open(scope);
  await exerciseEndToEnd('indexeddb', storage.for(HOST0));
  await storage.close();
});

test('sqlite: loadSession returns true instant order for mixed formats', async () => {
  const storage = createNodeSqliteStorage({ path: ':memory:', now: () => NOW });
  await storage.open(scope);
  await exerciseEndToEnd('sqlite', storage.for(HOST0));
  await storage.close();
});

/* ==================================== 6. SQL index order == sortMessages */

test('sqlite: messages_host_session_created order equals sortMessages, row by row', async () => {
  const storage = createNodeSqliteStorage({ path: ':memory:', now: () => NOW });
  await storage.open(scope);
  const view = storage.for(HOST0);
  await view.put(
    'messages',
    INSERT_ORDER.map((id) => message(id)),
  );

  const exec = storage.executor;
  // ① the sort column is the canonical form, so a TEXT index is a time index.
  const columns = await exec.all(
    'SELECT id, created_at FROM messages WHERE host_id = ? AND session_id = ? ORDER BY created_at, id',
    [HOST0, SESSION],
  );
  for (const row of columns) {
    assert.match(row.created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, row.id);
  }

  // ② SQL order and JS order are the same sequence — the regression the card
  //    exists for (an epoch/shifted string made them differ silently).
  const jsOrder = sortMessages(await view.scan('messages', { equals: { session_id: SESSION } })).map(
    (row) => row.id,
  );
  assert.deepEqual(columns.map((row) => row.id), TRUE_ORDER, 'SQL order is instant order');
  assert.deepEqual(jsOrder, TRUE_ORDER, 'sortMessages order is instant order');
  assert.deepEqual(columns.map((row) => row.id), jsOrder, 'index and JS agree, item by item');

  // ③ the read really goes through `messages_host_session_created`.
  const plan = await exec.all(
    'EXPLAIN QUERY PLAN SELECT id FROM messages INDEXED BY messages_host_session_created ' +
      'WHERE host_id = ? AND session_id = ? ORDER BY created_at, id',
    [HOST0, SESSION],
  );
  const details = plan.map((row) => String(row.detail)).join(' | ');
  assert.match(
    details,
    /messages_host_session_created/,
    `the plan names the created-at index (got: ${details})`,
  );
  const indexed = await exec.all(
    'SELECT id FROM messages INDEXED BY messages_host_session_created ' +
      'WHERE host_id = ? AND session_id = ? ORDER BY created_at, id',
    [HOST0, SESSION],
  );
  assert.deepEqual(indexed.map((row) => row.id), jsOrder, 'forced index read equals JS order');

  await storage.close();
});

/* ============================================ 7–9. invalid value is refused */

const BAD = { ...message('m_bad'), created_at: 'yesterday' };

async function exerciseRejection(label, view) {
  // A batch with a good document *first* and a bad one second: the call must
  // fail as a whole, not leave the good row behind.
  await assert.rejects(
    () => view.put('messages', [{ ...message('m_iso_ms'), id: 'm_good' }, BAD]),
    (error) => {
      assert.ok(error instanceof InvalidTimestampError, `${label}: discriminable error`);
      assert.equal(error.field, 'created_at', `${label}: names the field`);
      assert.equal(error.value, 'yesterday', `${label}: carries the original value`);
      return true;
    },
  );
  // Nothing entered storage, so nothing un-normalized can become a sort key.
  assert.equal(await view.get('messages', 'm_good'), undefined, `${label}: no partial batch`);
  assert.equal(await view.get('messages', 'm_bad'), undefined, `${label}: the row was not stored`);
  assert.equal(await view.count('messages'), 0, `${label}: no partial write`);
  assert.deepEqual(await view.scan('messages'), [], `${label}: the transcript is still empty`);

  // The storage is still usable: the rejection is about the document, not the
  // connection. (A later valid write succeeds.)
  await view.put('messages', [{ ...message('m_iso_ms'), id: 'm_ok' }]);
  const stored = await view.get('messages', 'm_ok');
  assert.equal(stored.created_at, CANONICAL.m_iso_ms, `${label}: a valid write still lands`);

  // SQLite keeps its sort column in a column too; it must be NULL/absent, not
  // the bad string — assert through the port so the check is adapter-agnostic.
  assert.equal(await view.count('messages'), 1, `${label}: exactly the valid row remains`);
}

test('memory: an invalid timestamp is refused, never stored', async () => {
  const storage = new MemoryStorage({ now: () => NOW });
  await storage.open(scope);
  await exerciseRejection('memory', storage.for(HOST0));
  await storage.close();
});

test('indexeddb: an invalid timestamp is refused, never stored', async () => {
  const storage = new IndexedDbStorage({
    factory: createFakeIndexedDB(),
    now: () => NOW,
    databaseName: 'timestamp-reject',
  });
  await storage.open(scope);
  await exerciseRejection('indexeddb', storage.for(HOST0));
  await storage.close();
});

test('sqlite: an invalid timestamp is refused and its sort column stays NULL', async () => {
  const storage = createNodeSqliteStorage({ path: ':memory:', now: () => NOW });
  await storage.open(scope);
  const view = storage.for(HOST0);
  await exerciseRejection('sqlite', view);
  const nulls = await storage.executor.all(
    'SELECT count(*) AS n FROM messages WHERE created_at IS NULL',
    [],
  );
  assert.equal(Number(nulls[0].n), 0, 'the bad value never reached the sort column');
  const bad = await storage.executor.all('SELECT count(*) AS n FROM messages WHERE id = ?', [
    'm_bad',
  ]);
  assert.equal(Number(bad[0].n), 0, 'and the bad row was never written at all');
  await storage.close();
});

test('sqlite: put() is atomic around a refused document', async () => {
  const storage = createNodeSqliteStorage({ path: ':memory:', now: () => NOW });
  await storage.open(scope);
  const view = storage.for(HOST0);
  await assert.rejects(
    () =>
      view.put('messages', [{ ...message('m_iso_ms'), id: 'm_good' }, BAD]),
    (error) => error instanceof InvalidTimestampError,
  );
  assert.equal(await view.count('messages'), 0, 'neither the good nor the bad row was written');
  await storage.close();
});

/**
 * T627 changes the **event** path only: `commitEvents` parks the bad document
 * and still commits the rest *and* the cursor ("skipping a row is not skipping
 * a watermark"). `put()` above keeps the whole-call rejection, because a direct
 * caller gets a synchronous error it can handle.
 */
test('sqlite: commitEvents parks a refused document and still advances the cursor', async () => {
  const storage = createNodeSqliteStorage({ path: ':memory:', now: () => NOW });
  await storage.open(scope);
  const view = storage.for(HOST0);
  await view.commitEvents(
    [
      { store: 'messages', key: 'm_ok', op: 'put', doc: message('m_iso_ms') },
      { store: 'messages', key: 'm_bad', op: 'put', doc: BAD },
    ],
    1,
  );
  assert.equal(await view.count('messages'), 1, 'the good row landed');
  assert.equal(await view.get('messages', 'm_bad'), undefined, 'the bad row was parked, not written');
  assert.equal((await view.getCursor()).applied_seq, 1, 'the cursor advanced past the poison');
  const quarantine = storage.writeQuarantine();
  assert.equal(quarantine.dropped_by_reason['invalid-timestamp'], 1);
  assert.equal(quarantine.samples[0].entity, 'm_bad', 'the parked entity is named');
  assert.equal(quarantine.samples[0].field, 'created_at', 'the offending field is named');
  await storage.close();
});

test('sqlite: strict mode reproduces the old whole-batch rejection', async () => {
  const storage = new SqliteStorage({
    executor: new NodeSqlExecutor({ path: ':memory:' }),
    now: () => NOW,
    strictWrite: true,
  });
  await storage.open(scope);
  const view = storage.for(HOST0);
  await assert.rejects(
    () =>
      view.commitEvents(
        [
          { store: 'messages', key: 'm_ok', op: 'put', doc: message('m_iso_ms') },
          { store: 'messages', key: 'm_bad', op: 'put', doc: BAD },
        ],
        1,
      ),
    (error) => error instanceof InvalidTimestampError,
  );
  assert.equal(await view.count('messages'), 0, 'strict mode rolls the batch back');
  assert.equal(await view.getCursor(), undefined, 'and the cursor did not move either');
  await storage.close();
});
