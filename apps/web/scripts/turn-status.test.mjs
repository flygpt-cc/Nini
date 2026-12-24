#!/usr/bin/env node
/**
 * Two coarse turn states, no step counters (2026-12-07 第四版) — source + pure
 * functions + stylesheet, no browser.
 *
 *   node apps/web/scripts/turn-status.test.mjs
 *
 * 用户原话：「不需要单步的进行状态、要有回合进行中的状态、模型对话流进行中的
 * 状态，明确的状态标识动效且醒目」。
 *
 * 这里钉住四件事：
 *   1. 「第 N 步」从界面与 i18n 一起消失（数据里的 step 不动）；
 *   2. 两态互斥：streaming（模型输出中 · 呼吸双点）/ running（回合进行中 · 旋转环）；
 *   3. 视觉参数：12px/600/--accent-text，点与环 8px，间距 6px，150ms 过渡；
 *   4. reduced-motion 只关动效、保留颜色；子代理 / 后台任务行不受影响。
 *
 * 渲染结果由 `scripts/e2e-scroll.mjs`（不回归）与 `screenshots/turn-status.png`
 * 兜底，这里不启浏览器。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { compileForNode } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const read = (...segments) => readFileSync(path.join(webDir, 'src', ...segments), 'utf8');

const SRC = path.join(webDir, 'src');
// Same shared module instance for i18n / turnStatus / steer / checkpoint, so a
// `setLang` flip is visible to the copy helpers under test.
const build = await compileForNode(
  [
    path.join(SRC, 'lib/turnStatus.ts'),
    path.join(SRC, 'lib/checkpoint.ts'),
    path.join(SRC, 'lib/steer.ts'),
  ],
  'nini-turn-status-',
);
const signalsBuild = await compileForNode(
  [path.join(SRC, 'lib/runningSignals.ts')],
  'nini-running-signals-',
);
test.after(() => {
  build.cleanup();
  signalsBuild.cleanup();
});
const signals = await signalsBuild.load('runningSignals.js');

const { MESSAGES, setLang, t } = await build.load('lib/i18n.js');
const turnStatus = await build.load('lib/turnStatus.js');
const checkpoint = await build.load('lib/checkpoint.js');
const steer = await build.load('lib/steer.js');

const css = read('index.css');
const chatView = read('components', 'ChatView.tsx');
const reasoningBlock = read('components', 'ReasoningBlock.tsx');
const component = read('components', 'TurnStatus.tsx');
const i18n = read('lib', 'i18n.ts');

const REDUCED = '@media (prefers-reduced-motion: reduce)';

/** First (base) declaration block for a selector; the media query comes later. */
function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`);
  const match = re.exec(css);
  assert.ok(match, `missing rule: ${selector}`);
  return match[1];
}

/** Brace-balanced body of one CSS block (keyframes / media nest rules). */
function block(selector, from = 0) {
  const at = css.indexOf(selector, from);
  assert.ok(at >= 0, `missing block: ${selector}`);
  const open = css.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  throw new Error(`unbalanced block: ${selector}`);
}

/* ------------------------------------------- 1. 「第 N 步」彻底离场（反向） */

test('1. 回合状态本身不展示「第 N 步」；推理块按 2026-12-22 需求标明序号', () => {
  // 回合状态 / 插话 / 续跑文案里不再把 step 拼进用户可见文案。
  const rendered = Object.entries(MESSAGES).flatMap(([key, entry]) => [
    [key, entry.zh],
    [key, entry.en],
  ]);
  const stepCopy = rendered.filter(
    ([, text]) => /第 \{[a-z]+\} 步/.test(text) || /step \{\w+\}/.test(text),
  );
  assert.deepEqual(stepCopy, [], 'i18n 里不能再有「第 {n} 步 / step {n}」');
  // 2026-12-22 用户要求推理标明序号：推理块使用 `chat.reasoning.step`。
  assert.equal(Object.hasOwn(MESSAGES, 'chat.reasoning.step'), true, '推理步号 key 已加回');
  assert.match(reasoningBlock, /t\('chat\.reasoning\.step', \{ step \}\)/);
  assert.equal(
    checkpoint.markerTitle({ messageId: 'm', attempt: 2, step: 64, at: 0 }),
    '第 2 次自动继续',
  );
  const consumed = steer.steerChipLabel({ state: 'consumed', step: 7, confirmedStep: 7 }, t);
  assert.equal(consumed, '▸ 已插话');
  const pendingTools = steer.steerChipLabel(
    { state: 'pending', step: 3, elapsedSeconds: 4, phase: 'tools' },
    t,
  );
  assert.match(pendingTools, /已受理 · 等待投递点/);
  assert.match(pendingTools, /已读到/);
  assert.doesNotMatch(pendingTools, /步/);

  // 反向：源码里也没有把 step 拼进这两处文案的调用。
  assert.doesNotMatch(i18n, /推理 · 第 \{n\} 步/);
  assert.doesNotMatch(i18n, /第 \{step\} 步/);
});

/* --------------------------------- 2. streaming：模型输出中 + 呼吸双点 */

test('2. 有 streaming 消息 → 模型输出中 + 双点（1.2s / 错开 0.3s）', () => {
  const view = turnStatus.turnStatusView({ sessionStatus: 'running', streamingMessage: true });
  assert.equal(view.state, 'streaming');
  assert.equal(view.text, '模型输出中');
  assert.equal(view.indicator, 'dots');
  assert.equal(view.animated, true);

  // 组件：双点由两个 <i/> 组成，只有 dots 分支渲染它们。
  assert.match(component, /view\.indicator === 'dots' &&/);
  assert.match(component, /className="turn-status-dots"/);
  assert.equal((component.match(/<i \/>/g) ?? []).length, 2, '两个点');

  const dot = rule('.turn-status-dots i');
  assert.match(dot, /width:\s*8px/);
  assert.match(dot, /height:\s*8px/);
  assert.match(dot, /background:\s*var\(--accent\)/);
  assert.match(dot, /animation:\s*turn-status-breathe 1\.2s ease-in-out infinite/);
  assert.match(rule('.turn-status-dots i + i'), /animation-delay:\s*0\.3s/);
  const keyframes = block('@keyframes turn-status-breathe');
  assert.match(keyframes, /opacity:\s*1/);
  assert.match(keyframes, /opacity:\s*0\.4/);
});

/* --------------------------------- 3. running：回合进行中 + 旋转环 */

test('3. 会话在跑但没有 streaming 消息 → 回合进行中 + 旋转环（1s linear）', () => {
  const view = turnStatus.turnStatusView({ sessionStatus: 'running', streamingMessage: false });
  assert.equal(view.state, 'running');
  assert.equal(view.text, '回合进行中');
  assert.equal(view.indicator, 'ring');
  assert.equal(view.animated, true);

  assert.match(component, /view\.indicator === 'ring' && <span className="turn-status-ring"/);

  const ring = rule('.turn-status-ring');
  assert.match(ring, /width:\s*8px/);
  assert.match(ring, /height:\s*8px/);
  assert.match(ring, /border:\s*2px solid var\(--accent\)/);
  assert.match(ring, /border-right-color:\s*transparent/);
  assert.match(ring, /animation:\s*spin 1s linear infinite/);

  // 醒目：12px / 600 / brand；指示器与文字 6px。
  const textRule = rule(".turn-status[data-animated='1'] .turn-status-text");
  assert.match(textRule, /color:\s*var\(--accent-text\)/);
  assert.match(textRule, /font-size:\s*12px/);
  assert.match(textRule, /font-weight:\s*600/);
  assert.match(rule('.turn-status'), /gap:\s*6px/);
});

/* ------------------------------------------- 4. 两态互斥：只有一个状态 */

test('4. 两态互斥：同一时刻只有一个状态、一种指示器', () => {
  const both = turnStatus.resolveTurnState({ sessionStatus: 'running', streamingMessage: true });
  assert.equal(both, 'streaming', 'streaming 优先，不会同时报两态');
  assert.equal(
    turnStatus.resolveTurnState({ sessionStatus: 'running', streamingMessage: false }),
    'running',
  );
  assert.equal(
    turnStatus.resolveTurnState({ sessionStatus: 'idle', streamingMessage: false }),
    'idle',
  );
  assert.equal(
    turnStatus.resolveTurnState({ sessionStatus: 'error', streamingMessage: false }),
    'idle',
  );

  // 指示器与状态的映射是函数：一个状态只对应一个指示器，永不并集。
  const seen = new Set();
  for (const sessionStatus of ['idle', 'running', 'error']) {
    for (const streamingMessage of [false, true]) {
      const view = turnStatus.turnStatusView({ sessionStatus, streamingMessage });
      assert.ok(['dots', 'ring', 'dot'].includes(view.indicator));
      seen.add(`${view.state}:${view.indicator}`);
    }
  }
  assert.deepEqual([...seen].sort(), ['idle:dot', 'running:ring', 'streaming:dots']);

  // 组件只有一个根 `data-turn-status`，三个分支各自互斥。
  assert.equal((component.match(/data-turn-status=\{view\.state\}/g) ?? []).length, 1);
  assert.equal(
    (component.match(/view\.indicator === '/g) ?? []).length,
    3,
    'dots / ring / dot 三分支',
  );
  assert.match(component, /className="turn-status"/);
});

/* ------------------------------------------- 5. reduced-motion 只关动效 */

test('5. reduced-motion：动画为 none，颜色与文案不变', () => {
  const at = css.indexOf(REDUCED, css.indexOf('.turn-status {'));
  assert.ok(at > 0, 'reduced-motion block 必须在 .turn-status 之后');
  const reduced = block(REDUCED, at);
  assert.match(reduced, /\.turn-status,[\s\S]*?animation:\s*none/);
  assert.match(reduced, /transition:\s*none/);
  assert.match(reduced, /\.turn-status-dots i,[\s\S]*?animation:\s*none/);
  assert.match(reduced, /\.turn-status-ring\s*\{[\s\S]*?animation:\s*none/);
  assert.match(reduced, /\.turn-status-dots i\s*\{[\s\S]*?opacity:\s*1/);
  // 不能在 escape hatch 里把文字改回 muted 灰。
  assert.doesNotMatch(reduced, /color:/);

  // 颜色与文案的规则在 media query 之外，reduce 下照样生效。
  assert.match(
    rule(".turn-status[data-animated='1'] .turn-status-text"),
    /color:\s*var\(--accent-text\)/,
  );
  setLang('zh');
  assert.equal(t('chat.status.streaming'), '模型输出中');
  assert.equal(t('chat.status.running'), '回合进行中');
  setLang('en');
  assert.equal(t('chat.status.streaming'), 'Model streaming');
  assert.equal(t('chat.status.running'), 'Turn in progress');
  setLang('zh');
});

/* ------------------------------------------- 6. 状态切换 150ms 过渡 */

test('6. 状态切换是 150ms 淡入淡出，不跳变', () => {
  assert.match(rule('.turn-status'), /transition:\s*opacity 150ms/);
  assert.match(block('@keyframes turn-status-fade'), /opacity:\s*0/);
  assert.match(css, /animation:\s*turn-status-fade 150ms/);
  // 换态时重挂载，让 150ms fade 重新跑（否则文案会硬切）。
  assert.match(component, /key=\{view\.state\}/);
  // T1382：头部不再渲染 TurnStatus（去掉「模型输出中 / 回合进行中」标语），
  // 回合运行态只喂给左下角悬浮标（同一 turnRunning，仍是回合级布尔）。
  assert.doesNotMatch(chatView, /<TurnStatus/);
  assert.doesNotMatch(chatView, /chat-stop-turn|data-chat-stop/);
  assert.match(chatView, /<RunningTasks turnRunning=\{turnRunning\} \/>/);
});

/* ------------------------------ 7. 子代理 / 后台任务行不受影响（回归） */

test('7. 子代理 / 后台任务行的「M 运行中」照旧工作', () => {
  const around = (needle, after = 420) => {
    const at = chatView.indexOf(needle);
    assert.ok(at >= 0, `missing source text: ${needle}`);
    return chatView.slice(Math.max(0, at - 220), at + after);
  };
  const subagent = around('data-state="subagent_running"');
  assert.match(subagent, /data-running=\{block\.running > 0 \? '1' : '0'\}/);
  assert.match(subagent, /className="run-dot"/);
  const background = around('data-state="background_running"');
  assert.match(background, /data-running=\{block\.running > 0 \? '1' : '0'\}/);
  assert.match(background, /className="run-dot"/);

  // 这两个 tail 行仍用「运行中」文案与 brand 色，和回合状态不是同一件事。
  assert.match(t('chat.subagent.row', { total: 3, running: 1, done: 2 }), /运行中/);
  assert.match(t('chat.background.row', { total: 2, running: 1 }), /运行中/);
  assert.match(rule(".tail-label[data-running='1']"), /color:\s*var\(--accent-text\)/);
  assert.equal(Object.hasOwn(MESSAGES, 'status.session.running'), true, '会话状态文案仍在');
  // T1382：头部的回合状态区整体移除，运行中也不残留标语或 Stop 按钮；
  // 子代理 / 后台任务仍由左下角 RunningTasks 渲染（run-dot 保留）。
  assert.doesNotMatch(chatView, /<TurnStatus/);
  assert.doesNotMatch(chatView, /chat-stop-turn|data-chat-stop/);
  assert.match(chatView, /<RunningTasks turnRunning=\{turnRunning\} \/>/);
});

test('a running tool keeps the header busy even if the session row missed it', () => {
  // 用户反馈（2026-12-10）：「工具调用运行中状态时候，会话显示空闲」。
  // `session.status` 靠 turn.started 事件；事件丢了就停在 idle，而工具卡片
  // 自己的状态仍然准确。头部必须把 running/pending 的工具也算成运行态。
  assert.match(component, /function sessionHasActiveTool/);
  assert.match(component, /part\?\.type !== 'tool'/);
  assert.match(component, /status === 'running' \|\| status === 'pending'/);
  assert.match(component, /const activeTool = useStore/);
  assert.match(component, /running: running \|\| activeTool/);
  // T1382: the header no longer paints it; RunningTasks uses the same fallback
  // so a running tool / streaming message still lights the floating badge.
  const runningTasks = read('components', 'RunningTasks.tsx');
  assert.match(runningTasks, /sessionHasActiveTool/);
  assert.match(runningTasks, /sessionHasStreamingMessage/);
  assert.match(runningTasks, /const turnLive = turnRunning \|\| streaming \|\| activeTool;/);
});

/* -------------------------------------- 2026-12-24 stale running residue */

test('stale historical running flags no longer keep the run-dot lit forever', () => {
  assert.match(component, /runningTailMessageIds\(sessionId, state\)/);
  assert.match(component, /hasStreamingTailMessage\(sessionId, state\)/);

  const message = (id, role, status, extra = {}) => ({
    id,
    role,
    status,
    ...extra,
  });
  const state = {
    messages: { ses: ['u1', 'a1', 'a2', 'u2', 'a3'] },
    messageById: {
      u1: message('u1', 'user', 'completed'),
      // old interrupted turn: streaming text + running tool left behind
      a1: message('a1', 'assistant', 'streaming'),
      a2: message('a2', 'assistant', 'completed'),
      // the current turn opened by u2 and finished cleanly
      u2: message('u2', 'user', 'completed'),
      a3: message('a3', 'assistant', 'completed'),
    },
    parts: { a1: ['p_stream'], a2: ['p_tool'], a3: ['p_done'], u1: [], u2: [] },
    partById: {
      p_stream: { type: 'text', state: null },
      p_tool: { type: 'tool', state: { status: 'running' } },
      p_done: { type: 'text', state: null },
    },
  };
  // The latest non-steer user message opens the current turn: everything
  // before it is history and must not light the badge.
  assert.deepEqual(signals.runningTailMessageIds('ses', state), ['a3', 'u2']);
  assert.equal(signals.hasStreamingTailMessage('ses', state), false);
  assert.equal(signals.hasActiveTailTool('ses', state), false);
  // 1447-message style history: scanning is bounded by the tail constant.
  assert.ok(signals.RUNNING_TAIL_MESSAGES > 0 && signals.RUNNING_TAIL_MESSAGES <= 20);

  // A genuinely active tool in the tail still lights it (T1382: turn.started
  // was lost, session.status stays idle, tool card is still running).
  const liveTool = {
    ...state,
    parts: { ...state.parts, a3: ['p_tool'] },
    partById: { ...state.partById, p_tool: { type: 'tool', state: { status: 'running' } } },
  };
  assert.equal(signals.hasActiveTailTool('ses', liveTool), true);
  // Same for a streaming tail message.
  const liveStream = {
    ...state,
    messageById: {
      ...state.messageById,
      a3: message('a3', 'assistant', 'streaming'),
    },
  };
  assert.equal(signals.hasStreamingTailMessage('ses', liveStream), true);

  // Tail bound: a very long turn still stops at RUNNING_TAIL_MESSAGES.
  const longIds = Array.from({ length: signals.RUNNING_TAIL_MESSAGES + 5 }, (_, i) => `m${i}`);
  const bounded = signals.runningTailMessageIds(
    'long',
    {
      messages: { long: longIds },
      messageById: Object.fromEntries(
        longIds.map((id) => [id, message(id, 'assistant', 'completed')]),
      ),
      parts: {},
      partById: {},
    },
    signals.RUNNING_TAIL_MESSAGES,
  );
  assert.equal(bounded.length, signals.RUNNING_TAIL_MESSAGES);
  assert.equal(bounded[0], longIds[longIds.length - 1]);

  // RunningTasks feeds turnLive from the same tail-scoped selectors, so a stale
  // historical flag cannot keep a permanent run-dot: with no counts + no live
  // signal the badge renders nothing / no running segment.
  const runningTasks = read('components', 'RunningTasks.tsx');
  assert.match(runningTasks, /const turnLive = turnRunning \|\| streaming \|\| activeTool;/);
  assert.match(runningTasks, /sessionHasStreamingMessage\(sessionId, state\)/);
  assert.match(runningTasks, /sessionHasActiveTool\(sessionId, state\)/);
});

test('user-turn boundary: steer rows belong to the running turn and do not cut the tail', () => {
  const message = (id, role, status, extra = {}) => ({ id, role, status, ...extra });
  const state = {
    messages: { ses: ['u1', 'a1', 's1', 'a2'] },
    messageById: {
      u1: message('u1', 'user', 'completed'),
      a1: message('a1', 'assistant', 'completed'),
      s1: message('s1', 'user', 'completed', { data: { steer_of: 'u1' } }),
      a2: message('a2', 'assistant', 'completed'),
    },
    parts: { a1: ['p1'], a2: ['p2'] },
    partById: {
      p1: { type: 'tool', state: { status: 'running' } },
      p2: { type: 'text', state: null },
    },
  };
  // A steer message is user-authored but does NOT open a turn: the tail keeps
  // walking back to u1 and sees the still-running tool from this same turn.
  assert.deepEqual(signals.runningTailMessageIds('ses', state), ['a2', 's1', 'a1', 'u1']);
  assert.equal(signals.hasActiveTailTool('ses', state), true);
});
