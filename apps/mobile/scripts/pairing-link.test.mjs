#!/usr/bin/env node
/**
 * T826 — the QR hand-off payload, no device, no renderer.
 *
 *   node apps/mobile/scripts/pairing-link.test.mjs
 *
 * What must hold, each one a promise the feature makes:
 *
 *   1. **Round trip** — `buildPairLink` → `parsePairLink` returns the same three
 *      fields, including a relay URL full of `:`/`/` (i.e. real encoding).
 *   2. **`v=1` is checked, not assumed** — `v=2` and a *missing* `v` are errors
 *      with their own copy. A newer A must never be read as an old one.
 *   3. **The real code shape** — 10 Crockford Base32 chars, and the legacy
 *      v1.2 6-digit code, both accepted; `I`/`L`→`1`, `O`→`0`, dashes/space
 *      dropped. No hard-coded "6 digits" anywhere.
 *   4. **A failure never echoes the code** — `detail` may name a field, never a
 *      credential.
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
const outDir = mkdtempSync(path.join(appRoot, '.tmp-pairing-link-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/pairings/link.ts'),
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
  { stdio: 'pipe' },
);

const link = await import(pathToFileURL(path.join(outDir, 'link.js')).href);

// A realistic relay URL: the encoding has to survive `:` and `/`.
const RELAY = 'wss://relay.nini.app';
const MACHINE = 'machine_7f3a91c2';
// Shapes only — no live code is ever copied into a test.
const CODE10 = 'AB12CDE34F';
const CODE6 = '418302';

// ------------------------------------------------------------------ round trip
test('a 10-char code survives build → parse with every field intact', () => {
  const text = link.buildPairLink({ relayUrl: RELAY, code: CODE10, machineId: MACHINE });
  assert.equal(text, `nini://pair?v=1&r=wss%3A%2F%2Frelay.nini.app&c=${CODE10}&m=${MACHINE}`);

  const parsed = link.parsePairLink(text);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.payload, { relayUrl: RELAY, code: CODE10, machineId: MACHINE });
});

test('the dash a human sees is not part of the payload', () => {
  const text = link.buildPairLink({ relayUrl: RELAY, code: 'ab12c-de34f', machineId: MACHINE });
  assert.match(text, /[?&]c=AB12CDE34F(&|$)/);
  const parsed = link.parsePairLink(text);
  assert.equal(parsed.ok && parsed.payload.code, CODE10);
});

test('a legacy 6-digit code round-trips too (v1.2 relay still mints them)', () => {
  const text = link.buildPairLink({ relayUrl: RELAY, code: CODE6, machineId: MACHINE });
  const parsed = link.parsePairLink(text);
  assert.equal(parsed.ok && parsed.payload.code, CODE6);
});

test('parsing tolerates surrounding whitespace and a trailing slash', () => {
  const text = `  nini://pair/?v=1&r=${encodeURIComponent(RELAY)}&c=${CODE10}&m=${MACHINE}  `;
  const parsed = link.parsePairLink(text);
  assert.equal(parsed.ok, true, 'a scanner may hand over the string with spaces');
});

// --------------------------------------------------------------- version gate
test('v=2 is refused, with the version named (never silently read as v1)', () => {
  const text = `nini://pair?v=2&r=${encodeURIComponent(RELAY)}&c=${CODE10}&m=${MACHINE}`;
  const parsed = link.parsePairLink(text);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.reason, 'unsupported-version');
  assert.equal(parsed.detail, '2');
});

test('a missing v is refused, not defaulted to 1', () => {
  const text = `nini://pair?r=${encodeURIComponent(RELAY)}&c=${CODE10}&m=${MACHINE}`;
  const parsed = link.parsePairLink(text);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.reason, 'unsupported-version');
  assert.equal(parsed.detail, '');
});

test('every version problem maps to its own copy key', () => {
  const text = `nini://pair?v=9&r=${encodeURIComponent(RELAY)}&c=${CODE10}&m=${MACHINE}`;
  const parsed = link.parsePairLink(text);
  assert.equal(parsed.ok, false);
  assert.equal(link.PAIR_LINK_COPY[parsed.reason], 'mobile.scan.unsupportedVersion');
  assert.notEqual(link.PAIR_LINK_COPY[parsed.reason], link.PAIR_LINK_COPY['not-a-pair-link']);
});

// ------------------------------------------------------------- code normalising
test('I/L read as 1 and O as 0 — the same folds as nini_relay.pairing', () => {
  // The Python test pins exactly these: normalize_pairing_code("IOL1") == "1011".
  assert.equal(link.normalizeCode('IOL1'), '1011');
  assert.equal(link.normalizeCode(' AB12C DE34F '), CODE10);
  assert.equal(link.normalizeCode('ab12c-de34f'), CODE10);
  // A code typed with the confusable letters still parses to a canonical one.
  const text = `nini://pair?v=1&r=${encodeURIComponent(RELAY)}&c=AB12C-DE34F&m=${MACHINE}`;
  assert.equal(link.parsePairLink(text).payload.code, CODE10);
});

test('both real lengths are accepted and nothing assumes six', () => {
  assert.equal(link.isPairCode(CODE10), true);
  assert.equal(link.isPairCode('AB12C-DE34F'), true);
  assert.equal(link.isPairCode(CODE6), true);
  // 8 chars is neither shape: refuse it rather than sending garbage to a relay.
  assert.equal(link.isPairCode('AB12CDE3'), false);
  assert.equal(link.isPairCode('AB12CDE34@'), false, '@ is not Crockford');
  assert.equal(link.isPairCode('AB12CDE34U'), false, 'U is never emitted');
  // I / L / O are *readable* (folded), so they normalise into a valid code.
  assert.equal(link.isPairCode('AB12CDE34I'), true);
});

test('formatCode puts the dash back for humans, and leaves 6 digits alone', () => {
  assert.equal(link.formatCode(CODE10), 'AB12C-DE34F');
  assert.equal(link.formatCode('ab12cde34f'), 'AB12C-DE34F');
  assert.equal(link.formatCode(CODE6), CODE6);
});

// ------------------------------------------------------------------ rejections
test('a shop QR is not a pairing link, and is not an error card', () => {
  for (const text of ['https://example.com', 'WIFI:S:shop;T:WPA;P:x;;', 'nini://other?v=1', '']) {
    assert.equal(link.looksLikePairLink(text), false, text);
    const parsed = link.parsePairLink(text);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.reason, 'not-a-pair-link');
  }
});

test('a nini://pair link with the right shape is recognised before parsing', () => {
  assert.equal(link.looksLikePairLink(`NINI://pair?v=1&c=${CODE10}`), true);
});

test('a relay that is not a websocket/http URL is refused, and named', () => {
  const text = `nini://pair?v=1&r=ftp%3A%2F%2Fexample.com&c=${CODE10}&m=${MACHINE}`;
  const parsed = link.parsePairLink(text);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.reason, 'bad-relay');
});

test('each missing field has its own reason and copy key', () => {
  const fields = [
    ['r', `r=${encodeURIComponent(RELAY)}`, 'missing-relay', 'mobile.scan.missingRelay'],
    ['c', `c=${CODE10}`, 'missing-code', 'mobile.scan.missingCode'],
    ['m', `m=${MACHINE}`, 'missing-machine', 'mobile.scan.missingMachine'],
  ];
  const all = { r: `r=${encodeURIComponent(RELAY)}`, c: `c=${CODE10}`, m: `m=${MACHINE}` };
  for (const [field, , reason, copy] of fields) {
    const query = ['v=1', ...Object.entries(all).filter(([key]) => key !== field).map(([, part]) => part)];
    const parsed = link.parsePairLink(`nini://pair?${query.join('&')}`);
    assert.equal(parsed.ok, false, `${field} missing`);
    assert.equal(parsed.reason, reason);
    assert.equal(link.PAIR_LINK_COPY[reason], copy);
  }
});

test('a malformed code is refused without echoing it', () => {
  const text = `nini://pair?v=1&r=${encodeURIComponent(RELAY)}&c=NOTACODE&m=${MACHINE}`;
  const parsed = link.parsePairLink(text);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.reason, 'bad-code');
  assert.equal(parsed.detail, '', 'a rejected code is never repeated in the detail');
  assert.equal(JSON.stringify(parsed).includes('NOTACODE'), false);
});

test('an unparseable percent escape does not throw inside a scanner callback', () => {
  const text = `nini://pair?v=1&r=${encodeURIComponent(RELAY)}&c=${CODE10}&m=machine_%E0%A4%A`;
  const parsed = link.parsePairLink(text);
  assert.equal(parsed.ok, true, 'the rest of the payload is still readable');
});
