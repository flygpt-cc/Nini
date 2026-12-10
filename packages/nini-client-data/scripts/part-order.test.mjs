#!/usr/bin/env node
/**
 * parts order (§4.4) — pinned to the ids themselves, because `ordinal` is not
 * in the protocol:
 *
 *   node packages/nini-client-data/scripts/part-order.test.mjs
 *
 * The importer keys parts `<message_id>:<n>` (`apps/nini-service/nini_service/
 * importers/opencode.py`), so the old code-unit compare rendered `:10` before
 * `:2` — that is the on-call bug these cases lock down. The last case also
 * proves `MemoryStorage.sortParts` and `domain/query-model.compareParts` are one
 * implementation rather than two copies that can drift.
 *
 * Live in their own file (not folded into `query-engine`/`storage`) because the
 * subject is the comparator itself, not a query or a storage transaction.
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';

import { buildPackageWithSqlite, loadSqlitePackage } from './_build-sqlite.mjs';
import { partDoc, scope } from './contract.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

const outDir = buildPackageWithSqlite();
const { HOST0, NodeSqlExecutor, SqliteStorage, comparePartSeq, compareParts, sortParts } =
  await loadSqlitePackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const MSG = 'oc_msg_x';
const part = (id, messageId = MSG, overrides = {}) => partDoc(id, messageId, id, 0, 1, overrides);
const ids = (rows) => rows.map((row) => row.id);

test('parts: `<message>:2` sorts before `<message>:10`', () => {
  assert.equal(comparePartSeq(`${MSG}:2`, `${MSG}:10`), -1);
  assert.equal(comparePartSeq(`${MSG}:10`, `${MSG}:2`), 1);
  assert.equal(comparePartSeq(`${MSG}:2`, `${MSG}:2`), 0);

  const rows = [`${MSG}:10`, `${MSG}:2`, `${MSG}:1`, `${MSG}:0`].map((id) => part(id));
  assert.deepEqual(ids(sortParts(rows)), [
    `${MSG}:0`,
    `${MSG}:1`,
    `${MSG}:2`,
    `${MSG}:10`,
  ]);
});

test('parts: `<message>:9` sorts before `<message>:10`', () => {
  const rows = [`${MSG}:10`, `${MSG}:9`].map((id) => part(id));
  assert.equal(comparePartSeq(`${MSG}:9`, `${MSG}:10`), -1);
  assert.deepEqual(ids(sortParts(rows)), [`${MSG}:9`, `${MSG}:10`]);
});

test('parts: a different id prefix falls back to message_id, then string order', () => {
  // Prefixes differ → comparePartSeq has no opinion (no false numeric compare).
  assert.equal(comparePartSeq('oc_a:10', 'oc_b:2'), 0);

  // Same message, unrelated prefixes: plain code-unit order, as before.
  const sameMessage = [part('oc_b:2'), part('oc_a:10')];
  assert.deepEqual(ids(sortParts(sameMessage)), ['oc_a:10', 'oc_b:2']);

  // Different messages: message_id decides even though `:2` < `:10` numerically.
  const crossMessage = [part('oc_msg_y:2', 'oc_msg_y'), part('oc_msg_x:10', 'oc_msg_x')];
  assert.deepEqual(ids(sortParts(crossMessage)), ['oc_msg_x:10', 'oc_msg_y:2']);
});

test('parts: random `prt_...` ids are never read as a sequence number', () => {
  const a = 'prt_01JABCDEFGH';
  const b = 'prt_01JZYXWVUTS';
  assert.equal(comparePartSeq(a, b), 0);
  assert.equal(comparePartSeq(b, a), 0);

  // Digits that would *look* ordered are not a `:<n>` suffix → no opinion.
  assert.equal(comparePartSeq('prt_01J9', 'prt_01J10'), 0);

  // So the rendered order is unchanged from before the fix: code units.
  const rows = [part(b), part(a)];
  assert.deepEqual(ids(sortParts(rows)), [a, b]);
  assert.equal(compareParts(part(a), part(b)), -1);
});

test('parts: ordinal no longer reorders parts — the id decides', () => {
  // The old comparator sorted these by `ordinal` (9 before 1) and never looked
  // at the id; the protocol has no `ordinal`, so the id must win.
  const rows = [
    part(`${MSG}:2`, MSG, { ordinal: 9 }),
    part(`${MSG}:10`, MSG, { ordinal: 1 }),
  ];
  assert.deepEqual(ids(sortParts(rows)), [`${MSG}:2`, `${MSG}:10`]);
  assert.deepEqual(ids([...rows].sort(compareParts)), [`${MSG}:2`, `${MSG}:10`]);
});

test('parts: sortParts and compareParts agree — one comparator, not two', () => {
  const shuffled = [...Array(13).keys()].reverse().map((n) => part(`${MSG}:${n}`));
  const viaSortParts = ids(sortParts(shuffled));
  const viaCompareParts = ids([...shuffled].sort(compareParts));

  assert.deepEqual(viaSortParts, viaCompareParts);
  assert.deepEqual(viaSortParts, [...Array(13).keys()].map((n) => `${MSG}:${n}`));

  // Mixed shapes (imported seq + server random id) still agree, and stay total.
  const mixed = [part(`${MSG}:10`), part('prt_01JZYXWVUTS'), part(`${MSG}:2`), part('prt_01JABCDEFGH')];
  assert.deepEqual(ids(sortParts(mixed)), ids([...mixed].sort(compareParts)));
});

/**
 * The comparator above is the rule; SQLite has to *store* enough to reapply it.
 * `parts.part_seq` is that "enough", and this case is the storage-level twin of
 * the first one: the order a reader gets from SQL must be the order
 * `compareParts` prescribes, for the realistic id shapes the importer writes.
 */
test('parts: SQLite orders parts exactly as compareParts does', async () => {
  const storage = new SqliteStorage({
    executor: new NodeSqlExecutor({ path: ':memory:' }),
    now: () => '2026-12-10T00:00:00.000Z',
  });
  await storage.open(scope);
  const view = storage.for(HOST0);

  const tool = (n) => ({ type: 'tool', tool: { call_id: `call_${n}` } });
  const rows = [
    // one message, parallel tool calls: a message may hold only one text part
    partDoc(`${MSG}:10`, MSG, 'ten', 10, 1, tool(10)),
    partDoc(`${MSG}:2`, MSG, 'two', 2, 1, tool(2)),
    partDoc(`${MSG}:1`, MSG, 'one', 1, 1, tool(1)),
    partDoc(`${MSG}:0`, MSG, 'zero', 0, 1, tool(0)),
    // live server id: no `:<n>` suffix, so no seq — id order after the seq'd rows
    partDoc('prt_01JABCDEFGH', MSG, 'live', 0, 1, { type: 'reasoning' }),
    // a second message, so the leading term is exercised too
    partDoc('oc_msg_y:2', 'oc_msg_y', 'y2', 0, 1, tool(2)),
    partDoc('oc_msg_y:10', 'oc_msg_y', 'y10', 0, 1, tool(10)),
  ];
  await view.put('parts', rows);

  const stored = await view.scan('parts');
  assert.deepEqual(ids(stored), ids([...rows].sort(compareParts)), 'SQL order == compareParts');
  assert.deepEqual(ids(stored).slice(0, 5), [
    `${MSG}:0`,
    `${MSG}:1`,
    `${MSG}:2`,
    `${MSG}:10`,
    'prt_01JABCDEFGH',
  ]);
  await storage.close();
});
