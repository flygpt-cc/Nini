#!/usr/bin/env node
/**
 * 底部三 tab —— 对话 / 娱乐 / 创作（手机 shell）。
 *
 *   node scripts/bottom-tabs.test.mjs
 *
 * 用户口径（0.5 定的，T659 落地）：手机固定底部 tab 栏，三个 tab 常驻；
 * 「对话」就是原来那套 screen 栈（会话列表 ↔ 会话页）；「娱乐」（T771）是
 * 8 个内置包 + 继续上一局 + 我玩过的；「创作」（T774）是模板 + 最近作品 +
 * 新建，首页只读设备本地的最近作品索引（**零请求**），作品目录只在该作品被
 * 打开后才读；生成一定要过成本确认。切换 tab 不能丢状态：切到娱乐再切回对话，
 * 会话还在、列表滚动位置不重置（用隐藏而不是卸载保住）。
 *
 * 这里锁住的规则：
 *
 *   1. 三个 tab 常驻、顺序固定、文案走同名 key、testID 稳定；
 *   2. 选中态唯一，且只有 `visiblePanes()` 一个来源；
 *   3. 面板是「隐藏」不是「卸载」：三个面板在 App.tsx 里无条件渲染，对话面板
 *      里仍是同一个 `renderPane()`，切 tab 不会碰 `screen` 栈；
 *   4. 创作首页只读本地「最近作品」，娱乐首页只读本地目录，两者首帧都不发
 *      请求；生成/对局一定要过成本确认；
 *   5. 底栏踩安全区（`insets.bottom`）；
 *   6. 文案两端齐全：中英都有、英文里没有中文字符。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-bottom-tabs-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

/** Source of a file, relative to `apps/mobile`. */
const read = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

// The tab model is dependency-free TypeScript (`layout/bottom-tabs.ts`), compiled
// exactly like the other pure-module tests (topbar / dock / breakpoints).
execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/layout/bottom-tabs.ts'),
    '--outDir',
    outDir,
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--strict',
    '--skipLibCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const tabs = await import(pathToFileURL(path.join(outDir, 'bottom-tabs.js')).href);
const { MESSAGES, setLang, t } = await import(
  pathToFileURL(path.join(appRoot, 'src/i18n.ts')).href
);

const app = read('App.tsx');
const bar = read('src/components/BottomTabs.tsx');

const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;

test('three permanent tabs, in a fixed order, on shared copy keys', () => {
  assert.deepEqual(
    tabs.TABS.map((tab) => tab.id),
    ['chat', 'entertainment', 'creation'],
  );
  assert.deepEqual(
    tabs.TABS.map((tab) => tab.labelKey),
    ['tabs.chat', 'tabs.entertainment', 'tabs.creation'],
    'the same key names the console uses',
  );
  assert.deepEqual(
    tabs.TABS.map((tab) => tab.testID),
    ['bottom-tab-chat', 'bottom-tab-entertainment', 'bottom-tab-creation'],
  );
  for (const tab of tabs.TABS) assert.ok(tab.glyph.trim(), `tab ${tab.id} needs an icon`);
  assert.equal(tabs.TABS_TEST_ID, 'bottom-tabs');
  assert.equal(tabs.DEFAULT_TAB, 'chat', '对话 is where the app lands');
});

test('exactly one tab is selected, and it is the only one in front', () => {
  for (const id of ['chat', 'entertainment', 'creation']) {
    const visible = tabs.visiblePanes(id);
    const on = Object.entries(visible).filter(([, value]) => value);
    assert.equal(on.length, 1, `exactly one pane in front for ${id}`);
    assert.equal(on[0][0], id);
    assert.equal(tabs.paneDisplay(visible[id]), 'flex');
    for (const [other, value] of Object.entries(visible)) {
      if (other === id) continue;
      assert.equal(tabs.paneDisplay(value), 'none');
    }
  }
  // The bar derives the highlight from the same rule; no second hard-coded list.
  assert.match(bar, /const selected = tab\.id === active;/);
  assert.match(bar, /accessibilityState=\{\{ selected \}\}/);
});

test('leaving 对话 hides its pane instead of unmounting it', () => {
  // 往返一次：显示 → 隐藏 → 显示。全程同一棵子树，`display` 是唯一变化。
  const roundTrip = ['chat', 'entertainment', 'chat'].map((id) => tabs.paneDisplay(id === 'chat'));
  assert.deepEqual(roundTrip, ['flex', 'none', 'flex']);

  // The shell renders all three panes unconditionally — no `tab === 'x' && <X/>`
  // mount gate that would tear the conversation down.
  for (const id of ['chat', 'entertainment', 'creation']) {
    assert.ok(app.includes(`testID="tab-pane-${id}"`), `missing pane ${id}`);
  }
  assert.equal(
    (app.match(/display: paneDisplay\(tab === '\w+'\)/g) ?? []).length,
    3,
    'every pane is hidden/shown by the same rule',
  );
  // No `tab === 'x' && <Pane/>` mount gate. (T1332: the panes take
  // `active={tab === 'x' && connected}` as a prop, so match a JSX mount gate,
  // not any boolean prop.)
  for (const id of ['chat', 'entertainment', 'creation']) {
    assert.doesNotMatch(
      app,
      new RegExp(`tab === '${id}'\\s*&&\\s*<`),
      `pane ${id} must not be mount-gated on tab`,
    );
  }
  assert.doesNotMatch(app, /tab !== 'chat' &&/);

  // 对话 面板里还是原来那段表达式：`renderPane()`（screen 栈原地不动）。
  assert.match(app, /testID="tab-pane-chat"[\s\S]{0,400}renderPane\(\)/);

  // Tab state and the screen stack are separate: switching tabs never routes.
  assert.match(app, /const \[tab, setTab\] = useState<TabId>\(DEFAULT_TAB\)/);
  assert.match(app, /<BottomTabs active=\{tab\} onChange=\{setTab\} \/>/);
  assert.doesNotMatch(app, /onChange=\{[^}]*setScreen/, 'a tab tap must not move the screen stack');
});

