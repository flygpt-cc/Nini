#!/usr/bin/env node
/**
 * 短转录贴底（2026-12-29 用户反馈）—— 读源码 + 解析 CSS 的静态断言。
 *
 *   node apps/web/scripts/short-transcript-bottom.test.mjs
 *
 * 用户截图：桌面/Web 打开一个上下文压缩后的短会话（「加载更早的消息」+
 * 压缩分隔线 + 「继续」+ 折叠的工具 run），内容全贴在页面上沿，下面一大片
 * 空白到输入框。设计意图是「停在最新消息 / 消息停在悬浮输入卡上方」。
 *
 * 钉住的实现（真浏览器几何由 `scripts/measure-short-transcript.mjs` 复核，
 * 长转录回归由 `scripts/e2e-scroll.mjs` 复核）：
 *
 *   1. 只有真实转录分支（`placeholder === 'content'`）包在 `.chat-scroll-flow`
 *      里：分页按钮、blocks、loop finish / orphans / evicted mark / chat-paging /
 *      scroll-jump 都在里面；
 *   2. 占位分支（skeleton / stalled / failed / offline / empty）**不进** flow
 *      —— 骨架是「与真实消息同构」的顶对齐占位，不能跟着贴底；
 *   3. `.chat-scroll-flow` 用 `display:flex; flex-direction:column;
 *      min-height:100%` + 首项 `margin-top:auto` 把短内容压到底；**不用**
 *      `justify-content:flex-end`（溢出时会把顶部历史推到滚动原点之外）；
 *   4. flex 子项外边距不折叠：flow 内分隔线的 `margin-top` 归 0，由上一行的
 *      下外边距承担（否则 `.msg` 14 + 分隔线 14 = 28px）。
 *
 * 纯静态分析，不启动浏览器、不编译 TS。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webSrc = path.resolve(here, '../src');
const css = readFileSync(path.join(webSrc, 'index.css'), 'utf8');
const chatView = readFileSync(path.join(webSrc, 'components/ChatView.tsx'), 'utf8');

/** `.chat-scroll` 的 JSX 区域：从容器开标签到 `<ComposerDock>`（浮层底栏）。 */
function scrollRegion() {
  const start = chatView.indexOf('className="chat-scroll"');
  assert.ok(start >= 0, 'the .chat-scroll container must exist');
  const end = chatView.indexOf('<ComposerDock>', start);
  assert.ok(end > start, 'the ComposerDock must follow the transcript');
  return chatView.slice(start, end);
}

const region = scrollRegion();
const flatCss = css.replace(/\s+/g, ' ');

/** The flow wrapper opening tag inside the scroll region. */
const flowAt = region.indexOf('<div className="chat-scroll-flow"');

/** Declarations of one CSS rule (selectors matched literally), whitespace-normalised. */
function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  assert.ok(match, `missing rule: ${selector}`);
  return match[1].replace(/\s+/g, ' ').trim();
}

/** Does the declaration text set `prop: value` (whitespace-normalised)? */
function hasDecl(decls, prop, value) {
  return decls.includes(`${prop}: ${value}`);
}

/* ------------------------------------------------- 1. flow 只包真实转录内容 */

test('真实转录分支包在 .chat-scroll-flow 里（content 之外的占位分支不包）', () => {
  assert.ok(flowAt >= 0, '.chat-scroll-flow wrapper must exist in ChatView.tsx');
  const emptyBranch = region.indexOf("placeholder === 'empty' ?");
  assert.ok(
    emptyBranch >= 0 && emptyBranch < flowAt,
    'the flow opens after the placeholder branches',
  );

  // flow 里的全部内容：分页按钮、blocks、尾部行、回底按钮。
  for (const needle of [
    'data-testid="chat-load-older"',
    'flowBlocks.map((block) =>',
    '{unplaced.map(',
    '{unplacedBreak.map(',
    '{loopFinish &&',
    '{steerAnchored.orphan.map(',
    '{evictedCount > 0 &&',
    'className="scroll-jump"',
  ]) {
    const at = region.indexOf(needle);
    assert.ok(at > flowAt, `${needle} must sit inside .chat-scroll-flow`);
  }

  // flow 在 `</div>` 处关闭，且它正是 content 分支的唯一子节点（scroll-jump
  // 之后紧跟 `)}` → flow 的 `</div>` → 分支 `)}` → `.chat-scroll` 的 `</div>`）。
  assert.match(
    region,
    /\{showJump && messageIds\.length > 0 && \([\s\S]*?<\/button>\s*\)\}\s*<\/div>\s*\)\}\s*<\/div>/,
    'the flow must close right after the scroll-jump button',
  );
});

