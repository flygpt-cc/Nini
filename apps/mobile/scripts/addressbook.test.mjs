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
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
const { removeRevokedPairings } = await import(
  pathToFileURL(path.join(outDir, 'pairings', 'store.js')).href
);
const { MESSAGES } = await import(pathToFileURL(path.join(outDir, 'i18n.js')).href);
const source = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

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

test('T961: a revoked row is painted "needs code", not "expired", and not current', () => {
  // The relay refused this row's token: the two reasons are different, so the
  // row must not borrow the expired chip (its copy names a date it has not).
  const revoked = pairing({
    id: 'pair_eeeeeeee',
    machineId: 'machine-echo',
    tokenRevokedAt: iso(NOW - 5000),
  });
  const rows = addressBookRows([revoked, BETA], revoked.id, NOW);
  const row = rows.find((entry) => entry.id === revoked.id);
  assert.equal(row.revoked, true);
  assert.equal(row.expired, false);
  assert.equal(row.current, true, 'it is still the active id — the route just died');
  assert.equal(rows.find((entry) => entry.id === BETA.id).revoked, false);

  // Expired *and* revoked: revoked wins, so the copy never says "expired".
  const both = pairing({
    id: 'pair_ffffffff',
    machineId: 'machine-foxtrot',
    expiresAt: iso(NOW - 1000),
    tokenRevokedAt: iso(NOW - 2000),
  });
  const bothRow = addressBookRows([both], '', NOW)[0];
  assert.equal(bothRow.revoked, true);
  assert.equal(bothRow.expired, false);
});

test('T961: tapping a revoked row asks for a new code instead of dialling', () => {
  const revoked = pairing({ id: 'pair_eeeeeeee', machineId: 'machine-echo', tokenRevokedAt: iso(NOW) });
  const plan = planPairingSwitch({ pairing: revoked, currentId: ALPHA.id, running: false, now: NOW });
  assert.equal(plan.blocked, 'revoked');
  assert.equal(plan.needsConfirm, false);
  assert.deepEqual(plan.steps, []);
  assert.equal(plan.config, undefined, 'the dead token must not reach connect()');
});

