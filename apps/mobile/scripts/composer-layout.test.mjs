#!/usr/bin/env node
/**
 * Composer sheet geometry + keyboard avoidance (pure math, no device, no Jest).
 *
 *   node apps/mobile/scripts/composer-layout.test.mjs
 *
 * The bug this pins (2026-12-03, user screenshot): the `/` sheet was a fixed
 * `maxHeight: 264` block, so on a phone with the keyboard up the *composer* was
 * what got pushed out of the chat pane — the input and Send sat half under the
 * keyboard, worst with a Chinese 9-key keyboard (~380pt with the candidate bar).
 *
 * `src/composer/menu-layout.ts` replaces the constant with
 *
 *   available = paneHeight - keyboardInset - topHeight - bottomHeight - safeArea
 *   menuMaxHeight = clamp(available, 120, 210)
 *
 * and the acceptance test is the invariant, not the constant:
 *
 *   composerBottom <= keyboardTop   (393×852 @ inset 380, and 375×667 @ 380)
 *
 * The module is compiled with the workspace `tsc` and imported, so the test sees
 * the code `ChatScreen` / `ComposerMenu` run.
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-composer-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/composer/menu-layout.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    path.join(appRoot, 'src/composer'),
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
  MENU_ROW_HEIGHT,
  MENU_ROWS_VISIBLE,
  MENU_CAPTION_HEIGHT,
  MENU_MIN_HEIGHT,
  MENU_MAX_HEIGHT,
  MENU_MAX_WIDTH,
  MENU_GUTTER,
  MENU_GAP,
  MENU_USABLE_HEIGHT,
  menuMaxHeight,
  sheetMaxHeight,
  sheetPanelMaxHeight,
  chromeMaxHeight,
  MIN_TRANSCRIPT_HEIGHT,
  menuWidth,
  menuHeight,
  composerLayout,
} = await import(pathToFileURL(path.join(outDir, 'menu-layout.js')).href);

/**
 * One frame of the real chat pane, in points.
 *
 * `top` = header + banners band, `bottom` = permission bar + relay line +
 * composer (measured with `onLayout` on device; these are the measured values
 * from the iPhone 18 Pro Max run, 2026-12-03).
 */
const frame = (over = {}) => ({
  paneHeight: 852 - 110, // window minus connection bar + status area
  keyboardInset: 0,
  topHeight: 52,
  bottomHeight: 56,
  rows: 9,
  ...over,
});

// ----------------------------------------------------------------- geometry

test('rows are 38pt and five fit in the 210pt panel (caption included)', () => {
  assert.ok(MENU_ROW_HEIGHT >= 36 && MENU_ROW_HEIGHT <= 40, `row ${MENU_ROW_HEIGHT}`);
  assert.equal(MENU_ROWS_VISIBLE, 5);
  assert.equal(MENU_MAX_HEIGHT, MENU_CAPTION_HEIGHT + MENU_ROW_HEIGHT * MENU_ROWS_VISIBLE);
  assert.equal(MENU_MAX_HEIGHT, 210);
  assert.equal(MENU_MIN_HEIGHT, 120);
  assert.equal(MENU_MAX_WIDTH, 520);
  // A sixth row does not grow the panel — it scrolls inside the cap.
  assert.equal(menuHeight(6), MENU_MAX_HEIGHT);
});

test('menuMaxHeight: the spec clamp 120..210, monotonic, garbage-safe', () => {
  assert.equal(menuMaxHeight(MENU_MAX_HEIGHT), MENU_MAX_HEIGHT);
  assert.equal(menuMaxHeight(1000), MENU_MAX_HEIGHT);
  assert.equal(menuMaxHeight(MENU_MAX_HEIGHT + 0.4), MENU_MAX_HEIGHT);
  assert.equal(menuMaxHeight(MENU_MIN_HEIGHT), MENU_MIN_HEIGHT);
  assert.equal(menuMaxHeight(MENU_MIN_HEIGHT + 17), MENU_MIN_HEIGHT + 17);
  assert.equal(menuMaxHeight(50), MENU_MIN_HEIGHT);
  assert.equal(menuMaxHeight(0), MENU_MIN_HEIGHT);
  assert.equal(menuMaxHeight(-40), MENU_MIN_HEIGHT);

  // Monotonic, and always inside [120, 210].
  let previous = -1;
  for (let available = -60; available <= 640; available += 1) {
    const height = menuMaxHeight(available);
    assert.ok(height >= previous, `dropped at ${available}: ${height} < ${previous}`);
    assert.ok(height >= MENU_MIN_HEIGHT && height <= MENU_MAX_HEIGHT, `out of range: ${height}`);
    previous = height;
  }

  // NaN must never become a NaN style.
  assert.equal(menuMaxHeight(Number.NaN), MENU_MIN_HEIGHT);
  assert.equal(menuMaxHeight(Number.POSITIVE_INFINITY), MENU_MIN_HEIGHT);
});

