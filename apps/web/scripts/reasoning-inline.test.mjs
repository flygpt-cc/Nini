#!/usr/bin/env node
/**
 * 推理块（回到消息里，可收起 / 展开）—— 源码 / 样式 / 纯函数断言。
 *
 *   node apps/web/scripts/reasoning-inline.test.mjs
 *
 * 用户原话（2026-12-07 第三版）：
 *   「消息下方，点击可收起 可展开。推理区内容还是挂在消息下连成一体，只是内容
 *     是自适应，高度是固定」
 *
 * 七条不变量（另加两条加固）：
 *
 *   1. `--reasoning-body-h` 是设计 token（9.6em），组件 / 纯函数共用它；
 *   2. 收起态高度 = 标记行 22px，与文本无关；
 *   3. 展开态 1 / 10 / 100 行高度恒定（9.6em，纯函数 + CSS）；
 *   4. 展开体渲染**完整文本**，用内部滚动消化长度（不是截断成末 N 行）；
 *   5. 流式贴底只在「展开 && 已贴底」时写 `scrollTop`；
 *   6. 点击切换 `aria-expanded`；
 *   7. `ChatView` 不再渲染 `ReasoningPane`（反向断言，防回退）；
 *   8. 展开 / 收起是 150ms 高度过渡，`prefers-reduced-motion` 下关闭；
 *   9. 消息里只有一个块，标记仍是一行 22px。
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const read = (...segments) => readFileSync(path.join(webDir, 'src', ...segments), 'utf8');

const css = read('index.css');
const component = read('components', 'ReasoningBlock.tsx');
const chatView = read('components', 'ChatView.tsx');
const i18n = read('lib', 'i18n.ts');

const build = await compileForNode(
  [path.join(webDir, 'src/lib/reasoningPane.ts')],
  'nini-reasoning-inline-',
);
const reasoning = await build.load('reasoningPane.js');
test.after(() => build.cleanup());

/* --------------------------------------------------------------- helpers */

/** Body of one CSS rule, matched literally (no CSS parser in the repo). */
function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  assert.ok(match, `missing rule: ${selector}`);
  return match[1];
}

/** Every `@media (prefers-reduced-motion: reduce) { … }` body (brace-matched). */
function reducedMotionBlocks() {
  const blocks = [];
  const needle = '@media (prefers-reduced-motion: reduce)';
  let from = 0;
  for (;;) {
    const at = css.indexOf(needle, from);
    if (at < 0) break;
    const open = css.indexOf('{', at);
    let depth = 0;
    let end = open;
    for (let index = open; index < css.length; index += 1) {
      if (css[index] === '{') depth += 1;
      else if (css[index] === '}') {
        depth -= 1;
        if (depth === 0) {
          end = index;
          break;
        }
      }
    }
    blocks.push(css.slice(open + 1, end));
    from = end + 1;
  }
  assert.ok(blocks.length > 0, '缺 prefers-reduced-motion 分支');
  return blocks;
}

/** The first `:root { … }` block (theme tokens). */
function rootTokens() {
  const match = /(^|\n):root\s*\{([^}]*)\}/.exec(css);
  assert.ok(match, 'missing :root token block');
  return match[2];
}

/** Lines of `count` source lines. */
function lines(count) {
  return Array.from({ length: count }, (_, index) => `reasoning line ${index + 1}`).join('\n');
}

/* ------------------------------------------- 1. token, not a magic number */

test('1. `--reasoning-body-h` 是设计 token（9.6em），组件与纯函数共用它', () => {
  const token = /--reasoning-body-h:\s*([\d.]+)em/.exec(rootTokens());
  assert.ok(token, '`--reasoning-body-h` 必须声明在 :root');
  assert.equal(Number(token[1]), 9.6);

  // 纯函数里的常量与 token 同一个数（两边对钉，改一处会红）。
  assert.equal(reasoning.REASONING_BODY_EM, Number(token[1]));
  assert.equal(reasoning.REASONING_BODY_LINES, 6);
  assert.equal(reasoning.REASONING_BODY_LINE_HEIGHT, 1.6);

  // 组件用这两个 class 挂到 token 驱动的盒子上，不再写死 9.6 / 129.6。
  assert.match(component, /className="reasoning-block-body"/);
  assert.match(component, /className="reasoning-body"/);
  const code = component.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  assert.doesNotMatch(code, /9\.6/);
  // 外层过渡盒与内层滚动体都引同一个 token。
  assert.match(rule('.reasoning-block-body'), /font-size:\s*13\.5px/);
  assert.match(
    rule(".reasoning-block[data-open='1'] .reasoning-block-body"),
    /height:\s*var\(--reasoning-body-h\)/,
  );
  assert.match(rule('.reasoning-body'), /height:\s*var\(--reasoning-body-h\)/);
});

