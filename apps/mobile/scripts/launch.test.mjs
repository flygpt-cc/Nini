#!/usr/bin/env node
/**
 * Launch/entry regression: the overlay's numbers must stay identical to
 * `docs/brand/MOTION.md`, and the two escape hatches (`?splash=0`,
 * `NINI_SPLASH=0`) plus the reduced-motion branch must keep working.
 *
 *   node apps/mobile/scripts/launch.test.mjs
 *
 * `src/launch/timeline.ts` imports nothing (no React, no react-native), so it is
 * compiled with the workspace `tsc` and imported here — the same module
 * `EntryOverlay.tsx` uses.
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-launch-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/launch/timeline.ts'),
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
  ENTRY_TIMELINE,
  ENTRY_TOTAL_MS,
  LAUNCH_PALETTE,
  REDUCED_FADE_MS,
  REDUCED_HOLD_MS,
  REDUCED_TOTAL_MS,
  SKIP_FADE_MS,
  entryPlan,
  groundColor,
  splashDisabled,
  splashDisabledByUrl,
  splashParam,
} = await import(pathToFileURL(path.join(outDir, 'launch/timeline.js')).href);

test('timeline matches docs/brand/MOTION.md', () => {
  // 0 ms   mark appears (92% → 100%, 0 → 1 opacity, 160 ms)
  assert.equal(ENTRY_TIMELINE.markStart, 0);
  assert.equal(ENTRY_TIMELINE.markDuration, 160);
  // 120 ms wordmark fades in under the mark (160 ms)
  assert.equal(ENTRY_TIMELINE.wordmarkStart, 120);
  assert.equal(ENTRY_TIMELINE.wordmarkDuration, 160);
  // 280 ms one indigo scan line sweeps the wordmark (180 ms)
  assert.equal(ENTRY_TIMELINE.scanStart, 280);
  assert.equal(ENTRY_TIMELINE.scanDuration, 180);
  // 460 ms hold
  assert.equal(ENTRY_TIMELINE.holdStart, 460);
  // 600 ms dissolve (120 ms)
  assert.equal(ENTRY_TIMELINE.dissolveStart, 600);
  assert.equal(ENTRY_TIMELINE.dissolveDuration, 120);
  assert.equal(ENTRY_TOTAL_MS, 720);
});

test('normal entry plan lays the phases out in order', () => {
  const plan = entryPlan(false);
  assert.deepEqual(
    plan.map((step) => step.key),
    ['mark', 'wordmark', 'scan', 'hold', 'dissolve'],
  );
  assert.deepEqual(
    plan.map((step) => step.start),
    [0, 120, 280, 460, 600],
  );
  assert.deepEqual(
    plan.map((step) => step.duration),
    [160, 160, 180, 140, 120],
  );
  // No phase starts before the previous one ends where they must not overlap:
  // mark ends at 160 while the wordmark starts at 120 (intentional overlap).
  assert.equal(plan[0].start + plan[0].duration, 160);
  assert.equal(plan[1].start, 120);
  assert.equal(plan[2].start, plan[1].start + plan[1].duration);
  assert.equal(plan[4].start, plan[3].start + plan[3].duration);
  assert.equal(plan.at(-1).start + plan.at(-1).duration, ENTRY_TOTAL_MS);
});

test('reduced motion collapses to one fade in / hold / fade out', () => {
  assert.equal(REDUCED_FADE_MS, 120);
  const plan = entryPlan(true);
  assert.deepEqual(
    plan.map((step) => step.key),
    ['fadeIn', 'reducedHold', 'fadeOut'],
  );
  // No scale and no sweep anywhere in the reduced plan.
  assert.equal(
    plan.some((step) => step.key === 'mark' || step.key === 'scan' || step.key === 'wordmark'),
    false,
  );
  assert.equal(plan[0].duration, 120);
  assert.equal(plan[2].duration, 120);
  assert.equal(plan[1].start, REDUCED_FADE_MS);
  assert.equal(plan[1].duration, REDUCED_HOLD_MS);
  assert.equal(REDUCED_TOTAL_MS, 600);
  assert.equal(plan.at(-1).start + plan.at(-1).duration, REDUCED_TOTAL_MS);
});

test('tap-to-skip budget is 150 ms and beats the timeline', () => {
  assert.equal(SKIP_FADE_MS, 150);
  assert.ok(SKIP_FADE_MS < ENTRY_TOTAL_MS);
});

test('palette is the brand palette (black / paper / indigo / mint)', () => {
  assert.equal(LAUNCH_PALETTE.darkGround, '#000000');
  assert.equal(LAUNCH_PALETTE.lightGround, '#F4F4F0');
  assert.equal(LAUNCH_PALETTE.indigo, '#5B5BF5');
  assert.equal(LAUNCH_PALETTE.mint, '#3DDC97');
  assert.equal(groundColor('dark'), '#000000');
  assert.equal(groundColor('light'), '#F4F4F0');
});

test('?splash=0 is parsed from any launch URL', () => {
  assert.equal(splashParam('cc.flygpt.nini://open?splash=0'), '0');
  assert.equal(splashParam('cc.flygpt.nini://open?a=1&splash=0'), '0');
  assert.equal(splashParam('cc.flygpt.nini://open?splash=0&x=1'), '0');
  assert.equal(splashParam('cc.flygpt.nini://open?splash=%30'), '0');
  assert.equal(splashParam('cc.flygpt.nini://open?splash=0#frag'), '0');
  assert.equal(splashParam('cc.flygpt.nini://open?splash=1'), '1');
  assert.equal(splashParam('cc.flygpt.nini://open?splash'), '');
  assert.equal(splashParam('cc.flygpt.nini://open'), null);
  assert.equal(splashParam('cc.flygpt.nini://open#splash=0'), null);
  assert.equal(splashParam(null), null);
  assert.equal(splashParam(undefined), null);
});

test('splash can be disabled by URL or by EXPO_PUBLIC_NINI_SPLASH', () => {
  assert.equal(splashDisabledByUrl('cc.flygpt.nini://open?splash=0'), true);
  assert.equal(splashDisabledByUrl('cc.flygpt.nini://open?splash=1'), false);
  assert.equal(splashDisabledByUrl(null), false);

  assert.equal(splashDisabled(undefined, null), false);
  assert.equal(splashDisabled('1', null), false);
  assert.equal(splashDisabled('0', null), true);
  assert.equal(splashDisabled('0', 'cc.flygpt.nini://open?splash=1'), true);
  assert.equal(splashDisabled(undefined, 'cc.flygpt.nini://open?splash=0'), true);
  assert.equal(splashDisabled('1', 'cc.flygpt.nini://open?splash=0'), true);
});
