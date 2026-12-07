#!/usr/bin/env node
/**
 * 推理区（输入框上方的固定高度）—— 源码 / 样式 / 纯函数断言。
 *
 *   node apps/web/scripts/reasoning-pane.test.mjs
 *
 * 用户原话（2026-12-07）：
 *   「还是上下闪动，不如固定距离输入框的保留安全距离，这个区域高度内展示推理
 *     内容，平滑的切换每步推理内容」
 *
 * 上一版把推理块限高 6 行留在会话流里 —— 块还在列表里，每段 delta / 下一步都会
 * 改动列表内容 → 重排 → 闪动。本文件钉住新结构的三条不变量：
 *
 *   1. 推理区高度只由「回合运行中 && 当前步骤有推理」决定（96px / 0），与文本
 *      行数无关（纯函数 `paneBox`）；
 *   2. 会话流里的推理只有一行常量高度的标记（`white-space: nowrap` + 固定行高），
 *      详情是脱离文档流的浮层（`position: absolute` + `max-height` + 内部滚动），
 *      所以列表高度与推理 token 数无关；
 *   3. 步骤切换是 200ms 交叉淡入，`prefers-reduced-motion` 下没有过渡。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const read = (...segments) => readFileSync(path.join(webDir, 'src', ...segments), 'utf8');

const css = read('index.css');
const component = read('components', 'ReasoningPane.tsx');
const chatView = read('components', 'ChatView.tsx');
const i18n = read('lib', 'i18n.ts');

const build = await compileForNode(
  [path.join(webDir, 'src/lib/reasoningPane.ts')],
  'nini-reasoning-pane-',
);
const pane = await build.load('reasoningPane.js');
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

/** Lines of `count` visual lines, each exactly one source line. */
function lines(count) {
  return Array.from({ length: count }, (_, index) => `reasoning line ${index + 1}`).join('\n');
}

/* ------------------------------------------- 1. token, not a magic number */

test('1. `--reasoning-pane-h` 是设计 token，组件与纯函数共用它', () => {
  const root = rootTokens();
  const token = /--reasoning-pane-h:\s*(\d+)px/.exec(root);
  assert.ok(token, '`--reasoning-pane-h` 必须声明在 :root');
  assert.equal(Number(token[1]), 96);
  // 纯函数里的常量与 token 同一个数（两边对钉，改一处会红）。
  assert.equal(pane.REASONING_PANE_HEIGHT, Number(token[1]));

  // 组件用 `var()` 消费 token，而不是在别处再写一个 96px 的高度。
  assert.match(rule(".reasoning-pane[data-active='1']"), /height:\s*var\(--reasoning-pane-h\)/);
  const hardCodedHeights = (css.match(/(?<!-)height:\s*96px/g) ?? []).length;
  assert.equal(hardCodedHeights, 0, '除了 token 声明，不应再有 96px 的高度魔法数');
  assert.doesNotMatch(component, /96/, '组件不写死高度');
});

/* --------------------------------------- 2. idle 0 / running 96, one event */

test('2. 空闲时高度 0，回合运行中为 96（高度只在回合开始/结束时变一次）', () => {
  assert.equal(pane.paneBox({ active: false, text: lines(5) }).height, 0);
  assert.equal(pane.paneBox({ active: true, text: lines(5) }).height, 96);

  // CSS：默认 height: 0，data-active=1 才占位。
  assert.match(rule('.reasoning-pane'), /height:\s*0/);
  assert.match(rule('.reasoning-pane'), /overflow:\s*hidden/);
  assert.match(rule(".reasoning-pane[data-active='1']"), /height:\s*var\(--reasoning-pane-h\)/);

  // 组件：active = 回合运行中 && 当前步骤有推理。
  assert.match(component, /data-active=\{active \? '1' : '0'\}/);
  assert.match(component, /sessions\[sessionId\]\?\.status === 'running'/);
  assert.match(component, /const active = Boolean\(current\)/);

  // 高度是一次性事件：150ms 过渡，不是逐帧动画。
  assert.match(rule('.reasoning-pane'), /transition:\s*height 150ms/);
  assert.equal(pane.REASONING_PANE_TRANSITION_MS, 150);
});

/* -------------------------- 3. external height independent of the text size */

