#!/usr/bin/env node
/**
 * 底部三 tab —— 对话 / 娱乐 / 创作（console，窄屏）。
 *
 *   node apps/web/scripts/bottom-tabs.test.mjs
 *
 * 用户口径（0.5 定的，T659 落地）：Web 只在窄屏显示底部 tab 栏（与现有
 * `@media (max-width: 900px)` 同一个断点）；桌面宽度（≥901px）的渲染结果必须与
 * 改动前完全一致；「创作」仍是空态骨架；「娱乐」自 T772 起是真实页面（首页 /
 * 对局），所以它没有空态面板，也不在 `blankPane()` 里。切换 tab 不能触发路由跳走。
 *
 * 这里锁住的规则：
 *
 *   1. 三个 tab，顺序与手机端一致，文案走同名 key（`tabs.*`）；
 *   2. 窄屏才成立：`effectiveTab()` 在宽屏永远给回 对话，空态面板 `blankPane()`
 *      只有非对话 tab 才有；
 *   3. 宽的窗口一格不动：`.bottom-tabs` / `.tab-blank` 默认 `display: none`，
 *      只有 900px 及以下的断点里 `.bottom-tabs` 才 `display: flex`；
 *   4. 组件真的渲染出三个 tab 按钮（react-dom/server 静态渲染），选中态唯一；
 *   5. 切换是本地 state：底栏里没有 `navigate`、没有 router 依赖；
 *   6. 文案中英齐全、英文里没有中文字符。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '..', '..');
const src = path.join(webDir, 'src');

const read = (relative) => readFileSync(path.join(src, relative), 'utf8');
const layoutSrc = read('components/AppLayout.tsx');
const barSrc = read('components/BottomTabs.tsx');
const css = read('index.css');
const { MESSAGES } = await import(pathToFileURL(path.join(src, 'lib/i18n.ts')).href);

// The bar imports `clsx` + the copy layer, so the emit needs a node_modules it can
// resolve: compile into a temp dir and point a symlink at the repo's store.
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-web-bottom-tabs-'));
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  [
    path.join(src, 'lib/bottom-tabs.ts'),
    path.join(src, 'components/BottomTabs.tsx'),
    '--outDir',
    outDir,
    '--rootDir',
    repoRoot,
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--jsx',
    'react-jsx',
    '--skipLibCheck',
    '--noCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const require = createRequire(import.meta.url);
const tabs = require(path.join(outDir, 'apps/web/src/lib/bottom-tabs.js'));
const { BottomTabs } = require(path.join(outDir, 'apps/web/src/components/BottomTabs.js'));

const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;

test('three tabs, same order and copy keys as the phone', () => {
  assert.deepEqual(
    tabs.TABS.map((tab) => tab.id),
    ['chat', 'entertainment', 'creation'],
  );
  assert.deepEqual(
    tabs.TABS.map((tab) => tab.labelKey),
    ['tabs.chat', 'tabs.entertainment', 'tabs.creation'],
  );
  assert.deepEqual(
    tabs.TABS.map((tab) => tab.testID),
    ['bottom-tab-chat', 'bottom-tab-entertainment', 'bottom-tab-creation'],
  );
  assert.equal(tabs.DEFAULT_TAB, 'chat');
  assert.equal(tabs.NARROW_QUERY, '(max-width: 900px)', 'same breakpoint as the stylesheet');
});

test('narrow shows the tapped tab, wide always falls back to 对话', () => {
  assert.equal(tabs.effectiveTab('entertainment', true), 'entertainment');
  assert.equal(tabs.effectiveTab('creation', true), 'creation');
  assert.equal(tabs.effectiveTab('chat', true), 'chat');

  // Desktop: no matter what was tapped on a narrow window, the console is in
  // front — so widening the window never paints an empty pane.
  for (const id of ['chat', 'entertainment', 'creation']) {
    assert.equal(tabs.effectiveTab(id, false), 'chat');
  }
  assert.equal(tabs.blankPane('chat'), null);
  // T772: 娱乐 is a real page now, so it has no blank pane. 创作 still does.
  assert.equal(tabs.blankPane('entertainment'), null);
  assert.deepEqual(
    { ...tabs.blankPane('creation') },
    {
      id: 'creation',
      labelKey: 'tabs.creation',
      glyph: '◇',
      titleKey: 'creation.empty.title',
      bodyKey: 'creation.empty.body',
    },
  );
});

test('the bar renders three tabs with exactly one selected', () => {
  const html = renderToStaticMarkup(
    createElement(BottomTabs, { active: 'entertainment', onChange: () => {} }),
  );
  assert.equal((html.match(/role="tab"/g) ?? []).length, 3, 'three tab buttons');
  assert.equal((html.match(/role="tablist"/g) ?? []).length, 1);
  assert.equal((html.match(/aria-selected="true"/g) ?? []).length, 1, 'one selection');
  for (const id of ['chat', 'entertainment', 'creation']) {
    assert.ok(html.includes(`data-testid="bottom-tab-${id}"`), `missing ${id}`);
  }
  assert.match(html, /data-tab="entertainment"/);
  assert.equal((html.match(/bottom-tab is-active/g) ?? []).length, 1);
  for (const label of ['对话', '娱乐', '创作']) assert.ok(html.includes(label), `missing ${label}`);
  assert.match(html, /aria-label="主导航"/);
});

test('switching is local state — no routing, no history entry', () => {
  assert.doesNotMatch(barSrc, /react-router/, 'the bar must not reach the router');
  assert.doesNotMatch(barSrc, /navigate\(/);
  assert.match(barSrc, /onClick=\{\(\) => onChange\(tab\.id\)\}/);

  assert.match(layoutSrc, /useState<TabId>\(\(\) =>/);
  assert.match(layoutSrc, /tabFromQuery\(window\.location\.search\)/);
  assert.match(layoutSrc, /<BottomTabs active=\{activeTab\} onChange=\{changeTab\} \/>/);
  // The console is hidden, not unmounted: it keeps the conversation and the
  // file/terminal panes alive underneath the entertainment page / empty pane.
  assert.match(
    layoutSrc,
    /<div className="main" style=\{hideConsole \? \{ display: 'none' \} : undefined\}>/,
  );
});

test('CSS: hidden on desktop, flex only below 901px', () => {
  // Base rules (all widths) hide both the bar and the empty pane.
  assert.match(css, /\.bottom-tabs,\n\.tab-blank \{\n {2}display: none;\n\}/);

  // The 900px block is the only place the bar turns into a row.
  const blocks = [];
  let from = 0;
  for (;;) {
    const open = css.indexOf('@media (max-width: 900px) {', from);
    if (open === -1) break;
    let depth = 0;
    let index = css.indexOf('{', open);
    for (; index < css.length; index += 1) {
      if (css[index] === '{') depth += 1;
      else if (css[index] === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    blocks.push(css.slice(open, index + 1));
    from = index;
  }
  const tabBlock = blocks.find((block) => block.includes('.bottom-tabs'));
  assert.ok(tabBlock, 'no @media (max-width: 900px) block styles .bottom-tabs');
  assert.match(tabBlock, /\.bottom-tabs \{\n {4}display: flex;/);
  assert.match(tabBlock, /padding-bottom: env\(safe-area-inset-bottom, 0px\)/);
  assert.match(tabBlock, /\.bottom-tab\.is-active::after/);
  assert.match(tabBlock, /\.tab-blank \{/);

  // ≥901px: the bar is in the DOM but out of layout, and the empty pane is not
  // rendered at all (`effectiveTab` pins 对话) — that is the zero-change claim.
  assert.ok(!css.includes('@media (min-width: 901px) and'), 'no desktop override needed');
});

test('copy: both languages, same keys as the phone, no Chinese in English', () => {
  const keys = [
    'tabs.aria',
    'tabs.chat',
    'tabs.entertainment',
    'tabs.creation',
    'entertainment.home.title',
    'entertainment.home.offlineNote',
    'entertainment.run.local',
    'entertainment.usage.missing',
    'creation.empty.title',
    'creation.empty.body',
  ];
  for (const key of keys) {
    const entry = MESSAGES[key];
    assert.ok(entry, `missing copy key ${key}`);
    assert.ok(entry.zh?.trim(), `${key} needs Chinese`);
    assert.ok(entry.en?.trim(), `${key} needs English`);
    assert.doesNotMatch(entry.en, CJK, `${key} has Chinese in its English value`);
  }
  assert.equal(MESSAGES['tabs.chat'].zh, '对话');
  assert.equal(MESSAGES['tabs.chat'].en, 'Chat');
  assert.equal(MESSAGES['entertainment.home.title'].zh, '娱乐');
  assert.match(MESSAGES['creation.empty.title'].en, /coming soon/);
  assert.equal(MESSAGES['entertainment.empty.title'], undefined, 'the old skeleton copy is gone');
});
