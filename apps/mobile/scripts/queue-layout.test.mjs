#!/usr/bin/env node
/**
 * Queue strip geometry + composer avoidance (pure math, no device, no Jest).
 *
 *   node apps/mobile/scripts/queue-layout.test.mjs
 *
 * The strip is chrome: it sits between the transcript and the composer, inside
 * the same measured bottom band the `/` sheet already lives in. Two invariants:
 *
 *   1. an empty queue reserves **zero** height (an idle session keeps the N88
 *      composer layout pixel for pixel);
 *   2. `composerBottom <= keyboardTop` always — a strip that appears must
 *      shrink the sheet / hide itself, never push the input under the keyboard.
 *
 * The module is compiled with the workspace `tsc` together with `menu-layout`
 * and imported, so the test composes exactly the two calls `ChatScreen` makes.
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-queue-layout-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/queue/layout.ts'),
    path.join(appRoot, 'src/composer/menu-layout.ts'),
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
  QUEUE_PADDING,
  QUEUE_ROW_HEIGHT,
  QUEUE_ROWS_VISIBLE,
  QUEUE_TEXT_MAX_CHARS,
  QUEUE_TITLE_HEIGHT,
  QUEUE_MAX_HEIGHT,
  QUEUE_MIN_TRANSCRIPT,
  queueBarHeight,
  queueLayout,
  queueNaturalHeight,
} = await import(pathToFileURL(path.join(outDir, 'queue', 'layout.js')).href);
const { composerLayout, chromeMaxHeight } = await import(
  pathToFileURL(path.join(outDir, 'composer', 'menu-layout.js')).href
);

/** Measured iPhone 18 Pro Max chat pane, keyboard up (same frame as N88's test). */
const frame = (over = {}) => ({
  paneHeight: 742,
  keyboardInset: 380,
  topHeight: 52,
  composerHeight: 56,
  items: 2,
  ...over,
});

/** Exactly what `ChatScreen` does with the strip + the sheet. */
function solve(over = {}) {
  const queue = queueLayout({ ...frame(), ...over });
  const stack = composerLayout({
    paneHeight: over.paneHeight ?? frame().paneHeight,
    keyboardInset: over.keyboardInset ?? frame().keyboardInset,
    topHeight: over.topHeight ?? frame().topHeight,
    bottomHeight: queue.bottomHeight,
    rows: over.rows ?? 0,
  });
  return { queue, stack };
}

// ----------------------------------------------------------------- geometry

test('three 32pt rows + a 22pt caption is the cap; the text is 50 chars', () => {
  assert.equal(QUEUE_ROW_HEIGHT, 32);
  assert.equal(QUEUE_ROWS_VISIBLE, 3);
  assert.equal(QUEUE_TITLE_HEIGHT, 22);
  assert.equal(QUEUE_PADDING, 6);
  assert.equal(QUEUE_MAX_HEIGHT, 22 + 6 + 32 * 3);
  assert.equal(QUEUE_MAX_HEIGHT, 124);
  // Contract copy: "text 前 50 字".
  assert.equal(QUEUE_TEXT_MAX_CHARS, 50);
  assert.equal(QUEUE_MIN_TRANSCRIPT, 72);
});

test('queueNaturalHeight: empty is 0, the fourth row scrolls instead of growing', () => {
  assert.equal(queueNaturalHeight(0), 0);
  assert.equal(queueNaturalHeight(-3), 0);
  assert.equal(queueNaturalHeight(1), QUEUE_TITLE_HEIGHT + QUEUE_PADDING + QUEUE_ROW_HEIGHT);
  assert.equal(queueNaturalHeight(2), 22 + 6 + 64);
  assert.equal(queueNaturalHeight(3), QUEUE_MAX_HEIGHT);
  assert.equal(queueNaturalHeight(10), QUEUE_MAX_HEIGHT);
  assert.equal(queueNaturalHeight(Number.NaN), 0);
});

