#!/usr/bin/env node
/**
 * Tail 汇总左侧 gutter（2026-12-30 用户反馈）—— 读源码 + 解析 CSS 的静态断言。
 *
 *   node apps/web/scripts/tail-summary-gutter.test.mjs
 *
 * 用户截图：转录末尾的「子代理 / 后台任务」汇总行（`.tail-block`）没有任何 CSS，
 * 渲染成浏览器默认 `<details>` 裸文本贴在最左下角，还压在悬浮输入卡上。用户要求
 * 「放在左侧空白区域，但是和对话区域不共行」。
 *
 * 钉住的实现（真浏览器几何由 `scripts/capture-tail-gutter.mjs` 复核）：
 *
 *   1. 宽屏：tail 块从 `.chat-scroll-flow` 拆出，挂到 `.chat` 内、`.chat-scroll`
 *      之外的 `.chat-tail-rail`（绝对定位在左侧空白），`data-subagent-row` /
 *      `data-background-row` 属性保留；
 *   2. 窄屏 / 无左侧空白：`tailRail.on === false` 时回退到转录流末尾（居中一行），
 *      不靠 `window.innerWidth` 猜，而是 ResizeObserver 量 `.chat` / `.chat-scroll`；
 *   3. 样式：`.tail-block` / `.tail-row` / `.tail-label` / `.tail-expand` /
 *      `.tail-list` / `.tail-item` 补齐 `.tool-run-head` 同源 token（`--panel-2`、
 *      `--border` 1px、8px 圆角、`--text-muted`、12px mono、hover `--bg-selected`），
 *      去掉浏览器默认三角，用自定义 `.tail-caret`（▸ / ▾）；
 *   4. `.chat-tail-rail` 定位在 `left: 18px`、底边避让 `--composer-dock-h`（排在
 *      下角 RunningTasks 浮标上方），与 ChatView 的 gutter 常量一致；
 *   5. i18n 文案键 `chat.subagent.*` / `chat.background.*` 不动。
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
const i18n = readFileSync(path.join(webSrc, 'lib/i18n.ts'), 'utf8');

/** `.chat-scroll` 的 JSX 区域：从容器开标签到 `<ComposerDock>`（浮层底栏）。 */
function scrollRegion() {
  const start = chatView.indexOf('className="chat-scroll"');
  assert.ok(start >= 0, 'the .chat-scroll container must exist');
  const end = chatView.indexOf('<ComposerDock>', start);
  assert.ok(end > start, 'the ComposerDock must follow the transcript');
  return { start, end, text: chatView.slice(start, end) };
}

/** Declarations of one CSS rule (selectors matched literally), whitespace-normalised. */
function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  assert.ok(match, `missing rule: ${selector}`);
  return match[1].replace(/\s+/g, ' ').trim();
}

const { start: scrollStart, text: region } = scrollRegion();

/* ------------------------------------------- 1. rail 在 .chat 内、scroll 之外 */

test('rail 挂在 .chat 内、.chat-scroll 之外，渲染 tailBlocks', () => {
  const railAt = chatView.indexOf('className="chat-tail-rail"');
  assert.ok(railAt >= 0, '.chat-tail-rail must exist in ChatView.tsx');
  assert.ok(railAt > scrollStart, 'the rail renders after the .chat-scroll container opens');
  // `.chat-scroll` 的收尾 `</div>` 紧挨着 rail 的注释（注释之后就是 rail 本身）。
  const railCommentAt = chatView.indexOf('tail 汇总的左侧 gutter 浮动栏', scrollStart);
  assert.ok(
    railCommentAt > scrollStart && railCommentAt < railAt,
    'rail comment precedes the rail',
  );
  const commentStart = chatView.lastIndexOf('{/* 2026-12-30', railCommentAt);
  const scrollClose = chatView.lastIndexOf('</div>', commentStart);
  assert.ok(scrollClose > scrollStart, 'the .chat-scroll container closes before the rail');
  assert.match(
    chatView.slice(scrollClose + '</div>'.length, commentStart),
    /^\s*$/,
    'nothing but whitespace between the scroll close and the rail comment',
  );
  assert.ok(
    chatView.indexOf('*/}', commentStart) < railAt,
    'rail element opens right after the rail comment',
  );
  assert.ok(
    railAt < chatView.indexOf('<ComposerDock>', railAt),
    'rail sits before the composer dock overlay',
  );
  assert.ok(
    railAt < chatView.indexOf('<RunningTasks turnRunning', railAt),
    'rail sits before RunningTasks',
  );
  // rail 的宿主是会话分支的 <section className="chat" ref={chatRef}>。
  const sectionAt = chatView.lastIndexOf('className="chat" ref={chatRef}', railAt);
  assert.ok(sectionAt >= 0 && sectionAt < railAt, 'rail is a child of the .chat section');
  const railBlock = chatView.slice(railAt, chatView.indexOf('</div>', railAt));
  assert.match(railBlock, /data-testid="chat-tail-rail"/);
  assert.match(railBlock, /renderTailBlocks\(tailBlocks\)/);
  assert.match(railBlock, /width: `\$\{tailRail\.width\}px`/);
});

