#!/usr/bin/env node
/**
 * Role distinction in the transcript — the same rules as the web client.
 *
 *   node apps/mobile/scripts/role-layout.test.mjs
 *
 * 用户反馈（2026-12-07）：「桌面用户发的消息和 Nini 的消息区分不出都在左侧，
 * 桌面的设计怎么更好区分呢？以及 TUI」—— 三端统一成一套规则：
 *
 *   |       | 用户                            | Nini                        |
 *   |-------|---------------------------------|-----------------------------|
 *   | 对齐  | 靠右                            | 靠左                        |
 *   | 容器  | 填充气泡 surface + lineStrong   | **无容器**，直接铺在页面上  |
 *   | 宽    | 78%（窄屏 88%）                 | 92%（占满内容列）           |
 *   | 标签  | 不显示「你」                    | 小字 `Nini`（muted）        |
 *
 * Why node, not a renderer: there is no RN test renderer here, and a shallow
 * render would happily pass on a view that keeps `backgroundColor: 'transparent'`
 * or still pins a border. The geometry is imported from the pure module
 * (`layout/bubble.ts`, compiled with the workspace `tsc`); the JSX wiring and
 * the style blocks are asserted against the source — same convention as
 * `layout.test.mjs` / `reasoning-inline.test.mjs`.
 *
 *   1. user is right-aligned, Nini is left-aligned;
 *   2. Nini has no container (no bg / border / radius), the user bubble has all
 *      three — and the assistant branch can never pick up the user style;
 *   3. the user turn renders no role label, Nini's says `Nini`;
 *   4. user 78% (phone 88%), Nini 92%;
 *   5. the tool card, reasoning marker and copy entry still render inside the
 *      assistant branch (the container went away — the content did not);
 *   6. the role split introduces no new hex colour (tokens only).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const srcDir = path.join(appRoot, 'src');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-role-layout-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(srcDir, 'layout', 'bubble.ts'),
    path.join(srcDir, 'i18n.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    srcDir,
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--strict',
    '--skipLibCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { cwd: repoRoot, stdio: ['ignore', 'ignore', 'inherit'] },
);

const { ASSISTANT_BUBBLE_WIDTH, USER_BUBBLE_WIDTH, USER_BUBBLE_WIDTH_NARROW, bubbleMaxWidth } =
  await import(pathToFileURL(path.join(outDir, 'layout', 'bubble.js')).href);
const { setLang, t } = await import(pathToFileURL(path.join(outDir, 'i18n.js')).href);

const BUBBLE_SRC = 'src/components/MessageBubble.tsx';
const LAYOUT_SRC = 'src/layout/bubble.ts';
const source = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');
const bubble = source(BUBBLE_SRC);

/**
 * The body of `name: { … }` inside a `StyleSheet.create({ … })` — brace-matched,
 * so a nested `{ pressed: … }` cannot leak into the next style.
 */
function styleBlock(src, name) {
  const match = new RegExp(`(^|\\s)${name}:\\s*\\{`).exec(src);
  if (!match) return null;
  let index = match.index + match[0].length;
  const start = index;
  let depth = 1;
  while (index < src.length && depth > 0) {
    if (src[index] === '{') depth += 1;
    else if (src[index] === '}') depth -= 1;
    index += 1;
  }
  assert.equal(depth, 0, `${name}: unbalanced braces`);
  return src.slice(start, index - 1);
}

/* ------------------------- 1. alignment: right vs left --------------- */

test('user is right-aligned, Nini is left-aligned', () => {
  const rowUser = styleBlock(bubble, 'rowUser');
  const rowAssistant = styleBlock(bubble, 'rowAssistant');
  assert.ok(rowUser, 'rowUser style is missing');
  assert.ok(rowAssistant, 'rowAssistant style is missing');
  assert.match(rowUser, /justifyContent:\s*'flex-end'/);
  assert.match(rowAssistant, /justifyContent:\s*'flex-start'/);
  // The row picks its alignment from the role, not from a prop default.
  assert.match(bubble, /isUser \? styles\.rowUser : styles\.rowAssistant/);
});

/* ------------------ 2. the container is the role distinction --------- */

test('Nini has no bubble; the user turn has surface + border + radius', () => {
  const user = styleBlock(bubble, 'userBubble');
  assert.ok(user, 'userBubble style is missing');
  // Filled bubble: ground, 1px emphasis border, 12/4 corners (radius.lg/radius.sm).
  assert.match(user, /backgroundColor:\s*colors\.surface/);
  assert.match(user, /borderWidth:\s*StyleSheet\.hairlineWidth/);
  assert.match(user, /borderColor:\s*colors\.lineStrong/);
  assert.match(user, /borderRadius:\s*radius\.lg/);
  assert.match(user, /borderTopRightRadius:\s*radius\.sm/);

  // The shared style carries rhythm only — no ground, no border, no corner.
  const shared = styleBlock(bubble, 'bubble');
  assert.ok(shared, 'bubble style is missing');
  assert.match(shared, /gap:\s*spacing\.sm/);
  for (const property of ['backgroundColor', 'borderWidth', 'borderColor', 'borderRadius']) {
    assert.doesNotMatch(shared, new RegExp(property), `bubble must not set ${property}`);
  }

  // No assistant container style exists at all, and the assistant branch cannot
  // resolve to the user one (the `: null` is the assertion).
  assert.equal(styleBlock(bubble, 'assistantBubble'), null);
  assert.doesNotMatch(bubble, /assistantBubble/);
  assert.match(bubble, /isUser \? styles\.userBubble : null/);
});

