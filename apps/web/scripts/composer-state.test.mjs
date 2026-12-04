#!/usr/bin/env node
/**
 * Composer visual-state ladder + stylesheet contract (no browser).
 *
 *   node apps/web/scripts/composer-state.test.mjs
 *
 * `src/lib/composerState.ts` is dependency-free TypeScript (node type
 * stripping imports it directly). Pinned here:
 *
 *   1. the ladder is idle → focus → has-text → running, offline wins;
 *   2. an empty draft keeps Send dim, a draft fills it, a refused send stays
 *      dim even with text;
 *   3. while a turn runs the filled slot is `stop` (send steps back);
 *   4. `index.css` carries the anatomy the design froze — surface, rail
 *      grow (120ms scaleY), 1.2s pulse, 80ms badge fade, 36px square, no glow
 *      focus ring, and a reduced-motion escape hatch.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const libDir = path.join(webDir, 'src', 'lib');

const { composerState, composerVisual } = await import(
  pathToFileURL(path.join(libDir, 'composerState.ts')).href
);

const css = readFileSync(path.join(webDir, 'src', 'index.css'), 'utf8');

/** Body of one CSS rule, matched literally (no CSS parser in the repo). */
function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  assert.ok(match, `missing rule: ${selector}`);
  return match[1];
}

test('state ladder: offline wins, running beats a draft, draft beats focus', () => {
  assert.equal(composerState({}), 'idle');
  assert.equal(composerState({ focused: true }), 'focus');
  assert.equal(composerState({ focused: true, hasText: true }), 'has-text');
  assert.equal(composerState({ hasText: true, running: true }), 'running');
  assert.equal(composerState({ running: true, offline: true }), 'offline');
});

test('empty draft → dim send, real draft → filled send', () => {
  assert.equal(composerVisual({}).sendTone, 'dim');
  assert.equal(composerVisual({ focused: true }).sendTone, 'dim');
  assert.equal(composerVisual({ hasText: true }).sendTone, 'filled');
  assert.equal(composerVisual({ hasText: true, focused: true }).sendTone, 'filled');
  assert.equal(composerVisual({ hasText: true, offline: true }).sendTone, 'dim');
});

test('a draft that cannot be sent does not promise a filled button', () => {
  assert.equal(composerVisual({ hasText: true, sendable: false }).sendTone, 'dim');
});

test('running hands the filled slot to stop and steps send back to dim', () => {
  const visual = composerVisual({ hasText: true, running: true });
  assert.equal(visual.state, 'running');
  assert.equal(visual.primary, 'stop');
  assert.equal(visual.sendTone, 'dim');
  assert.equal(composerVisual({ hasText: true }).primary, 'send');
});

test('surface: raised-2, top+bottom hairline, 10px radius, 20px sides', () => {
  const composer = rule('.composer');
  assert.match(composer, /background:\s*var\(--bg-raised-2\)/);
  assert.match(composer, /border-top:\s*1px solid var\(--border\)/);
  assert.match(composer, /border-bottom:\s*1px solid var\(--border\)/);
  assert.match(composer, /border-radius:\s*10px/);
  // Four closed borders are the cardinal sin of this design.
  assert.doesNotMatch(composer, /border-left|border-right|border:\s*1px/);
});

test('rail: 2px, scaleY(0) → 1 in 120ms on focus, brand when lit', () => {
  const rail = rule('.composer-rail');
  assert.match(rail, /width:\s*2px/);
  assert.match(rail, /transform:\s*scaleY\(0\)/);
  assert.match(rail, /transform 120ms/);

  const lit = css.match(
    /\.composer:focus-within \.composer-rail,\s*\n\.composer\[data-state='has-text'\] \.composer-rail,\s*\n\.composer\[data-state='running'\] \.composer-rail \{([^}]*)\}/,
  );
  assert.ok(lit, 'focus / has-text / running must share the lit rail rule');
  assert.match(lit[1], /transform:\s*scaleY\(1\)/);
  assert.match(lit[1], /background:\s*var\(--indigo\)/);
});

test('running rail pulses once per 1.2s and freezes under reduced motion', () => {
  assert.match(
    css,
    /\.composer\[data-state='running'\] \.composer-rail \{\s*animation: composer-rail-pulse 1\.2s/,
  );
  const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
  assert.match(reduced, /\.composer\[data-state='running'\] \.composer-rail \{[\s\S]*?animation:\s*none/);
  assert.match(reduced, /opacity:\s*0\.7/);
});

test('send is a 36px square with a dim / filled / stop ladder, no glow', () => {
  const send = rule('.composer .composer-send');
  assert.match(send, /width:\s*36px/);
  assert.match(send, /height:\s*36px/);
  assert.match(rule(".composer .composer-send[data-tone='dim']"), /background:\s*transparent/);
  assert.match(rule(".composer .composer-send[data-tone='filled']"), /background:\s*var\(--indigo\)/);
  assert.match(rule(".composer .composer-send[data-tone='stop']"), /background:\s*var\(--err\)/);
  // The editable line owns no box: no ring, no glow on focus.
  assert.match(rule('.composer textarea:focus'), /box-shadow:\s*none/);
  assert.match(rule('.composer textarea'), /border:\s*0/);
});

test('badge fades in 80ms; compact hint exists for phones', () => {
  assert.match(rule('@keyframes composer-badge-in'), /opacity:\s*0/);
  assert.match(css, /animation:\s*composer-badge-in 80ms/);
  assert.match(rule('.composer-hint-compact'), /display:\s*none/);
});

test('label row: 11px uppercase with letter-spacing, hint uses a readable muted', () => {
  const label = rule('.composer-label');
  assert.match(label, /font-size:\s*11px/);
  assert.match(label, /letter-spacing:\s*0\.14em/);
  assert.match(label, /text-transform:\s*uppercase/);
  // Muted (not faint) — the label/hint copy still needs ≥4.5:1 on the surface.
  assert.match(rule('.composer-hint'), /color:\s*var\(--text-muted\)/);
  assert.match(css, /\.composer textarea::placeholder \{[^}]*color:\s*var\(--text-muted\)/);
  // Active label brightens to the text token (brand indigo-soft is 4.45:1 on
  // the raised surface, below the doc's ≥4.5 gate for label copy).
  assert.match(
    css,
    /\.composer\[data-state='running'\] \.composer-label \{\s*color: var\(--text\)/,
  );
});
