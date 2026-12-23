#!/usr/bin/env node
/**
 * App chrome = 顶栏（ConnectionBar）+ 底栏（BottomTabs），**只在三个列表页**出现。
 *
 *   node scripts/nav-chrome.test.mjs
 *
 * 用户口径（2026-12-11）：手机 App 连上之后，顶部 `● Online` 一行与底部三 tab
 * 现在到处都在；点进会话页 / 文件 / 终端 / 设置还留着，详情页就被压成一小块。
 * 要的是「两者只在列表页出现」—— 对话 tab 的会话列表、娱乐、创作；任何详情页
 * **都没有顶栏、没有底栏**，整屏归详情页。
 *
 * T1332 收紧了两个漏口：
 *
 *   1. iPad / 宽屏（`splitView`）不再「恒 true」：侧栏可以留着，但详情页的
 *      顶栏 + 底栏必须收起（旧规则 `if (splitView) return true` 会把详情页
 *      重新塞回外壳里）；
 *   2. 娱乐 / 创作 tab 也要看**自己的内部流程**：首页（列表页）有 chrome，
 *      confirm / run / replay（娱乐）与 new / work / run（创作）是详情页 ——
 *      没有顶栏、没有底栏，靠自己的返回按钮 / 滑动 / Android 返回键回去。
 *
 * 这里锁住两件事：
 *
 *   1. 判定函数 `showsAppChrome(active, screen, paneDetail)` 的真值表；
 *   2. **接线**：`App.tsx` 里顶栏与底栏被同一个 `chrome` 变量门控，娱乐 /
 *      创作面板用 `active` + `onDetailChange` 上报详情态，且隐藏面板的陈旧
 *      详情标志不会影响当前 tab。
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-nav-chrome-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const read = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

// Same seam as `bottom-tabs.test.mjs`: the rule is dependency-free TypeScript,
// compiled by tsc straight into a temp dir (no bundler, no React runtime).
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

const { showsAppChrome } = await import(pathToFileURL(path.join(outDir, 'bottom-tabs.js')).href);

const app = read('App.tsx');

const SCREENS = ['connect', 'sessions', 'chat', 'files', 'media', 'terminal', 'share', 'settings'];
const TABS = ['chat', 'entertainment', 'creation'];
const DETAILS = ['chat', 'files', 'media', 'terminal', 'share', 'settings'];

test('对话 tab：只在会话列表有 chrome', () => {
  assert.equal(showsAppChrome('chat', 'sessions', false), true);
  for (const screen of DETAILS) {
    assert.equal(
      showsAppChrome('chat', screen, false),
      false,
      `对话 + ${screen} 是详情页，顶栏底栏都必须没有`,
    );
    // iPad / 宽屏形态（旧 splitView=true）也不能把详情页的 chrome 放回来。
    assert.equal(
      showsAppChrome('chat', screen, true),
      false,
      `对话 + ${screen} 在任何宽度下都没有 chrome`,
    );
  }
});

test('娱乐 / 创作：首页（列表页）有 chrome，内部详情流程一律没有', () => {
  for (const tab of ['entertainment', 'creation']) {
    for (const screen of SCREENS.filter((name) => name !== 'connect')) {
      assert.equal(showsAppChrome(tab, screen, false), true, `${tab} + ${screen} 首页`);
      assert.equal(
        showsAppChrome(tab, screen, true),
        false,
        `${tab} + ${screen} 详情流程必须收起顶栏底栏`,
      );
    }
  }
});

test('连接页：本来就没有底栏（也没有顶栏）', () => {
  for (const tab of TABS) {
    assert.equal(showsAppChrome(tab, 'connect', false), false);
    assert.equal(showsAppChrome(tab, 'connect', true), false);
  }
});

test('iPad / 宽屏：详情页不再恒 true，只有列表页有 chrome', () => {
  // 旧规则 `if (splitView) return true` 被删掉了：宽屏的详情页同样整屏归页面。
  assert.equal(showsAppChrome('chat', 'chat', false), false);
  assert.equal(showsAppChrome('chat', 'sessions', false), true);
  assert.equal(showsAppChrome('entertainment', 'sessions', true), false);
  assert.equal(showsAppChrome('creation', 'files', true), false);
  // 单独点名用户提的那一格：iPad 上会话页旁边侧栏可以留，但顶栏 + 底栏没有。
  assert.equal(showsAppChrome('chat', 'chat', false), false);
});

test('真值表：手机形态下只有三个列表页为 true', () => {
  const lists = [];
  for (const tab of TABS) {
    for (const screen of SCREENS) {
      if (showsAppChrome(tab, screen)) lists.push(`${tab}+${screen}`);
    }
  }
  assert.deepEqual(lists, [
    'chat+sessions',
    'entertainment+sessions',
    'entertainment+chat',
    'entertainment+files',
    'entertainment+media',
    'entertainment+terminal',
    'entertainment+share',
    'entertainment+settings',
    'creation+sessions',
    'creation+chat',
    'creation+files',
    'creation+media',
    'creation+terminal',
    'creation+share',
    'creation+settings',
  ]);
  // 任意内部详情流程（paneDetail=true）只剩对话列表这一格。
  const detail = [];
  for (const tab of TABS) {
    for (const screen of SCREENS) {
      if (showsAppChrome(tab, screen, true)) detail.push(`${tab}+${screen}`);
    }
  }
  assert.deepEqual(detail, ['chat+sessions']);
});

test('接线：顶栏与底栏由同一个 chrome 变量门控', () => {
  // 一个来源：`paneDetail` 由当前 tab 自己的详情态决定（隐藏面板不参与），
  // `chrome = connected && showsAppChrome(tab, screen.name, paneDetail)`。
  assert.match(
    app,
    /const paneDetail =\s*\n\s*tab === 'entertainment' \? entertainmentDetail : tab === 'creation' \? creationDetail : false;/,
    'paneDetail 必须只取当前 tab 自己的详情态（隐藏面板的旧流程不能影响它）',
  );
  assert.match(
    app,
    /const chrome = connected && showsAppChrome\(tab, screen\.name, paneDetail\);/,
    'chrome 必须是 connected 与纯函数的合成，且喂的是当前 tab / screen / 当前面板详情态',
  );
  // 只算一次 —— 顶栏和底栏不能各算一遍（会漂移成一处在、一处不在）。
  assert.equal((app.match(/showsAppChrome\(/g) ?? []).length, 1, 'showsAppChrome 只调用一次');
  // 旧接线（showSidebar 恒 true）必须消失。
  assert.doesNotMatch(
    app,
    /showsAppChrome\(tab, screen\.name, showSidebar\)/,
    'iPad/宽屏不能再把 showSidebar 直接当 chrome 开关',
  );

  // 两处门控：`{chrome ? (` + `<ConnectionBar`、`{chrome ? <BottomTabs`。
  assert.match(app, /\{chrome \? \(\s*<ConnectionBar/, 'ConnectionBar 必须被 chrome 门控');
  assert.match(
    app,
    /\{chrome \? <BottomTabs active=\{tab\} onChange=\{setTab\} \/> : null\}/,
    'BottomTabs 必须被同一个 chrome 门控',
  );
  assert.equal((app.match(/\{chrome \?/g) ?? []).length, 2, '恰好两处：顶栏 + 底栏');

  // T1377：横屏全屏视觉游戏（entertainmentFullscreen）即使宽度超过 split
  // 阈值（iPhone 横屏 852pt > 700）也必须隐藏侧栏，游戏铺满整个横屏；退出后
  // entertainmentFullscreen 回 false，layout.showSidebar 恢复，侧栏随之回来。
  assert.match(
    app,
    /const showSidebar = layout\.showSidebar && connected && !entertainmentFullscreen;/,
    '全屏横屏游戏必须隐藏 split 侧栏（showSidebar 要带 !entertainmentFullscreen）',
  );
  assert.match(
    app,
    /\{showSidebar \? \(\s*\n\s*<SessionsSidebar/,
    'SessionsSidebar 仍由 showSidebar 门控（全屏时为 null）',
  );

  // 反证：老的 `connected` 直接门控不能再留在渲染里（否则详情页仍有一条栏）。
  assert.doesNotMatch(app, /connected \? \(\s*<ConnectionBar/, 'ConnectionBar 不能还挂在 connected 上');
  assert.doesNotMatch(app, /connected \? <BottomTabs/, 'BottomTabs 不能还挂在 connected 上');
});

test('T1332：娱乐 / 创作面板上报详情态，App 按 active 与当前 tab 计算 chrome', () => {
  assert.match(app, /const \[entertainmentDetail, setEntertainmentDetail\] = useState\(false\);/);
  assert.match(app, /const \[creationDetail, setCreationDetail\] = useState\(false\);/);
  assert.match(
    app,
    /<EntertainmentScreen[\s\S]{0,200}?active=\{tab === 'entertainment' && connected\}[\s\S]{0,200}?onDetailChange=\{setEntertainmentDetail\}/,
    'EntertainmentScreen 必须拿到 active 与稳定的 onDetailChange',
  );
  assert.match(
    app,
    /<CreationScreen[\s\S]{0,200}?active=\{tab === 'creation' && connected\}[\s\S]{0,200}?onDetailChange=\{setCreationDetail\}/,
    'CreationScreen 必须拿到 active 与稳定的 onDetailChange',
  );
});

test('安全区：顶栏缺席时 paddingTop 那层仍在，且不会双倍', () => {
  // 保留 paddingTop 包装层（否则详情页内容顶到刘海）；T1352 起全屏视觉游戏
  // 走 topSafeAreaFullscreen（paddingTop 0 + 黑底），非全屏仍用 insets.top。
  assert.equal(
    (app.match(/\{ paddingTop: insets\.top \}/g) ?? []).length,
    1,
    'paddingTop: insets.top 的包装层必须恰好一层',
  );
  assert.match(
    app,
    /entertainmentFullscreen\s*\?\s*styles\.topSafeAreaFullscreen\s*:\s*\{ paddingTop: insets\.top \}/,
    '全屏游戏时安全区包装层切到 topSafeAreaFullscreen，退出后恢复 insets.top',
  );
  assert.match(
    app,
    /rootFullscreen: \{\s*\n\s*backgroundColor: '#000000',\s*\n\s*\},/,
    '全屏时 root 必须是黑底',
  );
  assert.match(
    app,
    /topSafeAreaFullscreen: \{\s*\n\s*paddingTop: 0,\s*\n\s*backgroundColor: '#000000',\s*\n\s*\},/,
    '全屏时刘海/状态栏区域必须黑色且无 paddingTop',
  );
  // 这层不能被塞进条件表达式里跟着顶栏一起消失。
  assert.doesNotMatch(app, /\{chrome &&[^}]*paddingTop: insets\.top/);
  // 详情页自己不叠加 insets.top（不出现双倍 padding）—— 只允许 bottom 侧。
  for (const file of ['src/screens/ChatScreen.tsx', 'src/screens/FilesScreen.tsx', 'src/screens/TerminalScreen.tsx', 'src/screens/SettingsScreen.tsx']) {
    const src = read(file);
    assert.doesNotMatch(src, /paddingTop: insets\.top|top: insets\.top/, `${file} 不能自己再加 insets.top`);
  }
});

test('详情页都有自己的返回入口（藏了栏也不会变成死路）', () => {
  const pane = app.slice(app.indexOf('const renderPane = () => {'), app.indexOf('return (\n    <View style={[styles.root'));
  for (const marker of [
    /<FilesScreen onBack=\{/,
    /<TerminalScreen onBack=\{/,
    /<SettingsScreen\s+onBack=\{/,
    /<ChatScreen[\s\S]{0,400}?onBack=\{/,
  ]) {
    assert.match(pane, marker, `详情页缺少 onBack: ${marker}`);
  }
});
