#!/usr/bin/env node
/**
 * Edge-swipe-back rules (`src/layout/swipe-back.ts`).
 *
 *   node apps/mobile/scripts/swipe-back.test.mjs
 *
 * The component animation needs a simulator, but the decisions are pure:
 * where the gesture may start, when it is horizontal, and what release means.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, '..', 'src');

const {
  BACK_DX,
  BACK_VX,
  EDGE_WIDTH,
  FREE_TRAVEL_RATIO,
  START_DX,
  isBackRelease,
  resistOffset,
  shouldStartSwipe,
} = await import(pathToFileURL(path.join(srcDir, 'layout', 'swipe-back.ts')).href);

test('left edge + horizontal wins; elsewhere loses', () => {
  assert.equal(EDGE_WIDTH, 24);
  assert.equal(shouldStartSwipe(4, 40, 5), true);
  assert.equal(shouldStartSwipe(24, 40, 5), true, 'the edge is inclusive');
  // Not at the edge: a horizontal list / code block keeps the gesture.
  assert.equal(shouldStartSwipe(25, 80, 2), false);
  assert.equal(shouldStartSwipe(200, 80, 2), false);
  // Vertical scroll never gets captured.
  assert.equal(shouldStartSwipe(6, 20, 20), false);
  // The horizontal must beat the vertical by 1.5×.
  assert.equal(shouldStartSwipe(6, 30, 19), true);
  assert.equal(shouldStartSwipe(6, 30, 21), false);
  // A tap / a tiny jitter is not a gesture.
  assert.equal(shouldStartSwipe(6, START_DX, 0), false);
  assert.equal(shouldStartSwipe(6, START_DX + 1, 0), true);
  // An unexplained `enabled=false` mount must never start.
  assert.equal(shouldStartSwipe(2, 120, 4, false), false);
  // Totality: NaN from a cancelled gesture is not a swipe.
  assert.equal(shouldStartSwipe(Number.NaN, 40, 0), false);
  assert.equal(shouldStartSwipe(4, Number.NaN, 0), false);
});

test('release commits at 70pt or 0.4 velocity, both sides of the line', () => {
  assert.equal(BACK_DX, 70);
  assert.equal(BACK_VX, 0.4);
  assert.equal(isBackRelease(69, 0), false);
  assert.equal(isBackRelease(70, 0), false, 'strict greater-than');
  assert.equal(isBackRelease(71, 0), true);
  assert.equal(isBackRelease(10, 0.39), false);
  assert.equal(isBackRelease(10, 0.4), false);
  assert.equal(isBackRelease(10, 0.41), true);
  assert.equal(isBackRelease(Number.NaN, 0.9), false);
});

test('content follows the finger then dampens past 30% of the width', () => {
  const width = 390;
  const free = width * FREE_TRAVEL_RATIO;
  assert.equal(free, 117);
  assert.equal(resistOffset(0, width), 0);
  assert.equal(resistOffset(-10, width), 0, 'leftward drag never moves right');
  assert.equal(resistOffset(80, width), 80);
  assert.equal(resistOffset(free, width), free);
  // Past the free band the remaining distance is 35%.
  assert.ok(Math.abs(resistOffset(200, width) - (free + (200 - free) * 0.35)) < 1e-9);
  assert.ok(resistOffset(200, width) < 200);
});
