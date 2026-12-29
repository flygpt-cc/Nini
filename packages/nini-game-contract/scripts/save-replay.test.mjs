#!/usr/bin/env node
/** nge.save/1 + nge.replay/1 version and hash chain verification. */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';

import { contract, issueText } from './_fixtures.mjs';

test.after(() => rmSync(contract.__outDir, { recursive: true, force: true }));

const {
  createSave,
  computeSaveHash,
  validateSaveDocument,
  verifySave,
  checkSaveCompatibility,
  verifySaveChain,
  createReplay,
  appendReplayEntry,
  replayTipHash,
  replayEntryHash,
  verifyReplay,
  ZERO_HASH,
  sha256Hex,
} = contract;

const PACK_HASH = sha256Hex('pack-v1');
const PACK_HASH_V2 = sha256Hex('pack-v2');

function makeSave(extra = {}) {
  return createSave({
    engineVersion: '1.0.0',
    packId: 'com.nini.demo.blocks',
    packVersion: '1.0.0',
    packHash: PACK_HASH,
    seed: 42,
    tick: 3,
    createdAt: '2026-12-20T00:00:00Z',
    snapshot: { level: 1, score: 10 },
    ...extra,
  });
}

test('save round-trips and verifies its hash', () => {
  const save = makeSave();
  assert.equal(save.dsl, 'nge.save/1');
  const checked = validateSaveDocument(save);
  assert.equal(checked.ok, true, issueText(checked));
  assert.equal(verifySave(save).ok, true);

  const tampered = { ...save, snapshot: { level: 1, score: 9999 } };
  const result = validateSaveDocument(tampered);
  assert.equal(result.ok, false);
  assert.ok(result.issues.some((item) => item.code === 'hash_mismatch'));

  const body = { ...save };
  delete body.hash;
  assert.equal(computeSaveHash(body), save.hash);
});

test('save rejects malformed fields', () => {
  const save = makeSave();
  for (const mutate of [
    (s) => (s.dsl = 'nge.save/2'),
    (s) => (s.packHash = 'xyz'),
    (s) => (s.tick = -1),
    (s) => (s.seed = 1.5),
    (s) => (s.engineVersion = 'v1'),
  ]) {
    const copy = JSON.parse(JSON.stringify(save));
    mutate(copy);
    const result = validateSaveDocument(copy);
    assert.equal(result.ok, false, `expected rejection for ${mutate}`);
  }
});

test('save compatibility reports pack hash / version / engine mismatches', () => {
  const save = makeSave();
  assert.equal(checkSaveCompatibility(save, { packHash: PACK_HASH, packVersion: '1.0.0', engineVersion: '1.0.0' }).compatible, true);
  const mismatch = checkSaveCompatibility(save, { packHash: PACK_HASH_V2 });
  assert.equal(mismatch.compatible, false);
  assert.deepEqual(mismatch.reasons, ['pack_hash_mismatch']);
  const version = checkSaveCompatibility(save, { packHash: PACK_HASH, packVersion: '2.0.0' });
  assert.equal(version.requiresMigration, true);
  assert.ok(version.reasons.includes('pack_version_mismatch'));

  const verified = verifySave(save, { packHash: PACK_HASH_V2 });
  assert.equal(verified.ok, false);
  assert.ok(verified.issues.some((item) => item.code === 'pack_hash_mismatch'));
  // explicitly allow inspecting the save even when the current pack differs
  const relaxed = verifySave(save, { packHash: PACK_HASH_V2, expectCompatible: false });
  assert.equal(relaxed.ok, true);
});

test('save hash chain verifies links and detects broken chain / pack mixing', () => {
  const s1 = makeSave({ tick: 1 });
  const s2 = makeSave({ tick: 2, parentHash: s1.hash });
  const s3 = makeSave({ tick: 3, parentHash: s2.hash });
  const chain = verifySaveChain([s1, s2, s3]);
  assert.equal(chain.ok, true, issueText(chain));

  const broken = verifySaveChain([s1, makeSave({ tick: 2, parentHash: PACK_HASH_V2 })]);
  assert.equal(broken.ok, false);
  assert.ok(broken.issues.some((item) => item.code === 'chain_broken'));

  const missingParent = verifySaveChain([s1, makeSave({ tick: 2 })]);
  assert.equal(missingParent.ok, false);

  const mixed = verifySaveChain([s1, makeSave({ tick: 2, parentHash: s1.hash, packHash: PACK_HASH_V2 })]);
  assert.equal(mixed.ok, false);
  assert.ok(mixed.issues.some((item) => item.code === 'chain_mismatch'));

  const backwards = verifySaveChain([s2, makeSave({ tick: 1, parentHash: s2.hash })]);
  assert.equal(backwards.ok, false);
  assert.ok(backwards.issues.some((item) => item.code === 'tick_regression'));
});

test('replay builds a verifiable hash chain and detects tampering', () => {
  let replay = createReplay({
    engineVersion: '1.0.0',
    packId: 'com.nini.demo.blocks',
    packVersion: '1.0.0',
    packHash: PACK_HASH,
    seed: 42,
  });
  assert.equal(replay.initialHash, ZERO_HASH);
  assert.equal(replayTipHash(replay), ZERO_HASH);

  const s1 = sha256Hex('state-1');
  const s2 = sha256Hex('state-2');
  replay = appendReplayEntry(replay, { tick: 1, input: { kind: 'choice', id: 'a' }, stateHash: s1 });
  const tip1 = replayTipHash(replay);
  assert.equal(tip1, replayEntryHash(ZERO_HASH, { tick: 1, input: { kind: 'choice', id: 'a' }, stateHash: s1 }));
  replay = appendReplayEntry(replay, { tick: 2, input: { kind: 'choice', id: 'b' }, stateHash: s2 });
  assert.equal(replay.entries.length, 2);
  assert.notEqual(replayTipHash(replay), tip1);

  const checked = verifyReplay(replay, { packHash: PACK_HASH, packVersion: '1.0.0', engineVersion: '1.0.0' });
  assert.equal(checked.ok, true, issueText(checked));

  // tamper the first input → its own hash breaks; second stays internally
  // consistent with a chain that no longer starts at initialHash
  const tampered = JSON.parse(JSON.stringify(replay));
  tampered.entries[0].input.id = 'x';
  const bad = verifyReplay(tampered);
  assert.equal(bad.ok, false);
  assert.ok(bad.issues.some((item) => item.path === 'entries[0].hash' && item.code === 'hash_mismatch'));

  // tamper stateHash on entry 2
  const tampered2 = JSON.parse(JSON.stringify(replay));
  tampered2.entries[1].stateHash = PACK_HASH_V2;
  assert.equal(verifyReplay(tampered2).ok, false);

  // version / hash identity mismatch
  assert.equal(verifyReplay(replay, { packHash: PACK_HASH_V2 }).ok, false);
  assert.equal(verifyReplay(replay, { packVersion: '1.1.0' }).ok, false);
  assert.equal(verifyReplay(replay, { engineVersion: '2.0.0' }).ok, false);

  // tick regression is rejected
  const backwards = JSON.parse(JSON.stringify(replay));
  backwards.entries[1].tick = 1;
  const reg = verifyReplay(backwards);
  assert.equal(reg.ok, false);
  assert.ok(reg.issues.some((item) => item.code === 'tick_regression'));

  // empty replay is valid
  const empty = verifyReplay(replay.entries.length ? { ...replay, entries: [] } : replay);
  assert.equal(empty.ok, true);
});
