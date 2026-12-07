#!/usr/bin/env node
/**
 * Role layout (no browser, no bundler) — the **cross-surface** alignment rule.
 *
 *   node apps/web/scripts/role-layout.test.mjs
 *
 * 用户反馈（2026-12-07）：「桌面用户发的消息和 Nini 的消息区分不出都在左侧」。
 * 三端（Web/桌面、手机、TUI）同一套规则：
 *
 *   | | 用户消息 | Nini 消息 |
 *   | 对齐 | 靠右 | 靠左 |
 *   | 容器 | 填充气泡 bg-raised-2 + 1px line-strong + 圆角 12，≤78%（窄屏 88%） |
 *   |      | 无气泡，纯文本占满内容列 |
 *   | 标签 | 不显示 | 小字 `Nini` |
 *
 * 这里只断言 CSS / 源码这一层（不看像素）：对齐、气泡、标签、宽度、三个附件
 * （复制按钮 / steer 芯片 / checkpoint 标记）没被搬家，以及深色主题的 token 对比。
 * 像素级对齐由 `e2e-scroll.mjs`（行高与滚动）与截图担保。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(here, '..', 'src');
const css = readFileSync(path.join(srcDir, 'index.css'), 'utf8');
const chatView = readFileSync(path.join(srcDir, 'components/ChatView.tsx'), 'utf8');
const i18n = readFileSync(path.join(srcDir, 'lib/i18n.ts'), 'utf8');

/** First declaration block for `selector` (base rule, before any media query). */
function firstRuleBody(source, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`);
  const match = re.exec(source);
  return match ? match[1] : null;
}

/** Last declaration block for `selector` (later rules win in the cascade). */
function ruleBody(source, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`, 'g');
  let body = null;
  for (const match of source.matchAll(re)) body = match[1];
  return body;
}

/* -------------------------------------------------- 1. 对齐：右 vs 左 */

test('a user row is right-aligned, an assistant row is left-aligned', () => {
  assert.match(firstRuleBody(css, '.msg'), /display:\s*flex;/, '.msg must be a flex row');
  assert.match(ruleBody(css, '.msg-user'), /justify-content:\s*flex-end;/, 'user hugs the right edge');
  assert.match(
    ruleBody(css, '.msg-assistant'),
    /justify-content:\s*flex-start;/,
    'assistant starts at the left edge',
  );
  // The row still carries the shared 880px column; width now lives on the frame,
  // or the two roles could not align differently.
  assert.match(firstRuleBody(css, '.msg'), /max-width:\s*880px;/, 'the content column stays 880px');
  assert.match(firstRuleBody(css, '.msg-frame'), /flex-direction:\s*column;/, 'inner frame is a column');
});

/* ------------------------------------- 2. 用户是气泡，助手没有气泡 */

test('only the user block is a bubble: fill + border + 12px radius', () => {
  const bubble = firstRuleBody(css, '.msg-user .msg-frame');
  assert.ok(bubble, 'missing `.msg-user .msg-frame` (the bubble)');
  assert.match(bubble, /background:\s*var\(--bg-raised-2\);/);
  assert.match(bubble, /border:\s*1px solid var\(--line-strong\);/);
  assert.match(bubble, /border-radius:\s*12px;/);

  // Assistant: bare text. No rule may paint the frame or the body.
  const assistantFrame = firstRuleBody(css, '.msg-assistant .msg-frame') ?? '';
  assert.ok(!/background/.test(assistantFrame), 'assistant frame must not be filled');
  assert.ok(!/border(?!-radius)/.test(assistantFrame), 'assistant frame must not be bordered');
  const assistantBody = firstRuleBody(css, '.msg-assistant .msg-body') ?? '';
  assert.ok(!/background/.test(assistantBody), 'assistant body must not be filled');
  const userBody = firstRuleBody(css, '.msg-user .msg-body') ?? '';
  assert.ok(!/background/.test(userBody), 'the frame owns the fill; the body must not double it');
});

/* ---------------------------- 3. 用户不渲染标签，助手渲染 `Nini` */

