#!/usr/bin/env node
/**
 * Composer border contract (source only, no browser).
 *
 *   node apps/web/scripts/composer-border.test.mjs
 *
 * 用户反馈（2026-12-08）：「输入卡左边那条竖线去掉，统一成一圈蓝色边框，并且
 * 要有动效」。旧实现是 2px 左侧 rail（focus 时 scaleY 0 → 1，running 时 1.2s
 * 呼吸）+ 只点亮底边的 `border-bottom-color`。现规格：
 *
 *   1. rail 彻底删除 —— DOM 里没有 span，CSS 里没有 `.composer-rail`，也没有
 *      `@keyframes composer-rail-pulse`；
 *   2. 一圈 1px 边框：idle `--border` / offline `--line`，focus / has-text /
 *      running 都是 `--indigo`（不再只改底边）；
 *   3. 过渡只动 `border-color` 与 `box-shadow`（不再是 border-bottom-color）；
 *   4. running 用**新** keyframe `composer-edge-breathe`（2.4s），只动画
 *      `::before` 伪元素光晕的 `opacity`（0.45 ↔ 1）—— 不再每帧重绘 box-shadow；
 *      卡片的静态外环 + 阴影留在 `.composer[data-state='running']`；
 *   5. `prefers-reduced-motion: reduce` 里不再引用该动画（只留静态外环）；
 *   6. 新规则只用现有变量，没有硬编码 `#` 色值（深浅两套主题都不写死）。
 *
 * 真实浏览器的四态实测由 `scripts/capture-composer-border.mjs` 复核。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const css = readFileSync(path.join(webDir, 'src', 'index.css'), 'utf8');
const composer = readFileSync(path.join(webDir, 'src', 'components', 'Composer.tsx'), 'utf8');

const LIT_GROUP =
  /\.composer\[data-state='focus'\],\s*\n\.composer\[data-state='has-text'\],\s*\n\.composer\[data-state='running'\] \{([^}]*)\}/;

/** Body of one CSS rule, matched literally (no CSS parser in the repo). */
function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  assert.ok(match, `missing rule: ${selector}`);
  return match[1];
}

/** Brace-balanced body of the one `@keyframes composer-edge-breathe`. */
function keyframes(name) {
  const at = css.indexOf(`@keyframes ${name}`);
  assert.ok(at > 0, `missing keyframes: ${name}`);
  const open = css.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  throw new Error(`unbalanced keyframes: ${name}`);
}

/** The reduced-motion block that carries the composer rules (the last one). */
function reducedBlock() {
  const at = css.lastIndexOf('@media (prefers-reduced-motion: reduce)');
  assert.ok(at > 0, 'missing @media (prefers-reduced-motion: reduce)');
  return css.slice(at);
}

/* ------------------------------------------------------------ 1. no rail */