test('3. 推理 1 / 10 / 100 行时外部高度恒为 96（纯函数）', () => {
  for (const count of [1, 10, 100]) {
    const box = pane.paneBox({ active: true, text: lines(count) });
    assert.equal(box.height, 96, `${count} 行时高度必须仍是 96`);
    assert.equal(box.height, pane.REASONING_PANE_HEIGHT);
  }
  // 空闲时与内容无关，永远 0。
  for (const count of [1, 10, 100]) {
    assert.equal(pane.paneBox({ active: false, text: lines(count) }).height, 0);
  }
  // 文本再长也只让内部可滚动，不改外层高度。
  assert.equal(pane.paneBox({ active: true, text: lines(100) }).scrolls, true);
});

/* ------------------------------------------------ 4. only the tail is shown */

test('4. 推理区只展示末尾 N 行，前面的留在滚动区之后', () => {
  assert.equal(pane.REASONING_PANE_MAX_LINES, 4);

  const short = pane.tailLines(lines(2));
  assert.deepEqual(short, {
    lines: ['reasoning line 1', 'reasoning line 2'],
    truncated: false,
  });

  const long = pane.tailLines(lines(10));
  assert.equal(long.lines.length, 4);
  assert.deepEqual(long.lines, [
    'reasoning line 7',
    'reasoning line 8',
    'reasoning line 9',
    'reasoning line 10',
  ]);
  assert.equal(long.truncated, true);

  assert.deepEqual(pane.tailLines('  '), { lines: [], truncated: false });
  assert.deepEqual(pane.tailLines('a\r\nb'), { lines: ['a', 'b'], truncated: false });

  // 组件用 tailLines 渲染，而不是整段塞进一个 div。
  assert.match(component, /tailLines\(layers\.cur\.text, REASONING_PANE_MAX_LINES\)/);
  assert.match(rule('.reasoning-layer'), /overflow-y:\s*auto/);
});

/* ---------------------------------------------- 5. cross-fade between steps */

