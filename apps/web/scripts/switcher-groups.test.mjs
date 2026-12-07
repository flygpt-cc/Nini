#!/usr/bin/env node
/**
 * Project switcher grouping — the sidebar must not drown two useful rows in
 * seventeen `(0)` lines (no browser, no bundler).
 *
 *   node apps/web/scripts/switcher-groups.test.mjs
 *
 * `GET /api/projects` answers **every** registered root on purpose (the service
 * must not guess what the UI shows), and `last_used` is NULL across the
 * existing registry — so the wire order is the path order and the client owns
 * the grouping. Pinned:
 *
 *   1. with sessions first (`sessions` DESC, then name), the zero-session roots
 *      fold behind a disclosure (`无会话（17）`) that renders no rows while
 *      collapsed;
 *   2. expanding it renders all 17 — nothing is deleted, a new session still
 *      has to pick a project;
 *   3. the picked project stays visible even when it owns no sessions;
 *   4. the disclosure is display-only: the request and the persisted pick still
 *      carry exactly `?project=<id>`;
 *   5. no zero-session roots ⇒ no disclosure and no `有会话` header (a lone
 *      block needs no title).
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const build = await compileForNode(
  [
    path.join(webDir, 'src/lib/projects.ts'),
    path.join(webDir, 'src/lib/sessionGroups.ts'),
    path.join(webDir, 'src/lib/i18n.ts'),
  ],
  'nini-switcher-groups-',
);
const { projectSwitcherModel, sessionsListPath, switcherOptions } = await build.load('projects.js');

test.after(() => build.cleanup());

/* -------------------------------------------------------------------------- */
/* fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const project = (id, name, sessions) => ({
  id,
  path: `/work/${name}`,
  name,
  remote: null,
  sessions,
});

/** The reported machine: 19 roots, only two of them own sessions. */
const EMPTY_NAMES = Array.from(
  { length: 17 },
  (_, index) => `empty-${String(index + 1).padStart(2, '0')}`,
);
const MACHINE = [
  project('prj_empty_01', 'empty-01', 0),
  project('prj_jerry', 'jerry-ce6a8f5b', 2),
  project('prj_empty_02', 'empty-02', 0),
  project('prj_nini', 'nini-6a44f17c', 15),
  ...EMPTY_NAMES.slice(2).map((name) => project(`prj_${name.replace('-', '_')}`, name, 0)),
];

const CAPS = ['files', 'projects.list'];

const model = (projects, selected = null) =>
  projectSwitcherModel({ capabilities: CAPS, projects, selected });

const values = (options) => options.map((option) => option.value);
const names = (options) => options.map((option) => option.name);

/* -------------------------------------------------------------------------- */
/* 1. collapsed: 全部项目 + the two live projects, 17 rows held back           */
/* -------------------------------------------------------------------------- */

test('19 projects (17 empty): 全部项目 + 2 with sessions, the group collapsed', () => {
  const switcher = model(MACHINE);

  assert.equal(switcher.options.length, 3, '全部项目 + the 2 projects with sessions');
  assert.deepEqual(values(switcher.options), ['', 'prj_nini', 'prj_jerry']);
  assert.deepEqual(names(switcher.options), ['', 'nini-6a44f17c', 'jerry-ce6a8f5b']);
  assert.equal(switcher.all.count, 17, 'the aggregate counts every session (15 + 2)');
  assert.match(switcher.all.label, /^全部项目.*17/);

  assert.equal(switcher.activeLabel, '有会话');
  assert.equal(switcher.empty.length, 17);
  assert.equal(switcher.emptyLabel, '无会话（17）', 'the disclosure carries its own count');

  // Collapsed ⇒ the 17 rows are not rendered at all (not hidden with CSS).
  assert.deepEqual(values(switcherOptions(switcher, false)), values(switcher.options));
  assert.equal(switcherOptions(switcher, false).length, 3);
  for (const emptyId of values(switcher.empty)) {
    assert.equal(
      values(switcherOptions(switcher, false)).includes(emptyId),
      false,
      `${emptyId} must not render while collapsed`,
    );
  }
});

/* -------------------------------------------------------------------------- */
/* 2. expanded: all 17 rows come back                                         */
/* -------------------------------------------------------------------------- */

