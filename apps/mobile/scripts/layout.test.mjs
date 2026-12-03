#!/usr/bin/env node
/**
 * iPad layout + shortcut unit test (pure, no device, no Jest).
 *
 *   node apps/mobile/scripts/layout.test.mjs
 *
 * Pins the two pure modules the two-column shell depends on:
 *
 *   src/layout/breakpoints.ts  — width → layout, and the sidebar/content split
 *   src/shortcuts/keys.ts      — key stroke → app shortcut (⌘K / ⌘N / ⌘⏎ / Esc)
 *
 * Both are compiled with the workspace `tsc`, so the test imports exactly what
 * the screens import.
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-layout-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/layout/breakpoints.ts'),
    path.join(appRoot, 'src/shortcuts/keys.ts'),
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
  SPLIT_MIN_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_COLLAPSED_WIDTH,
  layoutMode,
  sidebarWidth,
  resolveLayout,
  contentWidth,
} = await import(pathToFileURL(path.join(outDir, 'layout/breakpoints.js')).href);

const { matchShortcut, shortcutLabel, primaryModifier } = await import(
  pathToFileURL(path.join(outDir, 'shortcuts/keys.js')).href
);

// ------------------------------------------------------------------ layout

test('breakpoint is exactly 700pt: 699 → single, 700 → split', () => {
  assert.equal(SPLIT_MIN_WIDTH, 700);
  assert.equal(layoutMode(699), 'single');
  assert.equal(layoutMode(699.9), 'single');
  assert.equal(layoutMode(700), 'split');
  assert.equal(layoutMode(1024), 'split');
});

test('iPad window widths land on the expected side of the breakpoint', () => {
  assert.equal(layoutMode(440), 'single'); // iPhone 18 Pro portrait
  assert.equal(layoutMode(956), 'split'); // iPhone 18 Pro landscape (width wins, not the model)
  assert.equal(layoutMode(744), 'split'); // iPad mini portrait
  assert.equal(layoutMode(834), 'split'); // iPad 11" portrait
  assert.equal(layoutMode(1024), 'split'); // iPad 13" portrait
  assert.equal(layoutMode(1366), 'split'); // iPad 13" landscape
  assert.equal(layoutMode(390), 'single'); // iPad 13" Split View 1/3 pane
});

test('sidebar is clamped to 300–320pt', () => {
  assert.equal(sidebarWidth(700), SIDEBAR_MIN_WIDTH);
  assert.equal(sidebarWidth(1024), SIDEBAR_MIN_WIDTH); // 26% = 266 → clamp 300
  assert.equal(sidebarWidth(1366), SIDEBAR_MAX_WIDTH); // 26% = 355 → clamp 320
  assert.equal(sidebarWidth(2048), SIDEBAR_MAX_WIDTH);
  assert.ok(sidebarWidth(900) >= SIDEBAR_MIN_WIDTH);
  assert.ok(sidebarWidth(900) <= SIDEBAR_MAX_WIDTH);
});

test('collapsed sidebar is a 56pt rail (inside the clamp range)', () => {
  assert.equal(SIDEBAR_COLLAPSED_WIDTH, 56);
  assert.equal(sidebarWidth(1024, true), 56);
  assert.equal(sidebarWidth(1366, true), 56);
});

test('single mode has no sidebar and the content owns the full width', () => {
  assert.equal(sidebarWidth(699), 0);
  assert.deepEqual(resolveLayout(699, true), {
    mode: 'single',
    sidebarWidth: 0,
    collapsed: false,
    showSidebar: false,
  });
  assert.equal(contentWidth(699), 699);
});

test('split mode: sidebar + content always add up to the window (no overflow)', () => {
  for (const width of [700, 744, 834, 956, 1024, 1194, 1366, 2048]) {
    for (const collapsed of [false, true]) {
      const resolved = resolveLayout(width, collapsed);
      assert.equal(resolved.mode, 'split');
      assert.equal(resolved.showSidebar, true);
      assert.equal(resolved.sidebarWidth, sidebarWidth(width, collapsed));
      const pane = contentWidth(width, collapsed);
      assert.equal(pane, width - resolved.sidebarWidth);
      assert.ok(pane > 0, `pane collapsed at width ${width}`);
      // The conversation pane must stay usable at the breakpoint.
      if (!collapsed) assert.ok(pane >= 380, `pane too narrow at ${width}: ${pane}`);
    }
  }
});

test('garbage widths degrade to single instead of NaN styles', () => {
  for (const width of [0, -100, Number.NaN, Infinity]) {
    const resolved = resolveLayout(width);
    assert.equal(resolved.mode, 'single');
    assert.equal(resolved.sidebarWidth, 0);
    assert.equal(Number.isFinite(contentWidth(width)), true);
  }
});

// --------------------------------------------------------------- shortcuts

const stroke = (over) => ({
  key: '',
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  ...over,
});

test('iPad (ios): ⌘K / ⌘N / ⌘⏎ / Esc', () => {
  assert.equal(matchShortcut(stroke({ key: 'k', metaKey: true }), 'ios'), 'palette');
  assert.equal(matchShortcut(stroke({ key: 'K', metaKey: true }), 'ios'), 'palette');
  assert.equal(matchShortcut(stroke({ key: 'n', metaKey: true }), 'ios'), 'newSession');
  assert.equal(matchShortcut(stroke({ key: 'Enter', metaKey: true }), 'ios'), 'send');
  assert.equal(matchShortcut(stroke({ key: 'Escape' }), 'ios'), 'stop');
  assert.equal(matchShortcut(stroke({ key: 'Esc' }), 'ios'), 'stop');
});

test('ordinary typing never matches', () => {
  assert.equal(matchShortcut(stroke({ key: 'k' }), 'ios'), null);
  assert.equal(matchShortcut(stroke({ key: 'n' }), 'ios'), null);
  assert.equal(matchShortcut(stroke({ key: 'Enter' }), 'ios'), null);
  assert.equal(matchShortcut(stroke({ key: 'a', shiftKey: true }), 'ios'), null);
  assert.equal(matchShortcut(stroke({ key: 'k', ctrlKey: true }), 'ios'), null);
  assert.equal(matchShortcut(stroke({ key: 'k', metaKey: true, altKey: true }), 'ios'), null);
  assert.equal(matchShortcut(null, 'ios'), null);
  assert.equal(matchShortcut(stroke({ key: undefined, metaKey: true }), 'ios'), null);
});

test('Android uses Ctrl as the primary modifier', () => {
  assert.equal(primaryModifier('android'), 'ctrl');
  assert.equal(primaryModifier('ios'), 'meta');
  assert.equal(primaryModifier('web'), 'meta');
  assert.equal(matchShortcut(stroke({ key: 'k', ctrlKey: true }), 'android'), 'palette');
  assert.equal(matchShortcut(stroke({ key: 'n', ctrlKey: true }), 'android'), 'newSession');
  assert.equal(matchShortcut(stroke({ key: 'k', metaKey: true }), 'android'), null);
});

test('labels are platform-formatted for the hint chips', () => {
  assert.equal(shortcutLabel('palette', 'ios'), '⌘K');
  assert.equal(shortcutLabel('newSession', 'ios'), '⌘N');
  assert.equal(shortcutLabel('send', 'ios'), '⌘⏎');
  assert.equal(shortcutLabel('stop', 'ios'), 'Esc');
  assert.equal(shortcutLabel('palette', 'android'), 'Ctrl K');
});
