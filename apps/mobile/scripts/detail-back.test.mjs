#!/usr/bin/env node
/**
 * T1332 — 详情页无 tab + 滑动 / 返回键回到上一页（娱乐 / 创作面板）
 *
 *   node scripts/detail-back.test.mjs
 *
 * 用户口径：「App 交互页进入详情，都应该没有tab，且通过滑动支持回到上一页」。
 * 对话栈的详情页（chat / files / media / terminal / settings）早就有 `detail-back`
 * 表 + `SwipeBack` + `BackHandler`；娱乐 / 创作面板内部的详情流程（confirm / run /
 * replay、new / work / run）之前既没有收起外壳，也没有任何返回手势。
 *
 * 这里锁住四件事：
 *
 *   1. `showsAppChrome` 的新真值表（详情页一律无 chrome，含 iPad / 宽屏，
 *      娱乐 / 创作按自己的内部流程判定）；
 *   2. `DetailBack` 的平台行为：iOS = `SwipeBack`，Android = `BackHandler`
 *      返回 `true`（已处理），`enabled=false` = 原样子节点、不注册任何东西；
 *      不引入 gesture-handler / reanimated；
 *   3. 娱乐 / 创作的每个详情分支都包上 `DetailBack`，`enabled` 跟面板 `active`
 *      走，返回动作与页面自己的返回按钮完全一致；
 *   4. 创作 work 内部的 run 回到 work（不是直接回首页），且整页只有一层
 *      `DetailBack`（不嵌套两个滑动包装）。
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-detail-back-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const read = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

// Same seam as `nav-chrome.test.mjs`: the chrome rule is dependency-free TS.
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
const TABS = ['chat', 'entertainment', 'creation'];
const SCREENS = ['connect', 'sessions', 'chat', 'files', 'media', 'terminal', 'share', 'settings'];

// ── 1. showsAppChrome 新真值表 ─────────────────────────────────────────────

test('showsAppChrome：详情页一律没有 chrome（含 iPad / 宽屏）', () => {
  for (const screen of ['chat', 'files', 'media', 'terminal', 'share', 'settings']) {
    assert.equal(showsAppChrome('chat', screen, false), false, `chat + ${screen}`);
    // 第三参不是旧 splitView 开关：true 表示该面板在内部详情流程里。
    assert.equal(showsAppChrome('chat', screen, true), false, `chat + ${screen} (detail)`);
  }
  assert.equal(showsAppChrome('chat', 'sessions', false), true);
});

test('showsAppChrome：娱乐 / 创作只在首页有 chrome，内部流程没有', () => {
  for (const tab of ['entertainment', 'creation']) {
    for (const screen of SCREENS.filter((name) => name !== 'connect')) {
      assert.equal(showsAppChrome(tab, screen, false), true, `${tab} + ${screen} home`);
      assert.equal(showsAppChrome(tab, screen, true), false, `${tab} + ${screen} detail`);
    }
  }
  for (const tab of TABS) assert.equal(showsAppChrome(tab, 'connect', false), false);
});

// ── 2. DetailBack 组件 ─────────────────────────────────────────────────────

const detailBack = read('src/components/DetailBack.tsx');
const pkg = JSON.parse(read('package.json'));

test('DetailBack：只用 SwipeBack + BackHandler，不引入新依赖', () => {
  assert.match(detailBack, /import \{ BackHandler, Platform \} from 'react-native';/);
  assert.match(detailBack, /import \{ SwipeBack \} from '\.\/SwipeBack';/);
  assert.doesNotMatch(
    detailBack,
    /react-native-gesture-handler|react-native-reanimated|react-navigation/,
  );
  for (const dep of Object.keys(pkg.dependencies ?? {})) {
    assert.ok(
      !/gesture-handler|reanimated|react-navigation/.test(dep),
      `DetailBack must not add a dependency: ${dep}`,
    );
  }
});

test('DetailBack：iOS 挂 SwipeBack（enabled），Android 挂 BackHandler 并返回已处理', () => {
  assert.match(detailBack, /if \(Platform\.OS !== 'ios'\) return <>\{children\}<\/>;/, '保留平台分支');
  assert.match(
    detailBack,
    /<SwipeBack onBack=\{handleBack\} enabled testID=\{testID\}>/,
    'iOS 走既有 SwipeBack（enabled），testID 透传',
  );
  assert.match(
    detailBack,
    /BackHandler\.addEventListener\('hardwareBackPress', \(\) => \{\s*\n\s*handleBack\(\);\s*\n\s*return true;\s*\n\s*\}\);/,
    'Android 硬件返回键 / 系统返回手势调用同一个回调并返回 true',
  );
  // 非 iOS 才注册 BackHandler（iOS 的系统边缘手势不能重复处理）；inactive 不注册。
  assert.match(
    detailBack,
    /if \(!enabled \|\| Platform\.OS === 'ios'\) return undefined;/,
    'inactive 面板与 iOS 都不能注册 BackHandler',
  );
});

test('DetailBack：disabled 时原样渲染子节点（无滑动、无监听）', () => {
  assert.match(detailBack, /if \(!enabled\) return <>\{children\}<\/>;/, 'disabled 直接返回 children');
  assert.match(detailBack, /if \(Platform\.OS !== 'ios'\) return <>\{children\}<\/>;/, 'Android 不套 SwipeBack');
});

test('DetailBack：onBack 走 ref，监听器不随每次渲染重注册', () => {
  assert.match(detailBack, /const onBackRef = useRef\(onBack\);\s*\n\s*onBackRef\.current = onBack;/);
  assert.match(
    detailBack,
    /const handleBack = useCallback\(\(\): boolean \| void => onBackRef\.current\(\), \[\]\);/,
    'handler 必须稳定（空依赖）且读取最新 onBack',
  );
  // 监听器的依赖只有 enabled / handleBack —— 不含 onBack。
  assert.match(detailBack, /\}, \[enabled, handleBack\]\);/);
  assert.doesNotMatch(detailBack, /\}, \[[^\]]*\bonBack\b[^\]]*\]\);/);
});

// ── 3. 娱乐面板接线 ────────────────────────────────────────────────────────

test('娱乐详情页（confirm / run / replay）：DetailBack + active 门控 + 同一返回动作；visual 不包 DetailBack', () => {
  const entertainment = read('src/screens/EntertainmentScreen.tsx');
  assert.match(entertainment, /import \{ DetailBack \} from '\.\.\/components\/DetailBack';/);
  assert.match(
    entertainment,
    /export function EntertainmentScreen\(\{[\s\S]{0,160}?active = true[\s\S]{0,160}?onDetailChange/,
    'EntertainmentScreen 必须接受 active 与 onDetailChange',
  );
  // 上报详情态：隐藏面板报 false，切回活动页时按当前 flow 重新上报。
  assert.match(entertainment, /const detail = flow\.name !== 'home';/);
  assert.match(entertainment, /onDetailChange\?\.\(active && detail\)/);
  // 三个详情分支各包一层 DetailBack，enabled 都在 active 上（T1352 移除了 visual：
  // 视觉游戏禁止滑动/返回键退出，只能点浮标「退出」）。
  assert.equal(
    (entertainment.match(/<DetailBack enabled=\{active\} onBack=\{/g) ?? []).length,
    3,
    'confirm / run / replay 各一个 DetailBack',
  );
  assert.equal((entertainment.match(/<DetailBack/g) ?? []).length, 3, '不能嵌套多余的 swipe 包装');

  // confirm → home（与 entertainment-cancel 的 onCancel 同一个 closeConfirm）。
  assert.match(entertainment, /const closeConfirm = useCallback\(\(\) => setFlow\(\{ name: 'home' \}\), \[\]\);/);
  assert.match(entertainment, /onCancel=\{closeConfirm\}/);
  assert.match(
    entertainment,
    /<DetailBack enabled=\{active\} onBack=\{closeConfirm\}>[\s\S]{0,240}?<ConfirmSheet/,
  );

  // run → exit(false)：replay:false + 当前 snapshot 的 ended / outcome（与 entertainment-exit 逐字一致）。
  assert.match(entertainment, /const exitCurrentRun = useCallback\(\(\) => \{/);
  assert.match(
    entertainment,
    /const snapshot = flow\.session\.snapshot;\s*\n\s*exitRun\(\{ replay: false, ended: snapshot\.ended, outcome: snapshot\.outcome \}\);/,
  );
  assert.match(
    entertainment,
    /<DetailBack enabled=\{active\} onBack=\{exitCurrentRun\}>[\s\S]{0,240}?<EntertainmentRunScreen/,
  );

  // replay → home + refresh（与 replay 的 onBack 同一个 leaveReplay）。
  assert.match(
    entertainment,
    /const leaveReplay = useCallback\(\(\) => \{\s*\n\s*setFlow\(\{ name: 'home' \}\);\s*\n\s*void refresh\(\);\s*\n\s*\}, \[refresh\]\);/,
  );
  assert.match(entertainment, /<EntertainmentReplayScreen[\s\S]{0,200}?onBack=\{leaveReplay\}/);
  assert.match(
    entertainment,
    /<DetailBack enabled=\{active\} onBack=\{leaveReplay\}>[\s\S]{0,240}?<EntertainmentReplayScreen/,
  );

  // visual（T1349 / T1352）→ home：直接渲染 VisualGameScreen，没有 DetailBack /
  // SwipeBack（手势退出被禁；Android 返回键由 VisualGameScreen 的 BackHandler 吞掉）。
  assert.match(entertainment, /const leaveVisual = useCallback\(\(\) => setFlow\(\{ name: 'home' \}\), \[\]\);/);
  const visualStart = entertainment.indexOf("if (flow.name === 'visual')");
  assert.ok(visualStart >= 0, '必须有 visual 分支');
  const visualBranch = entertainment.slice(
    visualStart,
    entertainment.indexOf('if (flow.name === ', visualStart + 10) > 0
      ? entertainment.indexOf('if (flow.name === ', visualStart + 10)
      : entertainment.indexOf('<ScrollView testID="entertainment-home"'),
  );
  assert.match(
    visualBranch,
    /return <VisualGameScreen card=\{flow\.card\} onClose=\{leaveVisual\} \/>;/,
  );
  assert.doesNotMatch(visualBranch, /<DetailBack|<SwipeBack/, 'visual 分支不能包 DetailBack/SwipeBack');
});

// ── 4. 创作面板接线 ────────────────────────────────────────────────────────

test('创作 new / work：DetailBack + active 门控 + 与按钮相同的返回动作', () => {
  const creation = read('src/screens/CreationScreen.tsx');
  assert.match(creation, /import \{ DetailBack \} from '\.\.\/components\/DetailBack';/);
  assert.match(
    creation,
    /export function CreationScreen\(\{[\s\S]{0,160}?active = true[\s\S]{0,160}?onDetailChange/,
    'CreationScreen 必须接受 active 与 onDetailChange',
  );
  assert.match(creation, /const detail = flow\.name !== 'home';/);
  assert.match(creation, /onDetailChange\?\.\(active && detail\)/);

  // new：DetailBack 的 onBack 与 creation-new-cancel 的 onCancel 同一函数。
  assert.match(creation, /const cancelNew = useCallback\(\(\) => setFlow\(\{ name: 'home' \}\), \[\]\);/);
  assert.match(creation, /onCancel=\{cancelNew\}/);
  assert.match(
    creation,
    /<DetailBack enabled=\{active\} onBack=\{cancelNew\}>[\s\S]{0,240}?<CreationNewScreen/,
  );

  // work：单一入口来自 CreationWorkScreen 自己（避免 work + run 两层嵌套），
  // 这里只把 active 传下去，onBack 与 creation-work-back 同一个 backHome。
  assert.match(
    creation,
    /const backHome = useCallback\(\(\) => \{\s*\n\s*void refresh\(\);\s*\n\s*setFlow\(\{ name: 'home' \}\);\s*\n\s*\}, \[refresh\]\);/,
  );
  assert.match(
    creation,
    /<CreationWorkScreen[\s\S]{0,320}?active=\{active\}[\s\S]{0,200}?onBack=\{backHome\}/,
  );
  // CreationScreen 只给 new 包 DetailBack；work 不在这里再包一层。
  assert.equal((creation.match(/<DetailBack/g) ?? []).length, 1);
});

test('创作 work / run：一层 DetailBack，run 回 work（dispose runner）不是直接回首页', () => {
  const work = read('src/screens/CreationWorkScreen.tsx');
  assert.match(work, /import \{ DetailBack \} from '\.\.\/components\/DetailBack';/);
  assert.equal((work.match(/<DetailBack/g) ?? []).length, 1, 'work 与 run 共用一层 DetailBack');
  assert.match(work, /<DetailBack enabled=\{active\} onBack=\{handleBack\}>/);
  assert.match(work, /const handleBack = run \? exitRun : onBack;/, '有 run 时手势先回 work');
  assert.doesNotMatch(work, /run \? onBack/, 'run 不能直接弹回首页');
  assert.match(
    work,
    /const exitRun = useCallback\(\(\) => \{\s*\n\s*if \(!run\) return;\s*\n\s*run\.dispose\(\);\s*\n\s*setRun\(null\);\s*\n\s*void load\(\);\s*\n\s*\}, \[load, run\]\);/,
    'run 的返回 = CreationRunScreen onExit 路径（dispose + setRun(null) + load）',
  );
  assert.match(work, /<CreationRunScreen[\s\S]{0,160}?onExit=\{exitRun\}/);
  assert.match(work, /<Pressable testID="creation-work-back" onPress=\{onBack\}/, 'work 头部按钮仍是 onBack');
  // run 页头部按钮与手势共用同一个 onExit（同一个 prop）。
  const runScreen = read('src/screens/CreationRunScreen.tsx');
  assert.match(
    runScreen,
    /<Pressable testID="creation-run-back" onPress=\{onExit\}/,
    '头部按钮仍走同一 onExit',
  );
});

test('详情页屏幕自己不再直接套 SwipeBack（唯一滑动入口是 App / DetailBack）', () => {
  for (const file of [
    'src/screens/EntertainmentScreen.tsx',
    'src/screens/EntertainmentRunScreen.tsx',
    'src/screens/EntertainmentReplayScreen.tsx',
    'src/screens/CreationScreen.tsx',
    'src/screens/CreationNewScreen.tsx',
    'src/screens/CreationWorkScreen.tsx',
    'src/screens/CreationRunScreen.tsx',
  ]) {
    const src = read(file);
    assert.doesNotMatch(src, /<SwipeBack/, `${file} 不能自己再套一层 SwipeBack`);
  }
});
