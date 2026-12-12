#!/usr/bin/env node
/**
 * 旧「输入框上方常驻推理面板」的移除断言 —— 2026-12-07 第三版。
 *
 *   node apps/web/scripts/reasoning-pane.test.mjs
 *
 * 用户原话（最终要求）：
 *   「消息下方，点击可收起 可展开。推理区内容还是挂在消息下连成一体，只是内容
 *     是自适应，高度是固定」
 *
 * 推理已经回到消息里（`components/ReasoningBlock.tsx`，由
 * `scripts/reasoning-inline.test.mjs` 钉住）；本文件只负责**防回退**：证明常驻
 * 面板、浮层详情、交叉淡入这些上一版的机制都真的拆掉了，同时保留结构化的
 * 步序计算（`stepMapOf`），因为它现在以 prop 喂给消息里的标记。
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const read = (...segments) => readFileSync(path.join(webDir, 'src', ...segments), 'utf8');

const css = read('index.css');
const chatView = read('components', 'ChatView.tsx');
const block = read('components', 'ReasoningBlock.tsx');

const build = await compileForNode(
  [path.join(webDir, 'src/lib/reasoningPane.ts')],
  'nini-reasoning-pane-removal-',
);
const reasoning = await build.load('reasoningPane.js');
test.after(() => build.cleanup());

/* ------------------------------------- 1. no pane: file, class, token, keyframes */

test('1. 常驻面板已删除：没有组件文件、class、token 与交叉淡入', () => {
  assert.equal(existsSync(path.join(webDir, 'src/components/ReasoningPane.tsx')), false);
  assert.doesNotMatch(css, /\.reasoning-pane/);
  assert.doesNotMatch(css, /--reasoning-pane-h/);
  assert.doesNotMatch(css, /--reasoning-detail-h/);
  assert.doesNotMatch(css, /\.reasoning-layer/);
  assert.doesNotMatch(css, /reasoning-fade-in|reasoning-fade-out/);
  // 正文仍在消息里：块与固定高度正文的 class 存在。
  assert.match(css, /\.reasoning-block\s*\{/);
  assert.match(css, /\.reasoning-body\s*\{/);
});

/* -------------------------------------- 2. ChatView no longer mounts the pane */

test('2. ChatView 里没有 `<ReasoningPane />` 与 Provider，只有消息里的标记', () => {
  assert.doesNotMatch(chatView, /ReasoningPane/);
  assert.doesNotMatch(chatView, /ReasoningStepContext/);
  assert.doesNotMatch(chatView, /\.Provider/);
  assert.match(chatView, /import \{ ReasoningMark \} from '\.\/ReasoningBlock'/);
  assert.match(chatView, /<ReasoningMark partId=\{id\} step=\{steps\.get\(id\) \?\? 0\} \/>/);
  assert.match(block, /export const ReasoningMark/);
});

/* --------------------------------- 3. pane-only pure functions are gone as well */

test('3. 面板高度 / 末 N 行 / 当前步骤这些纯函数与常量已移除', () => {
  for (const name of [
    'paneBox',
    'currentReasoning',
    'tailLines',
    'REASONING_PANE_HEIGHT',
    'REASONING_PANE_MAX_LINES',
    'REASONING_STEP_FADE_MS',
  ]) {
    assert.equal(reasoning[name], undefined, `${name} 不应再导出`);
  }
});

/* ------------------------------- 4. stepMapOf survives: still feeds the marks */

test('4. 步序表保留：`▸ 推理 · 第 N 步` 仍按回合计数（steer 不重置）', () => {
  const message = (role, parts, extra = {}) => ({ id: `m-${role}`, role, ...extra, parts });
  const reasoningPart = (id) => ({ id, type: 'reasoning' });
  const messages = [
    message('user', [{ id: 'u1', type: 'text', text: '第一个问题' }]),
    message('assistant', [reasoningPart('r1')]),
    message('assistant', [reasoningPart('r2'), { id: 't1', type: 'tool' }]),
    message('user', [{ id: 'u2', type: 'text', text: '第二个问题' }]),
    message('assistant', [reasoningPart('r3')]),
  ];

  const steps = reasoning.stepMapOf(messages);
  assert.equal(steps.get('r1'), 1);
  assert.equal(steps.get('r2'), 2);
  assert.equal(steps.get('r3'), 1, '新的 user 回合重置步序');
  assert.equal(steps.has('u1'), false);
  assert.equal(steps.has('t1'), false);

  const steered = [
    message('user', [{ id: 'u1', type: 'text', text: 'q' }]),
    message('assistant', [reasoningPart('r1')]),
    message('user', [{ id: 'u2', type: 'text', text: '插一句' }], { steer: true }),
    message('assistant', [reasoningPart('r2')]),
  ];
  assert.equal(reasoning.stepMapOf(steered).get('r2'), 2, 'steer 行属于当前回合');
});

/* ------------------------------ 5. the replacement block is the only reasoning UI */

test('5. 推理正文只在消息里的块中出现一次（不再有第二处渲染点）', () => {
  assert.equal((chatView.match(/ReasoningMark/g) ?? []).length, 2); // import + JSX
  assert.equal((block.match(/data-reasoning-body="1"/g) ?? []).length, 1);
  assert.equal((block.match(/\{text\}/g) ?? []).length, 1);
  // 消息正文 / 工具折叠 / steer 芯片不受影响：这些分支仍在。
  assert.match(chatView, /<Markdown text=\{part\.text\} \/>/);
  assert.match(chatView, /<ToolCard part=\{part\} \/>/);
  assert.match(chatView, /<SteerChipLine key=\{steerId\} messageId=\{steerId\} \/>/);
});
