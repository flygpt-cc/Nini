#!/usr/bin/env node
/**
 * 骨架视觉规格（T696 §8.2 / §8.3）—— 读源码 + 解析 CSS 的数值断言。
 *
 *   node apps/web/scripts/skeleton-layout.test.mjs
 *
 * 骨架必须与真实消息**同构**，否则切过去会「换布局」跳变。这里断言的是可
 * 被实现漂移打破的硬数值（改样式立刻红）：
 *
 *   · 容器**不设 padding**（内边距复用 `.chat-scroll` 的 18/24，窄屏 14/14）；
 *   · 栏宽 880px、居中、段距 14px；
 *   · 用户块 78%（窄屏 88%），贴右；
 *   · 助手标签条 28×8、r4、opacity .6（不画头像，用标签条代替角色行）；
 *   · 文本条 10px / r5 / 间距 12px（窄 13）；
 *   · 用户气泡 `9px 13px` / r12 / 1px `--line-strong` / 填充 `--bg-raised-2`
 *     （light `--bg-raised`）；
 *   · **无 animation / @keyframes**（截图稳定）；
 *   · `ChatView.tsx` 里 4 块 `data-role` A/U/A/U 交替。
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

/** The skeleton block: from its T696 comment to the next section banner. */
function skeletonRegion() {
  const start = css.indexOf('/* 2026-12-12（T696 §8）');
  assert.ok(start >= 0, 'the T696 skeleton comment must exist');
  const end = css.indexOf(
    '/* ----------------------------------------------------------------- panels */',
    start,
  );
  assert.ok(end > start, 'the skeleton block must end before the panels section');
  return css.slice(start, end);
}

const region = skeletonRegion();

/** The declarations of one selector, or `null`. Selectors are matched literally. */
function block(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(region);
  return match ? match[1] : null;
}

/** Does the declaration text set `prop` to `value` (whitespace-normalised)? */
function hasDecl(decls, prop, value) {
  if (!decls) return false;
  const normalised = decls.replace(/\s+/g, ' ').trim();
  const expected = `${prop}: ${value}`;
  return normalised.includes(expected);
}

test('骨架容器：无 padding、880 栏宽、居中、段距 14', () => {
  const decls = block('.chat-skeleton');
  assert.ok(decls, '.chat-skeleton must exist');
  assert.equal(
    /padding\s*:/.test(decls),
    false,
    'P1-5: the container must NOT set padding (reuse .chat-scroll)',
  );
  assert.ok(hasDecl(decls, 'max-width', '880px'), 'column width is 880px');
  assert.ok(hasDecl(decls, 'margin', '0 auto 14px'), 'centred with a 14px tail');
  assert.ok(hasDecl(decls, 'gap', '14px'), 'block gap is 14px');
  assert.match(decls, /display:\s*flex/, 'blocks stack vertically');
});

test('用户块：78% 贴右，窄屏 88%', () => {
  const wide = block(".chat-skeleton-block[data-role='user']");
  assert.ok(wide, 'the user-block rule must exist');
  assert.ok(hasDecl(wide, 'width', '78%'), 'wide user block is 78%');
  assert.ok(hasDecl(wide, 'margin-left', 'auto'), 'user block hugs the right edge');
  const narrow = region.slice(region.indexOf('@media (max-width: 767px)'));
  const narrowRule = /\.chat-skeleton-block\[data-role='user'\]\s*\{([^}]*)\}/.exec(narrow);
  assert.ok(narrowRule, 'narrow user-block override must exist');
  assert.ok(hasDecl(narrowRule[1], 'width', '88%'), 'narrow user block is 88%');
});

test('助手标签条：28×8 / r4 / 5px / opacity .6（替代头像）', () => {
  const decls = block('.chat-skeleton-role');
  assert.ok(decls, '.chat-skeleton-role must exist');
  assert.ok(hasDecl(decls, 'width', '28px'));
  assert.ok(hasDecl(decls, 'height', '8px'));
  assert.ok(hasDecl(decls, 'border-radius', '4px'));
  assert.ok(hasDecl(decls, 'margin-bottom', '5px'));
  assert.match(decls, /opacity:\s*0\.6/, 'the label bar is 60% of the text-bar colour');
});

test('文本条：10px / r5 / 间距 12（窄 13）/ --muted 14%', () => {
  const lines = block('.chat-skeleton-lines');
  assert.ok(hasDecl(lines, 'gap', '12px'), 'text-bar gap is 12px');
  const line = block('.chat-skeleton-line');
  assert.ok(hasDecl(line, 'height', '10px'), 'text bar is 10px tall');
  assert.ok(hasDecl(line, 'border-radius', '5px'), 'text bar radius is 5px');
  assert.match(
    line,
    /color-mix\(in srgb, var\(--muted\) 14%, transparent\)/,
    'existing tier colour, no new token',
  );
  const narrow = region.slice(region.indexOf('@media (max-width: 767px)'));
  assert.match(
    narrow,
    /\.chat-skeleton-lines,\s*\.chat-skeleton-bubble\s*\{\s*gap:\s*13px/,
    'narrow line gap is 13px',
  );
});

test('用户气泡：9px 13px / r12 / 1px --line-strong / --bg-raised-2（light --bg-raised）', () => {
  const decls = block('.chat-skeleton-bubble');
  assert.ok(decls, '.chat-skeleton-bubble must exist');
  assert.ok(hasDecl(decls, 'padding', '9px 13px'), 'bubble padding matches the real bubble');
  assert.ok(hasDecl(decls, 'border-radius', '12px'), 'bubble radius matches the real bubble');
  assert.ok(hasDecl(decls, 'border', '1px solid var(--line-strong)'), 'bubble outline');
  assert.match(decls, /background:\s*var\(--bg-raised-2\)/, 'dark bubble fill');
  assert.match(
    region,
    /:root\[data-theme='light'\] \.chat-skeleton-bubble\s*\{\s*background:\s*var\(--bg-raised\)/,
    'light bubble fill is one step brighter',
  );
});

test('骨架无 animation / @keyframes（截图与回归稳定）', () => {
  assert.equal(/animation\s*:/.test(region), false, 'no animation declarations');
  assert.equal(/@keyframes/.test(region), false, 'no keyframes');
});

test('ChatView 4 块 data-role 交替：assistant / user / assistant / user', () => {
  const roles = [...chatView.matchAll(/data-role="(assistant|user)"/g)].map((match) => match[1]);
  assert.deepEqual(
    roles.slice(0, 4),
    ['assistant', 'user', 'assistant', 'user'],
    'A/U/A/U alternating blocks',
  );
  assert.match(chatView, /aria-hidden="true"/, 'skeleton blocks are decorative');
});
