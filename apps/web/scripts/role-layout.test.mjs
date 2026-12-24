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
 *   | 容器 | 填充气泡（深色 bg-raised-2 / 浅色纯白 bg-raised）+ 1px line-strong + 圆角 12，≤78%（窄屏 88%） |
 *   |      | 无气泡，纯文本占满内容列 |
 *   | 标签 | 不显示 | 小字 `Nini` |
 *
 * 这里只断言 CSS / 源码这一层（不看像素）：对齐、气泡、标签、宽度、三个附件
 * （复制按钮 / steer 芯片 / checkpoint 标记）没被搬家，以及两套主题的 token
 * 对比（浅色气泡纯白 / 深色 raised-2）。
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
  assert.match(
    ruleBody(css, '.msg-user'),
    /justify-content:\s*flex-end;/,
    'user hugs the right edge',
  );
  assert.match(
    ruleBody(css, '.msg-assistant'),
    /justify-content:\s*flex-start;/,
    'assistant starts at the left edge',
  );
  // The row still carries the shared 880px column; width now lives on the frame,
  // or the two roles could not align differently.
  assert.match(firstRuleBody(css, '.msg'), /max-width:\s*880px;/, 'the content column stays 880px');
  assert.match(
    firstRuleBody(css, '.msg-frame'),
    /flex-direction:\s*column;/,
    'inner frame is a column',
  );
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

/* ---------------- 2b. 浅色用纯白：对比变强，不是弱化 ---------------- */

test('light theme lifts the user bubble to pure white; dark keeps raised-2', () => {
  // 2026-12-07 用户反馈：浅色下气泡「像没底」，与 Nini 的纯文本难分辨。
  // 浅色 #fafaf8 贴页底 #f4f4f0 只差 6 个 8-bit 色阶 / 对比 1.055:1；改用纯白
  // 后差 11 阶 / 1.103:1（相对亮度 0.9022 → 1.000），与深色 raised-2 在纯黑上
  // 的 1.104:1 持平。用户口径「2 阶变 6 阶」= 同一件事：亮度台阶接近翻倍。
  const lightScoped = [
    ...css.matchAll(/\n[ \t]*:root\[data-theme='light'\] \.msg-user \.msg-frame \{([^}]*)\}/g),
  ];
  assert.equal(lightScoped.length, 1, '恰好一条浅色作用域的覆盖规则');
  assert.match(lightScoped[0][1], /background:\s*var\(--bg-raised\);/, '浅色 → 纯白');

  // 深色不动：没有任何 dark 作用域的气泡覆盖，基规则仍是 raised-2。
  assert.ok(
    !/data-theme='dark'\] \.msg-user \.msg-frame/.test(css),
    '深色不该被覆盖：它本来就是 raised-2',
  );
  assert.match(firstRuleBody(css, '.msg-user .msg-frame'), /background:\s*var\(--bg-raised-2\);/);
  // 描边与圆角留在基规则里 ⇒ 两套主题都还有 1px line-strong 收边。
  const base = firstRuleBody(css, '.msg-user .msg-frame');
  assert.match(base, /border:\s*1px solid var\(--line-strong\);/);
  assert.match(base, /border-radius:\s*12px;/);

  // 数值复算：读浅色 token 真值，确认「变强」不是文案而是像素。
  const lightAt = css.indexOf(":root[data-theme='light'] {");
  const lightTokens = css.slice(lightAt, css.indexOf('\n}', lightAt));
  const token = (name) => {
    const match = new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6});`).exec(lightTokens);
    assert.ok(match, `浅色主题缺 ${name}`);
    return match[1];
  };
  const channel = (value) => {
    const v = value / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const luminance = (hex) =>
    [1, 3, 5].reduce(
      (sum, i) =>
        sum + [0.2126, 0.7152, 0.0722][(i - 1) / 2] * channel(parseInt(hex.slice(i, i + 2), 16)),
      0,
    );
  const contrast = (a, b) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  const page = token('--bg');
  const before = contrast(token('--bg-raised-2'), page);
  const after = contrast(token('--bg-raised'), page);
  assert.ok(before < 1.06 && before > 1.04, `旧对比 ${before.toFixed(3)} 应贴着页底`);
  assert.ok(after >= 1.1, `新对比 ${after.toFixed(3)} 必须拉开`);
  // 比值本身贴着 1（都是近白），所以看「亮度台阶」：相对亮度差 0.052 → 0.098，
  // ΔL* 2.1 → 3.9，气泡从「几乎无底」变成明确的白色块。
  const step = (hex) => luminance(hex) - luminance(page);
  assert.ok(
    step(token('--bg-raised')) > step(token('--bg-raised-2')) * 1.8,
    `亮度台阶应接近翻倍：${step(token('--bg-raised-2')).toFixed(4)} → ${step(token('--bg-raised')).toFixed(4)}`,
  );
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

  // The chips of the steers this turn read stay the first children of the body,
  // on the message they belong to (a steer row never renders its own bubble).
  assert.match(
    flat,
    /<div className="msg-body"> \{steerIds\.map\(\(steerId\) => \( <SteerChipLine key=\{steerId\} messageId=\{steerId\} \/> \)\)\}/,
  );
  // …and no message renders a chip off its own `steer_of`: the steer row is
  // dropped by `group()` (it only ends the tool run).
  assert.doesNotMatch(flat, /message\.data\?\.steer_of && \( <SteerChipLine/);

  // The checkpoint mark is a *sibling* of the row (after it), not inside the bubble.
  assert.match(flat, /\{marks\.map\(\(mark, index\) => \( <CheckpointMark/);
  assert.match(
    flat,
    /<MessageRow id=\{block\.id\} steps=\{reasoningSteps\} steerIds=\{steerChildren\.get\(block\.id\) \?\? EMPTY_STEER_IDS\} sessionHasGuest=\{sessionHasGuest\} \/>/,
  );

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
