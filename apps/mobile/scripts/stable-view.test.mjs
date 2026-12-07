#!/usr/bin/env node
/**
 * Reading-position stability + reasoning-block geometry (design §6.2 / §6.3).
 *
 *   node apps/mobile/scripts/stable-view.test.mjs
 *
 * 用户反馈（2026-12-07）：
 *   1. 「如果对话页面用户屏幕向上滑动看历史消息，不应该因为对话内容持续输出而
 *      导致视图不稳定，应该停在当前视图。」
 *   2. 「回合内每一步的推理内容不断闪现，应该是设置最大视觉高度保证内容不会上下闪动，
 *      可以省略文本。」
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
const {
  REASONING_MAX_LINES,
  REASONING_LINE_HEIGHT,
  REASONING_MAX_HEIGHT,
  reasoningLines,
  reasoningLabel,
} = await import(pathToFileURL(path.join(appRoot, 'src/transcript/reasoning.ts')).href);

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

/* --------------------------- 4. the folded reasoning label is stable live */

test('reasoningLabel: no count while streaming, counted once finished', () => {
  const live = reasoningLabel({ word: '推理', unit: '行', lines: 12, streaming: true });
  assert.equal(live, '推理');
  assert.doesNotMatch(live, /\d/, 'a live label must not carry a changing number');

  const done = reasoningLabel({ word: '推理', unit: '行', lines: 12, streaming: false });
  assert.match(done, /12/);
  // The label is painted from the part's own text, never a timer.
  const part = source('src/components/PartRow.tsx');
  assert.match(part, /reasoningLabel\(\{/);
  assert.match(part, /streaming,/);
});

/* ---------------------------- 5. expanded reasoning is capped at 6 lines */

test('reasoning block: 6-line cap is a constant and the style maxHeight', () => {
  assert.equal(REASONING_MAX_LINES, 6);
  assert.equal(REASONING_MAX_HEIGHT, REASONING_MAX_LINES * REASONING_LINE_HEIGHT);
  assert.equal(REASONING_MAX_HEIGHT, 114);

  const part = source('src/components/PartRow.tsx');
  assert.match(part, /maxHeight:\s*REASONING_MAX_HEIGHT/);
  assert.match(part, /overflow:\s*'hidden'/);
  // The fade and the 「展开全部 / 收起」 toggle exist, and the toggle is
  // hidden while the turn still streams.
  assert.match(part, /reasoningFade/);
  assert.match(part, /mobile\.reasoning\.expandAll/);
  assert.match(part, /mobile\.reasoning\.collapse/);
  assert.match(part, /overflow && !streaming/);
  assert.match(part, /showAll && !streaming/);
});

/* ------------------- 6. streaming growth cannot change the block height */

test('reasoningLines: capped at 6 lines while streaming, no matter the text', () => {
  for (let n = 1; n <= 40; n += 1) {
    const text = Array.from({ length: n }, (_, i) => `step ${i}`).join('\n');
    assert.ok(reasoningLines(text, true) <= REASONING_MAX_LINES);
    assert.equal(reasoningLines(text, true), Math.min(n, REASONING_MAX_LINES));
    // Finished turns report their real length (the user can expand them).
    assert.equal(reasoningLines(text, false), n);
  }
  // Empty / whitespace-only parts render nothing and count as zero.
  assert.equal(reasoningLines('', true), 0);
  assert.equal(reasoningLines('   \n  ', true), 0);
});
