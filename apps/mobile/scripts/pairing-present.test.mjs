#!/usr/bin/env node
/**
 * T826 — A's one-time code card: ten minutes, one use, never persisted.
 *
 *   node apps/mobile/scripts/pairing-present.test.mjs
 *
 * What must hold:
 *
 *   1. **The request is `{ttl: 600, single_use: true}`** — the card's frozen
 *      product decision, asserted as a constant so no screen can drift.
 *   2. **The countdown is derived, not guessed** — `expires_at` in, `m:ss` out,
 *      and at zero the code is expired (the card stops showing it).
 *   3. **The QR needs all three fields** — a response that lost its relay or
 *      machine id still shows the plaintext code and says *which* one is
 *      missing, instead of painting an unreadable QR.
 *   4. **Nothing here can persist a credential.** This file is compiled **alone**
 *      and imported by node: if it ever grew an `AsyncStorage` / `console` /
 *      React Native import, this test would fail to load rather than silently
 *      ship a logger. The last test also greps the screen for the same thing.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(appRoot, '.tmp-pairing-present-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/pairings/present.ts'),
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

const present = await import(pathToFileURL(path.join(outDir, 'present.js')).href);

const RELAY = 'wss://relay.nini.app';
const MACHINE = 'machine_7f3a91c2';
const CODE = 'AB12C-DE34F';

// ------------------------------------------------------------- the request
test('the card mints a ten-minute, single-use code', () => {
  assert.deepEqual({ ...present.SHOWN_CODE_REQUEST }, { ttl: 600, single_use: true });
  assert.equal(present.SHOWN_CODE_TTL_SECONDS, 600);
});

test('T1331: only host=true asks for a host-level code', () => {
  // Default / false: exactly the frozen member request (no `host` key at all).
  for (const body of [present.shownCodeRequest(), present.shownCodeRequest(false)]) {
    assert.deepEqual(body, { ttl: 600, single_use: true });
    assert.equal('host' in body, false, 'member QR request must not carry a host key');
  }
  assert.deepEqual(present.shownCodeRequest(true), {
    ttl: 600,
    single_use: true,
    host: true,
  });
  // The general roster code: `{}` for everyone except the local host.
  for (const body of [present.pairCodeRequest(), present.pairCodeRequest(false)]) {
    assert.deepEqual(body, {});
    assert.equal('host' in body, false, 'member code request must stay an empty body');
  }
  assert.deepEqual(present.pairCodeRequest(true), { host: true });
  // The frozen member constant itself did not drift.
  assert.deepEqual({ ...present.SHOWN_CODE_REQUEST }, { ttl: 600, single_use: true });
});

// --------------------------------------------------------------- countdown
test('secondsLeft counts down from expires_at and floors at zero', () => {
  const now = Date.parse('2026-12-13T10:00:00Z');
  assert.equal(present.secondsLeft('2026-12-13T10:10:00Z', now), 600);
  assert.equal(present.secondsLeft('2026-12-13T10:09:01Z', now), 541);
  assert.equal(present.secondsLeft('2026-12-13T10:00:00Z', now), 0);
  assert.equal(present.secondsLeft('2026-12-13T09:59:00Z', now), 0, 'never negative');
});

test('an absent or unreadable expiry is unknown, not infinite', () => {
  assert.equal(present.secondsLeft(null, Date.now()), null);
  assert.equal(present.secondsLeft('', Date.now()), null);
  assert.equal(present.secondsLeft('下周二', Date.now()), null);
  assert.equal(present.countdownText(null), '', 'no invented countdown');
});

test('countdownText is m:ss and never 60 seconds in the seconds field', () => {
  assert.equal(present.countdownText(600), '10:00');
  assert.equal(present.countdownText(599), '9:59');
  assert.equal(present.countdownText(59), '0:59');
  assert.equal(present.countdownText(0), '0:00');
});

test('at zero the code is expired — the card stops showing it', () => {
  assert.equal(present.codeExpired(0), true);
  assert.equal(present.codeExpired(1), false);
  assert.equal(present.codeExpired(null), false, 'unknown expiry is not "expired"');
});

// ------------------------------------------------------------------- the QR
test('a complete response yields the three QR fields', () => {
  const input = present.shownPairQrInput({
    code: CODE,
    relayUrl: RELAY,
    machineId: MACHINE,
    expiresAt: '2026-12-13T10:10:00Z',
  });
  assert.deepEqual(input, { relayUrl: RELAY, code: CODE, machineId: MACHINE });
});

test('T1333: an agent/client relay URL is normalized to the base before the QR', () => {
  const show = (relayUrl) =>
    present.shownPairQrInput({ code: CODE, relayUrl, machineId: MACHINE, expiresAt: null });
  assert.deepEqual(show('wss://relay.example/v1/agent'), {
    relayUrl: 'wss://relay.example',
    code: CODE,
    machineId: MACHINE,
  });
  assert.equal(show('wss://relay.example/v1/agent/').relayUrl, 'wss://relay.example');
  assert.equal(show('wss://relay.example/v1/client').relayUrl, 'wss://relay.example');
  assert.equal(show('wss://relay.example/prefix/v1/agent').relayUrl, 'wss://relay.example/prefix');
  // Normal paths are not touched, and the old no-suffix / trailing-slash
  // shapes keep behaving as before.
  assert.equal(show('wss://relay.example/v1/agentfoo').relayUrl, 'wss://relay.example/v1/agentfoo');
  assert.equal(show('wss://relay.example').relayUrl, 'wss://relay.example');
  assert.equal(show('wss://relay.example/').relayUrl, 'wss://relay.example/');
});

test('a response missing a field shows none, and names the field', () => {
  const noRelay = { code: CODE, relayUrl: null, machineId: MACHINE, expiresAt: null };
  assert.equal(present.shownPairQrInput(noRelay), null);
  assert.equal(present.missingQrReason(noRelay), 'relay');

  const noMachine = { code: CODE, relayUrl: RELAY, machineId: '  ', expiresAt: null };
  assert.equal(present.shownPairQrInput(noMachine), null);
  assert.equal(present.missingQrReason(noMachine), 'machine');

  const noCode = { code: '', relayUrl: RELAY, machineId: MACHINE, expiresAt: null };
  assert.equal(present.shownPairQrInput(noCode), null);
  assert.equal(present.missingQrReason(noCode), 'code');

  const complete = { code: CODE, relayUrl: RELAY, machineId: MACHINE, expiresAt: null };
  assert.equal(present.missingQrReason(complete), null);
});

// --------------------------------------------------------- no persistence path
test('the module a credential lives in cannot reach storage or a logger', () => {
  const source = readFileSync(path.join(appRoot, 'src/pairings/present.ts'), 'utf8');
  for (const forbidden of ['AsyncStorage', 'localStorage', 'console.', 'SecureStore', 'fetch(']) {
    assert.equal(source.includes(forbidden), false, `present.ts must not contain ${forbidden}`);
  }
  // And it really is standalone: the compiled file imports nothing at all.
  const compiled = readFileSync(path.join(outDir, 'present.js'), 'utf8');
  assert.equal(/require\(/.test(compiled), false, 'a dependency-free compile has no requires');
});
