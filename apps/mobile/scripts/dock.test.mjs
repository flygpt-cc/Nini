#!/usr/bin/env node
/**
 * The docked composer card — one floating surface for input + context.
 *
 *   node apps/mobile/scripts/dock.test.mjs
 *
 * User feedback (2026-12-07): “APP 的下方输入框下面太丑了，输入框和选择器应该是
 * 整体悬浮在底部外面通过间距保证美观”, then “悬浮的输入框要有设计感”. The composer
 * used to be one card and the `ContextBar` a second strip bolted underneath,
 * flush to the bottom edge. The dock pass fuses them into **one** rounded,
 * two-layer-shadowed card that floats over the transcript, with a focus halo,
 * and every floating element (jump button, toasts) stays above it.
 *
 * What must hold (each rule is one test):
 *
 *   1. `ContextBar` renders *inside* the card (`composer-dock`), not as a
 *      sibling below it;
 *   2. the card's gutters are 14pt (phone) / 16pt (wide) and its bottom margin
 *      is `max(10, safeAreaBottom + 10)` — never flush, safe area included;
 *   3. the card casts two shadows (near key + far ambient), elevation 8;
 *   4. the context row has a 1px rule above it, 12pt captions, muted ink;
 *   5. the three chips keep their exact handlers (project / agent / model);
 *   6. the list's bottom reserve and the overlay dock both grow with the
 *      keyboard inset;
 *   7. the list reserve is the *measured* card height, never a literal;
 *   8. the card's bottom gap is derived from `insets.bottom` and is ≥ 10;
 *   9. the list `contentContainerStyle` padding is driven by that variable;
 *  10. the jump button and both toasts dock above the card with the same
 *      variable (`overlayBottom`);
 *  11. the design ladder: 22 outer radius, 14 inner, 14/14/10 padding, 10pt
 *      gap between the input row and the context row;
 *  12. shadow params per theme, including the Android elevation;
 *  13. the 2pt focus ring exists, is absolute (no layout shift) and snaps
 *      under `reduceMotion`.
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
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-dock-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const source = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');
const CHAT_SRC = 'src/screens/ChatScreen.tsx';
const BAR_SRC = 'src/components/ContextBar.tsx';

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/composer/card-layout.ts'),
    path.join(appRoot, 'src/composer/state.ts'),
    path.join(appRoot, 'src/i18n.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    path.join(appRoot, 'src'),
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
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const {
  COMPOSER_BOTTOM_MIN_NARROW,
  COMPOSER_BOTTOM_MIN_WIDE,
  COMPOSER_BOTTOM_SAFE_EXTRA,
  COMPOSER_CARD_PAD_BOTTOM,
  COMPOSER_CARD_PAD_H,
  COMPOSER_CARD_PAD_TOP,
  COMPOSER_CARD_RADIUS,
  COMPOSER_CONTEXT_CHIP_GAP,
  COMPOSER_CONTEXT_CHIP_HEIGHT,
  COMPOSER_CONTEXT_CHIP_RADIUS,
  COMPOSER_CONTEXT_DIVIDER_INSET,
  COMPOSER_CONTEXT_FONT_SIZE,
  COMPOSER_CONTEXT_GAP,
  COMPOSER_CONTEXT_HEIGHT,
  COMPOSER_FOCUS_MS,
  COMPOSER_FOCUS_RING,
  COMPOSER_GUTTER_NARROW,
  COMPOSER_GUTTER_WIDE,
  COMPOSER_INNER_RADIUS,
  COMPOSER_INPUT_FONT_SIZE,
  COMPOSER_INPUT_LINE_RATIO,
  COMPOSER_QUEUE_GAP,
  COMPOSER_SEND_RADIUS,
  COMPOSER_SEND_SIZE,
  COMPOSER_TRANSCRIPT_GAP,
  composerBottomMargin,
  composerFrame,
  composerShadow,
  overlayBottomInset,
  transcriptBottomInset,
} = await import(pathToFileURL(path.join(outDir, 'composer', 'card-layout.js')).href);
const { composerHintKey } = await import(
  pathToFileURL(path.join(outDir, 'composer', 'state.js')).href
);
const { MESSAGES, setLang, t } = await import(pathToFileURL(path.join(outDir, 'i18n.js')).href);

/* ------------------------------------ 1. one card holds both rows */

