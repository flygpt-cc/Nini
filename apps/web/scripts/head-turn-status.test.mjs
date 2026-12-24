#!/usr/bin/env node
/**
 * 头部回合状态跟随「回合」，不是最后一条 session 行（2026-12-08）。
 *
 *   node apps/web/scripts/head-turn-status.test.mjs
 *
 * 用户报告：「会话头部在回合运行时显示「空闲」」。
 *
 * 根因：`TurnStatus` 只按 `session.status` + `streamingMessage` 判文案。提交到
 * 服务的 `turn.started` 之间（普通会话约 0.2 s，agent 会话要等 ACP，可到数秒）
 * `status` 仍是 `idle`；客户端若漏一次 `session.updated`，`status` 会一直停在
 * idle，而回合实际在跑。
 *
 * T1382 起头部不再渲染 `TurnStatus`（也不再有头部 Stop 按钮）；同一个
 * `turnRunning = turnIsRunning({ pendingTurn, sending, status })` 改为喂给
 * 左下角悬浮标 `<RunningTasks turnRunning={turnRunning} />`，Composer 的 stop
 * 方形按钮仍由 `turnIsRunning` 驱动。纯函数（turnStatusView / turnIsRunning）
 * 与 `TurnStatus` 组件文件保留，内部 running 判定继续验证。
 *
 * 这里钉住八件事（纯函数 + 源码断言，不启浏览器）：
 *   1. idle + pendingTurn → 回合进行中（不是空闲）；
 *   2. idle + sending → 同上；
 *   3. status=running（无 pending）→ 回合进行中；
 *   4. streaming 消息优先于 running → 模型输出中；
 *   5. turn.finished（pending 撤掉、status 回 idle）→ 空闲；
 *   6. 悬浮标与 Composer stop 由同一个 `turnRunning` 驱动，pending 窗口亮、结束后消失；
 *   7. 回归：头部已无 TurnStatus / Stop，组件文件渲染分支与 reduced-motion 不变；
 *   8. T1381 旧快照保护不变。
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { compileForNode } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const read = (...segments) => readFileSync(path.join(webDir, 'src', ...segments), 'utf8');

const SRC = path.join(webDir, 'src');
const build = await compileForNode(
  [path.join(SRC, 'lib/turnStatus.ts'), path.join(SRC, 'lib/pendingTurn.ts')],
  'nini-head-turn-status-',
);
const { setLang, t } = await build.load('lib/i18n.js');
const { turnStatusView } = await build.load('lib/turnStatus.js');
const { turnIsRunning, preserveRunningOnStaleSnapshot } = await build.load('lib/pendingTurn.js');

const css = read('index.css');
const chatView = read('components', 'ChatView.tsx');
const component = read('components', 'TurnStatus.tsx');

setLang('zh');

/**
 * 头部这一刻渲染成什么 —— 和 `ChatView` 完全相同的合成方式：
 * `running` 由 `turnIsRunning` 给出，交给 `turnStatusView`。
 */
function headerAt({ status, pendingTurn = false, sending = false, streamingMessage = false }) {
  const running = turnIsRunning({ pendingTurn, sending, status });
  return { running, ...turnStatusView({ sessionStatus: status, streamingMessage, running }) };
}

const IDLE_TEXT = t('status.session.idle');
const RUNNING_TEXT = t('chat.status.running');
const STREAMING_TEXT = t('chat.status.streaming');

assert.equal(IDLE_TEXT, '空闲', 'idle 文案前提');
assert.equal(RUNNING_TEXT, '回合进行中', 'running 文案前提');
assert.equal(STREAMING_TEXT, '模型输出中', 'streaming 文案前提');

/* ------------------------------------------------- 1. pending 窗口不是空闲 */

test('1. status=idle 但 pendingTurn=true（已提交、turn.started 未到）→ 回合进行中，不是空闲', () => {
  const view = headerAt({ status: 'idle', pendingTurn: true });

  assert.equal(view.running, true, 'pendingTurn 必须算回合在跑');
  assert.equal(view.state, 'running');
  assert.equal(view.text, RUNNING_TEXT);
  assert.notEqual(view.text, IDLE_TEXT, '头部不能显示「空闲」');
  assert.equal(view.indicator, 'ring');
  assert.equal(view.animated, true);
});

/* ------------------------------------------------------ 2. 请求在飞同样不是空闲 */