test('sheetMaxHeight gives up the floor before covering the composer', () => {
  assert.equal(sheetMaxHeight(MENU_MAX_HEIGHT + 40), MENU_MAX_HEIGHT);
  assert.equal(sheetMaxHeight(MENU_MIN_HEIGHT + 17), MENU_MIN_HEIGHT + 17);
  // Below the 120pt floor the input wins: the sheet takes exactly what is left.
  assert.equal(sheetMaxHeight(80), 80);
  assert.equal(sheetMaxHeight(0), 0);
  assert.equal(sheetMaxHeight(-30), 0);
  assert.equal(sheetMaxHeight(Number.NaN), 0);
});

test('menuWidth follows the pane and caps at 520pt (iPad)', () => {
  assert.equal(menuWidth(393), 393 - MENU_GUTTER * 2); // iPhone 18 Pro portrait
  assert.equal(menuWidth(375), 375 - MENU_GUTTER * 2); // iPhone SE
  // iPad 11" portrait in the split layout: pane = 834 - 300pt sidebar.
  assert.equal(menuWidth(834 - 300), MENU_MAX_WIDTH - 10);
  assert.ok(menuWidth(834 - 300) <= MENU_MAX_WIDTH);
  // iPad 13" landscape: the cap wins, the panel does not span the pane.
  assert.equal(menuWidth(1366 - 320), MENU_MAX_WIDTH);
  assert.equal(menuWidth(0), 0);
  assert.equal(menuWidth(Number.NaN), 0);
  // Never wider than the pane, never negative.
  for (const pane of [0, 320, 393, 534, 1046, 2048]) {
    const width = menuWidth(pane);
    assert.ok(width >= 0);
    assert.ok(width <= Math.max(0, pane - MENU_GUTTER * 2));
    assert.ok(width <= MENU_MAX_WIDTH);
  }
});

test('menuHeight fits its content and stops at five rows', () => {
  assert.equal(menuHeight(0), MENU_CAPTION_HEIGHT);
  assert.equal(menuHeight(1), MENU_CAPTION_HEIGHT + MENU_ROW_HEIGHT);
  assert.equal(MENU_USABLE_HEIGHT, menuHeight(1));
  assert.equal(menuHeight(3), MENU_CAPTION_HEIGHT + MENU_ROW_HEIGHT * 3);
  assert.equal(menuHeight(MENU_ROWS_VISIBLE), MENU_MAX_HEIGHT);
  assert.equal(menuHeight(12), MENU_MAX_HEIGHT); // `@` search returns up to 20
  assert.equal(menuHeight(Number.NaN), MENU_CAPTION_HEIGHT);
});

// -------------------------------------------------- keyboard avoidance

test('393×852 with a 380pt keyboard: composer bottom <= keyboard top', () => {
  // `paneHeight` is the measured chat pane (window minus shell chrome).
  const layout = composerLayout(frame({ keyboardInset: 380 }));
  assert.ok(layout.composerBottom <= layout.keyboardTop, JSON.stringify(layout));
  assert.equal(layout.keyboardTop, 742 - 380);
  assert.equal(layout.composerBottom, 742 - 380);
  assert.equal(layout.fits, true);

  // Room left over: 852-110-380-52-56 = 254 → capped at the five-row 210.
  assert.equal(layout.available, 254);
  assert.equal(layout.menuMaxHeight, MENU_MAX_HEIGHT);
  // Full stack: 52 + (210 + 6) + 56 = 324 of the 362pt box.
  assert.equal(layout.sheetHeight, MENU_MAX_HEIGHT + MENU_GAP);
  assert.ok(layout.sheetHeight + 52 + 56 <= layout.keyboardTop);
});

