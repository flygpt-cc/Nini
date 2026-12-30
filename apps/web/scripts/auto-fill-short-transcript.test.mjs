#!/usr/bin/env node
/**
 * 短转录自动向前补页（T1415，2026-12-30）—— 读源码的静态断言。
 *
 *   node apps/web/scripts/auto-fill-short-transcript.test.mjs
 *
 * 用户截图：桌面/Web 打开会话「Test wow」的最新一页（99 条工具调用折叠成
 * 一行），内容只有约 300px 高，顶部只有「加载更早的消息」按钮和大片空白。
 * T1410 的贴底（`.chat-scroll-flow`，见 `short-transcript-bottom.test.mjs`）
 * 已把短内容压到底，这里补齐「内容不足一屏且还有更早消息时自动向前补页」：
 *
 *   1. 触发条件：真实转录（`placeholder === 'content'`）、`history.hasMore`、
 *      有消息、没有分页在途（`pagingRef` / `history.loading`）、视口已布局
 *      （`clientHeight > 0`）、且 `scrollHeight <= clientHeight + AUTO_FILL_SLACK`
 *      （内容没有溢出 / 不足一屏）；不依赖 `onScroll`（短内容不会滚动）。
 *   2. 每个会话最多自动补 `MAX_AUTO_FILL_PAGES = 3` 页；每次只补一页，补完
 *      重新测量，填满一屏 / `hasMore=false` / `loadOlder` 返回 0 就停。
 *   3. 补页复用 `requestOlder`（设 `anchorRef` + 锚点恢复），补完
 *      `scrollToTail()` 停在最新消息；换会话重置自动计数。
 *   4. 「加载更早的消息」按钮保留为兜底，显式点击不受自动上限限制。
 *   5. store 的 `loadOlder` 保持「一次一页」，循环只在 ChatView 里串行驱动。
 *
 * 纯静态分析，不启动浏览器、不编译 TS（真浏览器几何由
 * `scripts/measure-short-transcript.mjs` 复核）。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webSrc = path.resolve(here, '../src');
const chatView = readFileSync(path.join(webSrc, 'components/ChatView.tsx'), 'utf8');
const store = readFileSync(path.join(webSrc, 'store/useStore.ts'), 'utf8');
const css = readFileSync(path.join(webSrc, 'index.css'), 'utf8');

/** `requestOlder` + 紧随其后的自动补页 effect（到 `onScroll` 为止）。 */
function autoFillRegion() {
  const start = chatView.indexOf('const requestOlder = useCallback');
  assert.ok(start > 0, 'requestOlder must exist');
  const end = chatView.indexOf('const onScroll = () => {', start);
  assert.ok(end > start, 'onScroll must follow requestOlder + auto-fill effect');
  return chatView.slice(start, end);
}

/** 换会话的 reset effect。 */
function sessionResetRegion() {
  const start = chatView.indexOf('// New session: reset the follow state');
  assert.ok(start > 0, 'the session reset effect must exist');
  const end = chatView.indexOf(', [session?.id, scrollToTail]);', start);
  assert.ok(end > start, 'the session reset effect must close');
  return chatView.slice(start, end);
}

/** 「加载更早的消息」按钮的 JSX。 */
function loadOlderButton() {
  const at = chatView.indexOf('data-testid="chat-load-older"');
  assert.ok(at > 0, 'the load-older button must exist');
  const start = chatView.lastIndexOf('<button', at);
  assert.ok(start > 0, 'the load-older button must open');
  const end = chatView.indexOf('</button>', at);
  assert.ok(end > at, 'the load-older button must close');
  return chatView.slice(start, end);
}

const region = autoFillRegion();

/* ------------------------------------------------- 1. 常量与上限 */

test('自动补页常量：最多 3 页、不足一屏阈值 1px', () => {
  assert.match(chatView, /const MAX_AUTO_FILL_PAGES = 3;/, '每个会话最多自动补 3 页');
  assert.match(chatView, /const AUTO_FILL_SLACK = 1;/, '不足一屏的像素阈值（1px）');
  assert.match(chatView, /const LOAD_OLDER_AT = 120;/, '顶部滚动阈值保持不变');
});

/* ------------------------------------------- 2. 自动补页触发条件 */

test('自动补页只在真实转录 + hasMore + 有消息 + 不在分页时触发', () => {
  assert.match(region, /if \(placeholder !== 'content'\) return;/, '真实转录分支才算');
  assert.match(region, /if \(!id \|\| messageIds\.length === 0\) return;/, '空会话不触发');
  assert.match(
    region,
    /if \(!history\?\.hasMore \|\| history\.loading\) return;/,
    'hasMore=false 或正在分页时不触发',
  );
  assert.match(region, /if \(pagingRef\.current\) return;/, '有分页在途时不触发');
  assert.match(region, /if \(!visibleNow\) return;/, '页面不可见时不触发');
});

test('不足一屏的判据：已布局（clientHeight>0）且 scrollHeight <= clientHeight + 阈值', () => {
  assert.match(
    region,
    /if \(!element \|\| element\.clientHeight <= 0\) return;/,
    '隐藏 / 未布局的滚动容器不量（clientHeight=0 会被误判成不足一屏）',
  );
  assert.match(
    region,
    /if \(element\.scrollHeight > element\.clientHeight \+ AUTO_FILL_SLACK\) return;/,
    '内容溢出（超过一屏）时不自动补页',
  );
});

