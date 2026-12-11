#!/usr/bin/env node
/**
 * One indigo border instead of a left rail (2026-12-08).
 *
 *   node apps/mobile/scripts/composer-border.test.mjs
 *
 * `docs/brand/COMPOSER.md` §States used to describe a left rail on the input
 * card. All three clients now draw **one border around the whole card**:
 *
 *   idle / offline → a plain, dimmed edge
 *   focus / draft  → indigo
 *   running        → indigo + a 2.4s breath (iOS shadow, Android border alpha)
 *
 * The phone's border colour cross-fades over 160ms; `reduceMotion` snaps both
 * the colour and the breath. This file pins the React-side removal (no rail
 * view / no rail animation), the pure state → tone mapping, the two motion
 * contracts, that the old rail assertions were *rewritten* rather than deleted,
 * and the TUI's whole-box border (no column of `▌`/`│`).
 *
 * Source assertions + the compiled pure module; the phone has no RN renderer in
 * node, and a shallow render would pass with a `View` that never animates.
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
const cliRoot = path.join(repoRoot, 'apps', 'nini-cli');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-composer-border-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const source = (absolute) => readFileSync(absolute, 'utf8');
const appSource = (relative) => source(path.join(appRoot, relative));
const cliSource = (relative) => source(path.join(cliRoot, relative));

const CHAT = 'src/screens/ChatScreen.tsx';

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/composer/state.ts'),
    path.join(appRoot, 'src/composer/card-layout.ts'),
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

const { composerVisual, composerBorderTone, REDUCED_MOTION_OPACITY } = await import(
  pathToFileURL(path.join(outDir, 'composer', 'state.js')).href
);
const {
  COMPOSER_BORDER_MS,
  COMPOSER_BORDER_BREATH_MS,
  COMPOSER_BORDER_GLOW,
  COMPOSER_BORDER_ALPHA,
  COMPOSER_BORDER_GLOW_RADIUS,
  withAlpha,
} = await import(pathToFileURL(path.join(outDir, 'composer', 'card-layout.js')).href);

/* ------------------------------------------- 1. the rail is gone from ChatScreen */

test('ChatScreen draws no left rail: no railScale / railOpacity / rail view', () => {
  const chat = appSource(CHAT);
  assert.doesNotMatch(chat, /railScale/);
  assert.doesNotMatch(chat, /railOpacity/);
  assert.doesNotMatch(chat, /testID="composer-rail"/);
  assert.doesNotMatch(chat, /styles\.rail\b/);
  // …and no rail geometry is imported or left in the row solver any more.
  assert.doesNotMatch(chat, /COMPOSER_RAIL_(WIDTH|INSET_Y)/);
  const rowLayout = appSource('src/composer/row-layout.ts');
  assert.doesNotMatch(rowLayout, /COMPOSER_RAIL_(WIDTH|INSET_Y)/);
});

/* ------------------------------- 2. border colour mapping per state (pure) */

test('one border tone per state: idle edge, focus/draft/running brand, offline faint', () => {
  assert.equal(composerBorderTone({}), 'edge');
  assert.equal(composerBorderTone({ focused: true }), 'brand');
  assert.equal(composerBorderTone({ hasText: true }), 'brand');
  assert.equal(composerBorderTone({ running: true }), 'brand');
  assert.equal(composerBorderTone({ offline: true }), 'faint');
  // Offline wins over a live turn: never promise indigo while the socket is down.
  assert.equal(composerBorderTone({ offline: true, running: true, focused: true }), 'faint');
  // The visual carries the breathe flag only while a turn runs.
  assert.equal(composerVisual({ running: true }).borderBreathe, true);
  assert.equal(composerVisual({ focused: true }).borderBreathe, false);
  // The screen maps the three tones onto palette tokens, all four sides.
  const chat = appSource(CHAT);
  assert.match(
    chat,
    /outputRange: \[colors\.line, colors\.indigo, colors\.faint\]/,
  );
  assert.match(chat, /borderColor: dockBorderColor/);
});

/* ----------------------------------- 3. 160 ms colour cross-fade, JS driver */

test('the border colour cross-fades over 160 ms on the JS driver (not native)', () => {
  assert.equal(COMPOSER_BORDER_MS, 160);
  const chat = appSource(CHAT);
  assert.match(
    chat,
    /duration: COMPOSER_BORDER_MS,\s*useNativeDriver: false,[\s\S]{0,40}\.start\(\);/,
  );
  // The running breath is a colour / shadow too, never a native transform.
  assert.doesNotMatch(chat, /toValue: COMPOSER_BORDER_GLOW\.(min|max),\s*duration: half,\s*useNativeDriver: true/);
  // 2.4 s breath, split into two even halves.
  assert.equal(COMPOSER_BORDER_BREATH_MS, 2400);
  assert.equal(COMPOSER_BORDER_BREATH_MS / 2, 1200);
  assert.match(chat, /const half = COMPOSER_BORDER_BREATH_MS \/ 2;/);
  // iOS rides it on shadowOpacity 0.10 ↔ 0.24; Android breathes border alpha.
  assert.deepEqual(COMPOSER_BORDER_GLOW, { min: 0.1, max: 0.24, rest: 0.17 });
  assert.equal(COMPOSER_BORDER_GLOW_RADIUS, 16);
  assert.deepEqual(COMPOSER_BORDER_ALPHA, { min: 0.72, max: 1 });
  assert.match(chat, /shadowOpacity: borderGlow/);
  assert.match(chat, /const dockBorderColor =\s*Platform\.OS === 'android' && visual\.borderBreathe \? androidBorder/);
  assert.equal(withAlpha('#5B5BF5', 0.72), 'rgba(91, 91, 245, 0.72)');
  assert.equal(withAlpha('#4B4BE0', 1), 'rgba(75, 75, 224, 1)');
});

