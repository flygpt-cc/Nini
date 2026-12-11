#!/usr/bin/env node
/**
 * 手机端：点会话进对话页，列表为空时画什么（2026-12-11）。
 *
 *   node apps/mobile/scripts/chat-enter-first-frame.test.mjs
 *
 * 用户原话：「各端点击进入对话页进入后把加载逻辑去掉」——进对话页不能再先闪
 * 一屏「空白 → 内容」。手机上这个中间空屏就是 `ListEmptyComponent` 里的
 * `empty.messages`：这一页还没读到时它说「还没有消息」，读到后又被消息替换。
 *
 * 判据（缺一条都不能算修好）：
 *
 *   1. `src/transcript/placeholder.ts` 四态互斥：
 *      有消息 → `null`（不空）；未连接 → `wait-ready`；已连接没读到 →
 *      `skeleton`；已连接读完了确实为空 → `empty`。
 *   2. `ChatScreen.tsx` 的 `ListEmptyComponent` 按这四态分支，骨架带
 *      `testID="chat-skeleton"` / `chat-skeleton-row`；`empty.messages` 只在
 *      `'empty'` 分支出现；`waitReady`（连接态）保留在自己的分支里。
 *   3. 历史分页（`ListFooterComponent` 的 `history?.loading`）原样保留。
 *
 * 怎么证明能红：把 `emptyTranscriptKind` 的 `'skeleton'` 分支改成 `'empty'`
 * （或删掉骨架分支），1 / 2 立刻红。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const screenSource = readFileSync(
  path.join(appRoot, 'src/screens/ChatScreen.tsx'),
  'utf8',
);

const { emptyTranscriptKind } = await import(
  pathToFileURL(path.join(appRoot, 'src/transcript/placeholder.ts')).href
);

/* ------------------------------------------------------- 1. the four states */

test('四态：有消息不空；未连接 wait-ready；已连接没读到 skeleton；读完了 empty', () => {
  const base = { ready: true, messageCount: 0, historyKnown: false };
  // 有缓存（或刚流式追加过）→ 什么都不画，列表直接渲染内容。
  assert.equal(emptyTranscriptKind({ ...base, messageCount: 4 }), null);
  assert.equal(
    emptyTranscriptKind({ ...base, messageCount: 4, historyKnown: true }),
    null,
    'content wins over every empty state',
  );
  // 未连接：保留原来的 waitReady 语义（连接态，不是历史加载态）。
  assert.equal(emptyTranscriptKind({ ready: false, messageCount: 0, historyKnown: false }), 'wait-ready');
  // 已连接但这一页还没读到：骨架，绝不先说「还没有消息」。
  assert.equal(emptyTranscriptKind(base), 'skeleton');
  // 读完了确实没有消息：保留 empty.messages 的原语义。
  assert.equal(emptyTranscriptKind({ ...base, historyKnown: true }), 'empty');
});

/* ------------------------------------------------------- 2. the screen guard */

/** The `ListEmptyComponent={...}` block (it is the last prop before the list closes). */
function listEmptyBlock(source) {
  const start = source.indexOf('ListEmptyComponent={');
  assert.ok(start > 0, 'ChatScreen must render a ListEmptyComponent');
  const end = source.indexOf('\n        />', start);
  assert.ok(end > start, 'the ListEmptyComponent block must be findable');
  return source.slice(start, end);
}

test('ListEmptyComponent 按四态分支，且不再是「ready ? empty : waitReady」二元', () => {
  const block = listEmptyBlock(screenSource);
  assert.doesNotMatch(
    block,
    /ready \? t\('empty\.messages'\) : t\('mobile\.chat\.waitReady'\)/,
    'the old two-state ternary is what showed "还没有消息" before the page read',
  );
  assert.match(block, /emptyKind === 'skeleton' \? \(/, 'skeleton branch must exist');
  assert.match(block, /testID="chat-skeleton"/, 'the skeleton container needs its testID');
  assert.match(block, /testID="chat-skeleton-row"/, 'the skeleton rows need their testID');
  assert.match(block, /emptyKind === 'empty' \? \(/, 'the real empty branch stays');
  assert.match(block, /t\('empty\.messages'\)/, 'empty.messages copy stays for a real empty session');
  assert.match(block, /emptyKind === 'wait-ready' \? \(/, 'waitReady keeps its own branch');
  assert.match(block, /t\('mobile\.chat\.waitReady'\)/, 'the offline copy stays');
  // 3–4 条骨架行，别退化成 1 条。
  const rows = /const CHAT_SKELETON_ROWS = \[([^\]]*)\]/.exec(screenSource);
  assert.ok(rows, 'CHAT_SKELETON_ROWS must be a module constant');
  const count = rows[1].split(',').filter((entry) => entry.trim()).length;
  assert.ok(count >= 3 && count <= 4, `expected 3–4 skeleton rows, got ${count}`);
});

test('emptyKind 由共享 helper 决定，历史分页不受影响', () => {
  assert.match(
    screenSource,
    /const emptyKind = emptyTranscriptKind\(\{/,
    'the decision must come from the shared helper',
  );
  assert.match(
    screenSource,
    /historyKnown: history !== undefined/,
    'historyKnown reads the snapshot landing (state.history[sessionId])',
  );
  // 未连接时不发请求、不假装加载：ready 仍是连接态判断。
  assert.match(screenSource, /const ready = canUseRest && phase === 'online/, 'ready stays the connection gate');
  // 历史分页（滑到顶部加载更早）原样保留。
  assert.match(screenSource, /history\?\.loading \? \(/, 'the paging spinner stays');
  assert.match(screenSource, /t\('empty\.history\.loading'\)/, 'paging copy stays');
  assert.match(screenSource, /onEndReached=\{onEndReached\}/, 'paging trigger stays');
});
