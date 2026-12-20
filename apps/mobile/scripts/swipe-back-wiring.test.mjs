#!/usr/bin/env node
/**
 * Edge-swipe-back **wiring** — `App.tsx` × `src/layout/detail-back.ts`
 *
 *   node apps/mobile/scripts/swipe-back-wiring.test.mjs
 *
 * `swipe-back.test.mjs` pins the gesture thresholds (where the swipe may start,
 * when it is horizontal, what release means). This file pins the other half —
 * the part that was silently missing in the shipped build:
 *
 *   用户实测（T760）：「app 设置页滑动屏幕退回不到上一页」。
 *
 * The wrapper was mounted and the gesture did fire, but the shell's single
 * `goBack()` had no `settings` case, so `onBack()` landed on `return current`
 * and the page just slid back into place. A gesture that runs into a no-op is
 * indistinguishable from a gesture that never started, so both halves get a
 * hard assertion here:
 *
 *   1. `backKind()` — one table, four detail pages → the *same* target their
 *      header button uses (settings → settingsReturn, files/terminal →
 *      `backTo`, chat → sessions); connect / the session list have none.
 *   2. `App.tsx` — `goBack()` consumes that table, the wrapper is mounted only
 *      where there is a previous page, and it is iOS-only (Android has its own
 *      edge-back gesture + the hardware key).
 *   3. The glue never calls `onBack` for a touch that did not start at the left
 *      edge (`shouldStartSwipe`), and never registers handlers when disabled.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const srcDir = path.join(appRoot, 'src');

const read = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

const { backKind } = await import(
  pathToFileURL(path.join(srcDir, 'layout', 'detail-back.ts')).href
);
const { backOutcomeHandled, isBackRelease, shouldStartSwipe } = await import(
  pathToFileURL(path.join(srcDir, 'layout', 'swipe-back.ts')).href
);

const app = read('App.tsx');
const swipeBack = read('src/components/SwipeBack.tsx');
const pkg = JSON.parse(read('package.json'));

// ── 1. 返回目标 ────────────────────────────────────────────────────────────

test('四个二级页的返回目标 = 它们各自的返回按钮', () => {
  // settings 是从哪来的回哪去（会话顶栏 ⚙ 不该把人踢回列表）。
  assert.equal(backKind('settings'), 'settingsReturn');
  // files / terminal 是当前会话的工具，回到打开它的那一页。
  assert.equal(backKind('files'), 'backTo');
  assert.equal(backKind('terminal'), 'backTo');
  // 分享预览是会话里分享出去的那条消息，回到那条会话。
  assert.equal(backKind('share'), 'backTo');
  // 会话页的上一页恒为会话列表。
  assert.equal(backKind('chat'), 'sessions');
});

test('没有上一页的页面必须为 none（connect / 首屏）', () => {
  assert.equal(backKind('connect'), 'none');
  assert.equal(backKind('sessions'), 'none');
});

test('真值表是穷尽的：每个 ScreenName 都有判定', () => {
  const names = ['connect', 'sessions', 'chat', 'files', 'media', 'terminal', 'share', 'settings'];
  assert.deepEqual(
    names.map((name) => `${name}:${backKind(name)}`),
    [
      'connect:none',
      'sessions:none',
      'chat:sessions',
      'files:backTo',
      'media:backTo',
      'terminal:backTo',
      'share:backTo',
      'settings:settingsReturn',
    ],
  );
});

// ── 2. 接线（App.tsx）─────────────────────────────────────────────────────

test('goBack 消费同一张表：把手势落到与点按钮逐字相同的 setScreen', () => {
  // settings → settingsReturn，点按钮也是 setScreen(settingsReturn)。
  assert.match(
    app,
    /case 'settingsReturn':\s*\n\s*return settingsReturn;/,
    'goBack 缺 settings 分支 —— 手势会变成 no-op（用户报的就是这条）',
  );
  assert.match(app, /<SettingsScreen\s+onBack=\{\(\) => setScreen\(settingsReturn\)\}/);

  // files / media / terminal / share → current.backTo（载荷里带 backTo 的页）。
  assert.match(
    app,
    /case 'backTo':[\s\S]{0,200}?return 'backTo' in current \? current\.backTo : current;/,
  );
  assert.match(app, /<FilesScreen onBack=\{\(\) => setScreen\(screen\.backTo\)\} \/>/);
  assert.match(app, /<MediaScreen[\s\S]{0,160}?onBack=\{\(\) => setScreen\(screen\.backTo\)\}/);
  assert.match(app, /<TerminalScreen onBack=\{\(\) => setScreen\(screen\.backTo\)\} \/>/);
  assert.match(app, /<SharePreviewScreen[\s\S]{0,200}?onBack=\{\(\) => setScreen\(screen\.backTo\)\}/);

  // chat → sessions。
  assert.match(app, /case 'sessions':\s*\n\s*return \{ name: 'sessions' \};/);
  assert.match(
    app,
    /<ChatScreen[\s\S]{0,400}?onBack=\{\(\) => setScreen\(\{ name: 'sessions' \}\)\}/,
  );

  // 四个分支都在，且 goBack 是唯一的 pop 实现（不存在第二套返回语义）。
  assert.equal((app.match(/const goBack = useCallback/g) ?? []).length, 1);
});

test('canGoBack 与 backKind 同源：有上一页才挂手势', () => {
  assert.match(
    app,
    /const canGoBack = backKind\(screen\.name\) !== 'none';/,
    'canGoBack 必须由 backKind 推导，否则「能返回」与「返回去哪」会各写一套',
  );
  // 首屏（connect / sessions）不挂 wrapper ⇒ 根本不注册 handler。
  assert.match(
    app,
    /\{canGoBack \? \(\s*<SwipeBack onBack=\{goBack\} enabled=\{swipeBackEnabled\}>/,
    'SwipeBack 必须被 canGoBack 门控，connect / 首屏不能挂',
  );
});

test('平台门控：iOS 启用，Android 交给系统返回手势 / 返回键', () => {
  assert.match(app, /import \{[^}]*\bPlatform\b[^}]*\} from 'react-native'/, 'Platform 未导入');
  assert.match(
    app,
    /const swipeBackEnabled = Platform\.OS === 'ios' && canGoBack;/,
    '边缘滑动必须 iOS-only：Android 的左边缘属于系统返回手势',
  );
  // 注释里要写清理由（后人不会自己去猜为什么只给 iOS）。
  assert.match(app, /Android[\s\S]{0,200}?(系统|hardware)/);
  // Android 的返回键仍然走同一条 goBack。
  assert.match(
    app,
    /BackHandler\.addEventListener\('hardwareBackPress', \(\) => \{\s*\n\s*goBack\(\);/,
  );
});

// ── 3. 手势层不误伤既有交互 ────────────────────────────────────────────────

/** The component's decisions, replayed with the exported pure rules. */
function replay(gesture, { enabled = true } = {}) {
  if (!shouldStartSwipe(gesture.x0, gesture.dx, gesture.dy, enabled)) return 'pass-through';
  return isBackRelease(gesture.dx, gesture.vx) ? 'back' : 'spring-back';
}

