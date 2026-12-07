#!/usr/bin/env node
/**
 * 阅读位置 + 推理高度上限（2026-12-07 用户反馈）—— 源码 / 样式 / 纯函数断言。
 *
 *   node apps/web/scripts/stable-view.test.mjs
 *
 * 用户原话：
 *   「如果对话页面用户屏幕向上滑动看历史消息，不应该因为对话内容持续输出而导致
 *     视图不稳定，应该停在当前视图。另外回合内每一步的推理内容不断闪现，应该是
 *     设置最大视觉高度保证内容不会上下闪动，可以省略文本。」
 *
 * 这里钉住三件事（渲染结果由 `e2e-scroll.mjs` 在真浏览器里复核 overflow-anchor）：
 *
 *   1. 滚动容器 `overflow-anchor: none`，且我们自己的锚点恢复还在；
 *   2. 上滑后增长只走 `badge`（只 setUnread，不碰 scrollTop），贴底才 follow；
 *   3. 推理高度上限（2026-12-07 第二版）：正文已移出会话流，上限落在
 *      「详情浮层的 max-height + 内部滚动」与 `ReasoningPane` 的固定高度上，
 *      列表里只剩一行常量高度的标记；流式的 token 数仍只在完成后出现。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const read = (...segments) => readFileSync(path.join(webDir, 'src', ...segments), 'utf8');

const chatView = read('components', 'ChatView.tsx');
const reasoningPane = read('components', 'ReasoningPane.tsx');
const css = read('index.css');

const build = await compileForNode(
  [path.join(webDir, 'src/lib/stableView.ts')],
  'nini-stable-view-',
);
const stable = await build.load('stableView.js');
test.after(() => build.cleanup());

/* --------------------------------------------------------------- helpers */

/** Body of one CSS rule, matched literally (no CSS parser in the repo). */
function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  assert.ok(match, `missing rule: ${selector}`);
  return match[1];
}

/** `source` around `needle`, wide enough to hold one effect/JSX element. */
function around(source, needle, after = 600) {
  const at = source.indexOf(needle);
  assert.ok(at >= 0, `missing source text: ${needle}`);
  return source.slice(Math.max(0, at - 220), at + after);
}

/* ------------------------------------------- 1. browser scroll anchoring */

test('滚动容器显式关闭浏览器 scroll anchoring（overflow-anchor: none）', () => {
  const scroller = rule('.chat-scroll');
  assert.match(scroller, /overflow-anchor:\s*none/);
  assert.doesNotMatch(css, /overflow-anchor:\s*auto/);
  // 自己的锚点恢复不能被顺手删掉：上翻分页仍按「第一可见行」回位。
  assert.match(chatView, /anchorRef/);
  assert.match(chatView, /element\.scrollTop \+= offset - anchor\.offset/);
});

/* ----------------------------------- 2. 上滑后增长不改变 scrollTop */

test('上滑后新消息只增加 unread 徽标，不改变 scrollTop', () => {
  assert.equal(stable.shouldStick(0), true);
  assert.equal(stable.shouldStick(31), true);
  assert.equal(stable.shouldStick(32), false);
  assert.equal(stable.shouldStick(600), false);

  assert.equal(stable.growthAction(false, false, false), 'none');
  assert.equal(stable.growthAction(true, false, false), 'badge');
  assert.equal(stable.growthAction(true, true, false), 'follow');
  assert.equal(stable.growthAction(true, false, true), 'prepend');

  const effectStart = chatView.indexOf('const action = growthAction(');
  const effectEnd = chatView.indexOf('}, [messageIds.length, scrollToTail]);', effectStart);
  assert.ok(effectStart > 0 && effectEnd > effectStart);
  const effect = chatView.slice(effectStart, effectEnd);
  assert.match(effect, /action === 'badge'\)\s*setUnread\(true\)/);
  // badge 分支不能写 scrollTop —— 上滑时的可见区域一行都不许动。
  const badge = effect.slice(effect.indexOf("action === 'badge'"));
  assert.doesNotMatch(badge, /scrollTop|element\./);
  assert.match(effect, /action === 'follow'\) scrollToTail\(\)/);
});

/* --------------------------------------------- 3. 节流 / 合并贴底写入 */

