#!/usr/bin/env node
/**
 * Keyboard inset unit test (pure math, no device, no Jest).
 *
 *   node apps/mobile/scripts/keyboard-inset.test.mjs
 *
 * The bug this pins (iPhone, iOS 27, Expo Go, 2026-12-02): the chat composer sat
 * ~120pt under the software keyboard because `KeyboardAvoidingView` subtracts
 * the keyboard top from its *own* frame, which starts below the connection bar.
 * `src/keyboard/inset.ts` instead derives the overlap from the keyboard frame
 * and the window height, and must:
 *
 *   1. return the full keyboard height for a docked keyboard;
 *   2. return 0 when hidden (height 0 or the keyboard is slid off screen);
 *   3. return 0 for a floating / undocked iPad keyboard (gap under it);
 *   4. follow the window height after rotation (portrait ↔ landscape);
 *   5. clamp nonsense frames instead of producing negative padding;
 *   6. agree with `isKeyboardDocked` on what counts as docked.
 *
 * The module is compiled with the workspace `tsc` and imported, so the test sees
 * the same code the screens use.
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-keyboard-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/keyboard/inset.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    path.join(appRoot, 'src/keyboard'),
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

const { keyboardInset, isKeyboardDocked } = await import(
  pathToFileURL(path.join(outDir, 'inset.js')).href
);

/** iPhone 18 Pro: 440 x 956pt. Latin keyboard is ~381pt tall. */
const IPHONE = { windowHeight: 956, keyboardHeight: 381 };
const iphoneKeyboard = (screenY, height = IPHONE.keyboardHeight) => ({ screenY, height });

test('docked keyboard → full keyboard height', () => {
  const frame = iphoneKeyboard(IPHONE.windowHeight - IPHONE.keyboardHeight);
  assert.equal(keyboardInset({ frame, windowHeight: IPHONE.windowHeight }), 381);
  assert.equal(isKeyboardDocked(frame, IPHONE.windowHeight), true);
});

test('hidden keyboard (height 0) → 0', () => {
  assert.equal(
    keyboardInset({ frame: { screenY: IPHONE.windowHeight, height: 0 }, windowHeight: 956 }),
    0,
  );
});

test('hide animation frame (keyboard slid below the window) → 0', () => {
  const frame = iphoneKeyboard(IPHONE.windowHeight + 40);
  assert.equal(keyboardInset({ frame, windowHeight: IPHONE.windowHeight }), 0);
  assert.equal(isKeyboardDocked(frame, IPHONE.windowHeight), false);
});

test('no frame (keyboard never observed) → 0', () => {
  assert.equal(keyboardInset({ frame: null, windowHeight: IPHONE.windowHeight }), 0);
});

test('iPad floating keyboard (gap under it) must not add padding', () => {
  const frame = { screenY: 300, height: 320 };
  assert.equal(keyboardInset({ frame, windowHeight: 1024 }), 0);
  assert.equal(isKeyboardDocked(frame, 1024), false);
});

test('iPad floating keyboard dragged to the bottom edge counts as docked', () => {
  const frame = { screenY: 704, height: 320 };
  assert.equal(keyboardInset({ frame, windowHeight: 1024 }), 320);
  assert.equal(isKeyboardDocked(frame, 1024), true);
});

test('rotation: the same frame is measured against the new window height', () => {
  // Landscape: 956 x 440pt window, keyboard 320pt tall and docked.
  const landscape = { screenY: 120, height: 320 };
  assert.equal(keyboardInset({ frame: landscape, windowHeight: 440 }), 320);
  // Portrait frame re-used after rotating back is off-screen → 0, not a guess.
  assert.equal(keyboardInset({ frame: iphoneKeyboard(575), windowHeight: 440 }), 0);
});

test('iPad Pro 13" landscape: docked keyboard lifts the composer by its full height', () => {
  // 1366 x 1024pt window; iPadOS landscape keyboard with the shortcut bar.
  const frame = { screenY: 1024 - 478, height: 478 };
  assert.equal(keyboardInset({ frame, windowHeight: 1024 }), 478);
  assert.equal(isKeyboardDocked(frame, 1024), true);
});

test('iPad Pro 13" landscape: floating keyboard adds no padding at all', () => {
  const floating = { screenY: 210, height: 320 };
  assert.equal(keyboardInset({ frame: floating, windowHeight: 1024 }), 0);
  assert.equal(isKeyboardDocked(floating, 1024), false);
});

test('iPad split view (narrow window): landscape keyboard still adds up', () => {
  // 390 x 507pt pane, keyboard 291pt tall, docked.
  const frame = { screenY: 507 - 291, height: 291 };
  assert.equal(keyboardInset({ frame, windowHeight: 507 }), 291);
});

test('rotated keyboard with a suggestion bar is fully accounted for', () => {
  const frame = { screenY: 90, height: 350 };
  assert.equal(keyboardInset({ frame, windowHeight: 440 }), 350);
});

test('tolerates 1pt of rounding but not a real gap', () => {
  const nearlyDocked = { screenY: 575, height: 380 }; // 955 vs 956
  assert.equal(keyboardInset({ frame: nearlyDocked, windowHeight: 956 }), 381);
  const floatingBy8 = { screenY: 575, height: 372 }; // 947, 9pt gap
  assert.equal(keyboardInset({ frame: floatingBy8, windowHeight: 956 }), 0);
});

test('clamps garbage frames instead of returning negative padding', () => {
  assert.equal(keyboardInset({ frame: { screenY: -20, height: 400 }, windowHeight: 0 }), 0);
  assert.equal(
    keyboardInset({ frame: { screenY: Number.NaN, height: 400 }, windowHeight: 956 }),
    0,
  );
  // Keyboard top above the window top: clamp to the full window height.
  assert.equal(keyboardInset({ frame: { screenY: -20, height: 1400 }, windowHeight: 956 }), 956);
});