/* ------------------------------------- 2. collapsed == mark, text-agnostic */

test('2. 收起态高度 = 标记行 22px，与文本行数无关', () => {
  for (const count of [0, 1, 10, 100]) {
    const box = reasoning.reasoningBlockBox({ open: false, text: count ? lines(count) : '' });
    assert.equal(box.mark, 22, `${count} 行时标记仍是一行 22px`);
    assert.equal(box.body, 0, `${count} 行时收起态的正文高度必须是 0`);
    assert.equal(box.mark + box.body, 22);
  }

  const mark = rule('.reasoning-mark');
  assert.match(mark, /height:\s*22px/);
  assert.match(mark, /line-height:\s*22px/);
  assert.match(mark, /white-space:\s*nowrap/);
  assert.match(mark, /overflow:\s*hidden/);
  assert.match(rule('.reasoning-mark-label'), /text-overflow:\s*ellipsis/);
  // 外层过渡盒默认高度 0：收起态消息只多出标记那一行。
  assert.match(rule('.reasoning-block-body'), /height:\s*0/);
  assert.match(rule('.reasoning-block-body'), /overflow:\s*hidden/);
});

/* -------------------------------- 3. expanded 1 / 10 / 100 lines: constant */

test('3. 展开态 1 / 10 / 100 行高度恒定 9.6em（纯函数 + CSS 断言）', () => {
  for (const count of [1, 10, 100]) {
    const box = reasoning.reasoningBlockBox({ open: true, text: lines(count) });
    assert.equal(box.body, 9.6, `${count} 行时展开体必须仍是 9.6em`);
    assert.ok(Math.abs(box.mark + box.body - 31.6) < 1e-9, `${count} 行时块总高 = 22px + 9.6em`);
  }
  // 超过 6 行只让内部可滚动，不改外层高度。
  assert.equal(reasoning.reasoningBlockBox({ open: true, text: lines(6) }).scrolls, false);
  assert.equal(reasoning.reasoningBlockBox({ open: true, text: lines(7) }).scrolls, true);
  assert.equal(reasoning.reasoningBlockBox({ open: true, text: lines(100) }).body, 9.6);

  assert.match(
    rule(".reasoning-block[data-open='1'] .reasoning-block-body"),
    /height:\s*var\(--reasoning-body-h\)/,
  );
  // 正文盒子自己有固定高度 + 内部滚动，内容多少都装得进同一个高度。
  assert.match(rule('.reasoning-body'), /height:\s*var\(--reasoning-body-h\)/);
  assert.match(rule('.reasoning-body'), /overflow-y:\s*auto/);
  // 块高度没有第二个来源：外层不再有 max-height / 内容撑高。
  assert.doesNotMatch(rule('.reasoning-block-body'), /max-height/);
});

/* ------------------------- 4. expanded body: full text + internal scroll */

