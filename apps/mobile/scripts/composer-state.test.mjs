#!/usr/bin/env node
/**
 * Composer frame + state ladder (pure, no device, no Jest).
 *
 *   node apps/mobile/scripts/composer-state.test.mjs
 *
 * Pins the app side of `docs/brand/COMPOSER.md`:
 *
 *   src/composer/state.ts       — idle → focus → has-text → running → offline:
 *                                 rail visible/lit/pulse/faint, bottom brand,
 *                                 send tone (dim / filled / stop), label copy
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
  composerLabelKey,
  composerHintKey,
  railTarget,
  REDUCED_MOTION_RAIL_OPACITY,
} = await import(pathToFileURL(path.join(outDir, 'composer', 'state.js')).href);

const {
  COMPOSER_LABEL_HEIGHT,
  COMPOSER_PAD_LEFT,
  COMPOSER_PAD_RIGHT,
  COMPOSER_RAIL_WIDTH,
  COMPOSER_SEND_SIZE,
  COMPOSER_INPUT_MIN_WIDTH,
  COMPOSER_FULL_HINT_MIN_WIDTH,
  composerRowLayout,
  composerGutter,
} = await import(pathToFileURL(path.join(outDir, 'composer', 'row-layout.js')).href);

const { setLang, t, MESSAGES } = await import(
  pathToFileURL(path.join(outDir, 'i18n.js')).href
);

// ------------------------------------------------------------- state ladder

test('idle: rail hidden, edge bottom, dim send, label 输入', () => {
  const input = { offline: false, running: false, hasText: false, focused: false };
  assert.equal(composerState(input), 'idle');
  const visual = composerVisual(input);
  assert.equal(visual.railVisible, false);
  assert.equal(visual.railActive, false);
  assert.equal(visual.railPulse, false);
  assert.equal(visual.railFaint, false);
  assert.equal(visual.bottomBrand, false);
  assert.equal(visual.tone, 'dim');
  assert.equal(visual.primary, 'send');
  assert.equal(railTarget(input), 0);
  assert.equal(composerLabelKey(input), 'mobile.composer.label');
});

test('focus: rail lit (but no pulse), brand bottom, label 输入中', () => {
  const input = { focused: true };
  assert.equal(composerState(input), 'focus');
  const visual = composerVisual(input);
  assert.equal(visual.railVisible, true);
  assert.equal(visual.railActive, true);
  assert.equal(visual.railPulse, false);
  assert.equal(visual.bottomBrand, true);
  assert.equal(visual.tone, 'dim'); // empty draft keeps the outline
  assert.equal(railTarget(input), 1);
  assert.equal(composerLabelKey(input), 'mobile.composer.label.typing');
});

test('has text: send becomes a filled brand badge, rail stays lit', () => {
  const input = { hasText: true, focused: true, sendable: true };
  assert.equal(composerState(input), 'has-text');
  const visual = composerVisual(input);
  assert.equal(visual.tone, 'filled');
  assert.equal(visual.primary, 'send');
  assert.equal(visual.railActive, true);
  // A draft that cannot be sent keeps the dim outline: never a false promise.
  assert.equal(composerVisual({ hasText: true, sendable: false }).tone, 'dim');
});

test('running: send becomes the filled stop square, rail pulses 1.2s', () => {
  const input = { running: true, hasText: true, sendable: true };
  assert.equal(composerState(input), 'running');
  const visual = composerVisual(input);
  assert.equal(visual.tone, 'stop');
  assert.equal(visual.primary, 'stop');
  assert.equal(visual.railPulse, true);
  assert.equal(visual.railActive, true);
  assert.equal(visual.bottomBrand, true);
  // Running wins over a draft: one filled slot, and it is stop.
  assert.equal(composerVisual({ running: true, focused: true }).tone, 'stop');
});

test('offline: wins over everything, rail faint, no key hint', () => {
  const input = { offline: true, running: true, hasText: true, focused: true };
  assert.equal(composerState(input), 'offline');
  const visual = composerVisual(input);
  assert.equal(visual.railVisible, true);
  assert.equal(visual.railActive, false);
  assert.equal(visual.railFaint, true);
  assert.equal(visual.railPulse, false);
  assert.equal(visual.bottomBrand, false);
  assert.equal(visual.tone, 'dim');
  assert.equal(visual.disabled, true);
  assert.equal(railTarget(input), 1); // stays on screen, just quiet
  assert.equal(composerLabelKey(input), 'mobile.composer.label.offline');
  assert.equal(composerHintKey(input, false), null);
});

test('hint mirrors the phone: `⏎ 发送` wide, bare `⏎` at 390, `■ 停止` running', () => {
  assert.equal(composerHintKey({}, false), 'mobile.composer.hint.send');
  assert.equal(composerHintKey({}, true), 'mobile.composer.hint.sendCompact');
  assert.equal(composerHintKey({ running: true }, false), 'mobile.composer.hint.stop');
});

test('reduced motion keeps the doc 70% freeze point', () => {
  assert.equal(REDUCED_MOTION_RAIL_OPACITY, 0.7);
});

// ------------------------------------------------------------- row geometry

test('390pt phone: label row + 3px rail + 32pt send all fit with room for input', () => {
  const layout = composerRowLayout(390);
  // 390 − 2×12 gutter − 12 − 12 padding − 12 prompt − 6 gap − 8 gap − 32 send.
  assert.equal(layout.cardWidth, 390 - composerGutter(390) * 2);
  assert.equal(
    layout.inputWidth,
    390 - composerGutter(390) * 2 - COMPOSER_PAD_LEFT - COMPOSER_PAD_RIGHT - 12 - 6 - 8 - 32,
  );
  assert.ok(layout.inputWidth >= COMPOSER_INPUT_MIN_WIDTH, `input ${layout.inputWidth}`);
  assert.equal(layout.fits, true);
  // Phone keeps only `⏎` so the right cluster never wraps.
  assert.equal(layout.compactHint, true);
  // The label row is part of the measured composer band, not an overlay.
  assert.equal(COMPOSER_LABEL_HEIGHT, 18);
  assert.equal(COMPOSER_RAIL_WIDTH, 3);
  assert.equal(COMPOSER_SEND_SIZE, 32);
});

test('430 / 834 keep `⏎ 发送`; 320 still fits the 120pt input floor', () => {
  assert.equal(composerRowLayout(430).compactHint, false);
  assert.equal(composerRowLayout(834).compactHint, false);
  assert.equal(COMPOSER_FULL_HINT_MIN_WIDTH, 420);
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
    'mobile.composer.label',
    'mobile.composer.label.typing',
    'mobile.composer.label.offline',
    'mobile.composer.hint.send',
    'mobile.composer.hint.sendCompact',
    'mobile.composer.hint.stop',
    'mobile.composer.input.label',
    'mobile.chat.input',
  ];
  for (const key of keys) {
    assert.ok(MESSAGES[key], `missing key ${key}`);
    assert.ok(MESSAGES[key].zh.length > 0, `${key} zh empty`);
    assert.ok(MESSAGES[key].en.length > 0, `${key} en empty`);
  }

  setLang('zh');
  assert.equal(t('mobile.composer.label'), '输入');
  assert.equal(t('mobile.composer.label.typing'), '输入中');
  assert.equal(t('mobile.composer.hint.sendCompact'), '⏎');
  assert.equal(t('mobile.chat.input'), '问点什么…（ / 命令 · @ 上下文 ）');

  setLang('en');
  assert.equal(t('mobile.composer.label.typing'), 'Typing');
  assert.equal(t('mobile.chat.input'), 'Ask anything… ( / commands · @ context )');
  setLang('zh');
});
