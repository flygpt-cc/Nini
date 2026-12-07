#!/usr/bin/env node
/**
 * Fixed-height reasoning pane (design §6.3, second pass).
 *
 *   node apps/mobile/scripts/reasoning-pane.test.mjs
 *
 * 用户反馈（2026-12-07）：「还是上下闪动，不如固定距离输入框的保留安全距离，这个
 * 区域高度内展示推理内容，平滑的切换每步推理内容」。
 *
 * 本轮把推理正文整体移出会话流：
 *
 *   [会话列表]            ← 高度只随消息/工具块变化，与推理 token 无关
 *   [推理区 104pt]        ← 常驻输入框上方，只在回合运行且有推理时占位
 *   [输入框 / 队列 / 审批]
 *
 * 七条验收（纯函数直接 import，JSX 走源码断言，与 `stable-view.test.mjs` 同一
 * 约定：node 没有 RN 渲染器，浅渲染也证明不了原生属性真的接上了）：
 *
 *   1. `REASONING_PANE_HEIGHT` 是被引用常量，不是组件里的魔法数；
 *   2. 空闲为 0、运行中为 104；
 *   3. 推理 1 / 10 / 100 行时外高不变（`paneHeight` 只吃两个布尔）；
 *   4. 内部只画末尾 N 行（`tailLines`）；
 *   5. 步骤切换交叉淡入 200ms，`reduceMotion` 跳过；
 *   6. 会话流里的推理标记只有一行、固定行高，不再渲染正文；
 *   7. 列表项里推理 part 走标记分支，不产生可变高度节点。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const source = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

const PANE_SRC = 'src/components/ReasoningPane.tsx';
const SHEET_SRC = 'src/components/ReasoningSheet.tsx';
const PART_SRC = 'src/components/PartRow.tsx';

const {
  REASONING_PANE_HEIGHT,
  REASONING_PANE_FADE_MS,
  REASONING_PANE_KEEP_LINES,
  REASONING_PANE_LINE_HEIGHT,
  REASONING_PANE_TAIL_LINES,
  REASONING_PANE_TRANSITION_MS,
  paneHeight,
  paneVisible,
  tailLines,
  reasoningStepMap,
  currentReasoning,
} = await import(pathToFileURL(path.join(appRoot, 'src/transcript/reasoning-pane.ts')).href);

const { REASONING_MARKER_HEIGHT, reasoningMarkerLabel } = await import(
  pathToFileURL(path.join(appRoot, 'src/transcript/reasoning.ts')).href
);

const lines = (n) => Array.from({ length: n }, (_, i) => `step ${i + 1}`).join('\n');

/* --------------------------- 1. the constant is the single source of 104 */

test('REASONING_PANE_HEIGHT is a shared constant used by ReasoningPane', () => {
  assert.equal(REASONING_PANE_HEIGHT, 104);
  // Body lines actually visible + one line height fit inside the box.
  assert.ok(
    REASONING_PANE_TAIL_LINES * REASONING_PANE_LINE_HEIGHT < REASONING_PANE_HEIGHT,
    'visible tail lines must fit under the header',
  );
  assert.ok(REASONING_PANE_KEEP_LINES >= REASONING_PANE_TAIL_LINES);

  const pane = source(PANE_SRC);
  assert.match(pane, /from '\.\.\/transcript\/reasoning-pane'/);
  assert.match(pane, /paneHeight,/);
  assert.match(pane, /paneHeight\(running, text\.trim\(\)\.length > 0\)/);
  // No magic 104 in the component: the constant is imported, not restated.
  assert.doesNotMatch(pane, /\b104\b/);
});

/* ------------------------------- 2. idle is 0, running with text is 104 */

test('paneHeight: 0 while idle / without reasoning, 104 while a step streams', () => {
  assert.equal(paneHeight(false, false), 0);
  assert.equal(paneHeight(false, true), 0, 'a finished turn must not hold the space');
  assert.equal(paneHeight(true, false), 0, 'no reasoning yet ⇒ no empty band');
  assert.equal(paneHeight(true, true), REASONING_PANE_HEIGHT);

  assert.equal(paneVisible(false, true), false);
  assert.equal(paneVisible(true, true), true);
});