test('tail 块不再留在 flow：flowBlocks 过滤掉 subagent / background', () => {
  assert.match(
    chatView,
    /blocks\.filter\(\(block\) => block\.kind !== 'subagent' && block\.kind !== 'background'\)/,
  );
  assert.match(
    chatView,
    /blocks\.filter\(\(block\) => block\.kind === 'subagent' \|\| block\.kind === 'background'\)/,
  );
  assert.match(region, /\{flowBlocks\.map\(\(block\) => \{/, 'flow maps the filtered blocks');
  assert.doesNotMatch(
    region,
    /<SubagentRow/,
    'SubagentRow is not rendered unconditionally in flow',
  );
  assert.doesNotMatch(region, /<BackgroundRow/);
});

test('data-subagent-row / data-background-row 与 i18n 文案键保留', () => {
  assert.match(chatView, /className="tail-block tail-subagent" data-subagent-row=\{block\.total\}/);
  assert.match(
    chatView,
    /className="tail-block tail-background" data-background-row=\{block\.total\}/,
  );
  for (const key of [
    'chat.subagent.row',
    'chat.subagent.expand',
    'chat.subagent.child',
    'chat.background.row',
    'chat.background.expand',
    'chat.background.job',
  ]) {
    assert.ok(i18n.includes(`'${key}'`), `i18n key ${key} must stay`);
  }
});

/* --------------------------------------------------------- 2. 窄屏回退路径 */

test('窄屏回退：tailRail.on=false 时 tail 块回到转录流末尾', () => {
  const flowAt = region.indexOf('<div className="chat-scroll-flow"');
  const fallback = region.indexOf('{!tailRail.on && tailBlocks.length > 0 && (', flowAt);
  assert.ok(fallback > 0, 'the in-flow fallback must stay inside .chat-scroll-flow');
  const fallbackBlock = region.slice(fallback, region.indexOf('{unplaced.map(', flowAt));
  assert.match(fallbackBlock, /className="tail-flow"/);
  assert.match(fallbackBlock, /renderTailBlocks\(tailBlocks\)/);
  const mapAt = region.indexOf('flowBlocks.map((block) =>', flowAt);
  assert.ok(mapAt > 0 && fallback > mapAt, 'fallback follows the block map');
  const unplacedAt = region.indexOf('{unplaced.map(', flowAt);
  assert.ok(fallback < unplacedAt, 'fallback precedes the unplaced policy rows');
  // 回退列给左下角 RunningTasks 浮标留高度（不压在最后一行上）。
  const tailFlow = rule('.tail-flow');
  assert.match(tailFlow, /max-width: 880px/);
  assert.match(tailFlow, /padding-bottom: 40px/);
});

test('用 ResizeObserver 观察 .chat / .chat-scroll，不用 window.innerWidth 猜', () => {
  assert.match(chatView, /const chatRef = useRef<HTMLElement>\(null\)/);
  assert.match(chatView, /<section className="chat" ref=\{chatRef\}>/);
  assert.match(chatView, /observer\.observe\(chat\)/);
  assert.match(chatView, /observer\.observe\(scroller\)/);
  assert.match(chatView, /const next =\s*gutter >= needed/);
  assert.doesNotMatch(chatView, /window\.innerWidth/);
  assert.doesNotMatch(chatView, /globalThis\.innerWidth/);
  // 常量与 CSS 对齐：left 18 / gap 12 / 宽度 168–220。
  assert.match(chatView, /const TAIL_RAIL_LEFT = 18;/);
  assert.match(chatView, /const TAIL_RAIL_GAP = 10;/);
  assert.match(chatView, /const TAIL_RAIL_MIN_W = 160;/);
  assert.match(chatView, /const TAIL_RAIL_MAX_W = 220;/);
});

/* ------------------------------------------------------------- 3. 正常样式 */

test('tail-block 基础样式与 .tool-run-head 同源', () => {
  const block = rule('.tail-block');
  assert.match(block, /max-width: 880px/);
  assert.match(block, /margin: 0 auto 12px/);

  const row = rule('.tail-row');
  assert.match(row, /background: var\(--panel-2\)/);
  assert.match(row, /border: 1px solid var\(--border\)/);
  assert.match(row, /border-radius: 8px/);
  assert.match(row, /color: var\(--text-muted\)/);
  assert.match(row, /font-family: var\(--mono\)/);
  assert.match(row, /font-size: 12px/);
  assert.match(row, /list-style: none/);

  assert.match(rule('.tail-row:hover'), /background: var\(--bg-selected\)/);
  assert.match(rule('.tail-row:hover'), /color: var\(--text\)/);

  const marker = rule('.tail-row::-webkit-details-marker');
  assert.match(marker, /display: none/);

  const list = rule('.tail-list');
  assert.match(list, /font-family: var\(--mono\)/);
  assert.match(list, /list-style: none/);
  assert.ok(rule('.tail-item').length > 0);
  assert.ok(rule('.tail-icon').length > 0);
  assert.ok(rule('.tail-expand').length > 0);
  assert.match(rule('.tail-label'), /overflow-wrap: anywhere/);
});

test('展开指示是自定义 ▸ / ▾，且 running 高亮规则不变', () => {
  assert.match(rule('.tail-caret::before'), /content: '▸'/);
  assert.match(rule('.tail-block[open] .tail-caret::before'), /content: '▾'/);
  assert.ok(chatView.includes('className="tail-caret"'));
  const subagentSrc = chatView.slice(
    chatView.indexOf('const SubagentRow'),
    chatView.indexOf('const BackgroundRow'),
  );
  const backgroundSrc = chatView.slice(
    chatView.indexOf('const BackgroundRow'),
    chatView.indexOf('function ChatBack'),
  );
  for (const [name, src] of [
    ['SubagentRow', subagentSrc],
    ['BackgroundRow', backgroundSrc],
  ]) {
    assert.ok(src.length > 0, `${name} source must exist`);
    assert.doesNotMatch(src, /▸/, `${name} must not hardcode the expand glyph (CSS owns ▸ / ▾)`);
    assert.match(src, /className="tail-caret"/, `${name} renders the custom caret`);
  }

  const running = rule(".tail-label[data-running='1']");
  assert.match(running, /color: var\(--accent-text\)/);
  assert.match(running, /font-weight: 600/);
});

/* ------------------------------------------- 4. rail 定位在左侧 gutter、避让 dock */

test('rail 绝对定位在左侧空白，底边避让 --composer-dock-h', () => {
  const rail = rule('.chat-tail-rail');
  assert.match(rail, /position: absolute/);
  assert.match(rail, /left: 18px/);
  assert.match(rail, /bottom: calc\(var\(--composer-dock-h, var\(--composer-h, 84px\)\) \+ 54px\)/);
  assert.match(rail, /overflow-y: auto/);
  assert.match(rail, /max-height: calc\(/);
  assert.match(rail, /flex-direction: column/);

  // rail 内的 tail 块不被 880 列宽限制，展开列表在栏内滚动。
  const railBlock = rule('.chat-tail-rail .tail-block');
  assert.match(railBlock, /max-width: none/);
  assert.match(rule('.chat-tail-rail .tail-list'), /overflow-y: auto/);
});
