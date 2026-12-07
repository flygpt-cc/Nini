#!/usr/bin/env node
/**
 * 阅读位置 + 推理块高度上限（2026-12-07 用户反馈）—— 源码 / 样式 / 纯函数断言。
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
 *   3. 推理块折叠态有 6 行上限 + 底部渐隐 + 「展开全部/收起」，
 *      流式中 summary 不显示会跳的 token 数。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const read = (...segments) => readFileSync(path.join(webDir, 'src', ...segments), 'utf8');

const chatView = read('components', 'ChatView.tsx');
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

test('推理 summary 在 streaming 时不出现 token 数字，完成后才显示', () => {
  assert.equal(stable.reasoningShowsTokens(true, 640), false);
  assert.equal(stable.reasoningShowsTokens(true, 0), false);
  assert.equal(stable.reasoningShowsTokens(false, 640), true);
  assert.equal(stable.reasoningShowsTokens(false, 0), false);
  assert.equal(stable.reasoningShowsTokens(false, null), false);

  // streaming 来自消息状态，不是 part 自己。
  assert.match(chatView, /status === 'streaming'/);

  const src = around(chatView, 'const compact = reasoningShowsTokens', 600);
  assert.match(src, /reasoningShowsTokens\(streaming, tokens\)/);
  assert.match(
    src,
    /compact \? t\('chat\.reasoning\.tokens', \{ tokens: compact \}\) : t\('chat\.reasoning'\)/,
  );
});

/* --------------------- 5. 展开体有 max-height + 渐隐 + 展开全部/收起 */

test('<details> 展开体有 max-height 与底部 fade，且提供「展开全部」切换', () => {
  const body = rule('.reasoning-body');
  assert.match(body, /max-height:\s*9\.3em/);
  assert.match(body, /overflow:\s*hidden/);

  const open = rule(".reasoning-body[data-expanded='1']");
  assert.match(open, /max-height:\s*none/);

  const fade = rule(".reasoning-body[data-clipped='1']::after");
  assert.match(fade, /linear-gradient\(to bottom, transparent/);
  assert.match(fade, /position:\s*absolute/);

  assert.match(chatView, /<details[\s\S]{0,200}className="reasoning"/);
  assert.match(chatView, /data-expanded=\{expanded \? '1' : '0'\}/);
  assert.match(chatView, /data-clipped=\{clipped \? '1' : '0'\}/);
  assert.match(chatView, /t\('chat\.reasoning\.expand'\)/);
  assert.match(chatView, /t\('chat\.reasoning\.collapse'\)/);
});

/* --------------------------- 6. 超 6 行的推理文本渲染高度有界 */

test('推理文本超过 6 行时渲染高度有界（纯函数）', () => {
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
  assert.match(rule('.reasoning-body'), /max-height:\s*9\.3em/);
});