test('iPhone SE 375×667 with the same 380pt keyboard shrinks the sheet', () => {
  // Measured pane on an SE: 667 - (20pt status + 44pt connection bar).
  // 603 - 380 - 44 - 56 = 123 → the sheet gives up ~87pt instead of the input.
  const layout = composerLayout(frame({ paneHeight: 603, keyboardInset: 380, topHeight: 44 }));
  const available = 603 - 380 - 44 - 56;
  assert.equal(layout.available, available);
  assert.equal(layout.menuMaxHeight, available - MENU_GAP);
  assert.ok(layout.menuMaxHeight < MENU_MAX_HEIGHT);
  assert.ok(layout.menuMaxHeight > MENU_USABLE_HEIGHT);
  assert.equal(layout.composerBottom, layout.keyboardTop);
  assert.equal(layout.fits, true);

  // The old constant is what broke it: 44 + 264 + 56 = 364 > 603-380 = 223.
  const oldStack = 44 + 264 + 56;
  const box = 603 - 380;
  assert.ok(oldStack > box, 'the fixed 264pt sheet did overflow this frame');
});

test('a bigger keyboard only ever shrinks the sheet, never pushes the input', () => {
  const heights = [];
  for (let inset = 0; inset <= 600; inset += 20) {
    const layout = composerLayout(frame({ paneHeight: 742, keyboardInset: inset }));
    assert.ok(
      layout.composerBottom <= layout.keyboardTop + 0.5,
      `composer under the keyboard at inset ${inset}: ${JSON.stringify(layout)}`,
    );
    assert.equal(layout.fits, true);
    heights.push(layout.menuMaxHeight);
  }
  // Monotonic non-increasing as the keyboard grows (0 → 600).
  for (let index = 1; index < heights.length; index += 1) {
    assert.ok(heights[index] <= heights[index - 1] + 0.5, `sheet grew: ${heights}`);
  }
  assert.equal(heights[0], MENU_MAX_HEIGHT);
  // Squeezed all the way down: below the 120pt floor the input still wins.
  assert.ok(Math.min(...heights) < MENU_MIN_HEIGHT, `never shrank: ${heights}`);
});

test('keyboard hidden on the smallest phone still allows the full sheet', () => {
  const layout = composerLayout(frame({ paneHeight: 667 - 110, keyboardInset: 0, topHeight: 44 }));
  assert.equal(layout.menuMaxHeight, MENU_MAX_HEIGHT);
  assert.equal(layout.fits, true);
});

test('rotation / iPad split: the pane height drives the answer, not the device', () => {
  const portrait = composerLayout(frame({ paneHeight: 1194 - 110, keyboardInset: 380 }));
  const landscape = composerLayout(frame({ paneHeight: 834 - 90, keyboardInset: 300 }));
  assert.equal(portrait.menuMaxHeight, MENU_MAX_HEIGHT);
  assert.equal(landscape.fits, true);
  assert.ok(landscape.composerBottom <= landscape.keyboardTop);
  // A short landscape pane shrinks the sheet instead of covering the input.
  assert.ok(landscape.menuMaxHeight <= MENU_MAX_HEIGHT);
});

test('a multiline draft (taller composer) shrinks the sheet, not the input', () => {
  const short = composerLayout(frame({ paneHeight: 742, keyboardInset: 380 }));
  const tall = composerLayout(
    frame({ paneHeight: 742, keyboardInset: 380, bottomHeight: 56 + 80 }),
  );
  assert.equal(tall.available, short.available - 80);
  assert.ok(tall.menuMaxHeight < short.menuMaxHeight);
  assert.ok(tall.composerBottom <= tall.keyboardTop);
});

test('no room at all: the sheet hides instead of covering the input', () => {
  const layout = composerLayout(
    frame({ paneHeight: 300, keyboardInset: 200, topHeight: 60, bottomHeight: 56 }),
  );
  assert.ok(layout.available < 0);
  assert.equal(layout.menuMaxHeight, 0);
  assert.equal(layout.showSheet, false);
  assert.equal(layout.sheetHeight, 0);
});

test('garbage measurements degrade to numbers, never NaN styles', () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    const layout = composerLayout({
      paneHeight: bad,
      keyboardInset: bad,
      topHeight: bad,
      bottomHeight: bad,
      rows: 9,
    });
    for (const [key, value] of Object.entries(layout)) {
      if (typeof value === 'number') {
        assert.ok(Number.isFinite(value), `${key} = ${value}`);
      }
    }
    assert.ok(layout.menuMaxHeight >= 0);
  }
});

test('a closed sheet does not reserve any height', () => {
  const open = composerLayout(frame({ paneHeight: 742, keyboardInset: 0 }));
  const closed = composerLayout(frame({ paneHeight: 742, keyboardInset: 0, rows: 0 }));
  assert.equal(closed.sheetHeight, 0);
  assert.equal(closed.showSheet, false);
  assert.equal(open.menuMaxHeight, closed.menuMaxHeight);
});