/* ----------------- 3. the outer height cannot depend on the text length */

test('paneHeight: 1 / 10 / 100 reasoning lines all yield the same box', () => {
  // The text is not even a parameter — this is the structural guarantee.
  assert.equal(paneHeight.length, 2);
  for (const n of [1, 10, 100]) {
    const text = lines(n);
    const hasReasoning = text.trim().length > 0;
    assert.equal(paneHeight(true, hasReasoning), 104);
    assert.equal(paneHeight(false, hasReasoning), 0);
  }

  // The component passes only the two booleans, and the animated height is the
  // only size it sets.
  const pane = source(PANE_SRC);
  assert.match(pane, /const target = paneHeight\(running, text\.trim\(\)\.length > 0\)/);
  assert.match(pane, /style=\{\[styles\.pane, \{ height \}\]\}/);
  assert.doesNotMatch(pane, /height:\s*text|text\.length\s*\*/);
});

/* ----------------------- 4. only the tail of the step is painted */

test('tailLines: the pane paints the last N lines, never the whole stream', () => {
  assert.equal(tailLines(lines(1), 4), 'step 1');
  assert.equal(tailLines(lines(10), 4), lines(10).split('\n').slice(-4).join('\n'));
  const hundred = lines(100);
  const tail = tailLines(hundred, 4);
  assert.equal(tail.split('\n').length, 4);
  assert.match(tail, /^step 97\nstep 98\nstep 99\nstep 100$/);
  // Blank input and a trailing newline do not leave an empty row behind.
  assert.equal(tailLines('', 4), '');
  assert.equal(tailLines('   \n  ', 4), '');
  assert.equal(tailLines('a\nb\n', 4), 'a\nb');
  // n <= 0 paints nothing instead of the whole text.
  assert.equal(tailLines(hundred, 0), '');

  const pane = source(PANE_SRC);
  assert.match(pane, /tailLines\(text, REASONING_PANE_KEEP_LINES\)/);
});

/* ------------------ 5. step change cross-fades; reduceMotion skips it */

