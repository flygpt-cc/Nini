#!/usr/bin/env node
/**
 * The session action menu (T702): 删除 must survive the Android menu.
 *
 *   node apps/mobile/scripts/session-actions.test.mjs
 *
 * Android's `Alert` renders three buttons and drops the rest silently
 * (`buttons.slice(0, 3)` in React Native's `Libraries/Alert/Alert.js`). Before
 * T702 the Android menu was 取消 · 置顶 · 重命名 · 删除, so a daemon that
 * advertised `sessions.pin` **and** `sessions.rename` — the normal case, since
 * an unreadable per-agent map counts as "keep the entry" — lost 删除 with no
 * error. The menu is now built from `sessions/actions.ts` and rendered as a
 * scrollable sheet, so this file pins the two properties that made it possible:
 *
 *   1. `sessionActionsFor()` always contains `delete`, for every combination of
 *      capability bits, per-agent maps and sub-session rows ("read-only child");
 *   2. `sessionMenuRows()` never shortens the list — 5 actions yield 6 rows, so
 *      "more actions than the old Alert could hold" is a rendering detail, not
 *      a truncation.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-actions-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const tsconfigPath = path.join(outDir, 'tsconfig.json');
writeFileSync(
  tsconfigPath,
  JSON.stringify(
    {
      compilerOptions: {
        outDir: path.join(outDir, 'build'),
        rootDir: repoRoot,
        module: 'commonjs',
        moduleResolution: 'node',
        target: 'es2022',
        lib: ['es2022', 'dom'],
        strict: true,
        skipLibCheck: true,
        esModuleInterop: true,
        ignoreDeprecations: '6.0',
      },
      files: [
        path.join(appRoot, 'src', 'sessions', 'actions.ts'),
        path.join(appRoot, 'src', 'sessions', 'pin.ts'),
        path.join(appRoot, 'src', 'sessions', 'agentCaps.ts'),
        path.join(appRoot, 'src', 'i18n.ts'),
      ],
    },
    null,
    2,
  ),
);

console.log(`[build] tsc -> ${path.join(outDir, 'build')}`);
execFileSync(tscBin, ['-p', tsconfigPath], { stdio: 'inherit' });

const buildRoot = path.join(outDir, 'build');
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');
mkdirSync(path.join(buildRoot, 'apps', 'mobile', 'src'), { recursive: true });

const require = createRequire(import.meta.url);
const actions = require(path.join(buildRoot, 'apps/mobile/src/sessions/actions.js'));
const { t } = require(path.join(buildRoot, 'apps/mobile/src/i18n.js'));

/* --------------------------------------------------------------- fixtures */

const session = (extra = {}) => ({
  id: 'ses_a',
  title: 'A',
  status: 'idle',
  pinned_at: null,
  ...extra,
});

/** A sub-session row (contract §33): folded under its parent, read-only. */
const childSession = (extra = {}) =>
  session({ id: 'ses_child', parent_id: 'ses_parent', kind: 'subagent', ...extra });

const capsOn = {
  items: [
    {
      id: 'nini',
      caps: { 'sessions.pin': true, 'sessions.rename': true },
    },
  ],
};

/** Every combination that can reach the menu. */
const MATRIX = [
  { name: 'all capabilities', input: { canPin: true, canRename: true, agents: capsOn } },
  { name: 'no capability bits', input: { canPin: false, canRename: false, agents: null } },
  {
    name: 'agent map present, both bits off',
    input: {
      canPin: true,
      canRename: true,
      agents: { items: [{ id: 'nini', caps: { 'sessions.pin': false, 'sessions.rename': false } }] },
    },
  },
  {
    name: 'agent map present, pin only',
    input: {
      canPin: true,
      canRename: true,
      agents: { items: [{ id: 'nini', caps: { 'sessions.pin': true, 'sessions.rename': false } }] },
    },
  },
  {
    name: 'agent map present, rename only',
    input: {
      canPin: true,
      canRename: true,
      agents: { items: [{ id: 'nini', caps: { 'sessions.pin': false, 'sessions.rename': true } }] },
    },
  },
  { name: 'empty agent catalogue', input: { canPin: true, canRename: true, agents: { items: [] } } },
  {
    name: 'unknown agent on the row',
    input: { canPin: true, canRename: true, agents: capsOn, row: { agent: 'opencode' } },
  },
];

const kinds = (list) => list.map((action) => action.kind);

/* ----------------------------------------------------- 删除 is unconditional */

test('删除 is in the menu for every capability / agent combination', () => {
  for (const { name, input } of MATRIX) {
    const row = session(input.row ?? {});
    const list = actions.sessionActionsFor({ session: row, ...input });
    assert.ok(
      kinds(list).includes('delete'),
      `delete must exist with ${name} (got ${kinds(list).join(', ') || 'nothing'})`,
    );
    // …and it is always the last entry, the one a mis-slice would eat first.
    assert.equal(list[list.length - 1].kind, 'delete', `delete must be last with ${name}`);
    assert.equal(list[list.length - 1].destructive, true, 'delete stays destructive');
    assert.equal(list[list.length - 1].label, t('session.delete'));
    assert.equal(list[list.length - 1].testID, 'session-action-delete');
  }
});

test('a pinned row still gets 取消置顶 and 删除', () => {
  const list = actions.sessionActionsFor({
    session: session({ pinned_at: '2026-12-12T09:00:00.000Z' }),
    canPin: true,
    canRename: true,
    agents: capsOn,
  });
  assert.deepEqual(kinds(list), ['unpin', 'rename', 'delete']);
  assert.equal(list[0].label, t('session.unpin'));
});

