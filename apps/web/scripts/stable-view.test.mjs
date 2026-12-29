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
 *   3. 推理高度上限（2026-12-07 第三版）：正文回到消息里，但收起只有 22px
 *      标记、展开是固定 `--reasoning-body-h`（6 行 ≈ 9.6em）+ 内部滚动，
 *      与文本行数无关；流式的 token 数仍只在完成后出现。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const read = (...segments) => readFileSync(path.join(webDir, 'src', ...segments), 'utf8');

const chatView = read('components', 'ChatView.tsx');
const reasoningBlock = read('components', 'ReasoningBlock.tsx');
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
  // 6f53e58e：一次校正会因估算行高漂移，锚点回位改为 `drift()` + `settleScroll`。
  // 断言仍是「按第一可见行（anchor.offset）算差值并写回 scrollTop」，不是删掉回位。
  assert.match(
    chatView,
    /row\.getBoundingClientRect\(\)\.top - element\.getBoundingClientRect\(\)\.top - anchor\.offset/,
  );
  assert.match(chatView, /element\.scrollTop \+= drift\(\)/);
  assert.match(chatView, /settleScroll\(element, drift\)/);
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

  // 2026-12-07 第三版：消息里的标记只有「推理 · 第 N 步」（完成态才带 token 数），
  // 会变的数字由 `reasoningShowsTokens` 把关，流式中不显示。
  const mark = reasoningBlock.slice(reasoningBlock.indexOf('export const ReasoningMark'));
  assert.match(mark, /reasoningShowsTokens\(streaming, tokens\)/);
  assert.match(mark, /compactTokens\(tokens\)/);
  assert.doesNotMatch(
    chatView.slice(chatView.indexOf("case 'reasoning':"), chatView.indexOf("case 'file':")),
    /tokens/i,
  );

  // streaming 来自消息状态，不是 part 自己。
  assert.match(reasoningBlock, /status === 'streaming'/);
});

/* ---------------- 5. 推理块在消息里：收起 0 / 展开固定高度 + 内部滚动 */

test('推理块跟在消息里，展开是固定高度 + 内部滚动（不是脱离文档流的浮层）', () => {
  // 第三版：正文回到消息下方（与正文连成一体），但高度照样与文本无关 ——
  // 收起态外层 0，展开态外层固定 `--reasoning-body-h`，内层是滚动体。
  const shell = rule('.reasoning-block-body');
  assert.match(shell, /height:\s*0/);
  assert.match(shell, /overflow:\s*hidden/);
  assert.match(shell, /transition:\s*height 150ms/);
  assert.match(
    rule(".reasoning-block[data-open='1'] .reasoning-block-body"),
    /height:\s*var\(--reasoning-body-h\)/,
  );
  assert.match(rule('.reasoning-body'), /height:\s*var\(--reasoning-body-h\)/);
  assert.match(rule('.reasoning-body'), /overflow-y:\s*auto/);
  assert.match(css, /--reasoning-body-h:\s*9\.6em/);
  // 上一版的绝对定位内联浮层已彻底消失；2026-12-22 的「详细」是固定定位的
  // 模态框（容量由 max-height 约束，不绑 `--reasoning-body-h`）。
  assert.doesNotMatch(css, /position:\s*absolute[^}]*--reasoning-body-h/);
  assert.match(rule('.reasoning-detail-overlay'), /position:\s*fixed/);
  assert.doesNotMatch(rule('.reasoning-detail-dialog'), /--reasoning-body-h/);
  assert.doesNotMatch(css, /\.reasoning-pane/);

  assert.match(reasoningBlock, /className="reasoning-block"/);
  assert.match(reasoningBlock, /className="reasoning-block-body"/);
  assert.match(reasoningBlock, /className="reasoning-body"/);
  assert.match(reasoningBlock, /aria-expanded=\{open\}/);
  assert.match(reasoningBlock, /t\('chat\.reasoning\.collapse'\)/);
  // 不再有 `<details>` 与 `data-expanded`。
  assert.doesNotMatch(chatView, /className="reasoning"/);
});

/* --------------------------- 6. 超 6 行的推理文本渲染高度有界 */

test('推理文本超过 6 行时可见高度有界（纯函数 + 固定 body token）', () => {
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
  assert.ok(Math.abs(stable.REASONING_MAX_EM - 9.6) < 1e-9);
  // 6 行 = 9.6em 就是展开体的固定高度（`--reasoning-body-h`）。
  assert.match(rule('.reasoning-body'), /height:\s*var\(--reasoning-body-h\)/);
  assert.match(css, /--reasoning-body-h:\s*9\.6em/);
});

/* -------------------------- 5. off-screen DOM cost (2026-12-24 idle CPU) */

test('离屏消息行 / 工具段跳过 layout & paint（content-visibility: auto）', () => {
  // 1k+ 条消息的历史会话：离屏行不再每帧参与 layout/style/paint，这是桌面
  // WKWebView 空闲 CPU（RenderLayerCompositor::updateCompositingLayers）的主因。
  for (const selector of ['.msg', '.tool-run']) {
    const body = rule(selector);
    assert.match(body, /content-visibility:\s*auto/, `${selector} should skip off-screen work`);
    assert.match(
      body,
      /contain-intrinsic-size:\s*auto 120px/,
      `${selector} keeps a stable intrinsic size (auto remembers the real one)`,
    );
  }
});
