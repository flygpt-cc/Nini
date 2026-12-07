#!/usr/bin/env node
/**
 * Project picker grouping — empty projects behind a `无会话 (N)` disclosure.
 *
 *   node apps/mobile/scripts/switcher-groups.test.mjs
 *
 * An existing install registers 19 project roots but only two own sessions
 * (`last_used` is NULL for all of them, so the service's order degrades to path
 * order and 17 `(0)` rows bury the two that matter). The sheet therefore splits
 * the list into 有会话 / 无会话 (N); the empty ones are folded, never dropped —
 * a new session still has to bind to a project — and the picked project stays
 * visible even when it is empty.
 *
 * What must hold (same shape as the web suite for this feature):
 *
 *   1. 19 projects ⇒ 全部项目 + the 2 projects with sessions, and the
 *      disclosure is titled `无会话 (17)`;
 *   2. unfolding paints all 17 (20 rows in total: 全部项目 + 19 projects);
 *   3. rows sort by session count DESC, then by name — never by `last_used`;
 *   4. the picked 0-session project stays above the fold, ticked, and is not
 *      duplicated inside the disclosure;
 *   5. folding is pure UI: no request is issued or changed by it, and a row
 *      reached through the disclosure still scopes the list with `?project=`;
 *   6. with no session anywhere the disclosure is not rendered at all.
 *
 * `src/sessions/projects.ts` and `src/i18n.ts` have no runtime imports (type
 * only), so node's type stripping loads them directly — same premise as
 * `scripts/projects.test.mjs`.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, '..', 'src');

const { createProjectScope, groupProjectFilterOptions, sessionsPath } = await import(
  pathToFileURL(path.join(srcDir, 'sessions', 'projects.ts')).href
);
const { setLang, t } = await import(pathToFileURL(path.join(srcDir, 'i18n.ts')).href);

/**
 * The 19 roots from the screenshot: two with sessions, seventeen empty, answered
 * in the service's order (path order, since every `last_used` is NULL).
 */
const EMPTY_ROWS = Array.from({ length: 17 }, (_, index) => {
  const n = String(index + 1).padStart(2, '0');
  return { id: `e${n}`, path: `/Users/jerry/empty-${n}`, sessions: 0, last_used: null };
});

const project = (row) => ({
  id: row.id,
  path: row.path,
  name: row.path.split('/').at(-1),
  remote: null,
  lastUsed: row.last_used ?? null,
  sessionCount: typeof row.sessions === 'number' ? row.sessions : row.sessions.length,
});

const RICH = project({ id: '4f2c1a', path: '/Users/jerry/nini-6a44f17c', sessions: 15 });
const SMALL = project({ id: '7b93de', path: '/Users/jerry/jerry-ce6a8f5b', sessions: 2 });
const EMPTY = EMPTY_ROWS.map(project);
const NINETEEN = [EMPTY[0], RICH, ...EMPTY.slice(1), SMALL];

/**
 * Rows the sheet paints, in order: 全部项目, the picked empty row, 有会话, then
 * 无会话 when the disclosure is unfolded (or when there is nothing to fold —
 * see `foldable`). Mirrors the render body 1:1.
 */
const painted = (grouping, expanded) => [
  grouping.all,
  ...(grouping.picked ? [grouping.picked] : []),
  ...grouping.shown,
  ...(grouping.foldable && !expanded ? [] : grouping.empty),
];

const names = (rows) => rows.map((row) => row.name);
const ids = (rows) => rows.map((row) => row.id);

/* ------------------------------------------------- 1. collapsed first paint */

test('19 个项目：全部项目 + 2 个有会话项，折叠组标题是 无会话 (17)', () => {
  const grouping = groupProjectFilterOptions(NINETEEN, null);

  assert.equal(grouping.all.count, 17, '全部项目 counts every session (15 + 2)');

  assert.deepEqual(names(grouping.shown), ['nini-6a44f17c', 'jerry-ce6a8f5b']);
  assert.deepEqual(
    grouping.shown.map((row) => row.count),
    [15, 2],
  );
  assert.equal(grouping.empty.length, 17);
  assert.equal(grouping.foldable, true, '17 rows are behind the disclosure');

  assert.deepEqual(
    names(painted(grouping, false)),
    [null, 'nini-6a44f17c', 'jerry-ce6a8f5b'],
    'collapsed: not one 0-session row is painted',
  );

  // The disclosure's copy, both languages, with the count interpolated.
  setLang('zh');
  assert.equal(t('mobile.projects.group.withSessions'), '有会话');
  assert.equal(t('mobile.projects.group.empty', { count: 17 }), '无会话 (17)');
  assert.equal(t('mobile.projects.group.expandAria', { count: 17 }), '展开无会话项目（17 个）');
  assert.equal(t('mobile.projects.group.collapseAria'), '收起无会话项目');
  setLang('en');
  assert.equal(t('mobile.projects.group.withSessions'), 'With sessions');
  assert.equal(t('mobile.projects.group.empty', { count: 17 }), 'No sessions (17)');
  setLang('zh');
});

/* ------------------------------------------------------------ 2. unfolding */

test('展开后 17 个无会话项目全部可见（全部项目 + 19 行 = 20）', () => {
  const grouping = groupProjectFilterOptions(NINETEEN, null);
  const rows = painted(grouping, true);

  assert.equal(rows.length, 20);
  assert.equal(rows[0].id, null, '全部项目 stays first');
  assert.equal(rows.slice(3).length, 17, 'everything under the disclosure is painted, in one go');
  assert.deepEqual(
    ids(rows.slice(3)).sort(),
    ids(EMPTY).sort(),
    'the same 17 projects, none dropped and none invented',
  );
  assert.deepEqual(
    names(rows.slice(3)),
    [...names(EMPTY)].sort((a, b) => a.localeCompare(b)),
    'and they unfold in name order',
  );
});