test('one rounded card holds the input and the context row (no sibling strip)', () => {
  const chat = source(CHAT_SRC);
  const dock = chat.indexOf('testID="composer-dock"');
  const bar = chat.indexOf('<ContextBar');
  assert.ok(dock > 0, 'the card has a stable testID');
  assert.ok(bar > dock, 'ContextBar renders inside the card, after its opening tag');
  // ContextBar is the card's last child: `</ContextBar>` → card
  // `</Animated.View>` (the dock is animated since the border colours
  // cross-fade) → wrapper `</View>` → band `</View>`.
  assert.match(
    chat.slice(bar),
    /<ContextBar[\s\S]*?\/>\s*<\/Animated\.View>\s*<\/View>\s*<\/View>/,
    "ContextBar is the card's last child",
  );
  assert.ok(
    chat.indexOf('onLayout={onComposerLayout}') < dock,
    'the measured node is the docked card itself',
  );
});

/* ------------------------- 2. gutters + bottom margin (safe included) */

test('card gutters 14/16 and bottom = max(10, safeAreaBottom + 10)', () => {
  assert.equal(COMPOSER_GUTTER_NARROW, 14);
  assert.equal(COMPOSER_GUTTER_WIDE, 16);
  assert.equal(COMPOSER_BOTTOM_MIN_NARROW, 10);
  assert.equal(COMPOSER_BOTTOM_SAFE_EXTRA, 10);
  // 390pt iPhone: 14pt each side, 34 + 10 below the home indicator.
  const phone = composerFrame({
    paneWidth: 390,
    windowWidth: 390,
    safeAreaBottom: 34,
    keyboardVisible: false,
  });
  assert.equal(phone.gutter, 14);
  assert.equal(phone.cardWidth, 390 - 28);
  assert.equal(phone.bottom, 44);
  // iPad: 16pt gutters, 20 + 10 below the indicator.
  const ipad = composerFrame({
    paneWidth: 534,
    windowWidth: 834,
    safeAreaBottom: 20,
    keyboardVisible: false,
  });
  assert.equal(ipad.gutter, 16);
  assert.equal(ipad.bottom, 30);
  // The screen wires the live inset and the frame's bottom into the card.
  const chat = source(CHAT_SRC);
  assert.match(chat, /safeAreaBottom: insets\.bottom/);
  assert.match(chat, /marginBottom: frame\.bottom/);
});

/* ------------------------------------- 3. two-layer shadow, elevation */

test('the floating card casts a near + far shadow and an Android elevation', () => {
  const chat = source(CHAT_SRC);
  assert.match(chat, /composerShadow\(resolved, 'far'\)/);
  assert.match(chat, /composerShadow\(resolved\)/, 'the card itself carries the near cast');
  assert.match(chat, /styles\.shadowLayer/);

  const lightNear = composerShadow('light');
  const darkNear = composerShadow('dark');
  const lightFar = composerShadow('light', 'far');
  const darkFar = composerShadow('dark', 'far');

  // Platform values, pinned.
  for (const near of [lightNear, darkNear]) {
    assert.equal(near.shadowColor, '#000000');
    assert.equal(near.shadowRadius, 18);
    assert.equal(near.shadowOffset.height, 10);
    assert.equal(near.elevation, 8);
  }
  assert.equal(darkNear.shadowOpacity, 0.25);
  assert.ok(lightNear.shadowOpacity < darkNear.shadowOpacity, 'light is the gentler cast');
  assert.equal(lightNear.shadowOpacity, 0.08);
  // The far layer is wider and fainter, and owns no Android elevation.
  for (const far of [lightFar, darkFar]) {
    assert.ok(far.shadowRadius > darkNear.shadowRadius);
    assert.equal(far.elevation, 0);
  }
  assert.ok(lightFar.shadowOpacity < lightNear.shadowOpacity);
  assert.ok(darkFar.shadowOpacity < darkNear.shadowOpacity);
});

