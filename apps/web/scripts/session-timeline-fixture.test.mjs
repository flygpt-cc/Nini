#!/usr/bin/env node
/**
 * Shared timeline fixture (all clients must agree).
 *
 *   node apps/web/scripts/session-timeline-fixture.test.mjs
 *
 * `fixtures/sessions/timeline-75.json` is the cross-client contract:
 * 75 unique sessions over four local days + 2 pinned, split into 30/30/15
 * pages, plus three duplicate rows a defensive client must collapse.
 *
 * Timestamps are naive local ISO strings on purpose: the fixture must produce
 * the same groups in every timezone. Never convert them to UTC in a test.
 *
 * The App (`N110`) and TUI (`N108`) consume the same file; if a client changes
 * page size, day keys or pinned placement, this test fails for everyone.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const repoRoot = path.resolve(webDir, '../..');
const fixture = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'fixtures/sessions/timeline-75.json'), 'utf8'),
);

const build = await compileForNode(
  [path.join(webDir, 'src/lib/sessionGroups.ts'), path.join(webDir, 'src/lib/i18n.ts')],
  'nini-timeline-fixture-',
);
const { groupSessions, groupSessionList } = await build.load('sessionGroups.js');

const byId = (rows) => {
  const map = new Map();
  for (const row of rows) if (!map.has(row.id)) map.set(row.id, row);
  return [...map.values()];
};

const unique = byId([...fixture.pages.flat(), ...fixture.duplicate_rows]);

test('the fixture is 75 unique sessions in 30/30/15 pages with 3 duplicates', () => {
  assert.equal(fixture.pages.length, 3);
  assert.deepEqual(
    fixture.pages.map((page) => page.length),
    fixture.expected.page_sizes,
  );
  assert.equal(unique.length, fixture.expected.unique_sessions);
  assert.equal(fixture.duplicate_rows.length, fixture.expected.duplicate_count);
});

test('day groups and counts match the shared expectation', () => {
  const groups = groupSessions(unique, { now: new Date(fixture.now) });
  assert.deepEqual(
    groups.map((group) => [group.key, group.items.length]),
    fixture.expected.groups.map((group) => [group.key, group.count]),
  );
  // The first three are today / yesterday / the day before, in that order.
  assert.equal(groups[0].label, '置顶');
  assert.equal(groups[1].label, '今天');
  assert.equal(groups[2].label, '昨天');
});

test('pinned rows are lifted, never duplicated in the timeline', () => {
  const pinned = unique.filter((row) => row.pinned_at);
  const items = unique.filter((row) => !row.pinned_at);
  const groups = groupSessionList({ pinned, items, now: new Date(fixture.now) });
  assert.equal(groups[0].key, 'pinned');
  assert.equal(groups[0].items.length, fixture.expected.pinned_count);
  const seen = new Set();
  for (const group of groups) {
    for (const row of group.items) {
      assert.equal(seen.has(row.id), false, `row ${row.id} rendered twice`);
      seen.add(row.id);
    }
  }
  assert.equal(seen.size, fixture.expected.unique_sessions);
});

test('pinned order is pinned_at DESC and independent of updated_at', () => {
  const pinned = unique.filter((row) => row.pinned_at);
  const groups = groupSessionList({
    pinned,
    items: [],
    now: new Date(fixture.now),
  });
  const order = groups[0].items.map((row) => row.pinned_at);
  assert.deepEqual(order, [...order].sort().reverse());
});

test('the fixture is timezone-independent (naive local timestamps)', () => {
  assert.equal(fixture.timezone, 'local-naive');
  for (const row of unique) {
    assert.equal(/Z$|[+-]\d{2}:\d{2}$/.test(row.updated_at), false, row.updated_at);
  }
});
