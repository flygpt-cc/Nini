#!/usr/bin/env node
/**
 * Reading-position stability + reasoning geometry (design §6.2 / §6.3).
 *
 *   node apps/mobile/scripts/stable-view.test.mjs
 *
 * 用户反馈（2026-12-07）：
 *   1. 「如果对话页面用户屏幕向上滑动看历史消息，不应该因为对话内容持续输出而
 *      导致视图不稳定，应该停在当前视图。」
 *   2. 「回合内每一步的推理内容不断闪现，应该是设置最大视觉高度保证内容不会上下闪动，
 *      可以省略文本。」
 *   3. （第二次）「还是上下闪动，不如固定距离输入框的保留安全距离，这个区域高度内
 *      展示推理内容，平滑的切换每步推理内容」。
 *
 * 第三轮后推理正文不再在内联块里限高（6 行），而是整体移出列表：会话流只剩一行
 * 常量高度的标记，正文在输入框上方的固定高度面板（`ReasoningPane`）里流式展示。
 * 本文件后半段因此改为断言**新结构**：标记一行 + 固定行高 + 不再测量/裁剪内联
 * 正文。这不是放宽标准 —— 反过来是收紧：旧断言只保证「内联块 ≤ 6 行」，新断言
 * 保证「列表里推理相关内容的高度与文本完全无关」，并且由固定高度面板承担正文。
 *
 * 第四轮（2026-12-07 用户最终要求）把正文放回消息里：标记可点开一块固定 114pt
 * 的正文视口（`transcript/reasoning-inline.ts`），高度仍是常量。本文件第 5/6 节
 * 跟着改为断言内联块的两态常量高度。
 *
 * The pure modules are imported directly (node strips the types); the JSX files
 * are asserted at the source level, the same way `motion.test.mjs` does — the
 * phone has no RN renderer in node, and a shallow render could not prove the
 * native props are wired.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const source = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

const { FOLLOW_THRESHOLD, FOLLOW_THROTTLE_MS, shouldFollow, createFollowScheduler } = await import(
  pathToFileURL(path.join(appRoot, 'src/transcript/view-stability.ts')).href
);
const { REASONING_MARKER_HEIGHT, reasoningLineCount, reasoningMarkerLabel } = await import(
  pathToFileURL(path.join(appRoot, 'src/transcript/reasoning.ts')).href
);
const { REASONING_BODY_HEIGHT, blockHeight, tailLines } = await import(
  pathToFileURL(path.join(appRoot, 'src/transcript/reasoning-inline.ts')).href
);
/* ------------------------------------------- 1. native content pin is wired */

test('ChatScreen: FlatList asks the native side to keep the visible cell pinned', () => {
  const src = source('src/screens/ChatScreen.tsx');
  assert.match(
    src,
    /maintainVisibleContentPosition=\{\{\s*minIndexForVisible:\s*0,\s*autoscrollToTopThreshold:\s*0,?\s*\}\}/,
    'inverted list needs minIndexForVisible 0 / autoscrollToTopThreshold 0',
  );
  // It must sit on the transcript FlatList itself, not on a helper type.
  const listStart = src.indexOf('<FlatList');
  assert.ok(listStart > -1, 'transcript must still be a FlatList');
  assert.ok(
    src.slice(listStart).includes('maintainVisibleContentPosition'),
    'maintainVisibleContentPosition must be a FlatList prop',
  );
});

/* ------------------------------- 2. scrolled-up readers are never followed */

test('shouldFollow: only a reader at the tail (< threshold) follows growth', () => {
  assert.equal(shouldFollow(0, FOLLOW_THRESHOLD), true);
  assert.equal(shouldFollow(47, FOLLOW_THRESHOLD), true);
  assert.equal(shouldFollow(FOLLOW_THRESHOLD, FOLLOW_THRESHOLD), false);
  assert.equal(shouldFollow(400, FOLLOW_THRESHOLD), false);
  // Negative offsets (iOS bounce on an inverted list) still read as the tail.
  assert.equal(shouldFollow(-12, FOLLOW_THRESHOLD), true);
});

test('ChatScreen: content growth is gated on atBottomRef, never unconditional', () => {
  const src = source('src/screens/ChatScreen.tsx');
  assert.match(src, /atBottomRef\.current = shouldFollow\(offset, FOLLOW_THRESHOLD\)/);
  assert.match(src, /onContentSizeChange[\s\S]{0,240}if \(!atBottomRef\.current\) return;/);
});