test('skeleton / stalled / failed / offline / empty 占位不进入 flow', () => {
  const inside = region.slice(flowAt);
  for (const needle of [
    'chat-skeleton',
    'chat-first-frame-stalled',
    'chat-first-frame-failed',
    'chat-offline-unsynced',
    'className="empty"',
  ]) {
    assert.equal(
      inside.includes(needle),
      false,
      `${needle} must stay outside .chat-scroll-flow (top-aligned placeholder)`,
    );
  }
  // 反向：这些分支都在 flow 之前。
  for (const needle of [
    "placeholder === 'skeleton'",
    "placeholder === 'stalled'",
    "placeholder === 'failed'",
    "placeholder === 'offline'",
  ]) {
    const at = region.indexOf(needle);
    assert.ok(at >= 0 && at < flowAt, `${needle} branch must precede .chat-scroll-flow`);
  }
});

/* ------------------------------------------------------ 2. CSS 贴底（不截顶） */

test('.chat-scroll-flow：flex column + min-height:100% + 首项 margin-top:auto', () => {
  const flow = rule('.chat-scroll-flow');
  assert.ok(hasDecl(flow, 'display', 'flex'), 'the flow is a flex column');
  assert.ok(hasDecl(flow, 'flex-direction', 'column'), 'the flow stacks top to bottom');
  assert.ok(hasDecl(flow, 'min-height', '100%'), 'short content fills the content box');

  const first = rule('.chat-scroll-flow > :first-child');
  assert.ok(hasDecl(first, 'margin-top', 'auto'), 'the first child pushes the flow to the bottom');

  // 不用 justify-content:flex-end —— 内容超出视口时它会把顶部内容推到滚动
  // 原点之外，历史消息滚不回来；auto margin 在溢出时归 0，行为与块布局一致。
  assert.equal(
    /justify-content\s*:\s*flex-end/.test(flow),
    false,
    'do not use justify-content: flex-end (it clips the top when overflowing)',
  );
  assert.equal(
    /justify-content\s*:\s*flex-end/.test(first),
    false,
    'the first-child rule only carries margin-top: auto',
  );
});

test('flow 子项撑满宽度（块布局语义），只有 .scroll-jump 保持 44px', () => {
  // flex 交叉轴的 auto 外边距会让 `.msg` 这类 `margin: 0 auto` 子项收缩成
  // 内容宽度 —— 880 栏宽 / 气泡 78% / `--policy-gutter` 都会跟着错。
  const width = rule('.chat-scroll-flow > *');
  assert.ok(hasDecl(width, 'width', '100%'), 'flow children fill the column like block layout');
  const jump = rule('.chat-scroll-flow > .scroll-jump');
  assert.ok(hasDecl(jump, 'width', '44px'), 'the floating jump button keeps its 44px circle');
});

test('flow 紧跟在 .chat-scroll 规则之后（同处对话区样式）', () => {
  const scrollRule = css.indexOf('\n.chat-scroll {');
  const flowRule = css.indexOf('\n.chat-scroll-flow {');
  assert.ok(scrollRule >= 0 && flowRule > scrollRule, 'the flow rule follows .chat-scroll');
  assert.ok(
    flowRule - scrollRule < 1600,
    'the flow rule stays next to .chat-scroll (not lost across the stylesheet)',
  );
});

test('flex 不折叠外边距：flow 内分隔线的上外边距归 0（回到 14px 间距）', () => {
  assert.match(
    flatCss,
    /\.chat-scroll-flow > \.loop-divider:not\(:first-child\), \.chat-scroll-flow > \.compact-divider:not\(:first-child\) \{ margin-top: 0; \}/,
    'both dividers drop their own top margin inside the flow (the previous row owns the gap)',
  );
});

/* -------------------------------------------- 3. 滚动逻辑与骨架没被顺手改 */

test('滚动逻辑 / 骨架布局保持原样（本修复只加一层容器 + 两条 CSS）', () => {
  // 滚动逻辑不动：`scrollToTail` 仍然是 scrollTop = scrollHeight。
  assert.match(chatView, /element\.scrollTop = element\.scrollHeight/, 'scrollToTail unchanged');
  // 骨架容器规则原样（不设 padding、880 栏宽、居中 14px）。
  const skeleton = rule('.chat-skeleton');
  assert.ok(hasDecl(skeleton, 'max-width', '880px'));
  assert.ok(hasDecl(skeleton, 'margin', '0 auto 14px'));
  assert.equal(/padding\s*:/.test(skeleton), false, 'skeleton still has no padding');
});