test('5. 步骤切换是 200ms 交叉淡入，reduced-motion 下无过渡', () => {
  assert.equal(pane.REASONING_STEP_FADE_MS, 200);
  assert.match(rule('.reasoning-layer.is-in'), /animation:\s*reasoning-fade-in 200ms/);
  assert.match(rule('.reasoning-layer.is-out'), /animation:\s*reasoning-fade-out 200ms/);

  const fadeIn = /@keyframes reasoning-fade-in \{([^@]*)\}/.exec(css);
  const fadeOut = /@keyframes reasoning-fade-out \{([^@]*)\}/.exec(css);
  assert.ok(fadeIn && fadeOut, '缺交叉淡入的 keyframes');
  assert.match(fadeIn[1], /from\s*\{\s*opacity:\s*0/);
  assert.match(fadeIn[1], /to\s*\{\s*opacity:\s*1/);
  assert.match(fadeOut[1], /from\s*\{\s*opacity:\s*1/);
  assert.match(fadeOut[1], /to\s*\{\s*opacity:\s*0/);

  // 新步骤：旧层留着淡出、新层淡入；同一 part 的 delta 不重启动画。
  assert.match(component, /className="reasoning-layer is-out"/);
  assert.match(component, /old\.cur\.key === next\.key/);
  assert.match(component, /prev: old\.cur, cur: next/);

  // reduced motion：过渡与淡入都关掉（内容照常更新）。
  const reduced = reducedMotionBlocks().find((block) => block.includes('.reasoning-pane'));
  assert.ok(reduced, '推理区缺 prefers-reduced-motion 分支');
  assert.match(reduced, /\.reasoning-pane\s*\{\s*transition:\s*none/);
  assert.match(
    reduced,
    /\.reasoning-layer\.is-in,\s*\n\s*\.reasoning-layer\.is-out\s*\{\s*animation:\s*none/,
  );
  assert.match(reduced, /\.reasoning-layer\.is-out\s*\{\s*opacity:\s*0/);
});

/* --------------------------------- 6. transcript mark: one fixed-height line */

test('6. 列表里的推理标记是一行常量高度，不再渲染正文', () => {
  const mark = rule('.reasoning-mark');
  assert.match(mark, /white-space:\s*nowrap/);
  assert.match(mark, /height:\s*22px/);
  assert.match(mark, /line-height:\s*22px/);
  assert.match(mark, /overflow:\s*hidden/);
  assert.match(mark, /text-overflow:\s*ellipsis/);

  // ChatView：reasoning 分支只渲染一行标记，绝不再内联 Markdown / 正文。
  const branch = chatView.slice(
    chatView.indexOf("case 'reasoning':"),
    chatView.indexOf("case 'file':"),
  );
  assert.match(branch, /<ReasoningMark partId=\{id\} \/>/);
  assert.doesNotMatch(branch, /Markdown/);
  assert.doesNotMatch(branch, /part\.text\}/);

  // 标记文案走 i18n：`▸ 推理 · 第 3 步`。
  assert.match(i18n, /'chat\.reasoning\.step':\s*\{\s*\n\s*zh:\s*'推理 · 第 \{n\} 步'/);
  assert.match(component, /t\('chat\.reasoning\.step', \{ n: step \}\)/);
  assert.match(component, /data-reasoning-mark="1"/);
});

/* -------------------------- 7. list height does not depend on reasoning size */

test('7. 列表高度与推理长度无关：详情是脱离文档流的固定上限浮层', () => {
  const detail = rule('.reasoning-detail');
  assert.match(detail, /position:\s*absolute/, '详情必须脱离文档流，否则会撑高列表');
  assert.match(detail, /max-height:\s*var\(--reasoning-detail-h\)/);
  assert.match(detail, /overflow-y:\s*auto/);
  assert.match(rootTokens(), /--reasoning-detail-h:\s*9\.3em/);
  // 定位上下文是标记外层（相对它定位，不参与列表高度）。
  assert.match(rule('.reasoning-mark-wrap'), /position:\s*relative/);

  // 旧的内联展开结构彻底消失：没有 `.reasoning-body`、没有 `<details>` 正文。
  assert.doesNotMatch(css, /\.reasoning-body/);
  assert.doesNotMatch(chatView, /reasoning-body/);
  assert.doesNotMatch(chatView, /<details[\s\S]{0,120}className="reasoning"/);
  assert.doesNotMatch(chatView, /data-expanded/);

  // 正文只在浮层里出现一次（`reasoning-detail-body`），列表节点是常量高度。
  assert.equal((component.match(/reasoning-detail-body/g) ?? []).length, 1);
  assert.match(rule('.reasoning-detail-body'), /white-space:\s*pre-wrap/);
});

/* ----------------------------- 8. what the pane is allowed to show (gate) */

test('8. 只在「回合运行中 && 当前步骤有推理」时取当前步骤', () => {
  const message = (role, parts, extra = {}) => ({
    id: `m-${role}-${parts.map((p) => p.id).join('-')}`,
    role,
    ...extra,
    parts,
  });
  const reasoning = (id, text) => ({ id, type: 'reasoning', text });
  const messages = [
    message('user', [{ id: 'u1', type: 'text', text: '第一个问题' }]),
    message('assistant', [reasoning('r1', '第一步')]),
    message('assistant', [reasoning('r2', '第二步'), { id: 't1', type: 'tool' }]),
    message('user', [{ id: 'u2', type: 'text', text: '第二个问题' }]),
    message('assistant', [reasoning('r3', '新的第一步，正在流式')]),
  ];

  const current = pane.currentReasoning(messages, true);
  assert.equal(current.partId, 'r3');
  assert.equal(current.text, '新的第一步，正在流式');
  assert.equal(current.step, 1, '新的 user 回合重置步序');

  // 未运行 / 没有推理 / 只有空白 → null（pane 高度 0）。
  assert.equal(pane.currentReasoning(messages, false), null);
  assert.equal(pane.currentReasoning([], true), null);
  assert.equal(
    pane.currentReasoning([message('user', [{ id: 'u', type: 'text', text: 'q' }])], true),
    null,
  );
  assert.equal(
    pane.currentReasoning([message('assistant', [reasoning('blank', '   ')])], true),
    null,
  );

  // steer 行属于当前回合，不重置步序。
  const steered = [
    message('user', [{ id: 'u1', type: 'text', text: 'q' }]),
    message('assistant', [reasoning('r1', 'a')]),
    message('user', [{ id: 'u2', type: 'text', text: '插一句' }], { steer: true }),
    message('assistant', [reasoning('r2', 'b')]),
  ];
  assert.equal(pane.currentReasoning(steered, true).step, 2);

  const steps = pane.stepMapOf(messages);
  assert.equal(steps.get('r1'), 1);
  assert.equal(steps.get('r2'), 2);
  assert.equal(steps.get('r3'), 1);
  assert.equal(steps.has('u1'), false);
});