test('the bar belongs to the list pages and respects the safe area', () => {
  // 2026-12-11：底栏不再「连上就常驻」—— 和顶栏同一个 `chrome` 门控，只在
  // 三个列表页出现（详情页整屏归页面自己）。真值表见 nav-chrome.test.mjs。
  assert.match(app, /\{chrome \? <BottomTabs active=\{tab\} onChange=\{setTab\} \/> : null\}/);
  assert.match(bar, /useSafeAreaInsets\(\)/);
  assert.match(bar, /paddingBottom: insets\.bottom/);
  assert.match(bar, /testID=\{TABS_TEST_ID\}/);
  assert.match(bar, /accessibilityRole="tablist"/);
  assert.match(bar, /accessibilityRole="tab"/);
  assert.match(bar, /onPress=\{\(\) => onChange\(tab\.id\)\}/);
});

test('创作 and 娱乐 are real surfaces now, and neither home talks to the daemon', () => {
  // 创作 (T774): templates + recents + new. The home reads the device-local
  // shortcut list only — opening a work is what touches `/api/files/*`, and a
  // run only starts after the cost confirmation (`creation.test.mjs`).
  const creation = read('src/screens/CreationScreen.tsx');
  assert.match(creation, /testID="creation-home"/);
  assert.match(creation, /t\('creation\.home\.title'\)/);
  assert.match(creation, /testID="creation-recent"/);
  assert.match(creation, /testID="creation-new"/);
  assert.doesNotMatch(creation, /creation\.empty/, 'the empty state is gone');
  assert.doesNotMatch(creation, /testID="creation-empty"/);
  for (const banned of ['useStore(', 'fetch(', '/api', 'creation-empty']) {
    assert.ok(!creation.includes(banned), `CreationScreen must not carry ${banned}`);
  }

  // 娱乐 (T771) is no longer an empty state: the home screen lists the eight
  // built-in packs from the local catalogue. What it must NOT do is talk to the
  // daemon from the list — every request belongs to a run, behind the explicit
  // cost confirmation (see `entertainment.test.mjs`).
  const entertainment = read('src/screens/EntertainmentScreen.tsx');
  assert.doesNotMatch(entertainment, /entertainment\.empty/);
  assert.match(entertainment, /BUILT_IN_PACKS|packCards\(/, 'the home screen lists the packs');
  assert.doesNotMatch(entertainment, /fetch\(/, 'no raw fetch in the entertainment home');
  assert.doesNotMatch(
    entertainment,
    /'\/api|"\/api/,
    'the home screen carries no daemon path — requests are the run screen’s job',
  );
  assert.match(entertainment, /testID="entertainment-home"/);
});

test('actions that land in the 对话 stack also select that tab', () => {
  // 设置 / 文件 / 终端 / 新会话都是对话栈里的东西：从娱乐点它们时必须把 tab
  // 切回对话，否则会开在 display:none 的面板里（屏幕上什么都不发生）。
  const body = app.slice(app.indexOf('const openSettings'), app.indexOf('const runPaletteAction'));
  for (const marker of ["setTab('chat')"]) {
    assert.ok(
      (body.match(new RegExp(marker.replace(/[()']/g, '\\$&'), 'g')) ?? []).length >= 2,
      'settings / files / terminal open back on 对话',
    );
  }
  // T818: opening the new-session sheet still lands on the 对话 tab first, so
  // the sheet is not opened over a hidden (display:none) panel.
  assert.match(
    app,
    /const newSession = useCallback\(\(\) => \{\n\s+setTab\('chat'\);\n\s+setNewSessionOpen\(true\);/,
  );
});

test('both languages are complete and English carries no Chinese', () => {
  const keys = [
    'tabs.aria',
    'tabs.chat',
    'tabs.entertainment',
    'tabs.creation',
    'creation.home.title',
    'creation.home.recentEmpty',
    'creation.new.confirm',
    'entertainment.home.title',
    'entertainment.home.continue',
    'entertainment.home.played',
    'entertainment.confirm.start',
  ];
  for (const key of keys) {
    const entry = MESSAGES[key];
    assert.ok(entry, `missing copy key ${key}`);
    assert.ok(entry.zh?.trim(), `${key} needs Chinese`);
    assert.ok(entry.en?.trim(), `${key} needs English`);
    assert.doesNotMatch(entry.en, CJK, `${key} has Chinese in its English value`);
  }

  setLang('zh');
  assert.equal(t('tabs.chat'), '对话');
  assert.equal(t('tabs.entertainment'), '娱乐');
  assert.equal(t('tabs.creation'), '创作');
  assert.match(t('creation.home.title'), /创作/);
  assert.match(t('entertainment.home.title'), /娱乐/);

  setLang('en');
  assert.equal(t('tabs.chat'), 'Chat');
  assert.equal(t('tabs.entertainment'), 'Entertainment');
  assert.equal(t('tabs.creation'), 'Creation');
  assert.match(t('creation.home.title'), /Creation/);
  assert.match(t('entertainment.home.title'), /entertainment/i);
  assert.doesNotMatch(t('creation.home.recentEmpty'), CJK);
  assert.doesNotMatch(t('entertainment.home.title'), CJK);
  setLang('zh');
});