/* -------------------------------- 4. the context row's rule and type */

test('context row: 1px rule above it, 12pt captions, 24pt chips', () => {
  assert.equal(COMPOSER_CONTEXT_HEIGHT, 30);
  assert.equal(COMPOSER_CONTEXT_FONT_SIZE, 12);
  assert.equal(COMPOSER_CONTEXT_DIVIDER_INSET, 14);
  assert.equal(COMPOSER_CONTEXT_CHIP_HEIGHT, 24);
  assert.equal(COMPOSER_CONTEXT_CHIP_RADIUS, 8);
  assert.equal(COMPOSER_CONTEXT_CHIP_GAP, 6);

  const bar = source(BAR_SRC);
  // The divider: 1px (`colors.line`), inset 14pt on both sides.
  assert.match(bar, /testID="context-divider"/);
  assert.match(bar, /height: StyleSheet\.hairlineWidth/);
  assert.match(bar, /backgroundColor: colors\.line/);
  assert.match(bar, /marginHorizontal: COMPOSER_CONTEXT_DIVIDER_INSET/);
  // Caption ink: muted, with faint for the disabled state — never `text`.
  assert.match(bar, /color: colors\.muted/);
  assert.match(bar, /color: colors\.faint/);
  // Pressed chip only: `colors.elevated` at 8pt radius. No idle pill.
  assert.match(bar, /chipPressed: \{[\s\S]*?backgroundColor: colors\.elevated/);
  assert.match(bar, /borderRadius: COMPOSER_CONTEXT_CHIP_RADIUS/);
  assert.doesNotMatch(bar, /borderWidth: StyleSheet\.hairlineWidth/);
  // Model chip caret + `·` separators (the same vocabulary as Web).
  assert.match(bar, /▾/);
  assert.match(bar, /·/);
  // 24pt chip + 10pt hitSlop = the 44pt touch target survives.
  assert.match(bar, /hitSlop=\{10\}/);
});

/* ------------------------------------ 5. chip handlers are unchanged */

test('the three chips keep their exact handlers and wiring', () => {
  const bar = source(BAR_SRC);
  assert.match(bar, /onPress=\{\(\) => press\(chip\)\}/);
  assert.match(bar, /if \(chip\.kind === 'project'\)[\s\S]*?onOpenProjects\(\)/);
  assert.match(bar, /if \(chip\.kind === 'agent'\)[\s\S]*?onAgentPress\(\)/);
  assert.match(bar, /if \(chip\.interactive\) onOpenModel\?\.\(\)/);

  const chat = source(CHAT_SRC);
  assert.match(chat, /onOpenProjects=\{\(\) => setProjectSheetOpen\(true\)\}/);
  assert.match(chat, /onOpenModel=\{onOpenModel\}/);
  assert.match(chat, /onAgentPress=\{openAgentSwitch\}/);
});

/* ----------------------- 6. keyboard lifts both the reserve and chrome */

test('the list reserve and the overlay dock both follow keyboardInset', () => {
  const base = transcriptBottomInset({ bandHeight: 130, keyboardInset: 0 });
  const up = transcriptBottomInset({ bandHeight: 130, keyboardInset: 336 });
  assert.equal(base, 130 + COMPOSER_TRANSCRIPT_GAP);
  assert.equal(up - base, 336);
  assert.equal(overlayBottomInset({ bandHeight: 130, keyboardInset: 0 }), 130 + COMPOSER_QUEUE_GAP);
  assert.equal(
    overlayBottomInset({ bandHeight: 130, keyboardInset: 336 }) -
      overlayBottomInset({ bandHeight: 130, keyboardInset: 0 }),
    336,
  );

  const chat = source(CHAT_SRC);
  assert.match(chat, /styles\.bottomBand, \{ bottom: keyboard\.inset \}/);
  assert.match(chat, /keyboardInset: keyboard\.inset/);
  assert.match(chat, /const listBottomInset = transcriptBottomInset\(\{/);
  assert.match(chat, /const overlayBottom = overlayBottomInset\(\{/);
});

/* --------------------------- 7. the reserve is the measured card height */

test('the list reserve comes from the measured band, never a literal', () => {
  const chat = source(CHAT_SRC);
  assert.match(chat, /const bandHeight = bottomHeight > 0 \? bottomHeight : composerHeight;/);
  assert.match(chat, /onLayout=\{onComposerLayout\}/);
  assert.match(chat, /setComposerHeight\(event\.nativeEvent\.layout\.height\)/);
  assert.match(chat, /onLayout=\{onBottomLayout\}/);
  // No hard-coded reserve in the list style.
  assert.doesNotMatch(chat, /listContainer:\s*\{[^}]*paddingTop:\s*\d/);
});

/* ------------------------- 8. card bottom gap includes insets.bottom */

test('the card bottom gap includes insets.bottom and is at least 10pt', () => {
  for (const safe of [0, 20, 34, 44, 50]) {
    const margin = composerBottomMargin({
      windowWidth: 390,
      safeAreaBottom: safe,
      keyboardVisible: false,
    });
    assert.equal(margin, Math.max(COMPOSER_BOTTOM_MIN_NARROW, safe + COMPOSER_BOTTOM_SAFE_EXTRA));
    assert.ok(margin >= 10, `bottom gap ${margin} < 10`);
  }
  assert.ok(COMPOSER_BOTTOM_MIN_WIDE >= 10);
  const chat = source(CHAT_SRC);
  assert.match(chat, /composerFrame\(\{[\s\S]*?safeAreaBottom: insets\.bottom/);
  assert.match(chat, /marginBottom: frame\.bottom/);
});

/* ------------------- 9. contentContainerStyle is driven by the variable */

test('the inverted list reserves that variable at its visual bottom', () => {
  const chat = source(CHAT_SRC);
  assert.match(chat, /contentContainerStyle=\{[\s\S]*?paddingTop: listBottomInset/);
  assert.match(chat, /\[styles\.listContainer, \{ paddingTop: listBottomInset \}\]/);
  // The empty state reserves it too, so the placeholder is not half-hidden.
  // T754（2026-12-12 口径修订）：本地数据加载不再画骨架，空正文区只剩一个
  // `emptyContainer`；底部预留不变（仍走 `{ paddingBottom: listBottomInset }`），
  // 断言对准「预留」而不是容器名。
  assert.match(chat, /styles\.emptyContainer,\s*\{ paddingBottom: listBottomInset \}/);
  assert.match(chat, /\{ paddingBottom: listBottomInset \}/);
  assert.doesNotMatch(chat, /paddingTop: (86|96|100|110|120|130)/);
});

/* --------------------- 10. jump button and toasts use the same variable */

test('the jump button and both toasts dock above the card with overlayBottom', () => {
  const chat = source(CHAT_SRC);
  assert.match(chat, /styles\.jumpWrap, \{ opacity: jumpOpacity, bottom: overlayBottom \}/);
  assert.match(chat, /style=\{\[styles\.toast, \{ bottom: overlayBottom \}\]\}/);
  assert.match(chat, /bottom: overlayBottom \+ \(queueNotice \? COPY_TOAST_LIFT : 0\)/);
  assert.match(
    chat,
    /const overlayBottom = overlayBottomInset\(\{ bandHeight, keyboardInset: keyboard\.inset \}\)/,
  );
});

/* --------------------------- 11. the design ladder (radii, padding) */

test('design ladder: 22 outer / 14 inner, 14/14/10 padding, 10 gap, 15.5/1.45 type', () => {
  assert.equal(COMPOSER_CARD_RADIUS, 22);
  assert.equal(COMPOSER_INNER_RADIUS, 14);
  assert.equal(COMPOSER_CARD_PAD_TOP, 14);
  assert.equal(COMPOSER_CARD_PAD_H, 14);
  assert.equal(COMPOSER_CARD_PAD_BOTTOM, 10);
  assert.equal(COMPOSER_CONTEXT_GAP, 10);
  assert.equal(COMPOSER_INPUT_FONT_SIZE, 15.5);
  assert.equal(COMPOSER_INPUT_LINE_RATIO, 1.45);
  // Send is a 32pt circle, so its radius is half the size (30–32 band).
  assert.ok(COMPOSER_SEND_SIZE >= 30 && COMPOSER_SEND_SIZE <= 32);
  assert.equal(COMPOSER_SEND_RADIUS, COMPOSER_SEND_SIZE / 2);

  const chat = source(CHAT_SRC);
  assert.match(chat, /borderRadius: COMPOSER_CARD_RADIUS/);
  assert.match(chat, /borderRadius: COMPOSER_INNER_RADIUS/);
  assert.match(chat, /paddingTop: COMPOSER_CARD_PAD_TOP/);
  assert.match(chat, /paddingBottom: COMPOSER_CONTEXT_GAP/);
  assert.match(chat, /fontSize: COMPOSER_INPUT_FONT_SIZE/);
  assert.match(chat, /lineHeight: COMPOSER_INPUT_LINE_HEIGHT/);
  // Placeholder ink is muted, not the body colour.
  assert.match(chat, /placeholderTextColor=\{colors\.muted\}/);
});

/* ------------------------------- 12. dark highlight + focus ring */

test('dark theme gets a top highlight; focus draws a 2pt ring with a reduceMotion fallback', () => {
  const chat = source(CHAT_SRC);
  // Dark-only 1px inner highlight (a shadow is invisible on pure black).
  assert.match(chat, /resolved === 'dark' \?[\s\S]*?testID="dock-highlight"/);
  assert.match(chat, /backgroundColor: 'rgba\(255,255,255,0\.06\)'/);

  // Focus ring: absolute (no layout shift), 2pt, indigo, 150ms fade.
  assert.equal(COMPOSER_FOCUS_RING, 2);
  assert.equal(COMPOSER_FOCUS_MS, 150);
  assert.match(chat, /testID="composer-focus-ring"/);
  assert.match(chat, /top: -COMPOSER_FOCUS_RING/);
  assert.match(chat, /borderWidth: COMPOSER_FOCUS_RING/);
  assert.match(chat, /borderColor: colors\.indigo/);
  assert.match(chat, /duration: COMPOSER_FOCUS_MS/);
  // reduceMotion: the same signal, set without any animation frame.
  assert.match(
    chat,
    /if \(reduceMotion\) \{\s*focusRing\.setValue\(target\);\s*return;\s*\}\s*Animated\.timing\(focusRing/,
  );
  // The ring never changes the card's own border width (that would reflow).
  assert.doesNotMatch(chat, /borderWidth: visual\.[\w.]*focus/i);
});

/* ------------------- 13. the standing label / hint line is gone */

test('the standing label/hint line is gone, with no blank placeholder', () => {
  const chat = source(CHAT_SRC);
  // Removed outright: no hint node, no label row, no label copy in the screen.
  assert.doesNotMatch(chat, /testID="composer-hint"/);
  assert.doesNotMatch(chat, /composer-label-row/);
  assert.doesNotMatch(chat, /composerLabelKey/);
  assert.doesNotMatch(chat, /styles\.labelRow/);
  assert.doesNotMatch(chat, /composerRowLayout/);
  // The controls that shared that row moved into the input row, in order:
  // attach → input → priority → send. Nothing was dropped, only re-homed.
  const attach = chat.indexOf('testID="composer-attach"');
  const input = chat.indexOf('testID="composer-input"');
  const priority = chat.indexOf('testID="composer-priority-send"');
  const send = chat.indexOf('testID="composer-send"');
  assert.ok(attach > 0 && attach < input && input < priority && priority < send);
  // The row is one measured line, so the card lost the 18pt + 2pt label row.
});

/* ---------------- 14. the steer hint lives in the context row */

test('the steer hint only appears while a turn runs with a draft', () => {
  // Pure ladder: idle / focus / typing paint nothing.
  assert.equal(composerHintKey({}), null);
  assert.equal(composerHintKey({ hasText: true }), null);
  assert.equal(composerHintKey({ focused: true }), null);
  // Running: steer copy with a draft and the capability; stop copy otherwise.
  assert.equal(composerHintKey({ running: true, hasText: true, steer: true }), 'mobile.steer.hint');
  assert.equal(composerHintKey({ running: true, hasText: true }), 'mobile.composer.hint.stop');

  const chat = source(CHAT_SRC);
  // The screen gates it on `running && hasDraft`, then feeds the context row.
  // 2026-12-08: an agent that cannot steer (opencode / workbuddy) gets the
  // 「该 agent 不支持运行中插话 · 发送将排队」line for the whole running turn —
  // no draft needed, because it explains the *tap* before it happens.
  assert.match(
    chat,
    /const steerHint =\s*\n\s*running && hasDraft\s*\n\s*\? composerHintKey\(\{ \.\.\.composerInput, steerUnavailable \}\)/,
  );
  assert.match(chat, /: running && steerUnavailable\s*\n\s*\? 'mobile\.steer\.unavailableHint'/);
  assert.match(chat, /const steerUnavailable = canSteerDaemon && !canSteer && canQueue;/);
  assert.match(chat, /hint=\{steerHint \? t\(steerHint\) : null\}/);
  // Rendered at the tail of the context row, after the scrollable chips.
  const bar = source(BAR_SRC);
  const tail = bar.indexOf('testID="context-steer-hint"');
  assert.ok(tail > bar.indexOf('</ScrollView>'), 'hint sits after the chip scroller');
  assert.match(bar, /fontSize: 11/);
  assert.match(bar, /color: colors\.muted/);
  // It is optional: no hint ⇒ no element (no reserved row).
  assert.match(bar, /\{hint \? \(/);
});

/* --------------------------------- 15. the placeholder is short */

test('placeholder is `问点什么…` / `Ask anything…`; the offline copy stays', () => {
  setLang('zh');
  assert.equal(t('mobile.chat.input'), '问点什么…');
  assert.equal(t('mobile.chat.inputOffline'), '连接就绪后可发送');
  setLang('en');
  assert.equal(t('mobile.chat.input'), 'Ask anything…');
  assert.equal(t('mobile.chat.inputOffline'), 'You can send once connected');
  setLang('zh');
  const chat = source(CHAT_SRC);
  assert.match(
    chat,
    /placeholder=\{ready \? t\('mobile\.chat\.input'\) : t\('mobile\.chat\.inputOffline'\)\}/,
  );
});

/* --------------------- 16. the hint i18n keys were cleaned up */

test('orphan hint/label keys are gone; the stop + steer copy is kept', () => {
  assert.equal(MESSAGES['mobile.composer.hint.send'], undefined);
  assert.equal(MESSAGES['mobile.composer.hint.sendCompact'], undefined);
  assert.equal(MESSAGES['mobile.composer.label'], undefined);
  assert.equal(MESSAGES['mobile.composer.label.typing'], undefined);
  assert.equal(MESSAGES['mobile.composer.label.offline'], undefined);
  // The attach button lost its `图片` caption too (icon-only now).
  assert.equal(MESSAGES['mobile.upload.addShort'], undefined);
  // Still used: the abort copy (no `prompt.steer`) and the steer sentence.
  assert.equal(MESSAGES['mobile.composer.hint.stop'].zh, '⏎ 停止');
  assert.equal(MESSAGES['mobile.composer.hint.stop'].en, '⏎ stop');
  assert.equal(MESSAGES['mobile.steer.hint'].zh, '⏎ 插话 · 长按 排队');
  assert.equal(MESSAGES['mobile.steer.hint'].en, '⏎ steer · hold to queue');
});
