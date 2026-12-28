#!/usr/bin/env node
/**
 * 推理「详细」浮层的数据收集（纯函数）—— 2026-12-22。
 *
 *   node apps/web/scripts/reasoning-detail.test.mjs
 *
 * 用户原话：「每一次的推理展示不断闪烁，可以给固定的高度，内容在里面流畅滚动
 * 展示，点击详细包含所有推理（标明序号）」。
 *
 * 钉住 `turnReasoningItems(sources, partId)`：
 *   1. 当前回合所有 reasoning 步骤按出现顺序编号 1..N（跨消息）；
 *   2. 新的非 steer user 消息开启新回合（之前的推理不再列出）；
 *   3. steer user 行属于当前回合，不重置序号；
 *   4. 未知 partId 安全返回空表（不猜回合）；
 *   5. 文本完整返回，流式消息带 `streaming: true`。
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const build = await compileForNode(
  [path.join(webDir, 'src/lib/reasoningPane.ts')],
  'nini-reasoning-detail-',
);
const reasoning = await build.load('reasoningPane.js');
test.after(() => build.cleanup());

const message = (id, role, parts, extra = {}) => ({ id, role, parts, ...extra });
const reasoningPart = (id, text = `text-${id}`) => ({ id, type: 'reasoning', text });
const textPart = (id, text = '...') => ({ id, type: 'text', text });

test('1. 同一回合里的多个 reasoning 步骤按出现顺序编号 1..N（跨消息）', () => {
  const sources = [
    message('u1', 'user', [textPart('u1-t')]),
    message('a1', 'assistant', [reasoningPart('r1'), reasoningPart('r2')]),
    message('a2', 'assistant', [textPart('a2-t'), reasoningPart('r3')], { status: 'streaming' }),
  ];
  const items = reasoning.turnReasoningItems(sources, 'r2');
  assert.deepEqual(
    items.map((item) => [item.step, item.partId, item.messageId]),
    [
      [1, 'r1', 'a1'],
      [2, 'r2', 'a1'],
      [3, 'r3', 'a2'],
    ],
  );
  // 从当前回合中间任意一步打开，看到的都是整回合 1..N。
  assert.deepEqual(
    reasoning.turnReasoningItems(sources, 'r1').map((item) => item.partId),
    ['r1', 'r2', 'r3'],
  );
  assert.equal(items[2].streaming, true);
  assert.equal(items[0].streaming, false);
});

test('2. 新回合（非 steer user）重置：只列当前回合的推理', () => {
  const sources = [
    message('u1', 'user', [textPart('u1-t')]),
    message('a1', 'assistant', [reasoningPart('r1')]),
    message('u2', 'user', [textPart('u2-t')]),
    message('a2', 'assistant', [reasoningPart('r2'), reasoningPart('r3')]),
  ];
  const items = reasoning.turnReasoningItems(sources, 'r3');
  assert.deepEqual(
    items.map((item) => [item.step, item.partId]),
    [
      [1, 'r2'],
      [2, 'r3'],
    ],
  );
  // 旧回合的推理属于旧回合。
  assert.deepEqual(
    reasoning.turnReasoningItems(sources, 'r1').map((item) => [item.step, item.partId]),
    [[1, 'r1']],
  );
});

test('3. steer 行不重置回合：序号继续累加', () => {
  const sources = [
    message('u1', 'user', [textPart('u1-t')]),
    message('a1', 'assistant', [reasoningPart('r1')]),
    message('u2', 'user', [textPart('u2-t')], { steer: true }),
    message('a2', 'assistant', [reasoningPart('r2')]),
  ];
  const items = reasoning.turnReasoningItems(sources, 'r2');
  assert.deepEqual(
    items.map((item) => [item.step, item.partId]),
    [
      [1, 'r1'],
      [2, 'r2'],
    ],
  );
  // 与非 steer 的 stepMapOf 语义一致。
  const steps = reasoning.stepMapOf(sources);
  assert.equal(steps.get('r1'), 1);
  assert.equal(steps.get('r2'), 2);
});

test('4. 未知 partId 安全返回空表，不猜回合', () => {
  const sources = [
    message('u1', 'user', [textPart('u1-t')]),
    message('a1', 'assistant', [reasoningPart('r1')]),
  ];
  assert.deepEqual(reasoning.turnReasoningItems(sources, 'missing'), []);
});

test('5. 文本完整返回（不截断），缺省文本为空串', () => {
  const long = Array.from({ length: 120 }, (_, index) => `第 ${index + 1} 行推理`).join('\n');
  const sources = [
    message('u1', 'user', [textPart('u1-t')]),
    message('a1', 'assistant', [
      { id: 'r1', type: 'reasoning', text: long },
      { id: 'r2', type: 'reasoning' },
    ]),
  ];
  const items = reasoning.turnReasoningItems(sources, 'r1');
  assert.equal(items.length, 2);
  assert.equal(items[0].text, long);
  assert.equal(items[0].text.split('\n').length, 120);
  assert.equal(items[1].text, '');
});

test('6. 找不到前置 user（窗口从 assistant 开始）时从窗口头开始列当前段', () => {
  const sources = [
    message('a0', 'assistant', [reasoningPart('r0')]),
    message('a1', 'assistant', [reasoningPart('r1')]),
  ];
  const items = reasoning.turnReasoningItems(sources, 'r1');
  assert.deepEqual(
    items.map((item) => [item.step, item.partId]),
    [
      [1, 'r0'],
      [2, 'r1'],
    ],
  );
});
