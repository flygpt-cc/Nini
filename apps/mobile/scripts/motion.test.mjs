#!/usr/bin/env node
/**
 * "Running" must read as running, on every surface that shows it.
 *
 *   node apps/mobile/scripts/motion.test.mjs
 *
 * The phone used to paint a live turn in static grey text — `N 进行中` was the
 * `warn` tone and did not move, so it looked nearly identical to `N 次工具调用`.
 * Design §4 says `running` → **brand/indigo**, `waiting` → faint, `failed` →
 * error, and the user asked for it out loud: 「进行中的标记各端能通过动效和突出
 * 颜色，凸显出来吗」.
 *
 * One component owns the mark (`src/components/RunningMark.tsx`); these tests
 * pin that the five surfaces use *it* (not five bespoke spinners), that motion
 * is real but optional, and that the colours did not drift:
 *
 *   1. ToolRunRow / SubagentRow / BackgroundRow / RunningPill / SteerChip all
 *      import `RunningMark` and render it under their running condition;
 *   2. the mark follows OS "reduce motion" (`isReduceMotionEnabled` +
 *      `reduceMotionChanged`) — animated only when motion is allowed;
 *   3. `chat.tools.active` is no longer `'warn'` (it is `brand`);
 *   4. `failed` / `denied` still use the error tone (anti-regression);
 *   5. `block.running === 0` renders no mark at all.
 *
 * Source assertions, not rendering: the phone has no RN renderer in node, and a
 * shallow render would pass with a `View` that never animates. The animated
 * component itself is checked line by line instead.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');

const source = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

const MARK = 'src/components/RunningMark.tsx';

/* -------------------------------------------------------- 1. one mark, 5 uses */

test('ToolRunRow: `N 进行中` renders the shared running mark', () => {
  const src = source('src/components/ToolRunRow.tsx');
  assert.match(src, /import \{ RunningMark(, runningTextColor)? \} from '\.\/RunningMark';/);
  assert.match(src, /segment\.key === 'chat\.tools\.active'/);
  assert.match(src, /running \? <RunningMark/);
});

test('SubagentRow: `⇉ … · M 运行中` renders the mark when running > 0', () => {
  const src = source('src/components/SubagentRow.tsx');
  assert.match(src, /from '\.\/RunningMark';/);
  assert.match(src, /block\.running > 0 \? <RunningMark \/> : null/);
});

test('BackgroundRow: `▣ … · M 运行中` renders the mark when running > 0', () => {
  const src = source('src/components/BackgroundRow.tsx');
  assert.match(src, /from '\.\/RunningMark';/);
  assert.match(src, /block\.running > 0 \? <RunningMark \/> : null/);
});