test('unreadable capability bits can only add entries, never drop 删除', () => {
  // `/api/info` without `capabilities` at all, and a missing per-agent map: the
  // compat rule keeps 置顶/重命名 visible, and 删除 is unaffected either way.
  const unknown = actions.sessionActionsFor({
    session: session(),
    canPin: false,
    canRename: false,
    agents: null,
  });
  assert.deepEqual(kinds(unknown), ['delete']);

  const daemonOnly = actions.sessionActionsFor({
    session: session(),
    canPin: true,
    canRename: true,
    agents: null,
  });
  assert.deepEqual(kinds(daemonOnly), ['pin', 'rename', 'delete']);
});

test('a read-only sub-session row keeps 删除', () => {
  // A pinned child can be listed in 置顶 even though the timeline folds it, so
  // its menu must still be able to remove the row it shows.
  for (const { name, input } of MATRIX) {
    const list = actions.sessionActionsFor({ session: childSession(input.row ?? {}), ...input });
    assert.ok(
      kinds(list).includes('delete'),
      `a sub-session row must keep delete with ${name}`,
    );
  }
  // Without bits there is nothing to edit, so the child menu is just the delete.
  const bare = actions.sessionActionsFor({
    session: childSession(),
    canPin: false,
    canRename: false,
    agents: null,
  });
  assert.deepEqual(kinds(bare), ['delete']);
});

/* ------------------------------------------------ no truncation at any length */

test('the rows are the actions plus 取消 — nothing is sliced at three', () => {
  for (const { name, input } of MATRIX) {
    const list = actions.sessionActionsFor({ session: session(input.row ?? {}), ...input });
    const rows = actions.sessionMenuRows(list);
    assert.equal(rows.length, list.length + 1, `row count with ${name}`);
    assert.deepEqual(
      rows.map((row) => row.kind),
      [...kinds(list), 'cancel'],
      `row order with ${name}`,
    );
    assert.equal(rows[rows.length - 1].label, t('action.cancel'));
    assert.equal(rows[rows.length - 1].testID, 'session-action-cancel');
  }
});

test('a menu wider than the old Alert renders every row (T702)', () => {
  // The old menu was exactly the failing case: 取消 + 3 actions = 4 buttons.
  const real = actions.sessionActionsFor({
    session: session(),
    canPin: true,
    canRename: true,
    agents: capsOn,
  });
  assert.equal(real.length, 3, 'pin + rename + delete: one more than Alert could hold');
  assert.equal(actions.sessionMenuRows(real).length, 4);

  // And the row builder has no cap of its own — a future 4th/5th action is
  // rendered instead of being dropped, which is what "structural" means here.
  const synthetic = ['pin', 'unpin', 'rename', 'delete'].map((kind) => ({
    kind,
    label: `L-${kind}`,
    destructive: kind === 'delete',
    testID: `session-action-${kind}`,
  }));
  synthetic.push({
    kind: 'archive',
    label: 'L-archive',
    destructive: false,
    testID: 'session-action-archive',
  });
  const rows = actions.sessionMenuRows(synthetic);
  assert.equal(rows.length, 6);
  assert.deepEqual(
    rows.map((row) => row.label),
    ['L-pin', 'L-unpin', 'L-rename', 'L-delete', 'L-archive', t('action.cancel')],
  );
});

test('an empty action list is just 取消 (never a menu-less dead end)', () => {
  const rows = actions.sessionMenuRows([]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'cancel');
  assert.deepEqual(actions.cancelRow(), rows[0]);
});

/* ---------------------------------------------------- labels / order / ids */

test('the full menu is ordered 置顶 · 重命名 · 删除 with stable ids', () => {
  const list = actions.sessionActionsFor({
    session: session(),
    canPin: true,
    canRename: true,
    agents: capsOn,
  });
  assert.deepEqual(kinds(list), ['pin', 'rename', 'delete']);
  assert.deepEqual(
    list.map((action) => action.label),
    [t('session.pin'), t('session.rename'), t('session.delete')],
  );
  assert.deepEqual(
    list.map((action) => action.testID),
    ['session-action-pin', 'session-action-rename', 'session-action-delete'],
  );
  // Only 删除 is painted destructive.
  assert.deepEqual(
    list.map((action) => action.destructive),
    [false, false, true],
  );
});

/* ------------------------------------------------------------- wiring */

test('both layouts render the sheet (a layout without it is a dead menu)', () => {
  // The menu is presented by the controller, so a screen that forgets the
  // component turns the long press / `⋯` into a no-op. Phone list and iPad
  // sidebar share the same controller and must both host the sheet.
  for (const file of ['screens/SessionsScreen.tsx', 'components/SessionsSidebar.tsx']) {
    const source = readFileSync(path.join(appRoot, 'src', file), 'utf8');
    assert.match(source, /<SessionActionSheet/, `${file} 必须渲染动作菜单`);
    assert.match(source, /actions=\{actionSheet\?\.actions \?\? \[\]\}/, `${file} 菜单吃同一份动作表`);
    assert.match(source, /runAction\(row\.kind\)/, `${file} 选中即执行`);
  }
  const hook = readFileSync(path.join(appRoot, 'src', 'sessions', 'useSessionActions.ts'), 'utf8');
  // No button array built by hand anymore: the platform fork is iOS native vs.
  // our sheet, never "slice a list to fit three buttons".
  assert.doesNotMatch(hook, /buttons\.push\(/);
  assert.doesNotMatch(hook, /option\.push\(|options\.push\(/);
});
