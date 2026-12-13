#!/usr/bin/env node
/**
 * T826 — B's scanner decisions, no camera, no renderer.
 *
 *   node apps/mobile/scripts/pairing-scan.test.mjs
 *
 * What must hold:
 *
 *   1. **Only our link stops the scanner.** A Wi-Fi sticker in the same frame is
 *      ignored silently — an error card per stranger's QR would read as "broken".
 *   2. **A link we recognise but cannot honour says why** (`v=2` from a newer A)
 *      — and never echoes the code.
 *   3. **One dial per code.** iOS fires `onBarcodeScanned` many times per
 *      second; a second dial would spend a `single_use` code and fail in a way
 *      the user cannot explain.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(appRoot, '.tmp-pairing-scan-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/pairings/scan.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    path.join(appRoot, 'src/pairings'),
    '--module',
    'commonjs',
    '--target',
    'es2022',
    '--moduleResolution',
    'node10',
    '--strict',
    '--skipLibCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const scan = await import(pathToFileURL(path.join(outDir, 'scan.js')).href);

const RELAY = 'wss://relay.nini.app';
const MACHINE = 'machine_7f3a91c2';
const CODE = 'AB12CDE34F';
const LINK = `nini://pair?v=1&r=${encodeURIComponent(RELAY)}&c=${CODE}&m=${MACHINE}`;

// --------------------------------------------------------------- classification
test('a valid link becomes a payload', () => {
  const outcome = scan.scanOnce(LINK);
  assert.equal(outcome.kind, 'pair');
  assert.deepEqual(outcome.payload, { relayUrl: RELAY, code: CODE, machineId: MACHINE });
});

test('somebody else’s QR is ignored, not an error', () => {
  for (const text of ['WIFI:S:shop;T:WPA;P:hunter2;;', 'https://example.com/menu', '']) {
    assert.equal(scan.scanOnce(text).kind, 'ignored', text);
  }
});

test('a pairing link from a newer app is refused with its own line', () => {
  const outcome = scan.scanOnce(LINK.replace('v=1', 'v=2'));
  assert.equal(outcome.kind, 'error');
  assert.equal(outcome.reason, 'unsupported-version');
  assert.equal(outcome.detail, '2');
  assert.equal(outcome.copyKey, 'mobile.scan.unsupportedVersion');
  assert.equal(outcome.headlineKey, 'mobile.scan.notUsable');
});

test('a refusal never repeats the code back to the screen', () => {
  const outcome = scan.scanOnce(`nini://pair?v=1&r=${encodeURIComponent(RELAY)}&c=NOPE&m=${MACHINE}`);
  assert.equal(outcome.kind, 'error');
  assert.equal(outcome.reason, 'bad-code');
  assert.equal(JSON.stringify(outcome).includes('NOPE'), false);
});

// ------------------------------------------------------------------- the gate
test('the same frame is not processed twice in a row', () => {
  const gate = scan.newScanGate();
  assert.equal(scan.acceptFrame(gate, LINK, 1000), true);
  assert.equal(scan.acceptFrame(gate, LINK, 1050), false, '50 ms later: camera repeat');
  assert.equal(scan.acceptFrame(gate, LINK, 1000 + scan.SCAN_REPEAT_WINDOW_MS), true);
});

test('a different code in the same second is still accepted', () => {
  const gate = scan.newScanGate();
  assert.equal(scan.acceptFrame(gate, LINK, 1000), true);
  assert.equal(scan.acceptFrame(gate, LINK.replace('m=', 'm=x'), 1010), true);
});

test('after a dial the scanner is latched shut', () => {
  const gate = scan.newScanGate();
  assert.equal(scan.acceptFrame(gate, LINK, 1000), true);
  scan.latchScanGate(gate, LINK, 1000);
  assert.equal(scan.acceptFrame(gate, LINK, 999999), false, 'no second dial');
  assert.equal(scan.acceptFrame(gate, LINK.replace('c=', 'c=ZZZZZ11111&x='), 999999), false);
});

test('an empty frame never counts', () => {
  const gate = scan.newScanGate();
  assert.equal(scan.acceptFrame(gate, '', 0), false);
  assert.equal(scan.acceptFrame(gate, '   ', 1), false);
});

test('the hint copy key is the one the screen renders', () => {
  assert.equal(scan.SCAN_HINT_KEY, 'mobile.scan.hint');
});
