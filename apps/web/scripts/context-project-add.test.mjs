#!/usr/bin/env node
/**
 * 「＋ 新建项目…」 in the **composer's** project menu (context bar).
 *
 *   node apps/web/scripts/context-project-add.test.mjs
 *
 * 用户 bug（原话）：输入框下方的上下文栏里，项目选择器没有「新建项目」入口。
 * 这一层之前故意不给它传 `onAddProject`（“新建项目是 switcher 级动作”）——这个
 * 判断被推翻了：同一个 `ProjectMenu`，两个入口，同一道能力位门。
 *
 * 钉住五件事（源码结构 + 纯函数；真浏览器里的行为由
 * `capture-context-project-add.mjs` 截图验证）：
 *
 *   1. daemon 有 `workspaces` ⇒ `ContextBar` 给 `ProjectMenu` 传 `onAddProject`；
 *      没有 ⇒ 传 `undefined`（与侧栏同一个 `canAddProject` 判断）；
 *   2. 没有 `workspaces` 能力位 ⇒ 入口根本不渲染（不是灰按钮）：`ProjectMenu`
 *      只在 `onAddProject` 存在时渲染那一行，且该行没有 `disabled`；
 *   3. 点入口 ⇒ 先关弹层（`setPicking(false)`）再开对话框，对话框渲染在
 *      `.context-pop` **之外**（与 bar 同级），outside-click / Escape 关不掉；
 *   4. 成功 ⇒ `onAdded` 先于 `onClose`，`setAdding(false); setPicking(true)`
 *      原地把菜单重开一次；新项目本来就在 `projects` 里，不需要额外刷新；
 *      会话不被自动移动；
 *   5. 回归：侧栏 `SessionFilters` 的入口与行为不变，且它没传 `onAdded`
 *      （新增的可选回调不改变任何既有调用方）。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { compileForNode } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const SRC = path.join(webDir, 'src');

const read = (rel) => readFileSync(path.join(SRC, rel), 'utf8');

const BAR = read('components/ContextBar.tsx');
const MENU = read('components/ProjectSwitcher.tsx');
const DIALOG = read('components/ProjectAddDialog.tsx');
const FILTERS = read('components/SessionFilters.tsx');
const STORE = read('store/useStore.ts');

/* the pure capability gate, compiled with the workspace tsc */
const build = await compileForNode(
  [path.join(SRC, 'lib', 'projectAdd.ts'), path.join(SRC, 'lib', 'projects.ts')],
  'nini-ctx-add-',
);
const addLib = await build.load('lib/projectAdd.js');
const projectsLib = await build.load('lib/projects.js');
const { canAddProject, hasWorkspacesCapability } = addLib;
const { projectSwitcherModel, switcherOptions } = projectsLib;

test.after(() => build.cleanup());

const CAPS = ['files', 'pty', 'projects.list', 'workspaces'];
const NO_WORKSPACES = ['files', 'pty', 'projects.list'];

/** The text of the `onAddProject={…}` prop `ContextBar` hands to `ProjectMenu`. */
const barAddProp = /onAddProject=\{([\s\S]*?)\n\s*\}\n\s*\/>/.exec(BAR)?.[1] ?? '';

/* -------------------------------------------------------------------------- */
/* 1. the menu gets onAddProject exactly when `workspaces` is advertised      */
/* -------------------------------------------------------------------------- */

