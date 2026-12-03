#!/usr/bin/env node
/**
 * Session timeline grouping (no browser, no bundler).
 *
 *   node apps/web/scripts/session-groups.test.mjs
 *
 * `src/lib/sessionGroups.ts` only imports `i18n.ts`, so `compileForNode` emits
 * both and node imports the result. Pinned:
 *
 *   1. a group is the *local* calendar day of `updated_at` (not UTC);
 *   2. `今天` / `昨天` / `YYYY-MM-DD`, and empty days simply do not exist;
 *   3. group + row order follows the caller's newest-first list;
 *   4. a `pinned` row is lifted above `今天` without being grouped by day;
 *   5. an unparsable timestamp keeps the row (last group) instead of dropping it;
 *   6. search matches loaded titles case-insensitively, and the project badge.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const build = await compileForNode(
  [path.join(webDir, 'src/lib/sessionGroups.ts'), path.join(webDir, 'src/lib/i18n.ts')],
  'nini-session-groups-',
);
const {
  dayLabel,
  filterSessions,
  groupSessions,
  isPinnedSession,
  localDayKey,
  projectNameOf,
} = await build.load('sessionGroups.js');

const NOW = new Date(2026, 11, 3, 12, 0, 0); // local 2026-12-03 12:00

const at = (day, hours, minutes = 0) =>
  new Date(2026, 11, day, hours, minutes, 0).toISOString();

const row = (id, updated_at, extra = {}) => ({
  id,
  title: `会话 ${id}`,
  updated_at,
  ...extra,
});

test('the day key is the local calendar day, not UTC', () => {
  // 00:30 local is still "yesterday" in UTC for positive offsets and
  // "tomorrow" for negative ones — the key must follow the local clock.
  const earlyMorning = new Date(2026, 11, 3, 0, 30, 0);
  assert.equal(localDayKey(earlyMorning), '2026-12-03');
  assert.equal(localDayKey(new Date(2026, 0, 5, 23, 59, 59)), '2026-01-05');
  assert.equal(localDayKey('nonsense'), null);
});

test('今天 / 昨天 / date, and a day with no rows is simply absent', () => {
  assert.equal(dayLabel('2026-12-03', NOW), '今天');
  assert.equal(dayLabel('2026-12-02', NOW), '昨天');
  assert.equal(dayLabel('2026-11-28', NOW), '2026-11-28');

  const groups = groupSessions(
    [
      row('a', at(3, 10, 32)),
      row('b', at(2, 18, 40)),
      row('c', at(1, 16, 11)),
    ],
    { now: NOW },
  );
  assert.deepEqual(
    groups.map((group) => [group.key, group.label, group.items.map((item) => item.id)]),
    [
      ['2026-12-03', '今天', ['a']],
      ['2026-12-02', '昨天', ['b']],
      ['2026-12-01', '2026-12-01', ['c']],
    ],
  );
});

test('rows keep the caller order inside a group (newest first)', () => {
  const groups = groupSessions(
    [row('late', at(3, 11, 0)), row('early', at(3, 8, 0))],
    { now: NOW },
  );
  assert.equal(groups.length, 1);
  assert.deepEqual(
    groups[0].items.map((item) => item.id),
    ['late', 'early'],
  );
});

test('a pinned row is lifted above 今天', () => {
  const groups = groupSessions(
    [row('today', at(3, 9, 0)), row('pin', at(2, 9, 0), { pinned: true })],
    { now: NOW },
  );
  assert.deepEqual(
    groups.map((group) => group.key),
    ['pinned', '2026-12-03'],
  );
  assert.equal(groups[0].label, '置顶');
  assert.deepEqual(
    groups[0].items.map((item) => item.id),
    ['pin'],
  );
});

test('pinned is optional: absent / false / empty string all mean "not pinned"', () => {
  assert.equal(isPinnedSession({ updated_at: at(3, 9, 0) }), false);
  assert.equal(isPinnedSession({ updated_at: at(3, 9, 0), pinned: false }), false);
  assert.equal(isPinnedSession({ updated_at: at(3, 9, 0), pinned: '' }), false);
  assert.equal(isPinnedSession({ updated_at: at(3, 9, 0), pinned: true }), true);
  assert.equal(isPinnedSession({ updated_at: at(3, 9, 0), pinned: '2026-12-01' }), true);
});

test('an unparsable timestamp keeps the row, in the last group', () => {
  const groups = groupSessions([row('bad', 'not-a-date'), row('ok', at(3, 9, 0))], {
    now: NOW,
  });
  assert.deepEqual(
    groups.map((group) => group.key),
    ['2026-12-03', 'unknown'],
  );
  assert.deepEqual(
    groups[1].items.map((item) => item.id),
    ['bad'],
  );
});

test('search filters loaded rows by title (case-insensitive) and project badge', () => {
  const rows = [
    { title: 'Web 删除会话确认', cwd: '/Users/example/nini' },
    { title: 'N93 Web 队列与插队', cwd: '/Users/example/code/web' },
    { title: 'TUI 进场动画', cwd: '/Users/example/nini' },
  ];
  const byTitle = filterSessions(rows, 'web');
  assert.deepEqual(
    byTitle.map((item) => item.title),
    ['Web 删除会话确认', 'N93 Web 队列与插队'],
  );
  const byProject = filterSessions(rows, 'nini');
  assert.deepEqual(
    byProject.map((item) => item.title),
    ['Web 删除会话确认', 'TUI 进场动画'],
  );
  assert.deepEqual(filterSessions(rows, '   '), rows);
  assert.deepEqual(filterSessions(rows, '没有这个'), []);
});

test('projectNameOf takes the basename and tolerates trailing slashes', () => {
  assert.equal(projectNameOf('/Users/example/nini'), 'nini');
  assert.equal(projectNameOf('/Users/example/nini/'), 'nini');
  assert.equal(projectNameOf('/'), null);
  assert.equal(projectNameOf(''), null);
  assert.equal(projectNameOf(null), null);
  assert.equal(projectNameOf(undefined), null);
});

build.cleanup();