test('a scrolled-up reader survives 5 content-growth events with zero scrolls', () => {
  // Same composition as `onContentSizeChange`: gate first, throttle second.
  let scrolls = 0;
  const scheduler = createFollowScheduler(() => {
    scrolls += 1;
  }, FOLLOW_THROTTLE_MS);
  const offset = 400; // reading history, far from the tail
  for (let i = 0; i < 5; i += 1) {
    if (!shouldFollow(offset, FOLLOW_THRESHOLD)) continue;
    scheduler.notify(1_000 + i);
  }
  assert.equal(scrolls, 0, 'growth must not move a reader who scrolled up');
});

/* ------------------------------------------ 3. growth follows are throttled */

test('createFollowScheduler: 5 rapid content changes → exactly 1 scroll', () => {
  let scrolls = 0;
  const scheduler = createFollowScheduler(() => {
    scrolls += 1;
  }, FOLLOW_THROTTLE_MS);
  const base = 1_000;
  for (let i = 0; i < 5; i += 1) scheduler.notify(base + i);
  assert.equal(scrolls, 1, 'a token stream must not issue one scroll per delta');
  // Once the window elapsed, the next growth follows again.
  scheduler.notify(base + FOLLOW_THROTTLE_MS);
  assert.equal(scrolls, 2);
});

/* --------------------- 4. the marker carries no step, no count */

test('reasoningMarkerLabel: word only — the step never reaches the marker', () => {
  assert.equal(REASONING_MARKER_HEIGHT, 16);
  const at = (step) => reasoningMarkerLabel({ word: '推理', step });
  // 2026-12-07: the marker prints 「推理」, never 「第 N 步」.
  assert.equal(at(3), '推理');
  // Unknown step (a part the map could not place) reads the same.
  assert.equal(at(0), '推理');
  // The label is constant: neither a step boundary nor a streamed delta can
  // change its copy.
  assert.equal(at(1), at(1));
  assert.equal(at(1), at(99));

  const part = source('src/components/PartRow.tsx');
  assert.match(part, /reasoningMarkerLabel\(\{ word: t\('model\.reasoning'\), step \}\)/);
  // The step is still handed over (data), the label simply ignores it.
  assert.doesNotMatch(part, /reasoning\.step'/);
  // The list side no longer talks about lines at all — the count lives in the
  // full-text sheet only.
  assert.doesNotMatch(part, /reasoning\.unit/);
});

/* ------------- 5. transcript reasoning is a constant-height one-line marker */

test('reasoning marker: one fixed-height line, the 6-line inline block is gone', () => {
  const part = source('src/components/PartRow.tsx');
  // Exactly one line, fixed row height, clipped: no text can grow this row.
  assert.match(part, /numberOfLines=\{1\}/);
  assert.match(part, /height:\s*REASONING_MARKER_HEIGHT/);
  assert.match(part, /overflow:\s*'hidden'/);
  // The old inline body (cap / fade / 展开全部) must not come back.
  assert.doesNotMatch(part, /REASONING_MAX_HEIGHT|reasoningCap|reasoningFade/);
  assert.doesNotMatch(part, /reasoning\.expandAll|reasoning\.collapse/);
  assert.doesNotMatch(part, /onTextLayout/);
  // The expanded body is a fixed 114pt viewport, never a text-derived height.
  assert.match(part, /height:\s*REASONING_BODY_HEIGHT/);
  assert.match(part, /blockHeight\(open\)/);
});

/* ------------- 6. no transcript row can grow with streamed reasoning */

test('blockHeight / tailLines: geometry is blind to the text, only the tail is painted', () => {
  // Both states are pure constants — the text is not even an argument, so
  // 1 / 10 / 100 lines necessarily yield the same block.
  assert.equal(REASONING_BODY_HEIGHT, 114);
  assert.equal(blockHeight(false, REASONING_MARKER_HEIGHT), REASONING_MARKER_HEIGHT);
  assert.equal(
    blockHeight(true, REASONING_MARKER_HEIGHT),
    REASONING_MARKER_HEIGHT + REASONING_BODY_HEIGHT,
  );

  // The body paints the last N lines; the transcript renders none of them.
  const text = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n');
  assert.equal(tailLines(text, 4), ['line 97', 'line 98', 'line 99', 'line 100'].join('\n'));
  assert.equal(reasoningLineCount(text), 100);

  const part = source('src/components/PartRow.tsx');
  assert.doesNotMatch(part, /reasoningLineCount|measuredLines/);
  // The body lives inside the message and paints the bounded tail.
  assert.match(part, /tailLines\(text, REASONING_KEEP_LINES\)/);
});