test('T961: a revoked *current* row is still tappable — that was the dead end', () => {
  // `current` used to win, and tapping the current row is a silent no-op. For a
  // revoked row that no-op is the whole bug: the live connection is already
  // dead, and the only way out is the new-code form behind this tap.
  const revoked = pairing({ id: 'pair_eeeeeeee', machineId: 'machine-echo', tokenRevokedAt: iso(NOW) });
  const plan = planPairingSwitch({
    pairing: revoked,
    currentId: revoked.id,
    running: true,
    now: NOW,
  });
  assert.equal(plan.blocked, 'revoked');
  assert.notEqual(plan.blocked, 'current');
  assert.deepEqual(plan.steps, []);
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
    // T972 — one-tap cleanup of revoked rows.
    'mobile.addressbook.clearRevoked',
    'mobile.addressbook.clearRevokedTitle',
    'mobile.addressbook.clearRevokedMessage',
    'mobile.addressbook.clearRevokedConfirm',
    'mobile.addressbook.clearRevokedDone',
    // T961 — the revoked-token row's chip / one-line reason / alert.
    'mobile.pairings.revokedChip',
    'mobile.pairings.revokedHint',
    'mobile.pairings.revokedTitle',
    'mobile.pairings.revokedMessage',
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


/* ------------------------------------------------------------------ T972 */

test('T972: one-tap cleanup removes revoked rows only, expired rows are kept', () => {
  const revoked = pairing({
    id: 'pair_rrrrrrrr',
    machineId: 'machine-revoked',
    tokenRevokedAt: iso(NOW - 1000),
  });
  const expired = pairing({
    id: 'pair_xxxxxxxx',
    machineId: 'machine-expired',
    expiresAt: iso(NOW - 1000),
  });
  const out = removeRevokedPairings([ALPHA, revoked, expired, BETA]);
  assert.equal(out.removed, 1);
  assert.deepEqual(
    out.pairings.map((row) => row.id),
    [ALPHA.id, expired.id, BETA.id],
  );
  assert.equal(removeRevokedPairings([ALPHA, BETA]).removed, 0);
});

test('T972: address book exposes cleanup only with revoked rows, behind a confirm', () => {
  const list = source('src/components/PairingList.tsx');
  const sheet = source('src/components/DetailsSheet.tsx');
  const app = source('App.tsx');

  // Entry appears only when at least one revoked row exists.
  assert.match(list, /testID="pairings-clear-revoked"/);
  assert.match(list, /revokedCount > 0/);
  assert.match(list, /onClearRevoked/);
  assert.match(list, /mobile\.addressbook\.clearRevoked/);

  // Second confirmation, then the real removed count (never a hardcoded 0).
  assert.match(sheet, /Alert\.alert\(/);
  assert.match(sheet, /mobile\.addressbook\.clearRevokedTitle/);
  assert.match(sheet, /mobile\.addressbook\.clearRevokedMessage/);
  assert.match(sheet, /style: 'destructive'/);
  assert.match(sheet, /const removed = onClearRevoked\(\)/);
  assert.match(sheet, /setClearedRevoked\(removed\)/);
  assert.match(sheet, /clearRevokedDone/);
  assert.match(sheet, /\{ n: clearedRevoked \}/);

  // The shell wires the runtime call that returns the real number.
  assert.match(app, /clearRevokedPairings/);
});

/* ---------------------------------------------------- T970 ④: 用新码更新可达 */

test('T970 ④: 4403 无限退避时不靠横幅；「用新码更新」从每一行都可达', () => {
  // Chosen option B: stay silent on 4403 (a genuinely powered-off machine would
  // make a warning noise), but prove the way out is reachable from any row —
  // including the current one, which a row tap treats as a no-op.
  const list = source('src/components/PairingList.tsx');
  const sheet = source('src/components/PairingSheet.tsx');
  const app = source('App.tsx');
  const connect = source('src/screens/ConnectScreen.tsx');

  // 1. Every row renders its own manage button, independent of revoked /
  //    expired / active state (those only change the tap's plan, not this).
  assert.equal((list.match(/testID=\{`pairing-manage-\$\{pairing\.id\}`\}/g) ?? []).length, 1);
  assert.match(list, /onPress=\{\(\) => onManage\(pairing\)\}/);
  const manageAt = list.indexOf('testID={`pairing-manage-');
  const manageEnd = list.indexOf('</Pressable>', manageAt);
  const manageBlock = list.slice(manageAt, manageEnd);
  assert.doesNotMatch(
    manageBlock,
    /revoked|expired|active\s*\?/,
    'the manage button must not be gated on row state',
  );

  // 2. That button opens PairingSheet, which always offers the update action.
  assert.match(sheet, /testID="pairing-update-code"/);
  assert.match(sheet, /onUpdateCode\(pairing\)/);
  assert.match(sheet, /mobile\.pairings\.updateHint/);

  // 3. The details sheet wires manage → the same PairingSheet in the shell, and
  //    the shell's `onUpdateCode` opens the connect form aimed at that row.
  assert.match(app, /onManagePairing=\{\(pairing\) => \{/);
  assert.match(app, /setManagePairing\(pairing\)/);
  assert.match(app, /<PairingSheet[\s\S]{0,400}onUpdateCode=\{openUpdateCode\}/);
  assert.match(app, /setScreen\(\{ name: 'connect', updatePairingId: pairing\.id \}\)/);
  assert.match(
    app,
    /<ConnectScreen[\s\S]{0,500}updatePairing=\{\s*screen\.updatePairingId\s*\?\s*pairingById\(pairingState\.pairings, screen\.updatePairingId\)\s*:\s*null/,
  );

  // 4. ConnectScreen's update entry prefills + (T970 ⑤) labels/clears the relay.
  assert.match(connect, /if \(!updatePairing\) return;/);
  assert.match(connect, /beginUpdate\(updatePairing\)/);
  assert.match(connect, /newCodeRelayPrefill\(pairing\.relayUrl\)/);

  // 5. Option B's premise: the SDK keeps retrying 4403 with a capped backoff,
  //    never a fatal stop — so the row stays visible and reachable.
  const sdk = readFileSync(
    path.resolve(appRoot, '..', '..', 'packages', 'nini-sdk-ts', 'src', 'relay-transport.ts'),
    'utf8',
  );
  assert.match(sdk, /const OFFLINE_CLOSE_CODES = new Set\(\[4403, 4411\]\)/);
  assert.match(sdk, /OFFLINE_MAX_RECONNECT_DELAY_MS = 30_000/);
  assert.doesNotMatch(sdk, /FATAL_CLOSE_CODES = new Set\(\[[^\]]*4403/);
});
