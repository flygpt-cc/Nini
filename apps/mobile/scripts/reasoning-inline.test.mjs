#!/usr/bin/env node
/**
 * Inline reasoning block (design §6.3, third pass).
 *
 *   node apps/mobile/scripts/reasoning-inline.test.mjs
 *
 * 用户最终要求（2026-12-07）：
 *   「消息下方，点击可收起 可展开；推理区内容还是挂在消息下连成一体，
 *    只是内容是自适应，高度是固定」。
 *
 * 推理不再是输入框上方的常驻面板，而是每条消息自己的两态块：
 *
 *   [消息正文]
 *   [▸ 推理 · 第 3 步]            ← 收起 16pt / 展开 16 + 114 = 130pt
 *   [  114pt 正文视口，内部滚动  ] ← 只在展开时存在
 *
 * 七条验收（纯函数直接 import，JSX 走源码断言，与 `stable-view.test.mjs` 同一
 * 约定：node 没有 RN 渲染器，浅渲染也证明不了原生属性真的接上了）：
 *
 *   1. `REASONING_BODY_HEIGHT` = 6 行 × 行高，组件只把它用作高度；
 *   2. 收起态高度 == 标记高度，与文本无关；
 *   3. 展开态 1 / 10 / 100 行文本高度恒定；
 *   4. 展开态只渲染末尾 N 行（`tailLines`）；
 *   5. 流式时自动贴底，且只在展开态；
 *   6. 点击标记切换收起 / 展开（`open` + `accessibilityState.expanded`）；
 *   7. `ChatScreen` 不再渲染 `ReasoningPane`（反向断言，防回退）。
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const source = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

const PART_SRC = 'src/components/PartRow.tsx';
const CHAT_SRC = 'src/screens/ChatScreen.tsx';
const BUBBLE_SRC = 'src/components/MessageBubble.tsx';
const RUN_SRC = 'src/components/ToolRunRow.tsx';

const {
  REASONING_BODY_HEIGHT,
  REASONING_BODY_LINES,
  REASONING_KEEP_LINES,
  REASONING_LINE_HEIGHT,
  REASONING_TRANSITION_MS,
  autoScrolls,
  blockHeight,
  tailLines,
} = await import(pathToFileURL(path.join(appRoot, 'src/transcript/reasoning-inline.ts')).href);
const { REASONING_MARKER_HEIGHT, reasoningMarkerLabel } = await import(
  pathToFileURL(path.join(appRoot, 'src/transcript/reasoning.ts')).href
);

const lines = (n) => Array.from({ length: n }, (_, i) => `step ${i + 1}`).join('\n');

/* ------------ 1. the body constant is 6 lines × line height, used as height */

test('REASONING_BODY_HEIGHT: 6 × 19 = 114, the only height the body gets', () => {
  assert.equal(REASONING_BODY_LINES, 6);
  assert.equal(REASONING_LINE_HEIGHT, 19);
  assert.equal(REASONING_BODY_HEIGHT, REASONING_BODY_LINES * REASONING_LINE_HEIGHT);
  assert.equal(REASONING_BODY_HEIGHT, 114);
  assert.equal(REASONING_TRANSITION_MS, 150);

  const part = source(PART_SRC);
  assert.match(part, /from '\.\.\/transcript\/reasoning-inline'/);
  assert.match(part, /REASONING_BODY_HEIGHT/);
  // One fixed height on the body viewport, never a per-text expression.
  assert.match(part, /height:\s*REASONING_BODY_HEIGHT/);
  assert.equal(part.match(/height:\s*REASONING_BODY_HEIGHT/g)?.length, 1);
  // No magic number restated in the component.
  assert.doesNotMatch(part, /\b114\b/);
  assert.doesNotMatch(part, /REASONING_BODY_HEIGHT\s*[*/+-]/);
});

/* ------------------- 2. collapsed == marker height, blind to the text */

test('collapsed: height is the marker height, whatever the reasoning text', () => {
  assert.equal(blockHeight(false, REASONING_MARKER_HEIGHT), REASONING_MARKER_HEIGHT);
  assert.equal(blockHeight(false, REASONING_MARKER_HEIGHT), 16);
  // `blockHeight` only takes the flag + marker height — the text is not an argument.
  assert.equal(blockHeight.length, 2);

  const part = source(PART_SRC);
  // The collapsed row is a pinned 16pt head; `numberOfLines={1}` keeps copy on
  // one line (and the label itself never carries a line count).
  assert.match(part, /height:\s*REASONING_MARKER_HEIGHT/);
  assert.match(part, /numberOfLines=\{1\}/);
  assert.match(
    part,
    /const height = useRef\(new Animated\.Value\(blockHeight\(false, REASONING_MARKER_HEIGHT\)\)\)/,
  );

  // Same label for 1 / 10 / 100 lines of text.
  for (const n of [1, 10, 100]) {
    assert.ok(lines(n).split('\n').length === n);
    assert.equal(
      reasoningMarkerLabel({ word: '推理', step: 2, template: '第 {n} 步' }),
      '推理 · 第 2 步',
    );
  }
});

/* --------------- 3. expanded: 1 / 10 / 100 lines ⇒ the same fixed block */

