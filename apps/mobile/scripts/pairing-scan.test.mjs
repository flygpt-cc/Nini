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
 *   4. **T940 — a typed code is presented to the relay once.** The confirm step
 *      needs one probe dial, and that dial spends a `single_use` code; the
 *      confirm dial must therefore carry the token the probe was given, not the
 *      code again. The fake relay below spends a code exactly like
 *      `nini_relay/registry.py::consume_code`, so "the connect failed" is
 *      reproduced, not asserted from a comment.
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
    // T940 — the typed-code decision, compiled by the same pass (it imports
    // nothing, so it needs no extra resolution flags).
    path.join(appRoot, 'src/pairings/manual-entry.ts'),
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
const manual = await import(pathToFileURL(path.join(outDir, 'manual-entry.js')).href);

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

/* ------------------------------------------------------------------------- *
 * T940 — the typed code: probe, confirm, then dial without re-presenting it.
 *
 * The fake relay is `/v1/client` reduced to what the bug depends on
 * (`nini_relay/app.py` lines 578-616 + `registry.py::consume_code`):
 *   - a dial that carries `clientToken` travels `?ct=…` and never touches a code;
 *   - a dial that carries the code resolves it, is refused once it is spent,
 *     and otherwise **spends it when `single_use`** and mints a `client_token`
 *     on the same route.
 * `manualEntry()` is `ConnectScreen.submit` → confirm card → `confirmAndConnect`
 * with the renderer removed: same two steps, same order, same decision module.
 * ------------------------------------------------------------------------- */

function fakeRelay({ singleUse }) {
  const state = { codeSpent: false, codeDials: 0, tokenDials: 0, dials: [] };
  const dial = (payload) => {
    state.dials.push(payload);
    if ((payload.clientToken ?? '').trim()) {
      state.tokenDials += 1;
      // `?ct=` is resolved against the token table, which outlives the code.
      return { ok: true, machine: MACHINE };
    }
    state.codeDials += 1;
    if (state.codeSpent) return { ok: false, code: 'invalid_code' };
    if (singleUse) state.codeSpent = true;
    return { ok: true, machine: MACHINE, clientToken: `ct_${state.codeDials}` };
  };
  return { state, dial };
}

/**
 * One whole typed entry, including the "Back → retype the same code" path.
 * Returns what the screen would have done, plus the relay's own counters.
 */
function manualEntry(relay, { relayUrl, code, memo = null }) {
  const first = manual.planBeforeProbe({ relayUrl, code, memo });
  let clientToken = '';
  if (first.kind === 'probe') {
    const probed = relay.dial(first.dial);
    if (!probed.ok) return { ok: false, stage: 'probe', code: probed.code };
    clientToken = probed.clientToken ?? '';
  } else {
    clientToken = first.memo.clientToken;
  }
  // The confirm card sits here; only then does the real dial run.
  const { dial, afterConfirm } = manual.planConnect({ relayUrl, code, clientToken });
  assert.equal(afterConfirm, true, 'the real dial always follows the confirm card');
  const connected = relay.dial(dial);
  return {
    ok: connected.ok,
    stage: connected.ok ? 'connected' : 'confirm',
    code: connected.code,
    afterConfirm,
    dials: relay.state.dials,
  };
}

const TYPED = { relayUrl: RELAY, code: CODE };

test('T940: a single-use code survives the confirm probe', () => {
  const relay = fakeRelay({ singleUse: true });
  const result = manualEntry(relay, TYPED);

  // The bug: the probe spent the code, so the dial that followed was refused.
  assert.equal(result.ok, true, 'typed single-use code must connect');
  assert.equal(result.stage, 'connected');

  // The hard count: how many dials presented the *code* (each one may spend it).
  assert.equal(
    manual.codeDials(result.dials),
    1,
    `the code may be presented once, saw ${manual.codeDials(result.dials)}`,
  );
  assert.equal(relay.state.codeDials, 1);
  // …and the confirm dial rode the token the probe minted.
  assert.equal(manual.tokenDials(result.dials), 1);
  assert.equal(relay.state.tokenDials, 1);
  assert.equal(relay.state.codeSpent, true, 'the one-use code is spent exactly once');
});

test('T940: a multi-use code still goes through the confirm card', () => {
  const relay = fakeRelay({ singleUse: false });
  const result = manualEntry(relay, TYPED);

  assert.equal(result.ok, true);
  assert.equal(result.stage, 'connected');
  // Pinned so that fixing the one-use case cannot quietly delete the step that
  // shows which machine and which directory a code opens (ADR-0002 §4).
  assert.equal(result.afterConfirm, true);
  assert.equal(relay.state.codeDials, 1, 'the probe still runs for a multi-use code');
  assert.equal(manual.codeDials(result.dials), 1);
});

test('T940: the confirm dial carries the code and the token but presents only the token', () => {
  const plan = manual.planConnect({ ...TYPED, clientToken: 'ct_1' });
  const { dial } = plan;
  // The code stays on the object: §17 derives the E2E key from it, and a
  // token-only dial could not be sealed.
  assert.equal(dial.code, CODE);
  assert.equal(dial.clientToken, 'ct_1');
  assert.equal(dial.mode, 'relay');
  // A token dial mints no token of its own, so the caller owes the address book
  // a write — otherwise the machine never reaches it (see `planConnect`).
  assert.equal(plan.recordsPairing, true);
  // No token (a relay too old to mint one) → the code is presented, as before,
  // and the store's own `syncPairing` records the row from the fresh token.
  const fallback = manual.planConnect({ ...TYPED, clientToken: '  ' });
  assert.equal('clientToken' in fallback.dial, false);
  assert.equal(manual.codeDials([fallback.dial]), 1);
  assert.equal(fallback.recordsPairing, false);
});

test('T940: "Back" then retyping the same code does not probe again', () => {
  const relay = fakeRelay({ singleUse: true });
  const memo = { ...TYPED, clientToken: 'ct_1' };

  // The probe already spent this code; a second probe would answer invalid_code.
  const again = manual.planBeforeProbe({ ...TYPED, memo });
  assert.equal(again.kind, 'reuse');
  const result = manualEntry(relay, { ...TYPED, memo });
  assert.equal(result.ok, true);
  assert.equal(relay.state.codeDials, 0, 'a memo is not a dial');
  assert.equal(relay.state.tokenDials, 1);

  // A memo belongs to one relay+code only: editing either rebuilds the card.
  assert.equal(manual.planBeforeProbe({ ...TYPED, code: 'ZZZZZ99999', memo }).kind, 'probe');
  assert.equal(
    manual.planBeforeProbe({ ...TYPED, relayUrl: 'wss://other.example', memo }).kind,
    'probe',
  );
  // A probe that minted no token is not a reusable memo.
  assert.equal(
    manual.planBeforeProbe({ ...TYPED, memo: { ...TYPED, clientToken: '' } }).kind,
    'probe',
  );
});