/* ---------------- 3. labels: none for you, `Nini` for Nini ----------- */

test('the user turn has no role label; Nini renders a muted `Nini`', () => {
  // The 「你」 label is gone — not merely hidden behind a colour.
  assert.doesNotMatch(bubble, /chat\.role\.user/);
  assert.match(
    bubble,
    /isUser \? null : <Text style=\{styles\.role\}>\{t\('mobile\.chat\.assistant'\)/,
  );
  // Label ink is `muted` (tertiary meta stays `faint`).
  const role = styleBlock(bubble, 'role');
  assert.ok(role, 'role style is missing');
  assert.match(role, /color:\s*colors\.muted/);

  setLang('zh');
  assert.equal(t('mobile.chat.assistant'), 'Nini');
  setLang('en');
  assert.equal(t('mobile.chat.assistant'), 'Nini');

  const i18n = source('src/i18n.ts');
  assert.match(i18n, /'mobile\.chat\.assistant':\s*\{\s*zh:\s*'Nini',\s*en:\s*'Nini',?\s*\}/);
});

/* -------------------------- 4. width caps ---------------------------- */

test('user is capped at 78% (88% on a phone); Nini keeps 92%', () => {
  assert.equal(USER_BUBBLE_WIDTH, 0.78);
  assert.equal(USER_BUBBLE_WIDTH_NARROW, 0.88);
  assert.equal(ASSISTANT_BUBBLE_WIDTH, 0.92);

  // Phone / single column (< 700pt, the split breakpoint): the narrow cap.
  assert.equal(bubbleMaxWidth('user', 390), 0.88);
  assert.equal(bubbleMaxWidth('user', 699), 0.88);
  // Undefined width (first frame, before `onLayout`): the phone layout.
  assert.equal(bubbleMaxWidth('user', 0), 0.88);
  // Split / iPad pane: the quote-width cap.
  assert.equal(bubbleMaxWidth('user', 700), 0.78);
  assert.equal(bubbleMaxWidth('user', 1024), 0.78);

  // Nini's column does not move with the window.
  for (const width of [0, 390, 699, 700, 1024, 1366]) {
    assert.equal(bubbleMaxWidth('assistant', width), 0.92);
  }

  // The component derives `maxWidth` from the module, never a restated number.
  assert.match(bubble, /bubbleMaxWidth\(role, rowWidth\)/);
  assert.match(bubble, /\{ maxWidth \}/);
  assert.doesNotMatch(bubble, /maxWidth:\s*'9[0-9]%'/);
});

/* --------- 5. the content that lived in the bubble is still here ------ */

test('tool card, reasoning marker and copy entry stay in the assistant turn', () => {
  // Tool parts are folded per message for Nini only.
  assert.match(bubble, /const tools: Part\[\] = isUser \? \[\] : message\.parts\.filter/);
  // The inline tool row (⚙ N 次工具调用) still renders inside the message.
  assert.match(bubble, /<ToolRunRow\s+inline/);
  // Reasoning / prose / files still go through `PartRow` (with its fixed-height
  // reasoning marker — see `reasoning-inline.test.mjs`).
  assert.match(bubble, /<PartRow/);
  assert.match(bubble, /reasoningSteps\?\.get\(part\.id\)/);
  // The copy entry survives the container change.
  assert.match(bubble, /testID=\{`message-copy-\$\{message\.id\}`\}/);
  assert.match(bubble, /copyWithToast/);
  // Steer chips still live at the bottom of the user turn.
  assert.match(bubble, /<SteerChipRow/);
  // The row measurement that tables depend on is untouched.
  assert.match(bubble, /onLayout=\{\(event\) => \{/);
  assert.match(bubble, /setRowWidth\(width\)/);
});

/* --------------------- 6. no new colours were invented --------------- */

test('the role split adds no hex colour — tokens only', () => {
  for (const relative of [BUBBLE_SRC, LAYOUT_SRC]) {
    const text = source(relative);
    assert.doesNotMatch(text, /#[0-9a-fA-F]{3,8}\b/, `${relative} must use palette tokens`);
  }
  // The user bubble keeps the existing ground and emphasis border.
  const user = styleBlock(bubble, 'userBubble');
  assert.match(user, /colors\.surface/);
  assert.match(user, /colors\.lineStrong/);
});