test('接线层不会在非边缘起手调用 onBack', () => {
  // 左边缘 + 横向 + 右滑够远 ⇒ 返回。
  assert.equal(replay({ x0: 4, dx: 120, dy: 6, vx: 0.2 }), 'back');
  assert.equal(replay({ x0: 24, dx: 90, dy: 10, vx: 0 }), 'back');
  // 页面中间的横滑（代码块 / 表格 / 轮播）一律放行，不抢 responder。
  assert.equal(replay({ x0: 25, dx: 200, dy: 4, vx: 1 }), 'pass-through');
  assert.equal(replay({ x0: 200, dx: 300, dy: 0, vx: 2 }), 'pass-through');
  // 纵向滚动 / 输入框光标拖拽：横向没赢 1.5× ⇒ 放行。
  assert.equal(replay({ x0: 10, dx: 12, dy: 80, vx: 0 }), 'pass-through');
  // 边缘起手但只是轻点 / 抖动：连 capture 都够不上（dx 未超过 START_DX）。
  assert.equal(replay({ x0: 6, dx: 8, dy: 0, vx: 0 }), 'pass-through');
  // 起手了但松手时还不到返回的线 ⇒ 弹回原处（不调用 onBack）。
  assert.equal(replay({ x0: 6, dx: 30, dy: 0, vx: 0 }), 'spring-back');
  // 拉到一半松手（< 70pt 且速度不够）⇒ 弹回，不返回。
  assert.equal(replay({ x0: 6, dx: 60, dy: 0, vx: 0.1 }), 'spring-back');
  // enabled={false}：连 capture 都不做（connect / 首屏 / Android）。
  assert.equal(replay({ x0: 2, dx: 300, dy: 2, vx: 3 }, { enabled: false }), 'pass-through');
});