test('1. no rail: the DOM span and every rail rule / keyframe are gone', () => {
  assert.doesNotMatch(composer, /composer-rail/);
  assert.doesNotMatch(composer, /aria-hidden="true" \/>\s*\n\s*\{menuOpen/, 'span 不该留下空壳');
  assert.doesNotMatch(css, /composer-rail/);
  assert.doesNotMatch(css, /composer-rail-pulse/);
  assert.doesNotMatch(css, /scaleY\(0\)/, 'rail 的收起动画不能残留');
});

/* ------------------------------------------------------- 2. the edge ladder */

test('2. one closed edge: idle `--border`, focus / has-text / running `--indigo`, offline `--line`', () => {
  const base = rule('.composer');
  assert.match(base, /border:\s*1px solid var\(--border\)/);
  assert.doesNotMatch(base, /border-color:/, 'idle 不应在基础规则里覆盖边框色');
  assert.doesNotMatch(base, /border-bottom-color/);

  const lit = css.match(LIT_GROUP);
  assert.ok(lit, 'focus / has-text / running 必须共享同一条激活规则');
  assert.match(lit[1], /border-color:\s*var\(--indigo\)/);
  assert.doesNotMatch(lit[1], /border-(bottom|top|left|right)-color/, '是整圈，不是单边');

  assert.match(rule(".composer[data-state='offline']"), /border-color:\s*var\(--line\)/);

  // 外环 + 光晕锚在 `:focus-within`（不是状态）：一开始打字 state 就变成
  // has-text，若锚在 `[data-state='focus']` 上，光晕会在第一个字符时消失，
  // 看起来像输入框失焦（2026-12-08 UX 修正）。offline 卡片不戴环。
  const focus = rule(".composer:focus-within:not([data-state='offline'])");
  assert.match(focus, /0 0 0 2px var\(--indigo-dim\)/);
  assert.match(focus, /0 0 22px -8px var\(--indigo\)/);
  assert.match(focus, /var\(--dock-shadow\)/);
  assert.match(
    css,
    /\.composer:focus-within:not\(\[data-state='offline'\]\) \{/,
    '外环锚点必须是 :focus-within（不是状态）',
  );
  assert.doesNotMatch(
    css,
    /\.composer\[data-state='focus'\] \{\s*\n\s*box-shadow/,
    '外环不能再只挂 [data-state=focus]',
  );
  // has-text 组本身仍然只改颜色，不声明 box-shadow。
  assert.doesNotMatch(lit[1], /box-shadow/);
});

/* --------------------------------------------------------- 3. the transition */

test('3. transition animates border-color + box-shadow (never only the bottom edge)', () => {
  const base = rule('.composer');
  assert.match(base, /transition:\s*border-color 160ms ease,\s*box-shadow 200ms ease/);
  assert.doesNotMatch(base, /border-bottom-color/);
  assert.doesNotMatch(base, /transition:[^;]*\ball\b/, '不做全局 all 过渡');
});

/* ------------------------------------------------------- 4. running breathe */

test('4. running breathes a pseudo-element halo on opacity only (no box-shadow animation)', () => {
  // 2026-12-24: box-shadow keyframes forced a repaint every frame while idle.
  // The breath now lives on `::before` and animates `opacity` (compositor-only).
  const pseudo = rule(".composer[data-state='running']::before");
  assert.match(pseudo, /content:\s*''/);
  assert.match(pseudo, /position:\s*absolute/);
  assert.match(pseudo, /pointer-events:\s*none/);
  assert.match(pseudo, /animation:\s*composer-edge-breathe 2\.4s ease-in-out infinite/);
  assert.match(pseudo, /box-shadow:\s*0 0 26px -6px color-mix\(in srgb, var\(--indigo\) 24%/);
  const body = keyframes('composer-edge-breathe');
  // 每一帧只声明 opacity（没有 box-shadow / border-color / transform）。
  const declarations = [...body.matchAll(/([a-zA-Z-]+):/g)].map((match) => match[1]);
  assert.deepEqual(declarations, ['opacity', 'opacity'], `实际声明：${declarations}`);
  assert.match(body, /opacity:\s*0\.45/);
  assert.match(body, /opacity:\s*1\b/);
  assert.doesNotMatch(body, /box-shadow|border|transform|background/);
  // The card keeps a static ring + dock shadow (focus may be elsewhere, and
  // reduced motion must still read as running).
  const running = /\n\.composer\[data-state='running'\] \{\n\s*(box-shadow:[^}]*)\n\}/.exec(css);
  assert.ok(running, 'missing static running card shadow');
  assert.doesNotMatch(running[1], /animation:/, 'card itself no longer animates');
  assert.match(running[1], /0 0 0 2px var\(--indigo-dim\)/);
  assert.match(running[1], /var\(--dock-shadow\)/);
});

/* ------------------------------------------------------ 5. reduced motion */

test('5. reduced motion stops the breath but keeps the static edge + ring', () => {
  const reduced = reducedBlock();
  assert.match(reduced, /\.composer\[data-state='running'\] \{\s*\n\s*animation: none/);
  assert.match(reduced, /\.composer\[data-state='running'\]::before \{\s*\n\s*animation: none/);
  assert.doesNotMatch(reduced, /composer-edge-breathe/);
  assert.match(reduced, /\.composer,[\s\S]*?\.composer-send \{\s*\n\s*transition: none/);
  assert.match(reduced, /0 0 0 2px var\(--indigo-dim\)/, '静态外环必须留着');
});

/* ------------------------------------------------ 6. no hard-coded colours */

test('6. the new rules reuse tokens — no hard-coded `#` colours', () => {
  const start = css.indexOf('.composer {');
  const end = css.indexOf('.composer-stop-hint');
  assert.ok(start > 0 && end > start, '找不到 composer 规则区间');
  const region = `${css.slice(start, end)}\n${reducedBlock()}`;
  assert.doesNotMatch(region, /#[0-9a-fA-F]{3,8}\b/, '新增规则不允许写死 hex 色值');
  // 只消费既有变量。
  for (const token of ['--indigo', '--indigo-dim', '--border', '--line', '--dock-shadow']) {
    assert.match(region, new RegExp(`var\\(${token}[,)]`), `缺变量 ${token}`);
  }
});