// ------------------------------------------------- bottom chrome budget

test('chromeMaxHeight returns null until the pane and composer are measured', () => {
  assert.equal(
    chromeMaxHeight({ paneHeight: 0, keyboardInset: 0, topHeight: 44, composerHeight: 60 }),
    null,
  );
  assert.equal(
    chromeMaxHeight({ paneHeight: 603, keyboardInset: 0, topHeight: 44, composerHeight: 0 }),
    null,
  );
  assert.equal(
    chromeMaxHeight({
      paneHeight: Number.NaN,
      keyboardInset: 0,
      topHeight: 44,
      composerHeight: 60,
    }),
    null,
  );
});

test('iPhone SE + keyboard: a 470pt approval card scrolls, composer stays put', () => {
  // 603 pane (667 - status - connection bar), 260pt Chinese keyboard
  // (measured on the SE simulator: keyboard top 407 → 260pt), 44 header,
  // 60 composer.
  const cap = chromeMaxHeight({
    paneHeight: 603,
    keyboardInset: 260,
    topHeight: 44,
    composerHeight: 60,
  });
  assert.equal(cap, 603 - 260 - 44 - 60 - MIN_TRANSCRIPT_HEIGHT);

  // The real card is ~470pt; the cap keeps the whole stack inside the box.
  const approvalCard = 470;
  assert.ok(approvalCard > cap, 'the approval card must actually be capped here');
  assert.ok(44 + cap + 60 <= 603 - 260, 'composer would be pushed under the keyboard');

  // And the sheet maths agrees when the chrome is already capped.
  const layout = composerLayout({
    paneHeight: 603,
    keyboardInset: 260,
    topHeight: 44,
    bottomHeight: cap + 60,
    rows: 9,
  });
  assert.equal(layout.fits, true);
  assert.ok(layout.composerBottom <= layout.keyboardTop);
});

test('chromeMaxHeight grows with a taller pane and shrinks with a taller keyboard', () => {
  const base = { paneHeight: 742, keyboardInset: 0, topHeight: 52, composerHeight: 56 };
  const big = chromeMaxHeight({ ...base, paneHeight: 1194 - 110 });
  assert.ok(big > chromeMaxHeight(base));
  assert.ok(chromeMaxHeight({ ...base, keyboardInset: 380 }) < chromeMaxHeight(base) - 300);
  // Never negative, never NaN.
  const squeezed = chromeMaxHeight({
    paneHeight: 200,
    keyboardInset: 400,
    topHeight: 52,
    composerHeight: 56,
  });
  assert.equal(squeezed, 0);
});

test('sheetPanelMaxHeight snaps to whole rows inside the budget', () => {
  // Full five rows.
  assert.equal(sheetPanelMaxHeight(MENU_MAX_HEIGHT), MENU_MAX_HEIGHT);
  assert.equal(sheetPanelMaxHeight(1000), MENU_MAX_HEIGHT);
  // 147pt would clip the fourth row: snap to three rows.
  assert.equal(sheetPanelMaxHeight(147), MENU_CAPTION_HEIGHT + MENU_ROW_HEIGHT * 3);
  assert.equal(sheetPanelMaxHeight(210), 210);
  assert.equal(sheetPanelMaxHeight(58), 58);
  assert.equal(sheetPanelMaxHeight(57.9), 0); // not worth a panel
  assert.equal(sheetPanelMaxHeight(0), 0);
  assert.equal(sheetPanelMaxHeight(Number.NaN), 0);

  // Never above the budget, always caption + a whole number of rows.
  for (let budget = 0; budget <= 260; budget += 1) {
    const panel = sheetPanelMaxHeight(budget);
    if (panel === 0) continue;
    assert.ok(panel <= budget, `panel ${panel} over budget ${budget}`);
    const rows = (panel - MENU_CAPTION_HEIGHT) / MENU_ROW_HEIGHT;
    assert.equal(Number.isInteger(rows), true, `partial row at budget ${budget}: ${panel}`);
    assert.ok(rows >= 1 && rows <= MENU_ROWS_VISIBLE);
  }
});

test('a snapped panel still leaves the composer above the keyboard', () => {
  const layout = composerLayout(frame({ paneHeight: 603, keyboardInset: 380, topHeight: 44 }));
  if (layout.showSheet) {
    assert.ok(layout.composerBottom <= layout.keyboardTop);
    assert.ok(layout.sheetHeight <= layout.menuMaxHeight + MENU_GAP);
  }
});