/* -------------------------------------- 4. reduceMotion: border + glow static */

test('reduceMotion snaps both the border swap and the glow (no frames)', () => {
  assert.equal(REDUCED_MOTION_OPACITY, 0.7);
  const chat = appSource(CHAT);
  // Colour: set the tone index and return — no timing call on this path.
  assert.match(chat, /if \(reduceMotion\) \{\s*borderTone\.setValue\(borderToneIndex\);\s*return;\s*\}/);
  // Breath: park it at the doc's static value, still no loop.
  assert.match(chat, /if \(reduceMotion\) \{\s*borderGlow\.setValue\(COMPOSER_BORDER_GLOW\.rest\);\s*return;\s*\}/);
  // The OS signal is read live, as before.
  assert.match(chat, /AccessibilityInfo\.isReduceMotionEnabled\(\)/);
  assert.match(chat, /'reduceMotionChanged'/);
});

/* --------------------- 5. the old rail tests were rewritten, not deleted */

test('the composer-state suite asserts the border now (rail cases rewritten)', () => {
  const suite = appSource('scripts/composer-state.test.mjs');
  // The five ladder cases are all still there, by name-of-state.
  for (const label of [
    "test('idle: quiet edge border",
    "test('focus: the whole border turns brand",
    "test('has text: send becomes a filled brand badge, border stays brand",
    "test('running: send becomes the filled stop square, border breathes",
    "test('offline: wins over everything, a faint border",
  ]) {
    assert.ok(suite.includes(label), `missing rewritten case: ${label}`);
  }
  // No rail field survives in the assertions themselves (comments may mention it).
  assert.doesNotMatch(suite, /visual\.rail/);
  assert.doesNotMatch(suite, /railTarget/);
  assert.doesNotMatch(suite, /REDUCED_MOTION_RAIL_OPACITY/);
  assert.match(suite, /assert\.equal\(visual\.border, 'brand'\)/);
});

/* ------------------------------------- 6. the TUI draws a whole-box border */

test('TUI: PromptArea is a floating rounded card, with no rail column', () => {
  const widgets = cliSource('nini_cli/tui/widgets.py');
  const start = widgets.indexOf('class PromptArea(');
  assert.ok(start > 0, 'PromptArea not found');
  const end = widgets.indexOf('\nclass ', start + 1);
  const prompt = widgets.slice(start, end > 0 ? end : undefined);
  const css = prompt.slice(prompt.indexOf('DEFAULT_CSS'), prompt.indexOf('def __init__'));
  const tcss = cliSource('nini_cli/tui/app.tcss');

  for (const block of [css, tcss]) {
    // A card, not a bottom rule: rounded on all four sides, on a lifted plate,
    // page on every side (2 columns, 1 row) and 1 column of inner padding.
    assert.match(block, /border: round \$nini-edge;/);
    assert.match(block, /background: \$nini-overlay;/);
    assert.match(block, /margin: 1 2 1 2;/);
    assert.match(block, /padding: 0 1;/);
    assert.doesNotMatch(block, /border-bottom:/);
    assert.match(block, /PromptArea:focus \{\s*border: round \$nini-brand;/);
    // Running keeps the brand card even when the prompt is not focused, and it
    // is static — a terminal has no breathing border.
    assert.match(block, /PromptArea\.running \{\s*border: round \$nini-brand;/);
    assert.doesNotMatch(block, /animation|transition/i);
    // Offline is a dimmed edge, and it wins over focus.
    assert.match(block, /PromptArea\.offline \{\s*border: round \$nini-faint;/);
  }
  // The hint row lines up with the card's text column (margin 2 + border 1).
  assert.match(tcss, /#hint \{[\s\S]{0,160}padding: 0 3;/);
  // No rail glyph / vertical-bar column in the composer component at all.
  assert.doesNotMatch(prompt, /▌/);
  assert.doesNotMatch(prompt, /│/);

  // The widget turns live state into those two classes…
  assert.match(prompt, /running = bool\(running\) and not offline/);
  assert.match(prompt, /self\.set_class\(running, "running"\)/);
  assert.match(prompt, /self\.set_class\(offline, "offline"\)/);
  // …and the app feeds it the turn + socket state on every refresh.
  const app = cliSource('nini_cli/tui/app.py');
  assert.match(app, /self\.prompt\.set_chrome\(/);
  assert.match(app, /_sync_prompt_chrome/);
  assert.match(app, /offline=self\.connection == "disconnected"/);

  // motion.py marks the rail animation as deleted, not ported.
  const motion = cliSource('nini_cli/tui/motion.py');
  assert.match(motion, /rail/i);
  assert.match(motion, /deleted|no composer animation|not ported/i);
});