test('上面的重放确实代表组件行为：handler 只在 release 里调 onBack', () => {
  // 起手判据在 capture 与 bubble 两处都走同一个纯函数（阈值只有一份）。
  assert.equal((swipeBack.match(/shouldStartSwipe\(/g) ?? []).length, 2);
  assert.match(
    swipeBack,
    /onMoveShouldSetPanResponderCapture: \(_, gesture\) =>\s*shouldStartSwipe\(/,
  );
  assert.match(swipeBack, /onMoveShouldSetPanResponder: \(_, gesture\) =>\s*shouldStartSwipe\(/);
  // 松手判据同样复用纯函数。
  assert.match(
    swipeBack,
    /onPanResponderRelease: \(_, gesture\) => \{\s*if \(!isBackRelease\(gesture\.dx, gesture\.vx\)\)/,
  );
  // onBack 只可能在 release 分支里被调用，且整份文件只有这一处。
  assert.equal((swipeBack.match(/onBackRef\.current\(\)/g) ?? []).length, 1);
});

test('enabled={false} 不注册任何 hander（也没有遮罩）', () => {
  assert.match(
    swipeBack,
    /\{\.\.\.\(enabled \? panResponder\.panHandlers : \{\}\)\}/,
    'handlers 必须整体挂在 enabled 上',
  );
  assert.match(swipeBack, /\{enabled \? \(\s*<Animated\.View/);
  // panResponder 也要随 enabled 重建，否则关掉后旧 handler 还活着。
  // T1000: `springBack` 现在是 `useCallback`（只依赖稳定的 `translateX`），
  // 列进 deps 后既保留「enabled 变化重建」的语义，也消除了 exhaustive-deps warning。
  assert.match(swipeBack, /const springBack = useCallback\(/);
  assert.match(swipeBack, /\[enabled, springBack, translateX\]/);
});

test('不引入新依赖：仍是 PanResponder + Animated', () => {
  for (const dep of ['react-native-gesture-handler', 'react-native-reanimated']) {
    assert.equal(pkg.dependencies?.[dep] ?? null, null, `不允许引入 ${dep}`);
    assert.equal(pkg.devDependencies?.[dep] ?? null, null, `不允许引入 ${dep}`);
  }
  assert.match(swipeBack, /from 'react-native'/);
  // 只允许 RN 自带的手势原语（注释里提到这些名字不算引入，import 才算）。
  const imports = [...swipeBack.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(imports.sort(), ['../layout/swipe-back', 'react', 'react-native']);
});

// ── T782: a) no-op onBack, b) single-page decision, c) wrapper a11y ────────

test('T782 a: onBack 返回 false（no-op）必须回弹并留下可诊断日志', () => {
  // Pure outcome rule: `false` = the page did not change; `true` and legacy
  // `void` both mean the caller handled navigation.
  assert.equal(backOutcomeHandled(false), false);
  assert.equal(backOutcomeHandled(true), true);
  assert.equal(backOutcomeHandled(undefined), true);

  // App's goBack reports whether it actually moved the stack.
  assert.match(app, /case 'settingsReturn':\s*\n\s*return settingsReturn;/);
  assert.match(app, /if \(target === current\) return false;/);
  assert.match(app, /setScreen\(target\);\s*\n\s*return true;/);
  const goBackBlock = app.slice(app.indexOf('const goBack = useCallback('), app.indexOf('// Derived from the same table'));
  assert.match(goBackBlock, /const target(?:: Screen)? = /);
  assert.match(goBackBlock, /return false;/);
  assert.match(goBackBlock, /return true;/);

  // SwipeBack reads the outcome; a no-op springs back visibly and warns once
  // with a grep-able prefix instead of snapping away silently.
  assert.match(swipeBack, /const handled = backOutcomeHandled\(onBackRef\.current\(\)\);/);
  assert.match(swipeBack, /if \(!handled\) \{[\s\S]{0,300}springBack\(\);[\s\S]{0,160}console\.warn\(/);
  assert.match(swipeBack, /console\.warn\(\s*'\[SwipeBack\] onBack returned false/);
  // Still exactly one call site of onBack in the whole file.
  assert.equal((swipeBack.match(/onBackRef\.current\(\)/g) ?? []).length, 1);
});

test('T782 b: 保持单页栈（不做双页渲染），理由写进组件注释', () => {
  // Decision + reason live next to the component so the next reader does not
  // "fix" the plain backdrop by keeping two pages mounted.
  assert.match(swipeBack, /T782 b\)/);
  assert.match(swipeBack, /single-page/i);
  assert.match(swipeBack, /dual-page|two pages/i);
  assert.match(swipeBack, /lifecycle|effects|mounted/i);
  // Still one current page only — no previous-page prop or second child slot.
  assert.doesNotMatch(swipeBack, /previous(Page|Screen)?\s*[?:]/);
  assert.equal((swipeBack.match(/\{children\}/g) ?? []).length, 1);
});

test('T782 c: wrapper 不再把整屏念成「返回」', () => {
  // No accessibilityLabel on the full-screen wrapper and no i18n import left
  // solely for it; explicit accessible={false} keeps it out of the a11y tree.
  assert.doesNotMatch(swipeBack, /accessibilityLabel=/);
  assert.match(swipeBack, /accessible=\{false\}/);
  assert.equal((swipeBack.match(/\{children\}/g) ?? []).length, 1);
  const imports = [...swipeBack.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(imports.sort(), ['../layout/swipe-back', 'react', 'react-native']);
});
