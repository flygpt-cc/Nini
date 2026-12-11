#!/usr/bin/env node
/**
 * App chrome = 顶栏（ConnectionBar）+ 底栏（BottomTabs），**只在三个列表页**出现。
 *
 *   node scripts/nav-chrome.test.mjs
 *
 * 用户口径（2026-12-11）：手机 App 连上之后，顶部 `● Online` 一行与底部三 tab
 * 现在到处都在；点进会话页 / 文件 / 终端 / 设置还留着，详情页就被压成一小块。
 * 要的是「两者只在列表页出现」—— 对话 tab 的会话列表、娱乐、创作；任何详情页
 * **都没有顶栏、没有底栏**，整屏归详情页。桌面 / iPad 侧栏形态不变。
 *
 * 这里锁住两件事：
 *
 *   1. 判定函数 `showsAppChrome(active, screen, splitView)` 的真值表；
 *   2. **接线**：`App.tsx` 里顶栏与底栏被同一个 `chrome` 变量门控。
 *      函数写对了却没接上是这类改动最容易混过去的地方（改了但没生效），
 *      所以源码断言和真值表一样是硬要求。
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

const SCREENS = ['connect', 'sessions', 'chat', 'files', 'terminal', 'settings'];
const TABS = ['chat', 'entertainment', 'creation'];
const DETAILS = ['chat', 'files', 'terminal', 'settings'];

test('对话 tab：只在会话列表有 chrome', () => {
  assert.equal(showsAppChrome('chat', 'sessions', false), true);
  for (const screen of DETAILS) {
    assert.equal(
      showsAppChrome('chat', screen, false),
      false,
      `对话 + ${screen} 是详情页，顶栏底栏都必须没有`,
    );
  }
});

test('娱乐 / 创作：任意非连接页都有 chrome（它们是列表页）', () => {
  for (const tab of ['entertainment', 'creation']) {
    for (const screen of SCREENS.filter((name) => name !== 'connect')) {
      assert.equal(showsAppChrome(tab, screen, false), true, `${tab} + ${screen}`);
    }
  }
});

test('连接页：本来就没有底栏（也没有顶栏）', () => {
  for (const tab of TABS) assert.equal(showsAppChrome(tab, 'connect', false), false);
});

test('iPad 双栏（splitView）：恒 true，含 chat + chat', () => {
  for (const tab of TABS) {
    for (const screen of SCREENS) {
      assert.equal(showsAppChrome(tab, screen, true), true, `splitView ${tab} + ${screen}`);
    }
  }
  // 单独点名用户提的那一格：iPad 上会话页旁边一直有侧栏，形态不变。
  assert.equal(showsAppChrome('chat', 'chat', true), true);
});

test('真值表：手机形态下只有三个列表页为 true', () => {
  const phone = [];
  for (const tab of TABS) {
    for (const screen of SCREENS) {
      if (showsAppChrome(tab, screen, false)) phone.push(`${tab}+${screen}`);
    }
  }
  assert.deepEqual(phone, [
    'chat+sessions',
    'entertainment+sessions',
    'entertainment+chat',
    'entertainment+files',
    'entertainment+terminal',
    'entertainment+settings',
    'creation+sessions',
    'creation+chat',
    'creation+files',
    'creation+terminal',
    'creation+settings',
  ]);
});

test('接线：顶栏与底栏由同一个 chrome 变量门控', () => {
  // 一个来源：`chrome = connected && showsAppChrome(tab, screen.name, showSidebar)`
  assert.match(
    app,
    /const chrome = connected && showsAppChrome\(tab, screen\.name, showSidebar\);/,
    'chrome 必须是 connected 与纯函数的合成，且喂的是当前 screen 与 iPad 形态',
  );
  // 只算一次 —— 顶栏和底栏不能各算一遍（会漂移成一处在、一处不在）。
  assert.equal((app.match(/showsAppChrome\(/g) ?? []).length, 1, 'showsAppChrome 只调用一次');

  // 两处门控：`{chrome ? (` + `<ConnectionBar`、`{chrome ? <BottomTabs`。
  assert.match(app, /\{chrome \? \(\s*<ConnectionBar/, 'ConnectionBar 必须被 chrome 门控');
  assert.match(
    app,
    /\{chrome \? <BottomTabs active=\{tab\} onChange=\{setTab\} \/> : null\}/,
    'BottomTabs 必须被同一个 chrome 门控',
  );
  assert.equal((app.match(/\{chrome \?/g) ?? []).length, 2, '恰好两处：顶栏 + 底栏');

  // 反证：老的 `connected` 直接门控不能再留在渲染里（否则详情页仍有一条栏）。
  assert.doesNotMatch(app, /connected \? \(\s*<ConnectionBar/, 'ConnectionBar 不能还挂在 connected 上');
  assert.doesNotMatch(app, /connected \? <BottomTabs/, 'BottomTabs 不能还挂在 connected 上');
});

test('安全区：顶栏缺席时 paddingTop 那层仍在，且不会双倍', () => {
  // 保留 paddingTop 包装层（否则详情页内容顶到刘海）。
  assert.equal(
    (app.match(/<View style=\{\{ paddingTop: insets\.top \}\}>/g) ?? []).length,
    1,
    'paddingTop: insets.top 的包装层必须恰好一层',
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
  const pane = app.slice(app.indexOf('const renderPane = () => {'), app.indexOf('return (\n    <View style={styles.root}>'));
  for (const marker of [
    /<FilesScreen onBack=\{/,
    /<TerminalScreen onBack=\{/,
    /<SettingsScreen\s+onBack=\{/,
    /<ChatScreen[\s\S]{0,400}?onBack=\{/,
  ]) {
    assert.match(pane, marker, `详情页缺少 onBack: ${marker}`);
  }
});