test('2. status=idle 但 sending=true（POST …/prompt 还在飞）→ 回合进行中，不是空闲', () => {
  const view = headerAt({ status: 'idle', sending: true });

  assert.equal(view.running, true, 'sending 必须算回合在跑');
  assert.equal(view.state, 'running');
  assert.equal(view.text, RUNNING_TEXT);
  assert.notEqual(view.text, IDLE_TEXT);
  assert.equal(view.indicator, 'ring');
});

/* ------------------------------------------ 3. 服务宣布 running，无 pending 也行 */

test('3. status=running（没有 pendingTurn）→ 回合进行中 + 旋转环', () => {
  const view = headerAt({ status: 'running' });

  assert.equal(view.running, true);
  assert.equal(view.state, 'running');
  assert.equal(view.text, RUNNING_TEXT);
  assert.equal(view.indicator, 'ring');
  assert.equal(view.animated, true);

  // 老调用点（只给 sessionStatus）退化为旧行为，不会因为新字段翻脸。
  assert.equal(
    turnStatusView({ sessionStatus: 'running', streamingMessage: false }).state,
    'running',
  );
});

/* ------------------------------------------------ 4. streaming 优先于 running */

test('4. 有 streaming 消息 → 模型输出中（优先于 running）', () => {
  const fromPending = headerAt({ status: 'idle', pendingTurn: true, streamingMessage: true });
  assert.equal(fromPending.state, 'streaming');
  assert.equal(fromPending.text, STREAMING_TEXT);
  assert.equal(fromPending.indicator, 'dots');

  const fromStatus = headerAt({ status: 'running', streamingMessage: true });
  assert.equal(fromStatus.state, 'streaming');
  assert.equal(fromStatus.text, STREAMING_TEXT);
  assert.notEqual(fromStatus.text, RUNNING_TEXT, '同一时刻只报一态');
});

/* ---------------------------------------------------- 5. turn.finished 回空闲 */

test('5. turn.finished 后（pendingTurn=false、status=idle）→ 空闲', () => {
  const view = headerAt({ status: 'idle', pendingTurn: false, sending: false });

  assert.equal(view.running, false);
  assert.equal(view.state, 'idle');
  assert.equal(view.text, IDLE_TEXT);
  assert.equal(view.indicator, 'dot');
  assert.equal(view.animated, false);
});

/* --------------------------------- 6. 停止按钮与状态同一个 turnRunning 驱动 */