test('queueBarHeight: hidden below "caption + one row", clamped to the room', () => {
  assert.equal(queueBarHeight(0, 500), 0);
  assert.equal(queueBarHeight(3, 0), 0);
  assert.equal(queueBarHeight(3, -40), 0);
  // 22 + 32 = 54 is the smallest useful strip.
  assert.equal(queueBarHeight(1, 53), 0);
  assert.equal(queueBarHeight(1, 54), 54);
  // Squeezed: takes exactly what is left, never more than its natural height.
  assert.equal(queueBarHeight(3, 100), 100);
  assert.equal(queueBarHeight(3, 500), QUEUE_MAX_HEIGHT);
  assert.equal(queueBarHeight(Number.NaN, 500), 0);
  // Monotonic in the room, never above the cap.
  let previous = -1;
  for (let room = -20; room <= 300; room += 1) {
    const height = queueBarHeight(4, room);
    assert.ok(height >= previous, `dropped at ${room}`);
    assert.ok(height <= QUEUE_MAX_HEIGHT);
    previous = height;
  }
});

// ------------------------------------------------------ keyboard avoidance

test('an empty queue reserves nothing: the N88 composer layout is unchanged', () => {
  const empty = solve({ items: 0 });
  const baseline = composerLayout({
    paneHeight: 742,
    keyboardInset: 380,
    topHeight: 52,
    bottomHeight: 56,
    rows: 0,
  });
  assert.equal(empty.queue.queueHeight, 0);
  assert.equal(empty.queue.queueVisible, false);
  assert.equal(empty.queue.rowsVisible, 0);
  assert.equal(empty.queue.bottomHeight, 56);
  assert.equal(empty.stack.available, baseline.available);
  assert.equal(empty.stack.composerBottom, baseline.composerBottom);
});

test('two waiting prompts paint 92pt and keep the composer above a 380pt keyboard', () => {
  const { queue, stack } = solve({ items: 2 });
  assert.equal(queue.queueHeight, 92);
  assert.equal(queue.queueVisible, true);
  assert.equal(queue.rowsVisible, 2);
  assert.equal(queue.rowsMaxHeight, 64);
  assert.equal(queue.bottomHeight, 56 + 92);
  assert.equal(stack.composerBottom, stack.keyboardTop);
  assert.equal(stack.fits, true);
  // 742 - 380 - 52 - (56 + 92) = 162pt still left for the sheet.
  assert.equal(stack.available, 162);
});

test('a full three-row strip still leaves the composer on the keyboard top', () => {
  const { queue, stack } = solve({ items: 3 });
  assert.equal(queue.queueHeight, QUEUE_MAX_HEIGHT);
  assert.equal(queue.rowsVisible, 3);
  assert.equal(stack.composerBottom, stack.keyboardTop);
  assert.equal(stack.fits, true);
});

test('the strip and the / sheet share the budget: the sheet shrinks first', () => {
  const without = solve({ items: 0, rows: 9 });
  const withQueue = solve({ items: 3, rows: 9 });
  assert.equal(withQueue.queue.bottomHeight - without.queue.bottomHeight, QUEUE_MAX_HEIGHT);
  assert.equal(withQueue.stack.available, without.stack.available - QUEUE_MAX_HEIGHT);
  assert.ok(withQueue.stack.menuMaxHeight < without.stack.menuMaxHeight);
  // Even when squeezed, the composer never slides under the keyboard.
  assert.ok(withQueue.stack.composerBottom <= withQueue.stack.keyboardTop);
});

test('growing keyboard: the strip hides before the input loses its anchor', () => {
  for (let inset = 0; inset <= 620; inset += 20) {
    const { queue, stack } = solve({ keyboardInset: inset, items: 3, rows: 9 });
    assert.ok(
      stack.composerBottom <= stack.keyboardTop + 0.5,
      `composer under the keyboard at inset ${inset}: ${JSON.stringify({ queue, stack })}`,
    );
    assert.equal(stack.fits, true, `stack overflows at inset ${inset}`);
  }
});

test('a tall composer + a queue on the smallest pane hides the strip, not the input', () => {
  // 240pt pane (landscape phone), 200pt keyboard, 40pt header, 120pt composer.
  const { queue, stack } = solve({
    paneHeight: 240,
    keyboardInset: 200,
    topHeight: 40,
    composerHeight: 120,
    items: 3,
  });
  assert.equal(queue.queueHeight, 0);
  assert.equal(queue.bottomHeight, 120);
  // The composer alone already overflows this frame (120pt composer in a 40pt
  // box) — what matters is that the queue adds *nothing* on top of it.
  const baseline = composerLayout({
    paneHeight: 240,
    keyboardInset: 200,
    topHeight: 40,
    bottomHeight: 120,
    rows: 0,
  });
  assert.equal(stack.composerBottom, baseline.composerBottom);
});