test('4. 展开体渲染完整文本并内部滚动（选择内部滚动，不截断成末 N 行）', () => {
  // 组件把整段 `text` 渲染进滚动体，没有 tailLines / slice。
  const body = component.slice(
    component.indexOf('className="reasoning-body"'),
    component.indexOf('</div>', component.indexOf('className="reasoning-body"')),
  );
  assert.match(body, /\{text\}/, '展开体必须渲染完整文本');
  assert.doesNotMatch(component, /tailLines/);
  assert.doesNotMatch(component, /slice\(|substring\(|substr\(/);
  // 纯函数也不再导出末 N 行截断。
  assert.equal(reasoning.tailLines, undefined);

  // 2026-12-24：收起态不挂整段文本节点（展开或流式时才挂载），避免上千条
  // 历史 reasoning 的全文 DOM 每帧参与 layout。`aria-hidden={!open}` 仍保留。
  assert.match(component, /\{open \|\| streaming \? <>\{text\}<\/> : null\}/);
  assert.match(component, /aria-hidden=\{!open\}/);

  assert.match(rule('.reasoning-body'), /white-space:\s*pre-wrap/);
  assert.match(rule('.reasoning-body'), /word-break:\s*break-word/);
});

/* ---------------------------------------------- 5. auto-stick while streaming */

test('5. 流式自动贴底：仅展开且已贴底时用 rAF 合并写 scrollTop（同一帧只滚一次）', () => {
  assert.equal(
    reasoning.shouldPinToTail({ open: false, scrollTop: 0, clientHeight: 120, scrollHeight: 0 }),
    false,
    '收起时不写滚动位置',
  );
  assert.equal(
    reasoning.shouldPinToTail({ open: true, scrollTop: 0, clientHeight: 120, scrollHeight: 400 }),
    false,
    '用户上翻后不再跟随',
  );
  assert.equal(
    reasoning.shouldPinToTail({ open: true, scrollTop: 280, clientHeight: 120, scrollHeight: 400 }),
    true,
  );

  // 组件：rAF 合并（同一帧多次 delta 只滚一次），不再用 useLayoutEffect 同步直写。
  assert.match(component, /requestAnimationFrame\(/);
  assert.match(component, /cancelAnimationFrame\(/);
  assert.match(component, /if \(!open \|\| !stickRef\.current\) return;/);
  assert.match(component, /if \(!body \|\| !stickRef\.current\) return;/);
  assert.doesNotMatch(component, /useLayoutEffect/);
  // 只有目标位置真的变了才写 scrollTop，避免无意义重排。
  assert.match(component, /const next = body\.scrollHeight - body\.clientHeight;/);
  assert.match(
    component,
    /if \(next > 0 && body\.scrollTop !== next\) \{\s*\n\s*body\.scrollTop = next;/,
  );
  // 贴底判断由滚动事件维护（用户手动上翻后自动停跟随）。
  assert.match(component, /stickRef\.current = atTail\(event\.currentTarget\)/);
  // 整个组件只有这一处写 scrollTop。
  assert.equal((component.match(/scrollTop\s*=/g) ?? []).length, 1);
});

/* ------------------------------------------------ 6. click toggles a11y state */

test('6. 点击标记切换收起 / 展开，显示步号并提供「详细」入口', () => {
  assert.match(component, /aria-expanded=\{open\}/);
  assert.match(component, /aria-controls=\{bodyId\}/);
  assert.match(component, /onClick=\{toggle\}/);
  assert.match(component, /const toggle = \(\) => \{[\s\S]*?setOpen\(\(value\) => !value\)/);
  assert.match(
    component,
    /title=\{open \? t\('chat\.reasoning\.collapse'\) : t\('chat\.reasoning\.expand'\)\}/,
  );
  assert.match(component, /data-open=\{open \? '1' : '0'\}/);
  // 2026-12-22：用户要求「标明序号」，标记显示 `推理 N`（中英文 i18n 成对）。
  assert.match(i18n, /'chat\.reasoning\.step':\s*\{[\s\S]*?zh:\s*'推理 \{step\}'/);
  assert.match(i18n, /'chat\.reasoning\.step':\s*\{[\s\S]*?en:\s*'Reasoning \{step\}'/);
  assert.match(component, /t\('chat\.reasoning\.step', \{ step \}\)/);
  // 「详细」按钮在标记旁，点击打开本回合全部推理浮层，不触发 toggle。
  assert.match(component, /data-testid="reasoning-detail-open"/);
  assert.match(component, /data-testid="reasoning-detail-close"/);
  assert.match(component, /className="reasoning-detail-overlay"/);
  assert.match(component, /role="dialog"/);
  assert.match(component, /aria-modal="true"/);
  assert.match(component, /onClick=\{\(event\) => event\.stopPropagation\(\)\}/);
  assert.match(component, /event\.key === 'Escape'/);
  assert.match(component, /event\.stopPropagation\(\);\s*\n\s*setDetailOpen\(true\)/);
  assert.match(component, /t\('chat\.reasoning\.detailAction'\)/);
  assert.match(component, /t\('chat\.reasoning\.detailTitle'\)/);
  assert.match(component, /t\('chat\.reasoning\.detailClose'\)/);
  assert.match(component, /t\('chat\.reasoning\.detailEmpty'\)/);
});

/* ------------------------------ 7. reverse assertion: no pane in ChatView */

test('7. ChatView 不再渲染 ReasoningPane / Provider（防回退）', () => {
  assert.doesNotMatch(chatView, /ReasoningPane/);
  assert.doesNotMatch(chatView, /<ReasoningPane/);
  assert.doesNotMatch(chatView, /ReasoningStepContext/);
  assert.doesNotMatch(chatView, /\.Provider/);
  // 常驻面板组件文件已删除，只剩消息里的推理块。
  assert.equal(existsSync(path.join(webDir, 'src/components/ReasoningPane.tsx')), false);
  // 消息里仍然渲染标记，步骤号以 prop 传入（不再走 context）。
  assert.match(chatView, /<ReasoningMark partId=\{id\} step=\{steps\.get\(id\) \?\? 0\} \/>/);
  assert.match(chatView, /<MessageRow/);
  assert.match(chatView, /steps=\{reasoningSteps\}/);
  assert.match(chatView, /<ToolRunRow block=\{block\} steps=\{reasoningSteps\} \/>/);
});

/* ------------------------- 7b. structure key keeps the step Map identity */

test('7b. reasoningStructureKey 只由结构决定（文本变化同 key，结构变化不同 key）', () => {
  const at = (text) => [
    { id: 'u1', role: 'user', parts: [{ id: 't1', type: 'text', text }] },
    { id: 'a1', role: 'assistant', parts: [{ id: 'r1', type: 'reasoning', text }] },
    {
      id: 'a2',
      role: 'assistant',
      parts: [
        { id: 'r2', type: 'reasoning', text },
        { id: 'tool1', type: 'tool' },
      ],
    },
  ];
  const base = reasoning.reasoningStructureKey(at('alpha'));
  assert.equal(base, reasoning.reasoningStructureKey(at('beta with more text')));
  assert.notEqual(
    base,
    reasoning.reasoningStructureKey([...at('alpha'), { id: 'u2', role: 'user', parts: [] }]),
  );
  assert.notEqual(
    base,
    reasoning.reasoningStructureKey([
      ...at('alpha').slice(0, 2),
      { id: 'a2', role: 'assistant', parts: [{ id: 'r2', type: 'reasoning' }] },
    ]),
  );
  const steered = at('alpha');
  steered[0] = { ...steered[0], steer: true };
  assert.notEqual(base, reasoning.reasoningStructureKey(steered));
  const reroled = at('alpha');
  reroled[1] = { ...reroled[1], role: 'system' };
  assert.notEqual(base, reasoning.reasoningStructureKey(reroled));
});

test('7c. ChatView 用 useRef + 结构 key 复用 reasoningSteps（不按 text/message 引用重建）', () => {
  assert.match(chatView, /reasoningStructureKey\(reasoningSources\)/);
  const stepsMemo = /const reasoningSteps = useMemo\(\(\) => \{[\s\S]*?\}, \[[^\]]*\]\);/.exec(
    chatView,
  );
  assert.ok(stepsMemo, '缺 reasoningSteps useMemo');
  assert.match(stepsMemo[0], /cached\.structure === reasoningStructure/);
  assert.match(stepsMemo[0], /stepMapOf\(reasoningSources\)/);
  assert.match(stepsMemo[0], /\[reasoningStructure, reasoningSources\]/);
  assert.doesNotMatch(stepsMemo[0], /messageById|partsById/);
  assert.match(chatView, /reasoningStepsRef = useRef<\{/);
  assert.match(chatView, /reasoningStepsRef\.current = next/);
});

/* ---------------------------------- 8. 150ms height transition, reduced-motion */

test('8. 展开 / 收起是 150ms 高度过渡，reduced-motion 下无过渡', () => {
  assert.equal(reasoning.REASONING_TOGGLE_MS, 150);
  assert.match(rule('.reasoning-block-body'), /transition:\s*height 150ms/);

  const reduced = reducedMotionBlocks().find((block) => block.includes('.reasoning-block-body'));
  assert.ok(reduced, '推理块缺 prefers-reduced-motion 分支');
  assert.match(reduced, /\.reasoning-block-body,[\s\S]*?\{\s*transition:\s*none/);
});

/* -------------------------- 9. one block under the message, mark still one line */

test('9. 每条消息只有一个推理块，展开后标记仍是一行 22px', () => {
  assert.equal((component.match(/data-reasoning-block="1"/g) ?? []).length, 1);
  assert.match(component, /data-reasoning-mark="1"/);
  assert.match(component, /className="reasoning-block"/);
  assert.match(rule('.reasoning-mark'), /height:\s*22px/);
  // 展开后不渲染第二个固定高度的外层（只有过渡盒 + 内层滚动体）。
  assert.equal((component.match(/reasoning-block-body/g) ?? []).length, 1);
});