test('6. 悬浮标与 Composer stop 同一个 turnRunning：pending 窗口亮、回合结束后消失', () => {
  // 源码：ChatView 只合成一次 turnRunning，喂给左下角 RunningTasks；头部不再
  // 渲染 TurnStatus，也没有头部停止按钮。
  assert.match(
    chatView,
    /const turnRunning = turnIsRunning\(\{ pendingTurn, sending, status: session\.status \}\);/,
    'turnRunning 必须是 turnIsRunning 的唯一合成点',
  );
  assert.match(chatView, /<RunningTasks turnRunning=\{turnRunning\} \/>/, '悬浮标消费 turnRunning');
  assert.doesNotMatch(chatView, /<TurnStatus/, '头部不再渲染回合标语');
  assert.doesNotMatch(chatView, /chat-stop-turn|data-chat-stop/, '头部不再有停止按钮');
  const composer = read('components', 'Composer.tsx');
  assert.match(composer, /turnIsRunning\(\{\s*pendingTurn,\s*sending,\s*status:/);
  assert.match(composer, /const showStop = visual\.primary === 'stop' && !compacting;/);

  // 组件把 running 原样交给判定，不给默认值（漏传 = 编译错误）。
  assert.match(component, /running: boolean;/, 'TurnStatus 的 running 必填');
  assert.match(
    component,
    /turnStatusView\(\{\s*sessionStatus: status,\s*streamingMessage,\s*running: running \|\| activeTool,?\s*\}\)/,
  );

  // 行为：三个来源覆盖「提交 → 回合结束」，浮标与 Composer stop 同进同出。
  const windowTimeline = [
    headerAt({ status: 'idle', sending: true }), // 请求在飞
    headerAt({ status: 'idle', pendingTurn: true }), // 等 turn.started
    headerAt({ status: 'running', pendingTurn: true }), // 交接瞬间
    headerAt({ status: 'running' }), // 回合在跑
    headerAt({ status: 'idle' }), // 回合结束
  ];
  assert.deepEqual(
    windowTimeline.map((view) => view.running),
    [true, true, true, true, false],
    '悬浮标 / stop 可见性：端点前后都不闪',
  );
  assert.deepEqual(
    windowTimeline.map((view) => view.text),
    [RUNNING_TEXT, RUNNING_TEXT, RUNNING_TEXT, RUNNING_TEXT, IDLE_TEXT],
  );
});

/* --------------------------------------- 7. 渲染分支 / reduced-motion 不变 */

test('7. 回归：仍是一套色块 + 文案，reduced-motion 只关动效', () => {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.tsx') || entry.name.endsWith('.ts')) files.push(full);
    }
  };
  walk(SRC);
  const callSites = files.filter((file) => readFileSync(file, 'utf8').includes('<TurnStatus '));
  assert.deepEqual(
    callSites.map((file) => path.relative(SRC, file)),
    [],
    'T1382：任何组件都不再渲染 TurnStatus（组件文件保留供单测/未来用）',
  );

  // 三个指示器分支、一个根节点、文案来自 view.text —— 视觉结构没动。
  assert.equal((component.match(/view\.indicator === '/g) ?? []).length, 3);
  assert.match(component, /data-turn-status=\{view\.state\}/);
  assert.match(component, /className=\{clsx\('dot', `dot-\$\{status\}`\)\}/);
  assert.match(component, /<span className="turn-status-text">\{view\.text\}<\/span>/);
  assert.match(component, /data-animated=\{view\.animated \? '1' : '0'\}/);

  // reduced-motion 仍然只把动画/过渡关掉，颜色与文案不受影响。
  const at = css.indexOf('@media (prefers-reduced-motion: reduce)', css.indexOf('.turn-status {'));
  assert.ok(at > 0, 'reduced-motion block 必须在 .turn-status 之后');
  const reduced = css.slice(at, css.indexOf('\n}\n', at) + 1);
  assert.match(reduced, /\.turn-status,[\s\S]*?animation:\s*none/);
  assert.match(reduced, /\.turn-status-ring\s*\{[\s\S]*?animation:\s*none/);
  assert.doesNotMatch(reduced, /color:/, 'reduce 下不改颜色（色块仍是品牌色）');
  assert.match(
    css,
    /\.turn-status\[data-animated='1'\] \.turn-status-text\s*\{[^}]*color:\s*var\(--accent-text\)/,
    '两态的品牌色在 media query 之外',
  );
});

/* --------------------- 8. T1381：旧快照不能把本地 running 打回 idle */

test('8. preserveRunningOnStaleSnapshot: fresh snapshot wins; a stale idle read keeps running', () => {
  const localRunning = { id: 's', status: 'running', updated_at: 'x' };
  // Fresh snapshot (`last_seq >= appliedSeq`) is server truth: its idle wins.
  assert.equal(
    preserveRunningOnStaleSnapshot({ id: 's', status: 'idle' }, localRunning, 10, 10).status,
    'idle',
    'same-or-newer snapshot wins on status',
  );
  assert.equal(
    preserveRunningOnStaleSnapshot({ id: 's', status: 'idle' }, localRunning, 12, 10).status,
    'idle',
    'newer snapshot wins',
  );
  // Snapshot raced a live event we already applied: keep local running.
  const kept = preserveRunningOnStaleSnapshot({ id: 's', status: 'idle' }, localRunning, 7, 10);
  assert.equal(kept.status, 'running', 'stale idle snapshot must not knock a live turn to idle');
  assert.equal(kept.id, 's', 'other columns are preserved');
  // A snapshot that says running always wins (local may have missed turn.started).
  assert.equal(
    preserveRunningOnStaleSnapshot(
      { id: 's', status: 'running' },
      { id: 's', status: 'idle' },
      7,
      10,
    ).status,
    'running',
  );
  // No local row / no claimed running: unchanged.
  assert.equal(
    preserveRunningOnStaleSnapshot({ id: 's', status: 'idle' }, undefined, 7, 10).status,
    'idle',
  );
  assert.equal(
    preserveRunningOnStaleSnapshot({ id: 's', status: 'error' }, localRunning, 7, 10).status,
    'error',
    'only a plain idle is overridden — error stays',
  );
  // Source wiring: refreshActiveTail/hydrate/refreshSessionSnapshot all route
  // through the helper, and the pinned server-truth expression is still there.
  const store = read('store', 'useStore.ts');
  assert.match(
    store,
    /local\.updated_at > snapshot\.session\.updated_at\s*\n\s*\? \{ \.\.\.local, status: snapshot\.session\.status \}/,
  );
  assert.ok(
    (store.match(/preserveRunningOnStaleSnapshot\(/g) ?? []).length >= 3,
    'snapshot merges must preserve a live local running over a stale idle read',
  );
});
