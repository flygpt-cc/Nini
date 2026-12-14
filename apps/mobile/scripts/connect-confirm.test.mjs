#!/usr/bin/env node
/**
 * S2b — confirm which machine a pairing code opens, before connecting.
 *
 *   node apps/mobile/scripts/connect-confirm.test.mjs
 *
 * A pairing code is **full access to a workspace** (ADR-0002 §4), so the rules
 * pinned here decide what a user is told they are handing over.
 * `src/screens/connect-confirm.ts` has no imports, so node imports it directly
 * (type stripping, same as `scripts/i18n.test.mjs`).
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, '..', 'src');

const {
  isKnownMachine,
  peerDisplayName,
  peerFromInfo,
  peerHeading,
  peerProblemFromError,
  peerScope,
} = await import(pathToFileURL(path.join(srcDir, 'screens/connect-confirm.ts')).href);
const { MESSAGES, setLang, t } = await import(pathToFileURL(path.join(srcDir, 'i18n.ts')).href);

const INFO = {
  name: '心怡的 MacBook',
  version: '0.4.2',
  workspace: '/Users/yuki/work/shop',
  relay: { machine_id: 'm_ac19f2', connected: true, paired_clients: 0 },
};

test('a peer needs a real relay.machine_id', () => {
  assert.equal(peerFromInfo(INFO)?.machineId, 'm_ac19f2');
  // No identity → no confirmable peer. Keying by the relay host is the bug that
  // merged unrelated machines (see pairings/store.ts).
  assert.equal(peerFromInfo({ name: 'x', relay: {} }), null);
  assert.equal(peerFromInfo({ name: 'x' }), null);
  assert.equal(peerFromInfo({ relay: { machine_id: '   ' } }), null);
  assert.equal(peerFromInfo(null), null);
  assert.equal(peerFromInfo('nonsense'), null);
});

test('name falls back to the id, workspace stays empty rather than invented', () => {
  const peer = peerFromInfo({ relay: { machine_id: 'm_1' } });
  assert.equal(peer.name, 'm_1');
  assert.equal(peer.workspace, '');
  assert.equal(peer.version, '');
  // An empty workspace must never become a path-looking string.
  assert.equal(peerScope(peer), 'm_1');
});

test('scope prefers the workspace, never the display name', () => {
  const peer = peerFromInfo(INFO);
  assert.equal(peerHeading(peer), '心怡的 MacBook');
  assert.equal(peerScope(peer), '/Users/yuki/work/shop');
  // A renamed machine still shows the real directory it opens.
  assert.equal(peerScope({ ...peer, name: '家里的电脑' }), '/Users/yuki/work/shop');
  assert.equal(peerScope(null), '');
  assert.equal(peerHeading(null), '');
});

test('a wrong/expired code and a dead relay need different actions', () => {
  // Same fix for mistyped and expired: ask the computer for a new code.
  assert.equal(peerProblemFromError(new Error('relay rejected code (401)')), 'bad-code');
  assert.equal(peerProblemFromError(new Error('HTTP 403 forbidden')), 'bad-code');
  assert.equal(peerProblemFromError(new Error('pairing_code_not_found (404)')), 'bad-code');
  // The relay being down is not the user's fault and has no user-side fix.
  assert.equal(peerProblemFromError(new Error('HTTP 503 relay_offline')), 'relay-offline');
  assert.equal(peerProblemFromError(new Error('ECONNREFUSED')), 'relay-offline');
  // Anything unrecognised stays unrecognised — never guess a cause.
  assert.equal(peerProblemFromError(new Error('boom')), 'unknown');
  assert.equal(peerProblemFromError(undefined), 'unknown');
});

test('"already paired" is compared on the identity the store keys on', () => {
  const known = [{ machineId: 'm_ac19f2' }, { machineId: 'm_other' }];
  assert.equal(isKnownMachine(peerFromInfo(INFO), known), true);
  assert.equal(isKnownMachine(peerFromInfo({ relay: { machine_id: 'm_new' } }), known), false);
  assert.equal(isKnownMachine(null, known), false);
  assert.equal(isKnownMachine(peerFromInfo(INFO), []), false);
});

test('the saved display name wins over the daemon name', () => {
  const peer = peerFromInfo(INFO);
  assert.equal(peerDisplayName(peer, '公司机'), '公司机');
  assert.equal(peerDisplayName(peer, '   '), '心怡的 MacBook');
  assert.equal(peerDisplayName(peer, null), '心怡的 MacBook');
});

const CONFIRM_KEYS = [
  'mobile.confirm.title',
  'mobile.confirm.scope',
  'mobile.confirm.machineId',
  'mobile.confirm.grant',
  'mobile.confirm.known',
  'mobile.confirm.connect',
  'mobile.confirm.back',
  'mobile.confirm.probing',
  'mobile.confirm.unknown',
  'mobile.confirm.badCode',
  'mobile.confirm.relayOffline',
  'mobile.confirm.failed',
  'mobile.confirm.codeBurned',
  'mobile.confirm.retryable',
];

test('every confirm copy key exists in zh and en, and en has no CJK', () => {
  const cjk = /[\u4e00-\u9fff]/;
  for (const key of CONFIRM_KEYS) {
    const entry = MESSAGES[key];
    assert.ok(entry, `missing copy key: ${key}`);
    assert.ok(entry.zh.trim().length > 0, `${key}.zh is empty`);
    assert.ok(entry.en.trim().length > 0, `${key}.en is empty`);
    assert.equal(cjk.test(entry.en), false, `${key}.en contains CJK: ${entry.en}`);
  }
});

test('the grant line names what the code actually allows', () => {
  setLang('zh');
  // "full access" + the two capabilities that make it scary and true.
  const zh = t('mobile.confirm.grant');
  assert.match(zh, /完全访问权/);
  assert.match(zh, /文件/);
  assert.match(zh, /命令/);
  setLang('en');
  const en = t('mobile.confirm.grant');
  assert.match(en, /full access/i);
  assert.match(en, /files/i);
  assert.match(en, /commands/i);
  setLang(null);
});

test('an old daemon with no machine_id is refused, never shown as a blank card', () => {
  // The screen turns `null` into "older version, cannot report its identity".
  // A peer with an empty id would instead render an empty heading and could be
  // saved to the address book under the relay host — the bug this keys off.
  assert.equal(peerFromInfo({ name: 'box', workspace: '/w' }), null);
  assert.equal(peerFromInfo({ name: 'box', relay: {} }), null);
  assert.equal(peerFromInfo({ name: 'box', relay: { machine_id: '   ' } }), null);
  assert.equal(peerFromInfo(null), null);
});
