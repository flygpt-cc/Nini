#!/usr/bin/env node
/**
 * Theme regression: tokens, contrast and preference resolution (pure, no device).
 *
 *   node apps/mobile/scripts/theme.test.mjs
 *
 * `src/theme/palettes.ts` imports nothing (no React, no react-native), so it is
 * compiled with the workspace `tsc` and imported here — the same module the
 * provider and every component use. What must hold:
 *
 *   1. dark and light expose the *same* token keys (no component can theme half
 *      its stylesheet);
 *   2. body copy clears 7:1 and secondary copy 4.5:1 on **both** `bg` and
 *      `surface`, in **both** palettes (WCAG 2.1 relative luminance);
 *   3. status colours (error / warn) stay readable as text (≥ 4:1);
 *   4. the preference parser never trusts storage: junk → `system`;
 *   5. `system` resolves from the OS scheme, with dark as the no-signal default;
 *   6. the header toggle always changes what is painted, and the settings cycle
 *      is system → light → dark → system.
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-theme-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/theme/palettes.ts'),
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
  { stdio: 'inherit' },
);

const {
  darkColors,
  lightColors,
  paletteFor,
  parsePref,
  resolveTheme,
  togglePref,
  cyclePref,
  contrastRatio,
  relativeLuminance,
} = await import(pathToFileURL(path.join(outDir, 'theme/palettes.js')).href);

const DARK = 'dark';
const LIGHT = 'light';

test('dark and light palettes expose exactly the same token keys', () => {
  const dark = Object.keys(darkColors).sort();
  const light = Object.keys(lightColors).sort();
  assert.deepEqual(light, dark);
  // Every token is an opaque 6-digit hex — no rgba, no named colours, so the
  // contrast maths below is exact.
  for (const [name, value] of Object.entries({ ...darkColors, ...lightColors })) {
    assert.match(value, /^#[0-9A-F]{6}$/, `${name}: ${value}`);
  }
});

/** [label, foreground, background, min ratio] */
const CONTRAST_CASES = [
  // body copy ≥ 7:1 on both grounds
  ['dark body on bg', darkColors.text, darkColors.bg, 7],
  ['dark body on surface', darkColors.text, darkColors.surface, 7],
  ['light body on bg', lightColors.text, lightColors.bg, 7],
  ['light body on surface', lightColors.text, lightColors.surface, 7],
  // secondary copy ≥ 4.5:1
  ['dark muted on bg', darkColors.muted, darkColors.bg, 4.5],
  ['dark muted on surface', darkColors.muted, darkColors.surface, 4.5],
  ['light muted on bg', lightColors.muted, lightColors.bg, 4.5],
  ['light muted on surface', lightColors.muted, lightColors.surface, 4.5],
  // link label is text too
  ['dark link on bg', darkColors.indigoText, darkColors.bg, 4.5],
  ['dark link on surface', darkColors.indigoText, darkColors.surface, 4.5],
  ['light link on bg', lightColors.indigoText, lightColors.bg, 4.5],
  ['light link on surface', lightColors.indigoText, lightColors.surface, 4.5],
  // status text (error / warn) ≥ 4:1
  ['dark error on surface', darkColors.error, darkColors.surface, 4],
  ['light error on bg', lightColors.error, lightColors.bg, 4],
  ['dark warn on surface', darkColors.warn, darkColors.surface, 4],
  ['light warn on surface', lightColors.warn, lightColors.surface, 4],
];

test('measurable contrast meets the archive thresholds', () => {
  const rows = CONTRAST_CASES.map(([label, fg, bg, min]) => {
    const ratio = contrastRatio(fg, bg);
    assert.ok(
      ratio >= min,
      `${label}: ${fg} on ${bg} = ${ratio.toFixed(2)}:1, need ≥ ${min}:1`,
    );
    return `${label} ${ratio.toFixed(2)}:1`;
  });
  // Printed so the report can quote measured numbers rather than intentions.
  console.log(`  ${rows.join('\n  ')}`);
});

test('contrast helpers are symmetric and bounded', () => {
  assert.equal(contrastRatio('#000000', '#FFFFFF'), 21);
  assert.equal(contrastRatio('#FFFFFF', '#000000'), 21);
  assert.equal(contrastRatio('#777777', '#777777'), 1);
  assert.equal(relativeLuminance('#FFFFFF'), 1);
  assert.ok(Math.abs(relativeLuminance('#000000')) < 1e-9);
  assert.throws(() => relativeLuminance('not-a-colour'));
});

test('light is lighter than dark, and light text is darker than its ground', () => {
  assert.ok(relativeLuminance(lightColors.bg) > relativeLuminance(darkColors.bg));
  assert.ok(relativeLuminance(lightColors.text) < relativeLuminance(lightColors.bg));
  assert.ok(relativeLuminance(darkColors.text) > relativeLuminance(darkColors.bg));
});

test('the preference parser falls back to system for anything unknown', () => {
  assert.equal(parsePref('system'), 'system');
  assert.equal(parsePref('light'), 'light');
  assert.equal(parsePref('dark'), 'dark');
  for (const junk of [undefined, null, '', 'DARK', 'auto', 0, 1, {}, [], 'system ']) {
    assert.equal(parsePref(junk), 'system', `parsePref(${JSON.stringify(junk)})`);
  }
});

test('system resolves from the OS scheme, dark wins when there is no signal', () => {
  assert.equal(resolveTheme('system', 'light'), LIGHT);
  assert.equal(resolveTheme('system', 'dark'), DARK);
  assert.equal(resolveTheme('system', null), DARK);
  assert.equal(resolveTheme('system', undefined), DARK);
  // An explicit choice ignores the OS completely.
  assert.equal(resolveTheme('light', 'dark'), LIGHT);
  assert.equal(resolveTheme('dark', 'light'), DARK);
});

test('toggle always lands on the opposite of what is painted', () => {
  assert.equal(togglePref('system', 'dark'), 'light');
  assert.equal(togglePref('system', 'light'), 'dark');
  assert.equal(togglePref('light', 'light'), 'dark');
  assert.equal(togglePref('dark', 'dark'), 'light');
  // Round-trip: toggling twice returns to the original painted theme.
  for (const system of ['light', 'dark', null]) {
    for (const pref of ['system', 'light', 'dark']) {
      const once = togglePref(pref, system);
      const twice = togglePref(once, system);
      assert.equal(resolveTheme(twice, system), resolveTheme(pref, system));
    }
  }
});

test('the settings cycle is system → light → dark → system', () => {
  assert.equal(cyclePref('system'), 'light');
  assert.equal(cyclePref('light'), 'dark');
  assert.equal(cyclePref('dark'), 'system');
});

test('paletteFor maps resolved theme to the matching token set', () => {
  assert.equal(paletteFor('light'), lightColors);
  assert.equal(paletteFor('dark'), darkColors);
});
