#!/usr/bin/env node
/**
 * Details-sheet address book (pure, no device, no Jest).
 *
 *   node apps/mobile/scripts/addressbook.test.mjs
 *
 * The bug this pins: after a successful (auto) reconnect the connect screen —
 * and its address book — never appears again. The fix adds the address book to
 * the `⋯` details sheet, reachable from the chat top bar. These tests assert:
 *
 *   1. two pairings render two rows; an empty store renders the empty hint;
 *   2. the currently connected machine carries the `current` flag exactly once;
 *   3. tapping a non-current row plans `disconnect → connect → session`;
 *   4. an expired row never dials — it is blocked and asks for a new code;
 *   5. tokens stay masked (`••••` + last four), never the full value;
 *   6. every new copy key exists in zh and en.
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-addressbook-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/layout/addressbook.ts'),
    path.join(appRoot, 'src/pairings/store.ts'),
    path.join(appRoot, 'src/i18n.ts'),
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

const { addressBookModel, addressBookRows, planPairingSwitch, PAIRING_SWITCH_STEPS } =
  await import(pathToFileURL(path.join(outDir, 'layout', 'addressbook.js')).href);
const { MESSAGES } = await import(pathToFileURL(path.join(outDir, 'i18n.js')).href);

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const iso = (ms) => new Date(ms).toISOString();
const DAY = 24 * 60 * 60 * 1000;

function pairing(overrides = {}) {
  return {
    id: 'pair_aaaaaaaa',
    machineId: 'machine-alpha',
    machine: 'MacBook Pro',
    relayUrl: 'wss://relay.example',
    code: 'ABCDE-12345',
    clientToken: 'tok_alpha_987654',
    pairedAt: iso(NOW - 5 * DAY),
    expiresAt: iso(NOW + 2 * DAY),
    lastUsedAt: iso(NOW - 60_000),
    ...overrides,
  };
}

const ALPHA = pairing();
const BETA = pairing({
  id: 'pair_bbbbbbbb',
  machineId: 'machine-beta',
  machine: 'Studio',
  relayUrl: 'wss://relay.example',
  code: 'FGHJK-67890',
  clientToken: 'tok_beta_123456',
  lastUsedAt: iso(NOW - 3 * DAY),
});

// ------------------------------------------------------------- rows

test('two pairings render two rows; the current machine is ticked exactly once', () => {
  const rows = addressBookRows([ALPHA, BETA], ALPHA.id, NOW);
  assert.equal(rows.length, 2);
  assert.equal(rows.filter((row) => row.current).length, 1);
  assert.equal(rows.find((row) => row.current).id, ALPHA.id);
  assert.equal(rows.find((row) => row.id === BETA.id).current, false);
  assert.equal(rows.find((row) => row.id === BETA.id).expired, false);
});

test('tokens are masked to `••••` + last four; the full token never leaks', () => {
  const rows = addressBookRows([ALPHA, BETA], '', NOW);
  for (const row of rows) {
    assert.match(row.token, /^\u2022{4}/, `${row.id} must start with four bullets`);
  }
  assert.equal(rows[0].token, '\u2022\u2022\u2022\u20227654');
  assert.equal(rows[0].token, '\u2022\u2022\u2022\u2022' + ALPHA.clientToken.slice(-4));
  assert.ok(!JSON.stringify(rows).includes('tok_alpha_987654'));
});

test('an empty store yields no rows and the empty model', () => {
  const model = addressBookModel([], '', NOW);
  assert.equal(model.empty, true);
  assert.deepEqual(model.rows, []);
  assert.equal(addressBookModel([ALPHA], ALPHA.id, NOW).empty, false);
});

test('a direct connection passes an empty currentId, so no row is falsely ticked', () => {
  const rows = addressBookRows([ALPHA, BETA], '', NOW);
  assert.equal(rows.some((row) => row.current), false);
});

// ---------------------------------------------------------- switching

test('tapping a non-current row plans disconnect → connect → session', () => {
  const plan = planPairingSwitch({ pairing: BETA, currentId: ALPHA.id, running: false, now: NOW });
  assert.equal(plan.blocked, undefined);
  assert.equal(plan.needsConfirm, true);
  assert.equal(plan.warnRunning, false);
  assert.deepEqual(plan.steps, ['disconnect', 'connect', 'session']);
  assert.deepEqual(plan.steps, [...PAIRING_SWITCH_STEPS]);
  assert.deepEqual(plan.config, {
    mode: 'relay',
    relayUrl: BETA.relayUrl,
    code: BETA.code,
    clientToken: BETA.clientToken,
  });
  assert.equal(plan.pairingId, BETA.id);
});

test('a running turn warns that the current turn will be interrupted', () => {
  const plan = planPairingSwitch({ pairing: BETA, currentId: ALPHA.id, running: true, now: NOW });
  assert.equal(plan.warnRunning, true);
  assert.equal(plan.steps[0], 'disconnect');
});

test('tapping the current row is a no-op', () => {
  const plan = planPairingSwitch({ pairing: ALPHA, currentId: ALPHA.id, running: true, now: NOW });
  assert.equal(plan.blocked, 'current');
  assert.deepEqual(plan.steps, []);
  assert.equal(plan.config, undefined);
});

test('an expired row never dials: it is blocked and asks for a new code', () => {
  const expired = pairing({ id: 'pair_dddddddd', machineId: 'machine-delta', expiresAt: iso(NOW - 1000) });
  const plan = planPairingSwitch({ pairing: expired, currentId: ALPHA.id, running: false, now: NOW });
  assert.equal(plan.blocked, 'expired');
  assert.equal(plan.needsConfirm, false);
  assert.deepEqual(plan.steps, []);
  assert.equal(plan.config, undefined);
});

test('a record without a code is blocked (the E2E key cannot be derived)', () => {
  const noCode = pairing({ id: 'pair_cccccccc', machineId: 'machine-gamma', code: '' });
  const plan = planPairingSwitch({ pairing: noCode, currentId: ALPHA.id, running: false, now: NOW });
  assert.equal(plan.blocked, 'missing-code');
  assert.deepEqual(plan.steps, []);
});

// --------------------------------------------------------------- copy

test('every address-book / top-bar copy key exists in Chinese and English', () => {
  const keys = [
    'mobile.addressbook.title',
    'mobile.addressbook.switchTitle',
    'mobile.addressbook.switchMessage',
    'mobile.addressbook.switchRunning',
    'mobile.addressbook.switchConfirm',
    'mobile.addressbook.switchFailed',
    'mobile.addressbook.expiredHint',
    'mobile.pairings.emptyHintAddressbook',
    'mobile.topbar.machine.relay',
    'mobile.topbar.machine.relayPrefix',
    'mobile.topbar.machine.direct',
    'mobile.topbar.machine.unknown',
    'mobile.topbar.machine.aria',
  ];
  for (const key of keys) {
    const entry = MESSAGES[key];
    assert.ok(entry, `${key} is missing`);
    assert.ok(entry.zh.trim().length > 0, `${key} missing zh`);
    assert.ok(entry.en.trim().length > 0, `${key} missing en`);
    assert.doesNotMatch(entry.en, /[\u4e00-\u9fff]/, `${key} en must not contain CJK`);
  }
});