test('流式多帧只触发一次贴底：scrollToTail 双 rAF 合并，delta 路径不另写 scrollTop', () => {
  const tail = around(chatView, 'const scrollToTail = useCallback(', 700);
  assert.match(tail, /requestAnimationFrame\(\s*\(\)\s*=>\s*\n\s*requestAnimationFrame\(/);
  // 贴底路径只有 scrollToTail 里这一处赋值。
  assert.equal((tail.match(/scrollTop = element\.scrollHeight/g) ?? []).length, 1);

  // 流式 delta 的 effect 先判 stick，再唯一一次写 scrollTop；不调 scrollToTail
  // （避免每个 delta 都排一次双 rAF 贴底）。
  const streamStart = chatView.indexOf('// Streaming deltas grow rows');
  const streamEnd = chatView.indexOf('}, [lastSeq]);', streamStart);
  assert.ok(streamStart > 0 && streamEnd > streamStart);
  const streaming = chatView.slice(streamStart, streamEnd);
  assert.match(streaming, /if \(!stickRef\.current\) return;/);
  assert.match(streaming, /element\.scrollTop = element\.scrollHeight/);
  assert.doesNotMatch(streaming, /scrollToTail\(/);

  // 全文件只有两处 `scrollTop = scrollHeight`：贴底（rAF 合并）+ 流式 delta。
  assert.equal(
    (chatView.match(/scrollTop = element\.scrollHeight/g) ?? []).length,
    2,
    '多出的直接贴底写入会绕过 rAF 合并',
  );
});

/* --------------------------- 4. 流式中 summary 不显示会变化的 token 数 */

test('推理的 token 数字在 streaming 时不出现，完成后才显示', () => {
  assert.equal(stable.reasoningShowsTokens(true, 640), false);
  assert.equal(stable.reasoningShowsTokens(true, 0), false);
  assert.equal(stable.reasoningShowsTokens(false, 640), true);
  assert.equal(stable.reasoningShowsTokens(false, 0), false);
  assert.equal(stable.reasoningShowsTokens(false, null), false);

  // 2026-12-07 第二版：会话流里的标记只有「推理 · 第 N 步」，一个会变的 token
  // 数字都不出现（比旧版更严：连完成态的计数都不进列表）；pane 头部的计数仍然
  // 由 `reasoningShowsTokens` 把关，流式中不显示。
  const mark = reasoningPane.slice(
    reasoningPane.indexOf('export const ReasoningMark'),
    reasoningPane.indexOf('interface Layer'),
  );
  assert.match(mark, /reasoningShowsTokens\(streaming, tokens\)/);
  assert.match(mark, /compactTokens\(tokens\)/);
  assert.doesNotMatch(
    chatView.slice(chatView.indexOf("case 'reasoning':"), chatView.indexOf("case 'file':")),
    /tokens/i,
  );

  // streaming 来自消息状态，不是 part 自己。
  assert.match(reasoningPane, /status === 'streaming'/);
});

/* --------------------- 5. 展开体有 max-height + 渐隐 + 展开全部/收起 */

test('推理详情是固定上限 + 内部滚动的浮层（不再内联撑高列表）', () => {
  // 旧版是会话流里的 `<details>` + `max-height: 9.3em` 正文；现在同样的行数
  // 上限落在**脱离文档流**的浮层上 —— 上限没有放宽，而是移到了不影响布局的层。
  const detail = rule('.reasoning-detail');
  assert.match(detail, /position:\s*absolute/);
  assert.match(detail, /max-height:\s*var\(--reasoning-detail-h\)/);
  assert.match(detail, /overflow-y:\s*auto/);
  assert.match(css, /--reasoning-detail-h:\s*9\.3em/);

  assert.match(reasoningPane, /className="reasoning-detail"/);
  assert.match(reasoningPane, /data-reasoning-detail="1"/);
  assert.match(reasoningPane, /aria-expanded=\{open\}/);
  assert.match(reasoningPane, /t\('chat\.reasoning\.collapse'\)/);
  // 展开 / 收起换成同一行标记的切换：不再有 `<details>` 与 `data-expanded`。
  assert.doesNotMatch(chatView, /className="reasoning"/);
});

/* --------------------------- 6. 超 6 行的推理文本渲染高度有界 */

test('推理文本超过 6 行时可见高度有界（纯函数 + 浮层 token）', () => {
  const line = 'x'.repeat(52); // perLine 52 → exactly one visual line
  const seven = Array.from({ length: 7 }, () => line).join('\n');
  const huge = Array.from({ length: 500 }, () => line).join('\n');

  assert.equal(stable.reasoningLineCount(seven), 7);
  assert.equal(stable.reasoningLineCount(huge), 500);

  const cap =
    Math.round(
      stable.REASONING_MAX_LINES * stable.REASONING_FONT_PX * stable.REASONING_LINE_HEIGHT * 100,
    ) / 100;
  assert.equal(stable.reasoningClampedPx(seven), cap);
  assert.equal(stable.reasoningClampedPx(huge), cap);
  assert.ok(stable.reasoningClampedPx(huge) <= cap);
  assert.ok(Math.abs(stable.REASONING_MAX_EM - 9.3) < 1e-9);
  // 6 行 = 9.3em 仍是详情浮层的上限（`--reasoning-detail-h`）。
  assert.match(rule('.reasoning-detail'), /max-height:\s*var\(--reasoning-detail-h\)/);
  assert.match(css, /--reasoning-detail-h:\s*9\.3em/);
});