test('rotation / iPad split: the pane height drives the answer', () => {
  const ipad = solve({ paneHeight: 1194 - 110, keyboardInset: 380, topHeight: 60, items: 3 });
  assert.equal(ipad.queue.queueHeight, QUEUE_MAX_HEIGHT);
  assert.equal(ipad.stack.fits, true);
  assert.ok(ipad.stack.composerBottom <= ipad.stack.keyboardTop);

  const landscape = solve({ paneHeight: 834 - 90, keyboardInset: 300, topHeight: 52, items: 3 });
  assert.equal(landscape.stack.fits, true);
  assert.ok(landscape.stack.composerBottom <= landscape.stack.keyboardTop);
});

test('iPad queue item two: three rows scroll, a fourth does not grow the strip', () => {
  const ipadFrame = { paneHeight: 1194 - 110, keyboardInset: 380, topHeight: 60 };

  // Two items on iPad: exactly two 32pt rows, no unused scroller height.
  const two = solve({ ...ipadFrame, items: 2 });
  assert.equal(two.queue.queueHeight, QUEUE_TITLE_HEIGHT + QUEUE_PADDING + 2 * QUEUE_ROW_HEIGHT);
  assert.equal(two.queue.rowsVisible, 2);

  // Four items: the viewport stays at three rows, so the content scrolls.
  const four = solve({ ...ipadFrame, items: 4 });
  assert.equal(four.queue.queueHeight, QUEUE_MAX_HEIGHT);
  assert.equal(four.queue.rowsVisible, QUEUE_ROWS_VISIBLE);
  assert.equal(four.queue.rowsMaxHeight, QUEUE_ROW_HEIGHT * QUEUE_ROWS_VISIBLE);
  assert.ok(QUEUE_ROW_HEIGHT * 4 > four.queue.rowsMaxHeight, 'content must overflow the viewport');
  assert.equal(four.stack.fits, true);
  assert.ok(four.stack.composerBottom <= four.stack.keyboardTop);
});

test('the approval-card chrome budget subtracts the strip', () => {
  const noQueue = chromeMaxHeight({
    paneHeight: 603,
    keyboardInset: 260,
    topHeight: 44,
    composerHeight: 60,
  });
  const withQueue = chromeMaxHeight({
    paneHeight: 603,
    keyboardInset: 260,
    topHeight: 44,
    composerHeight: 60,
    reserved: QUEUE_MAX_HEIGHT,
  });
  assert.equal(withQueue, noQueue - QUEUE_MAX_HEIGHT);
  // 44 + chrome + 124 + 60 still fits above a 260pt keyboard on an SE.
  assert.ok(44 + withQueue + QUEUE_MAX_HEIGHT + 60 <= 603 - 260);
  // The cap is never negative (a squeezed frame just gets 0).
  assert.equal(
    chromeMaxHeight({
      paneHeight: 300,
      keyboardInset: 280,
      topHeight: 44,
      composerHeight: 60,
      reserved: 124,
    }),
    0,
  );
});

test('garbage measurements degrade to numbers, never NaN styles', () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    const queue = queueLayout({
      paneHeight: bad,
      keyboardInset: bad,
      topHeight: bad,
      composerHeight: bad,
      items: bad,
    });
    for (const [key, value] of Object.entries(queue)) {
      if (typeof value === 'number') assert.ok(Number.isFinite(value), `${key} = ${value}`);
    }
    assert.ok(queue.queueHeight >= 0);
    assert.ok(queue.rowsMaxHeight >= 0);
    assert.ok(queue.rowsVisible >= 0);
  }
});

test('390pt-wide phone: three rows + caption + two 30pt actions fit the strip', () => {
  // The layout maths does not need a width, so the width check is a budget
  // assertion the component relies on: #position 22 + text flex + 2 × 30 + gaps
  // leaves the text ~200pt of the 390pt screen — comfortably more than the
  // 50-character preview at 12pt, so the row cannot overflow horizontally.
  const used = 22 + 30 * 2 + 8 * 3 + 12 * 2; // position, ↑, ×, gaps, strip padding
  assert.ok(390 - used >= 190, `text column only ${390 - used}pt`);
  assert.ok(
    QUEUE_MAX_HEIGHT < 742 - 380,
    'strip leaves the transcript visible with the keyboard up',
  );
});