test('the composer menu receives onAddProject only with the workspaces bit', () => {
  // The pure gate is the same one the sidebar uses (one place, two callers).
  assert.equal(canAddProject(CAPS), true);
  assert.equal(canAddProject(NO_WORKSPACES), false, 'projects.list alone is not enough');
  assert.equal(canAddProject(null), false);
  assert.equal(canAddProject(undefined), false);
  assert.equal(hasWorkspacesCapability(CAPS), true);

  // ContextBar derives one boolean from the store's capabilities row…
  assert.match(
    BAR,
    /const canAdd = canAddProject\(capabilities\)/,
    'one gate, computed from the capabilities the bar already selects',
  );
  // …and only that boolean decides whether the prop exists at all.
  assert.match(
    BAR,
    /onAddProject=\{\s*\n?\s*canAdd\s*\n?\s*\?/,
    'the prop is `canAdd ? … : undefined`',
  );
  assert.match(barAddProp, /: undefined/, 'no capability ⇒ the prop is absent, not a no-op');
  // `onAddProject` reaches `<ProjectMenu>` (the same menu the sidebar renders).
  assert.match(BAR, /<ProjectMenu[\s\S]*onAddProject=/, 'ProjectMenu is the receiver');
  assert.equal(
    /<ProjectMenu[^>]*\bmodel=\{switcher\}/.test(BAR.replace(/\n/g, ' ')) ||
      /model=\{switcher\}/.test(BAR),
    true,
  );
});

/* -------------------------------------------------------------------------- */
/* 2. no workspaces ⇒ no entry at all (never a disabled button)              */
/* -------------------------------------------------------------------------- */

test('without workspaces nothing is rendered — no greyed-out entry', () => {
  // The entry lives inside `ProjectMenu`, behind `onAddProject`: the menu can
  // not render it on its own, so an undefined prop is structurally invisible.
  assert.match(
    MENU,
    /\{onAddProject && \(/,
    'the add row is conditional on the callback, so `undefined` renders nothing',
  );
  const entry = /\{onAddProject && \(([\s\S]*?)\n\s*\)\}/.exec(MENU)?.[1] ?? '';
  assert.match(entry, /data-testid="project-add-entry"/);
  assert.equal(/disabled/.test(entry), false, 'hidden, never disabled');
  // And the bar never passes a placeholder callback to keep a dead button alive.
  assert.equal(/onAddProject=\{\s*\(\)\s*=>/.test(BAR), false, 'no unconditional callback');
  // The dialog itself is mounted only while its own state is on.
  assert.match(BAR, /\{adding && \(\s*\n\s*<ProjectAddDialog/, 'the dialog mount is `adding && …`');
});

/* -------------------------------------------------------------------------- */
/* 3. clicking the entry closes the picker, mounts the dialog outside it      */
/* -------------------------------------------------------------------------- */

test('picking 新建项目 closes the popover and mounts the dialog outside it', () => {
  // Order inside the callback: the popover must be gone before the dialog is
  // mounted, or two outside-click listeners race each other.
  assert.ok(barAddProp.includes('setPicking(false)'), 'the popover closes');
  assert.ok(barAddProp.includes('setAdding(true)'), 'the dialog opens');
  assert.ok(
    barAddProp.indexOf('setPicking(false)') < barAddProp.indexOf('setAdding(true)'),
    'close first, then open',
  );
  // Two independent booleans: one dialog must not be able to close the other.
  assert.match(BAR, /const \[picking, setPicking\] = useState\(false\)/);
  assert.match(BAR, /const \[adding, setAdding\] = useState\(false\)/);

  // Structure: `.context-pop` (the picker) closes before the dialog is even
  // mentioned; the dialog sits at the bar's own level (6-space JSX block, the
  // same as the move-confirm dialog), not nested inside the popover.
  const popAt = BAR.indexOf('className="context-pop"');
  const addBlockAt = BAR.indexOf('{adding && (');
  const dialogAt = BAR.indexOf('<ProjectAddDialog');
  assert.ok(
    popAt > 0 && addBlockAt > popAt && dialogAt > addBlockAt,
    'popover < add block < dialog',
  );
  assert.match(BAR, /^ {6}\{adding && \($/m, 'sibling of the bar, not inside `.context-pop`');
  assert.match(BAR, /^ {8}<ProjectAddDialog$/m, 'mounted one level under the wrapper');
  // The dialog is NOT inside the popover body (`{picking && ( … )}`).
  const pickingBlock = /^ {12}{picking && \(([\s\S]*?)\n {12}\)}/m.exec(BAR)?.[1] ?? '';
  assert.ok(pickingBlock.includes('<ProjectMenu'), 'the popover still owns the menu');
  assert.equal(
    pickingBlock.includes('<ProjectAddDialog'),
    false,
    'the modal is never inside the popover: its outside-click would kill it',
  );
});

/* -------------------------------------------------------------------------- */
/* 4. success re-opens the picker once; the new row is already in the list    */
/* -------------------------------------------------------------------------- */

test('success re-opens the menu once and leaves the session where it was', () => {
  // The callback contract: success reports first, closes after.
  assert.match(DIALOG, /onAdded\?: \(id: string\) => void;/, 'optional, so callers opt in');
  const okBranch = /if \(outcome\.ok\) \{([\s\S]*?)return;/.exec(DIALOG)?.[1] ?? '';
  assert.match(okBranch, /onAdded\?\.\(outcome\.project\?\.id \?\? ''\)/, 'reports the new id');
  assert.ok(
    okBranch.indexOf('onAdded?.') < okBranch.indexOf('onClose()'),
    'onAdded runs before onClose (which may reset the state it just set)',
  );
  assert.match(
    DIALOG,
    /\[addProject, busy, keepScope, name, onAdded, onClose, path\]/,
    'the dep list too',
  );

  // The bar's handler: dialog gone, picker back — once, in that order.
  const added = /onAdded=\{\(\) => \{([\s\S]*?)\n\s*\}\}/.exec(BAR)?.[1] ?? '';
  assert.ok(added.includes('setAdding(false)'), 'the dialog closes');
  assert.ok(added.includes('setPicking(true)'), 'the picker comes back');
  assert.ok(
    added.indexOf('setAdding(false)') < added.indexOf('setPicking(true)'),
    'close the dialog, then re-open the picker',
  );
  assert.equal(
    (BAR.match(/setPicking\(true\)/g) ?? []).length,
    1,
    'exactly one re-open — never a loop with outside-click',
  );
  // A brand-new project has zero sessions, i.e. it lives behind 「▸ 无会话」:
  // the re-opened picker unfolds that group once, or the row is one click buried.
  assert.ok(added.includes('setRevealNew(true)'), 'the re-opened menu shows the 无会话 group');
  assert.match(BAR, /initialEmptyOpen=\{revealNew\}/, 'the flag reaches the menu');
  assert.match(MENU, /useState\(initialEmptyOpen\)/, 'the disclosure starts unfolded');

  // No auto-move, no extra refresh: the add path never touches the session or
  // the project list (the store's `addProject` already re-read it) …
  assert.equal(/moveSessionToProject|pickProject\(/.test(added), false, 'the session stays put');
  assert.equal(/loadProjects\(/.test(added), false, 'the store already refreshed `projects`');
  // … and it must not re-scope either: a brand-new project owns zero sessions,
  // so selecting it would deselect the open conversation (and the composer that
  // opened the dialog). The dialog asks the store for `select: false`.
  assert.match(DIALOG, /keepScope = false/, 'opt-in, default is the sidebar behaviour');
  assert.match(DIALOG, /select: !keepScope/, 'the switch reaches the store');
  assert.match(BAR, /<ProjectAddDialog\s*\n\s*keepScope\b/, 'the composer keeps its scope');
  assert.match(
    STORE,
    /if \(match && input\.select !== false\) await get\(\)\.selectProject\(match\.id\)/,
    'the store honours it (omitted ⇒ select, unchanged for every other caller)',
  );
  assert.match(
    STORE,
    /addProject\(input: \{\s*\n\s*path: string;\s*\n\s*name\?: string;/,
    'the type',
  );
  // … which is enough: the refreshed row is a menu row with zero extra work.
  const model = projectSwitcherModel({
    capabilities: CAPS,
    projects: [
      { id: 'prj_nini', path: '/w/nini', name: 'nini', remote: null, sessions: 2 },
      { id: 'prj_foo', path: '/w/foo', name: 'foo', remote: null, sessions: 0 },
    ],
    selected: 'prj_nini',
  });
  assert.ok(model, 'the switcher model exists with projects.list');
  assert.deepEqual(
    switcherOptions(model, true)
      .map((row) => row.value)
      .filter(Boolean)
      .sort(),
    ['prj_foo', 'prj_nini'],
    'the brand-new (zero-session) row is in the menu, behind the disclosure at most',
  );
});

/* -------------------------------------------------------------------------- */
/* 5. regression: the sidebar entry is untouched, and has no onAdded          */
/* -------------------------------------------------------------------------- */

test('the sidebar filter row keeps its add entry and passes no onAdded', () => {
  assert.match(FILTERS, /onAddProject=\{\s*canAddProject\(server\?\.capabilities\)/, 'same gate');
  const filtersAddProp = /onAddProject=\{([\s\S]*?): undefined/.exec(FILTERS)?.[1] ?? '';
  assert.ok(filtersAddProp.includes('setAdding(true)'), 'the callback opens the dialog');
  assert.ok(
    filtersAddProp.indexOf('close()') < filtersAddProp.indexOf('setAdding(true)'),
    'close the dropdown, then open the dialog — unchanged',
  );
  // The dialog still lives outside the dropdown, and the close-only call shape
  // is exactly what it was — a new optional prop changes no existing caller.
  assert.match(
    FILTERS,
    /\{adding && <ProjectAddDialog onClose=\{\(\) => setAdding\(false\)\} \/>\}/,
  );
  assert.equal(/onAdded/.test(FILTERS), false, 'the sidebar does not opt in');
  assert.equal(/onAdded/.test(MENU), false, 'the menu never renders the dialog itself');
});