test('the user block renders no role label, the assistant renders `Nini`', () => {
  // Source: the label span is guarded by `message.role !== 'user'`.
  assert.match(
    chatView.replace(/\s+/g, ' '),
    /message\.role !== 'user' && \(? ?<span className=\{clsx\('msg-role'/,
    'the role label must be skipped for user rows',
  );

  // `Nini` is copy, not a literal: both languages resolve to the same string.
  const assistantKey = /'chat\.role\.assistant':\s*\{([^}]*)\}/.exec(i18n);
  assert.ok(assistantKey, 'missing chat.role.assistant');
  assert.match(assistantKey[1], /zh:\s*'Nini'/);
  assert.match(assistantKey[1], /en:\s*'Nini'/);

  // Label styling: 12px / 600, muted for the assistant (spec: text-muted).
  assert.match(firstRuleBody(css, '.msg-role'), /font-size:\s*12px;/);
  assert.match(firstRuleBody(css, '.msg-role'), /font-weight:\s*600;/);
  assert.match(firstRuleBody(css, '.msg-role.is-assistant'), /color:\s*var\(--text-muted\);/);
});

/* -------------------------------- 4. 最大宽度 78%，窄屏 88% */

test('the bubble caps at 78% of the column, 88% on narrow screens', () => {
  assert.match(firstRuleBody(css, '.msg-user .msg-frame'), /max-width:\s*78%;/);

  const narrowAt = css.indexOf('@media (max-width: 767px)');
  assert.ok(narrowAt > 0, 'missing the phone breakpoint');
  const narrow = css.slice(narrowAt);
  assert.match(firstRuleBody(narrow, '.msg-user .msg-frame'), /max-width:\s*88%;/);
  // Phone: the row itself drops the 880px cap, the bubble keeps its 88%.
  assert.match(firstRuleBody(narrow, '.msg'), /max-width:\s*none;/);
  // The user frame must not stretch: its fill would then be full-width.
  assert.match(firstRuleBody(css, '.msg-user .msg-frame'), /flex:\s*0 1 auto;/);
});

/* ------------------- 5. 复制按钮 / steer 芯片 / checkpoint 标记没被搬家 */

test('copy, steer chip and checkpoint mark keep their containers', () => {
  const flat = chatView.replace(/\s+/g, ' ');

  // Header (time + usage + copy) and body both live inside the frame.
  const frameAt = flat.indexOf('className="msg-frame"');
  const headAt = flat.indexOf('className="msg-head"');
  const bodyAt = flat.indexOf('className="msg-body"');
  assert.ok(frameAt > 0 && headAt > frameAt && bodyAt > headAt, 'frame > head > body order broke');

  // Copy button is the header's last child — it follows the row's alignment.
  assert.match(flat, /<CopyButton text=\{copyText\} className="msg-copy" \/>/);
  assert.ok(flat.indexOf('className="msg-copy"') < bodyAt, 'copy must stay in the header');

  // The steer chip stays the first child of the (user) body.
  assert.match(
    flat,
    /<div className="msg-body"> \{message\.role === 'user' && message\.data\?\.steer_of && \( <SteerChipLine messageId=\{message\.id\} \/>/,
  );

  // The checkpoint mark is a *sibling* of the row (after it), not inside the bubble.
  assert.match(flat, /\{marks\.map\(\(mark, index\) => \( <CheckpointMark/);
  assert.match(flat, /<MessageRow id=\{block\.id\} steps=\{reasoningSteps\} \/>/);

  // Hover reveal is untouched (same `.msg` ancestors).
  assert.match(css, /\.msg:hover \.msg-copy/);
  assert.match(css, /\.msg:focus-within \.msg-copy/);
});

/* --------------------- 6. 深色/浅色：只用现有 token，不引入新 hex */

test('both roles read apart in dark and light using existing tokens only', () => {
  // The dark (`:root`) block must define the three tokens the bubble relies on.
  const rootAt = css.indexOf(':root {');
  assert.ok(rootAt >= 0);
  const root = css.slice(rootAt, css.indexOf('}', rootAt));
  for (const token of ['--bg-raised-2', '--line-strong', '--text-muted']) {
    assert.match(root, new RegExp(`${token}:\\s*#[0-9a-f]{3,8};`), `dark ${token} missing`);
  }
  // Light theme re-defines the same tokens, so the bubble adapts without CSS forks.
  const lightAt = css.indexOf(":root[data-theme='light']");
  assert.ok(lightAt > 0, 'missing light theme block');
  const light = css.slice(lightAt, lightAt + 4000);
  for (const token of ['--bg-raised-2', '--line-strong', '--text-muted']) {
    assert.match(light, new RegExp(`${token}:`), `light ${token} missing`);
  }
  // No literal colour in the bubble/frame rules: theme switches must be free.
  for (const selector of ['.msg', '.msg-user', '.msg-user .msg-frame', '.msg-frame']) {
    const body = firstRuleBody(css, selector) ?? '';
    assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(body), `${selector} must not hardcode a hex`);
    assert.ok(!/\brgba?\(/.test(body), `${selector} must not hardcode an rgb()`);
  }
});