/* -------------------------------------------------------------- 3. order */

test('排序：会话数降序、同数按名字；last_used 与路径不再决定顺序', () => {
  const grouping = groupProjectFilterOptions(
    [
      // `zeta` has the newest `last_used` of them all and still sorts last.
      project({ id: 'a', path: '/repo/zeta', sessions: 2, last_used: '2026-12-07T10:00:00Z' }),
      project({ id: 'b', path: '/repo/alpha', sessions: 9, last_used: null }),
      project({ id: 'c', path: '/repo/beta', sessions: 2, last_used: null }),
      project({ id: 'd', path: '/repo/aaa', sessions: 0, last_used: '2026-12-07T11:00:00Z' }),
      project({ id: 'e', path: '/repo/zzz', sessions: 0, last_used: null }),
    ],
    null,
  );

  assert.deepEqual(
    ids(grouping.shown),
    ['b', 'c', 'a'],
    '9 first; the two 2s tie-break by name (beta < zeta), not by last_used',
  );
  assert.deepEqual(
    ids(grouping.empty),
    ['d', 'e'],
    'empty ties sort by name only (aaa < zzz), the fresher last_used is ignored',
  );
});

/* -------------------------------------------------- 4. the picked empty row */

test('选中的 0 会话项目保持在外层可见，且不在折叠组里重复', () => {
  const grouping = groupProjectFilterOptions(NINETEEN, 'e05');

  assert.equal(grouping.picked?.id, 'e05');
  assert.equal(grouping.picked?.count, 0);
  assert.equal(grouping.empty.length, 16);
  assert.equal(
    grouping.empty.some((row) => row.id === 'e05'),
    false,
    'no duplicate row behind the disclosure',
  );
  assert.equal(grouping.foldable, true, 'the disclosure itself is unchanged');

  assert.deepEqual(
    ids(painted(grouping, false)),
    [null, 'e05', '4f2c1a', '7b93de'],
    'collapsed, the picked empty project sits under 全部项目, above 有会话',
  );
  assert.equal(painted(grouping, false).filter((row) => row.id === 'e05').length, 1);
  assert.equal(
    painted(grouping, true).filter((row) => row.id === 'e05').length,
    1,
    'unfolding does not duplicate it either',
  );

  // A picked project that *does* have sessions stays in 有会话, not in `picked`.
  const withSessions = groupProjectFilterOptions(NINETEEN, '4f2c1a');
  assert.equal(withSessions.picked, null);
  assert.equal(withSessions.shown[0].id, '4f2c1a');
  assert.deepEqual(ids(painted(withSessions, false)), [null, '4f2c1a', '7b93de']);
});

/* ---------------------------------------- 5. folding never touches requests */

test('折叠只是显示：不发请求、不改 ?project=，展开里的项目照样能选中', async () => {
  const calls = { pages: [] };
  const scope = createProjectScope({
    isCapable: () => true,
    limit: 30,
    loadProjects: async () => ({ items: NINETEEN }),
    loadPage: async (query) => {
      calls.pages.push({ ...query });
      return { items: [], hasMore: false, nextBefore: null };
    },
    storage: null,
  });
  await scope.start();
  assert.deepEqual(calls.pages, [{ limit: 30, before: null, project: null, fresh: false }]);

  const grouping = groupProjectFilterOptions(NINETEEN, null);
  painted(grouping, false);
  painted(grouping, true);
  painted(grouping, false);

  assert.equal(calls.pages.length, 1, 'unfolding and folding issue no request');
  assert.equal(scope.projectId, null, 'the fold is not a scope');

  // A row only reachable through the disclosure still scopes the list.
  const hiddenRow = grouping.empty.find((row) => row.id === 'e09');
  assert.ok(hiddenRow, 'the folded row exists');
  await scope.select(hiddenRow.id);
  assert.equal(calls.pages.at(-1).project, 'e09');
  assert.equal(sessionsPath(30, null, 'e09'), '/api/sessions?limit=30&project=e09');
  assert.equal(scope.selectedId, 'e09');

  // ...and on the next paint it is the picked row, still outside the fold.
  const afterPick = groupProjectFilterOptions(NINETEEN, scope.selectedId);
  assert.equal(afterPick.picked?.id, 'e09');
  assert.equal(
    painted(afterPick, false).some((row) => row.id === 'e09'),
    true,
  );
});

/* --------------------------------------------------- 6. nothing to disclose */

test('全为 0 会话：不渲染折叠组标题，项目平铺', () => {
  const emptyOnly = groupProjectFilterOptions(EMPTY, null);
  assert.equal(emptyOnly.shown.length, 0);
  assert.equal(emptyOnly.empty.length, 17);
  assert.equal(emptyOnly.foldable, false, 'no 有会话 group above it ⇒ no header at all');
  assert.deepEqual(
    ids(painted(emptyOnly, false)),
    [null, ...ids(emptyOnly.empty)],
    '全部项目 + all 17, flat',
  );

  // Picking one of them does not resurrect the header either.
  const picked = groupProjectFilterOptions(EMPTY, 'e01');
  assert.equal(picked.foldable, false);
  assert.deepEqual(
    ids(painted(picked, false)),
    [null, 'e01', ...ids(picked.empty)],
    'the pick is hoisted, the rest stay flat, one copy each',
  );

  // One project, empty: 全部项目 + that row and nothing else.
  const single = groupProjectFilterOptions([EMPTY[3]], null);
  assert.equal(single.foldable, false);
  assert.deepEqual(ids(painted(single, false)), [null, 'e04']);
});
