#!/usr/bin/env node
/**
 * Composer frame + state ladder (pure, no device, no Jest).
 *
 *   node apps/mobile/scripts/composer-state.test.mjs
 *
 * Pins the app side of `docs/brand/COMPOSER.md`:
 *
 *   src/composer/state.ts       — idle → focus → has-text → running → offline:
 *                                 one border (edge / brand / faint) + the
 *                                 running breath, send tone (dim / filled /
 *                                 stop), label copy
 *   src/composer/row-layout.ts  — the 390pt one-row budget (label row included)
 *                                 and the `⏎ 发送` → `⏎` collapse on phones
 *   src/i18n.ts                 — every new composer key exists in zh + en
 *
 * Both modules are React-free and `react-native`-free, so the workspace `tsc`
 * compiles exactly what `ChatScreen` imports.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-composer-state-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/composer/state.ts'),
    path.join(appRoot, 'src/composer/row-layout.ts'),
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
  composerState,
  composerVisual,
  composerBorderTone,
  composerHintKey,
  REDUCED_MOTION_OPACITY,
} = await import(pathToFileURL(path.join(outDir, 'composer', 'state.js')).href);

const {
  COMPOSER_ATTACH_WIDTH,
  COMPOSER_PAD_LEFT,
  COMPOSER_PAD_RIGHT,
  COMPOSER_PRIORITY_WIDTH,
  COMPOSER_ROW_GAP,
  COMPOSER_SEND_SIZE,
  COMPOSER_INPUT_MIN_WIDTH,
  composerRowLayout,
  composerGutter,
} = await import(pathToFileURL(path.join(outDir, 'composer', 'row-layout.js')).href);

const { setLang, t, MESSAGES } = await import(
  pathToFileURL(path.join(outDir, 'i18n.js')).href
);

// ------------------------------------------------------------- state ladder

test('idle: quiet edge border, no breath, dim send, label 输入', () => {
  const input = { offline: false, running: false, hasText: false, focused: false };
  assert.equal(composerState(input), 'idle');
  const visual = composerVisual(input);
  assert.equal(visual.border, 'edge');
  assert.equal(visual.borderActive, false);
  assert.equal(visual.borderBreathe, false);
  assert.equal(visual.tone, 'dim');
  assert.equal(visual.primary, 'send');
  assert.equal(composerBorderTone(input), 'edge');
});

test('focus: the whole border turns brand (but no breath), label 输入中', () => {
  const input = { focused: true };
  assert.equal(composerState(input), 'focus');
  const visual = composerVisual(input);
  assert.equal(visual.border, 'brand');
  assert.equal(visual.borderActive, true);
  assert.equal(visual.borderBreathe, false);
  assert.equal(visual.tone, 'dim'); // empty draft keeps the outline
  assert.equal(composerBorderTone(input), 'brand');
});

test('has text: send becomes a filled brand badge, border stays brand', () => {
  const input = { hasText: true, focused: true, sendable: true };
  assert.equal(composerState(input), 'has-text');
  const visual = composerVisual(input);
  assert.equal(visual.tone, 'filled');
  assert.equal(visual.primary, 'send');
  assert.equal(visual.border, 'brand');
  assert.equal(visual.borderActive, true);
  // A draft that cannot be sent keeps the dim outline: never a false promise.
  assert.equal(composerVisual({ hasText: true, sendable: false }).tone, 'dim');
});

test('running: send becomes the filled stop square, border breathes 2.4s', () => {
  const input = { running: true, hasText: true, sendable: true };
  assert.equal(composerState(input), 'running');
  const visual = composerVisual(input);
  assert.equal(visual.tone, 'stop');
  assert.equal(visual.primary, 'stop');
  assert.equal(visual.border, 'brand');
  assert.equal(visual.borderActive, true);
  assert.equal(visual.borderBreathe, true);
  // Running wins over a draft: one filled slot, and it is stop.
  assert.equal(composerVisual({ running: true, focused: true }).tone, 'stop');
});

test('offline: wins over everything, a faint border, no key hint', () => {
  const input = { offline: true, running: true, hasText: true, focused: true };
  assert.equal(composerState(input), 'offline');
  const visual = composerVisual(input);
  assert.equal(visual.border, 'faint');
  assert.equal(visual.borderActive, false);
  assert.equal(visual.borderBreathe, false);
  assert.equal(visual.tone, 'dim');
  assert.equal(visual.disabled, true);
  assert.equal(composerBorderTone(input), 'faint'); // dimmed edge, never an accent
  assert.equal(composerHintKey(input), null);
});

test('the only hint is a mid-turn one: nothing idle, stop/steer while running', () => {
  // No standing hint line any more (2026-12-07): idle / focus / typing paint
  // nothing at all, so the card is one line shorter.
  assert.equal(composerHintKey({}), null);
  assert.equal(composerHintKey({ hasText: true }), null);
  assert.equal(composerHintKey({ focused: true }), null);
  // Running keeps the truthful copy: steer when the wire supports it, else stop.
  assert.equal(composerHintKey({ running: true }), 'mobile.composer.hint.stop');
  assert.equal(
    composerHintKey({ running: true, hasText: true, steer: true }),
    'mobile.steer.hint',
  );
});

test('reduced motion keeps the doc 70% freeze point', () => {
  assert.equal(REDUCED_MOTION_OPACITY, 0.7);
});

// ------------------------------------------------------------- row geometry

test('390pt phone: one row (attach + input + priority + send) fits the input floor', () => {
  const layout = composerRowLayout(390);
  // 390 − 2×14 gutter − 14 − 14 padding − (28 attach + 8 + 28 priority + 8 + 32 send).
  assert.equal(layout.cardWidth, 390 - composerGutter(390) * 2);
  assert.equal(COMPOSER_ATTACH_WIDTH, 28);
  assert.equal(COMPOSER_PRIORITY_WIDTH, 28);
  assert.equal(COMPOSER_ROW_GAP, 8);
  assert.equal(
    layout.inputWidth,
    390 -
      composerGutter(390) * 2 -
      COMPOSER_PAD_LEFT -
      COMPOSER_PAD_RIGHT -
      COMPOSER_ATTACH_WIDTH -
      COMPOSER_ROW_GAP -
      COMPOSER_PRIORITY_WIDTH -
      COMPOSER_ROW_GAP -
      COMPOSER_SEND_SIZE,
  );
  assert.ok(layout.inputWidth >= COMPOSER_INPUT_MIN_WIDTH, `input ${layout.inputWidth}`);
  assert.equal(layout.fits, true);
  // The row is one measured line: the old label/hint row is gone, and there is
  // no rail left to reserve a column for.
  assert.equal('compactHint' in layout, false);
  assert.equal(COMPOSER_SEND_SIZE, 32);
});

test('320 still fits the 120pt input floor; wider panes hand the input more room', () => {
  for (const width of [320, 375, 390, 430, 834, 1024]) {
    const layout = composerRowLayout(width);
    assert.ok(layout.fits, `does not fit at ${width}: ${JSON.stringify(layout)}`);
    assert.ok(layout.inputWidth + layout.fixedWidth <= layout.contentWidth);
    assert.ok(layout.contentWidth <= width);
  }
  // Wider screens hand more room to the input, monotonically.
  assert.ok(composerRowLayout(834).inputWidth > composerRowLayout(390).inputWidth);
});

test('garbage widths degrade to 0, never NaN geometry', () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0]) {
    const layout = composerRowLayout(bad);
    for (const [key, value] of Object.entries(layout)) {
      if (typeof value === 'number') assert.ok(Number.isFinite(value), `${key} = ${value}`);
    }
    assert.equal(layout.fits, false);
    assert.ok(layout.inputWidth >= 0);
  }
});

// -------------------------------------------------------------------- copy

test('every composer key exists in Chinese and English', () => {
  const keys = [
    'mobile.composer.aria',
    'mobile.composer.hint.stop',
    'mobile.composer.input.label',
    'mobile.chat.input',
    'mobile.steer.hint',
  ];
  for (const key of keys) {
    assert.ok(MESSAGES[key], `missing key ${key}`);
    assert.ok(MESSAGES[key].zh.length > 0, `${key} zh empty`);
    assert.ok(MESSAGES[key].en.length > 0, `${key} en empty`);
  }

  setLang('zh');
  assert.equal(t('mobile.composer.hint.stop'), '⏎ 停止');
  assert.equal(t('mobile.steer.hint'), '⏎ 插话 · 长按 排队');
  assert.equal(t('mobile.chat.input'), '问点什么…');

  setLang('en');
  assert.equal(t('mobile.composer.hint.stop'), '⏎ stop');
  assert.equal(t('mobile.steer.hint'), '⏎ steer · hold to queue');
  assert.equal(t('mobile.chat.input'), 'Ask anything…');
  setLang('zh');
});