test('不依赖 onScroll：自动补页由 effect 驱动，force 绕过 settledRef 门槛', () => {
  // onScroll 原样保留：滚到顶部仍然拉一页（不传 force，仍受 settledRef 约束）。
  assert.match(chatView, /scrollTop < LOAD_OLDER_AT\) void requestOlder\(\)/);
  // 自动补页的调用带 force + auto。
  assert.match(
    region,
    /const added = await requestOlder\(\{ force: true, auto: true \}\);/,
    '自动补页走 requestOlder，带 force（不等 settle）和 auto（0 则停）',
  );
  assert.match(
    region,
    /if \(!options\?\.force && !settledRef\.current\) return 0;/,
    '非显式的滚动分页仍要求 settledRef',
  );
});

/* ------------------------------------- 3. 上限 / 停止 / 锚点 / 回底 */

test('每会话上限 3 页；0 新增/停止标记后不再自动触发', () => {
  assert.match(
    region,
    /if \(autoFillStopRef\.current\) return;/,
    'loadOlder 返回 0 后本会话停止自动补页',
  );
  assert.match(
    region,
    /if \(autoFillRef\.current >= MAX_AUTO_FILL_PAGES\) return;/,
    '达到 3 页上限就停',
  );
  assert.match(region, /autoFillRef\.current \+= 1;/, '每触发一页就计数');
});

test('loadOlder 返回 0（没加到/失败）时打停止标记并返回', () => {
  assert.match(
    region,
    /if \(options\?\.auto\) autoFillStopRef\.current = true;/,
    '自动补页一页没加到时停止（在 pagingTick 重测之前落标记）',
  );
  assert.match(
    region,
    /if \(added === 0\) return; \/\/ the stop flag is already set inside requestOlder/,
    '自动补页拿到 0 不再 scrollToTail',
  );
});

test('补页复用现有锚点：设 anchorRef + visibleAnchor，补完停在最新消息', () => {
  assert.match(
    region,
    /anchorRef\.current = visibleAnchor\(element\);/,
    '补页前记录可见锚点（复用既有锚点恢复）',
  );
  assert.match(
    region,
    /const added = await loadOlder\(id\);/,
    '仍然只调一次 store 的 loadOlder（一页）',
  );
  assert.match(
    region,
    /if \(added === 0\) \{[\s\S]*?anchorRef\.current = null;/,
    '没加到消息时清掉锚点',
  );
  assert.match(region, /scrollToTail\(\);/, '补完一页后停在最新消息（tail）');
});

/* ------------------------------------------- 4. 会话切换重置 */

test('换会话重置自动补页计数与停止标记', () => {
  const reset = sessionResetRegion();
  assert.match(reset, /autoFillRef\.current = 0;/, '换会话把自动补页计数归零');
  assert.match(reset, /autoFillStopRef\.current = false;/, '换会话清掉停止标记');
});

/* ------------------------------------------- 5. 手动按钮保留兜底 */

test('「加载更早的消息」按钮保留，显式点击不受自动上限限制', () => {
  const button = loadOlderButton();
  assert.match(button, /className="btn small ghost"/, '按钮样式未变');
  assert.match(button, /disabled=\{Boolean\(history\.loading\)\}/, '加载中禁用状态未变');
  assert.match(
    button,
    /void requestOlder\(\{ force: true \}\);/,
    '显式点击走 requestOlder 且不等 settledRef',
  );
  assert.match(button, /autoFillStopRef\.current = false;/, '显式点击清掉停止标记');
  // 手动按钮不检查自动补页计数 / 上限（只有自动 effect 检查）。
  assert.doesNotMatch(button, /autoFillRef/, '手动按钮不受 3 页自动上限限制');
  assert.doesNotMatch(button, /MAX_AUTO_FILL_PAGES/, '手动按钮不读自动上限常量');
  // 按钮仍在 .chat-scroll-flow 里（T1410 贴底布局不变）。
  const flowAt = chatView.indexOf('<div className="chat-scroll-flow"');
  const buttonAt = chatView.indexOf('data-testid="chat-load-older"');
  assert.ok(flowAt > 0 && buttonAt > flowAt, 'the button stays inside .chat-scroll-flow');
});

/* ---------------------------------- 6. store 侧不做 chained prefetch */

test('store 的 loadOlder 保持一次一页（循环在 ChatView 里串行驱动）', () => {
  const start = store.indexOf('    loadOlder: async (sessionId, options) => {');
  assert.ok(start > 0, 'loadOlder must exist');
  const end = store.indexOf('    sendPrompt: async', start);
  assert.ok(end > start, 'sendPrompt must follow loadOlder');
  const body = store.slice(start, end);
  assert.doesNotMatch(body, /for\s*\(|while\s*\(/, 'no loop / chained prefetch inside loadOlder');
  // 一次请求、一次返回新增条数。
  assert.equal((body.match(/\/api\/sessions\/\$\{[^}]+\}\/messages/g) ?? []).length, 1, 'one page');
  assert.match(body, /return older\.messages\.length;/, 'returns how many rows landed');
});

/* --------------------------- 7. 贴底 CSS 与短转录占位没有被顺手改 */

test('.chat-scroll-flow 贴底设计未改（本修复只加 JS 自动补页）', () => {
  const flat = css.replace(/\s+/g, ' ');
  assert.match(
    flat,
    /\.chat-scroll-flow \{ display: flex; flex-direction: column; min-height: 100%; \}/,
    'the flow keeps flex column + min-height:100%',
  );
  assert.match(
    flat,
    /\.chat-scroll-flow > :first-child \{ margin-top: auto; \}/,
    'first-child stays',
  );
  assert.doesNotMatch(flat, /\.chat-scroll-flow \{[^}]*justify-content: flex-end/, 'no flex-end');
});