test('T1382: the header Stop mark is gone; RunningPill carries the live-turn mark', () => {
  const src = source('src/screens/ChatScreen.tsx');
  // No header Stop button and no RunningMark import in the screen.
  assert.doesNotMatch(src, /\{running && !readOnly \? \(/);
  assert.doesNotMatch(src, /styles\.stopLabel|<RunningMark/);
  // The floating pill takes `running` and renders the shared breathing mark.
  assert.match(src, /<RunningPill[\s\S]{0,160}running=\{running\}/);
  const pill = source('src/components/RunningPill.tsx');
  assert.match(pill, /import \{ RunningMark, useReduceMotion \} from '\.\/RunningMark';/);
  assert.match(pill, /const visible = running \|\| subagents \+ jobs > 0;/);
  assert.match(pill, /running \? \([\s\S]{0,160}<RunningMark \/>/);
});

test('SteerChip: a pending / inflight chip renders the mark', () => {
  const src = source('src/components/SteerChip.tsx');
  assert.match(src, /import \{ RunningMark \} from '\.\/RunningMark';/);
  assert.match(src, /chipPendingVisible/);
  assert.match(src, /waiting \? <RunningMark \/> : null/);
});

test('no bespoke second marker: the shared component is the only ● animation', () => {
  for (const file of [
    'src/components/SubagentRow.tsx',
    'src/components/BackgroundRow.tsx',
    'src/components/SteerChip.tsx',
  ]) {
    assert.doesNotMatch(source(file), /Animated\.loop/, `${file} must not loop on its own`);
  }
  const mark = source(MARK);
  assert.match(mark, /RUNNING_GLYPH = '●'/);
  assert.match(mark, /Animated\.loop/);
});

/* ----------------------------------------------------- 2. reduce-motion branch */

test('the mark breathes for 1.2 s and stops dead under reduce motion', () => {
  const mark = source(MARK);
  // 1.2 s loop = two 600 ms halves (docs/brand/MOTION.md).
  assert.match(mark, /RUNNING_BREATH_MS = 600/);
  assert.match(mark, /RUNNING_BREATH_TROUGH = 0\.45/);
  // The OS setting is read and followed live.
  assert.match(mark, /AccessibilityInfo\.isReduceMotionEnabled\(\)/);
  assert.match(mark, /'reduceMotionChanged'/);
  assert.match(mark, /export function useReduceMotion\(\): boolean/);
  // Animated path is guarded: reduced ⇒ frozen, no loop.
  assert.match(
    mark,
    /if \(reduceMotion\) \{[\s\S]{0,200}opacity\.setValue\(REDUCED_MOTION_OPACITY\);/,
  );
  assert.match(mark, /\}, \[reduceMotion, opacity, delayMs\]\);/);
  // Colour survives: the dot is painted in the palette's indigo either way.
  assert.match(mark, /color: color \?\? colors\.indigo/);
});

test('ChatScreen keeps its own reduce-motion gate for the composer border', () => {
  const src = source('src/screens/ChatScreen.tsx');
  assert.match(src, /isReduceMotionEnabled/);
  // Both halves snap: the colour swap and the running glow stop dead.
  assert.match(
    src,
    /if \(reduceMotion\) \{\s*borderTone\.setValue\(borderToneIndex\);[\s\S]{0,1500}borderGlow\.setValue\(COMPOSER_BORDER_GLOW\.rest\);/,
  );
});

/* ------------------------------------------------------------ 3. active tone */

test('chat.tools.active is brand, never the warning tone', () => {
  const src = source('src/components/ToolRunRow.tsx');
  assert.match(src, /'chat\.tools\.active': 'brand'/);
  assert.doesNotMatch(src, /'chat\.tools\.active': 'warn'/);
  assert.match(src, /chat\.tools\.active[^\n]*\n?/);
  // Brand resolves through the palette, not a new literal.
  assert.match(src, /if \(tone === 'brand'\) return runningTextColor\(colors\);/);
  const mark = source(MARK);
  assert.match(
    mark,
    /export function runningTextColor\(colors: Palette\): string \{[\s\S]{0,80}colors\.indigoText/,
  );
});

test('no hard-coded colour sneaks in: the mark uses palette tokens only', () => {
  for (const file of [
    MARK,
    'src/components/ToolRunRow.tsx',
    'src/components/SubagentRow.tsx',
    'src/components/BackgroundRow.tsx',
    'src/components/SteerChip.tsx',
  ]) {
    assert.doesNotMatch(source(file), /#[0-9a-fA-F]{3,6}\b/, `${file} must not inline hex`);
  }
});

/* -------------------------------------------------- 4. error tone anti-regress */

test('failed / denied still read as errors', () => {
  const tools = source('src/components/ToolRunRow.tsx');
  assert.match(tools, /'chat\.tools\.failed': 'error'/);
  assert.match(tools, /'chat\.tools\.denied': 'error'/);
  assert.match(tools, /if \(tone === 'error'\) return colors\.error;/);
  // A failed steer chip is still the error colour (it is a failure, not motion).
  const chip = source('src/components/SteerChip.tsx');
  assert.match(chip, /tone === 'failed'[\s\S]{0,40}colors\.error/);
});

/* ------------------------------------------------ 5. zero running ⇒ no mark */

test('background / subagent rows render no mark when nothing runs', () => {
  for (const file of ['src/components/BackgroundRow.tsx', 'src/components/SubagentRow.tsx']) {
    const src = source(file);
    // The mark sits behind a `> 0` guard, and every marker is conditional.
    assert.match(src, /block\.running > 0 \? <RunningMark \/> : null/);
    const marks = src.match(/<RunningMark \/>/g) ?? [];
    assert.equal(marks.length, 1, `${file}: exactly one mark, behind the guard`);
    assert.match(src, /block\.running > 0\s*\?\s*t\('mobile\.(background|subagents)\.tail'/);
  }
});

test('the mark is in the test chain', () => {
  const pkg = JSON.parse(source('package.json'));
  assert.match(pkg.scripts.test, /node scripts\/motion\.test\.mjs/);
});