test('step change: 200ms cross-fade on the pane content, skipped with reduceMotion', () => {
  assert.equal(REASONING_PANE_FADE_MS, 200);
  assert.equal(REASONING_PANE_TRANSITION_MS, 150);

  const pane = source(PANE_SRC);
  // The fade animates `opacity` (the height stays put) ...
  assert.match(pane, /Animated\.timing\(opacity, \{/);
  assert.match(pane, /toValue: 0,\s*duration: REASONING_PANE_FADE_MS/);
  assert.match(pane, /toValue: 1,\s*duration: REASONING_PANE_FADE_MS/);
  assert.match(pane, /opacity/);
  // ... only when the step key changed, not on every delta ...
  assert.match(pane, /if \(stepRef\.current === step\)/);
  // ... and reduced motion replaces the text directly, with no fade at all.
  assert.match(pane, /if \(reduceMotion\) \{\s*setShown\(next\);\s*return;/);

  // Height transition is one-shot and JS-driven (height cannot use the native driver).
  assert.match(pane, /duration: REASONING_PANE_TRANSITION_MS/);
  assert.match(pane, /useNativeDriver: false/);
});

/* ---------------- 6. the transcript marker is one fixed-height line */

test('transcript reasoning marker: one line, fixed height, no inline body', () => {
  assert.equal(REASONING_MARKER_HEIGHT, 16);
  const part = source(PART_SRC);

  // Exactly one line and a pinned row height; clipped so nothing can grow it.
  assert.match(part, /numberOfLines=\{1\}/);
  assert.match(part, /height: REASONING_MARKER_HEIGHT/);
  assert.match(part, /overflow: 'hidden'/);

  // The step-based label survives; the old 6-line inline block does not.
  assert.match(part, /reasoningMarkerLabel\(\{/);
  assert.doesNotMatch(part, /REASONING_MAX_HEIGHT|reasoningCap|reasoningFade/);
  assert.doesNotMatch(part, /onTextLayout|measuredLines/);
  assert.doesNotMatch(part, /mobile\.reasoning\.(expandAll|collapse)/);
  // No bare `{text}` render in the row: the body left for the sheet.
  assert.doesNotMatch(part, /<Text[^>]*>\s*\{text\}/);

  // The label itself is a function of the step only.
  assert.equal(
    reasoningMarkerLabel({ word: '推理', step: 3, template: '第 {n} 步' }),
    '推理 · 第 3 步',
  );
  assert.equal(reasoningMarkerLabel({ word: '推理', step: 0, template: '第 {n} 步' }), '推理');
  // Same step + 100 more lines of text ⇒ identical marker copy.
  for (const n of [1, 10, 100]) {
    assert.equal(
      reasoningMarkerLabel({ word: '推理', step: 2, template: '第 {n} 步' }),
      '推理 · 第 2 步',
    );
  }

  // The full body only exists in the sheet.
  const sheet = source(SHEET_SRC);
  assert.match(sheet, /\{text\}/);
  assert.match(sheet, /Modal/);
});

/* ------------- 7. no list item grows because of a reasoning part */

test('items: a reasoning part takes the marker branch, never a variable-height node', () => {
  const part = source(PART_SRC);
  // The branch itself: reasoning → marker component, nothing else.
  assert.match(part, /if \(part\.type === 'reasoning'\)\s*return \(?\s*<ReasoningMarker/);
  assert.match(part, /<Text style=\{styles\.reasoningLabel\} numberOfLines=\{1\}>/);

  // Both transcript surfaces pass the step map down, so folded runs use the
  // same marker instead of re-inlining the text.
  const bubble = source('src/components/MessageBubble.tsx');
  assert.match(bubble, /step=\{reasoningSteps\?\.get\(part\.id\)\}/);
  assert.match(bubble, /onOpenReasoning=\{onOpenReasoning\}/);
  const run = source('src/components/ToolRunRow.tsx');
  assert.match(run, /step=\{reasoningSteps\?\.get\(entry\.part\.id\)\}/);

  // The pane is a sibling of the list (rendered after `</FlatList>`), never a
  // row inside `renderItem` — so its content cannot re-flow the transcript.
  const chat = source('src/screens/ChatScreen.tsx');
  const listAt = chat.indexOf('<FlatList');
  const renderAt = chat.indexOf('renderItem={({ item }) => {');
  const footerAt = chat.indexOf('ListFooterComponent');
  const paneAt = chat.indexOf('<ReasoningPane');
  assert.ok(listAt > 0 && renderAt > listAt && footerAt > renderAt, 'list structure moved');
  assert.ok(paneAt > footerAt, 'ReasoningPane must sit outside the list, after the FlatList props');
  assert.ok(
    paneAt < chat.indexOf('onLayout={onBottomLayout}'),
    'pane belongs above the composer band',
  );
  assert.match(chat, /reasoningStepMap\(turnMessages\)/);
  assert.match(chat, /currentReasoning\(turnMessages\)/);

  // Step scan: 1-based per turn, reset by the user message.
  const map = reasoningStepMap([
    { role: 'user', parts: [] },
    { role: 'assistant', parts: [{ id: 'r1', type: 'reasoning', text: 'a' }] },
    { role: 'assistant', parts: [{ id: 'r2', type: 'reasoning', text: 'b' }] },
    { role: 'user', parts: [] },
    { role: 'assistant', parts: [{ id: 'r3', type: 'reasoning', text: 'c' }] },
  ]);
  assert.equal(map.get('r1'), 1);
  assert.equal(map.get('r2'), 2);
  assert.equal(map.get('r3'), 1, 'a new user turn restarts the step counter');

  // The pane follows the newest step of the *current* turn only.
  const live = currentReasoning([
    { role: 'user', parts: [] },
    { role: 'assistant', parts: [{ id: 'r1', type: 'reasoning', text: 'old' }] },
    { role: 'assistant', parts: [{ id: 'r2', type: 'reasoning', text: 'newer' }] },
  ]);
  assert.deepEqual(live, { text: 'newer', step: 2, key: 'r2' });
  assert.equal(currentReasoning([{ role: 'user', parts: [] }]), null);
});