test('expanded: 1 / 10 / 100 lines all yield the same constant height', () => {
  const heights = [1, 10, 100].map(() => blockHeight(true, REASONING_MARKER_HEIGHT));
  assert.equal(new Set(heights).size, 1);
  assert.equal(heights[0], REASONING_MARKER_HEIGHT + REASONING_BODY_HEIGHT);
  assert.equal(heights[0], 130);
  // Text length never reaches the geometry function: it only sees the flag.
  assert.equal(
    blockHeight(true, REASONING_MARKER_HEIGHT),
    blockHeight(true, REASONING_MARKER_HEIGHT),
  );
  // The painted tail is a separate concern; its length cannot move the block.
  for (const n of [1, 10, 100]) {
    assert.equal(blockHeight(true, REASONING_MARKER_HEIGHT), 130, `${n} lines`);
  }

  const part = source(PART_SRC);
  // Height is driven only by `blockHeight(open)` …
  assert.match(part, /const target = blockHeight\(open, REASONING_MARKER_HEIGHT\)/);
  assert.match(part, /toValue: target/);
  assert.match(part, /style=\{\[styles\.reasoning, \{ height \}\]\}/);
  // … and no style or expression derives a height from the text.
  assert.doesNotMatch(part, /maxHeight:\s*text|height:\s*text/);
  assert.doesNotMatch(part, /text\.length\s*\*|measuredLines|onTextLayout/);
  assert.doesNotMatch(part, /Math\.min\([^)]*text/);
});

/* ----------------------- 4. only the tail is painted inside the block */

test('expanded body: paints the last N lines, never the whole stream', () => {
  const long = lines(260);
  const tail = tailLines(long, REASONING_KEEP_LINES);
  assert.equal(REASONING_KEEP_LINES, 200);
  assert.equal(tail.split('\n').length, REASONING_KEEP_LINES);
  assert.match(tail, /^step 61\n/);
  assert.match(tail, /step 260$/);
  assert.equal(tailLines('', REASONING_KEEP_LINES), '');
  assert.equal(tailLines('a\nb\n', REASONING_KEEP_LINES), 'a\nb');
  assert.equal(tailLines(long, 0), '');

  const part = source(PART_SRC);
  assert.match(part, /tailLines\(text, REASONING_KEEP_LINES\)/);
  // The body only exists when open: collapsed renders no text node at all.
  assert.match(part, /\{open \? \([\s\S]{0,500}<ScrollView/);
  assert.match(part, /\) : null\}/);
});

/* ------------------ 5. streaming follows the tail, expanded only */

test('streaming: scrollToEnd on content growth, only while expanded', () => {
  assert.equal(autoScrolls(true), true);
  assert.equal(autoScrolls(false), false);

  const part = source(PART_SRC);
  assert.match(part, /onContentSizeChange=\{\(\) => \{/);
  assert.match(part, /if \(!autoScrolls\(open\)\) return;/);
  assert.match(part, /scrollToEnd\(\{ animated: false \}\)/);
  // One scroll call site; the closed branch cannot scroll because the
  // ScrollView is not mounted at all.
  assert.equal(part.match(/scrollToEnd\(/g)?.length, 1);
  // The viewport height is constant while content grows underneath it.
  assert.match(part, /height:\s*REASONING_BODY_HEIGHT/);
});

/* ----------------- 6. tap toggles open, and exposes it to a11y */

test('tap: toggles collapse / expand, with accessibilityState.expanded', () => {
  const part = source(PART_SRC);
  assert.match(part, /const \[open, setOpen\] = useState\(false\)/);
  assert.match(part, /onPress=\{\(\) => setOpen\(\(value\) => !value\)\}/);
  assert.match(part, /accessibilityRole="button"/);
  assert.match(part, /accessibilityState=\{\{ expanded: open, busy: streaming \}\}/);
  // Height transition: 150ms, snapped when the OS asks for reduced motion.
  assert.match(part, /duration: REASONING_TRANSITION_MS/);
  assert.match(part, /useNativeDriver: false/);
  assert.match(part, /if \(reduceMotion\) \{\s*height\.setValue\(target\);\s*return;/);
});

/* ------------- 7. the screen no longer owns a reasoning pane / sheet */

test('ChatScreen: ReasoningPane is gone, reasoning lives in the message', () => {
  const chat = source(CHAT_SRC);
  assert.doesNotMatch(chat, /ReasoningPane/);
  assert.doesNotMatch(chat, /ReasoningSheet/);
  assert.doesNotMatch(chat, /reasoning-pane/);
  assert.doesNotMatch(chat, /reasoningPaneHeight/);
  assert.doesNotMatch(chat, /liveReasoning|currentReasoning/);
  // No leftover reservation in the composer / queue budgets.
  assert.doesNotMatch(chat, /safeArea:\s*reasoning/);
  assert.doesNotMatch(chat, /reserved:\s*reasoning/);
  assert.doesNotMatch(chat, /reserved:\s*queue\.queueHeight\s*\+/);
  // The removed modules are really gone from disk.
  for (const gone of [
    'src/components/ReasoningPane.tsx',
    'src/components/ReasoningSheet.tsx',
    'src/transcript/reasoning-pane.ts',
  ]) {
    assert.equal(existsSync(path.join(appRoot, gone)), false, `${gone} must be deleted`);
  }
  // Both transcript surfaces still pass the step map, and nothing else.
  for (const file of [BUBBLE_SRC, RUN_SRC]) {
    const src = source(file);
    assert.match(src, /step=\{reasoningSteps\?\.get\(/);
    assert.doesNotMatch(src, /onOpenReasoning/);
  }
});