test('expanding the disclosure renders all 17 empty projects', () => {
  const switcher = model(MACHINE);
  const expanded = switcherOptions(switcher, true);

  assert.equal(expanded.length, 20, '3 visible + 17 unfolded');
  assert.deepEqual(values(expanded), [...values(switcher.options), ...values(switcher.empty)]);
  for (const id of values(switcher.empty)) {
    assert.ok(values(expanded).includes(id), `${id} is selectable once unfolded`);
  }
  // Unfolding appends: the rows above the disclosure keep their order.
  assert.deepEqual(values(expanded).slice(0, 3), ['', 'prj_nini', 'prj_jerry']);
  // Every option is unique (the group is a re-grouping, never a duplicate).
  assert.equal(new Set(values(expanded)).size, expanded.length);
});

/* -------------------------------------------------------------------------- */
/* 3. ordering                                                                */
/* -------------------------------------------------------------------------- */

test('sessions DESC, then name ascending — in both blocks', () => {
  const switcher = model([
    project('prj_c', 'zeta', 5),
    project('prj_a', 'alpha', 5),
    project('prj_b', 'mid', 7),
    project('prj_x', 'box', 0),
    project('prj_y', 'apple', 0),
    project('prj_z', 'cherry', 0),
  ]);

  assert.deepEqual(names(switcher.active), ['mid', 'alpha', 'zeta'], '7 first, then 5/5 by name');
  assert.deepEqual(values(switcher.options), ['', 'prj_b', 'prj_a', 'prj_c']);
  assert.deepEqual(names(switcher.empty), ['apple', 'box', 'cherry'], 'the empty block is by name');

  // `last_used` being NULL everywhere must not leak the wire (path) order in:
  // the same set in a different wire order sorts identically.
  const reordered = model([...MACHINE].reverse());
  assert.deepEqual(values(reordered.options), values(model(MACHINE).options));
  assert.deepEqual(values(reordered.empty), values(model(MACHINE).empty));
});

/* -------------------------------------------------------------------------- */
/* 4. the picked project never folds away                                     */
/* -------------------------------------------------------------------------- */

test('a selected zero-session project stays outside the disclosure', () => {
  const switcher = model(MACHINE, 'prj_empty_01');

  assert.equal(switcher.selected, 'prj_empty_01');
  assert.deepEqual(values(switcher.options), ['', 'prj_nini', 'prj_jerry', 'prj_empty_01']);
  assert.equal(switcher.emptyLabel, '无会话（16）', 'lifted out of the group, not duplicated');
  assert.equal(values(switcher.empty).includes('prj_empty_01'), false);
  assert.equal(switcherOptions(switcher, true).length, 20, 'still 19 projects + 全部项目');
  assert.equal(new Set(values(switcherOptions(switcher, true))).size, 20);

  // A pick that is no longer registered falls back to 全部项目 — nothing folds.
  assert.equal(model(MACHINE, 'prj_gone').selected, '');
});

/* -------------------------------------------------------------------------- */
/* 5. display-only: the wire and the pick are unchanged                        */
/* -------------------------------------------------------------------------- */

test('the disclosure never changes the request: still exactly ?project=<id>', () => {
  const switcher = model(MACHINE, 'prj_empty_02');
  // The only wire input is `selected`, which the store derives from the
  // persisted pick — the disclosure state never reaches `sessionsListPath`.
  assert.equal(
    sessionsListPath({ limit: 30, project: switcher.selected }),
    '/api/sessions?limit=30&project=prj_empty_02',
  );
  for (const open of [false, true]) {
    const rows = switcherOptions(switcher, open);
    assert.equal(
      sessionsListPath({ limit: 30, project: switcher.selected }),
      '/api/sessions?limit=30&project=prj_empty_02',
      `no extra parameter when emptyOpen=${open}`,
    );
    assert.equal(new Set(values(rows)).has('prj_empty_02'), true, 'the pick is always rendered');
  }
  // 全部项目 keeps the byte-identical unscoped URL.
  assert.equal(
    sessionsListPath({ limit: 30, project: model(MACHINE).selected }),
    '/api/sessions?limit=30',
  );
});

/* -------------------------------------------------------------------------- */
/* 6. nothing to fold                                                         */
/* -------------------------------------------------------------------------- */

test('with no zero-session project the group title does not render', () => {
  const switcher = model([
    project('prj_a', 'nini-6a44f17c', 15),
    project('prj_b', 'jerry-ce6a8f5b', 2),
  ]);

  assert.equal(switcher.empty.length, 0);
  assert.equal(switcher.emptyLabel, '', 'no disclosure at all');
  assert.equal(switcher.activeLabel, '', 'a lone block needs no header');
  assert.deepEqual(values(switcherOptions(switcher, true)), ['', 'prj_a', 'prj_b']);
  assert.equal(switcherOptions(switcher, true).length, switcherOptions(switcher, false).length);
});
