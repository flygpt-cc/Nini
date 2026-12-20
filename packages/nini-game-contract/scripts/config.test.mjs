#!/usr/bin/env node
/** nge.config/1: signature, TTL, rollout, kill switch, merge, LKG fallback + catalog. */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';

import { contract, issueText } from './_fixtures.mjs';

test.after(() => rmSync(contract.__outDir, { recursive: true, force: true }));

const {
  DSL,
  generateSigningKeypair,
  signDocument,
  validateConfigDocument,
  verifyConfigDocument,
  isConfigExpired,
  rolloutBucket,
  matchesRollout,
  isKilled,
  resolveConfig,
  applyLiveConfig,
  createLiveConfigState,
  resolveActiveConfig,
  validateCatalogDocument,
  verifyCatalogDocument,
  findCatalogEntry,
} = contract;

const NOW = Date.parse('2026-12-20T00:00:00Z');
const KEY = generateSigningKeypair();
const KEYS = { [KEY.keyId]: KEY.publicKeyPem };

function makeConfig(mutate) {
  const doc = {
    dsl: DSL.config,
    version: 1,
    issuedAt: '2026-12-20T00:00:00Z',
    ttlSeconds: 3600,
    entries: [
      { key: 'game.limit', value: 25 },
      { key: 'theme', value: 'night', packId: 'com.nini.demo.blocks' },
      { key: 'game.limit', value: 99, packId: 'other.pack' },
    ],
  };
  if (mutate) mutate(doc);
  return doc;
}

const SCHEMA = {
  'game.limit': { type: 'int', min: 1, max: 100, default: 10 },
  theme: { type: 'enum', enum: ['day', 'night'], default: 'day' },
  banner: { type: 'string', maxLength: 32 },
  music: { type: 'bool', default: true },
  speed: { type: 'float', min: 0, max: 2, default: 1 },
};

test('config document validates, signs and verifies', () => {
  const checked = validateConfigDocument(makeConfig(), { now: NOW });
  assert.equal(checked.ok, true, issueText(checked));
  const signed = signDocument(makeConfig(), KEY.privateKeyPem);
  const verified = verifyConfigDocument(signed, KEYS, { now: NOW });
  assert.equal(verified.ok, true, issueText(verified));

  const tampered = verifyConfigDocument(
    { ...signed, payload: { ...signed.payload, version: 2 } },
    KEYS,
    { now: NOW },
  );
  assert.equal(tampered.ok, false);
  const unknownKey = verifyConfigDocument(
    signed,
    { ['0'.repeat(16)]: KEY.publicKeyPem },
    { now: NOW },
  );
  assert.equal(unknownKey.ok, false);
});

test('TTL expiry and future-dated documents are rejected when now is checked', () => {
  assert.equal(isConfigExpired(makeConfig(), NOW), false);
  assert.equal(isConfigExpired(makeConfig(), NOW + 3600 * 1000), true);
  const expired = validateConfigDocument(makeConfig(), { now: NOW + 3601 * 1000 });
  assert.equal(expired.ok, false);
  assert.ok(expired.issues.some((item) => item.code === 'expired'));

  const future = validateConfigDocument(
    makeConfig((d) => (d.issuedAt = '2026-12-21T00:00:00Z')),
    { now: NOW },
  );
  assert.equal(future.ok, false);
  assert.ok(future.issues.some((item) => item.code === 'not_yet_valid'));

  for (const mutate of [
    (d) => (d.dsl = 'nge.config/2'),
    (d) => (d.version = -1),
    (d) => (d.ttlSeconds = 0),
    (d) => (d.entries = 'nope'),
    (d) => d.entries.push({ key: 'bad key!', value: 1 }),
    (d) => d.entries.push({ key: 'game.limit', value: 1, rollout: { percent: 101 } }),
    (d) => (d.killSwitch = 'all'),
  ]) {
    const result = validateConfigDocument(makeConfig(mutate));
    assert.equal(result.ok, false, `expected rejection for ${mutate}`);
  }
});

test('rollout matching is deterministic and fail-closed without deviceHash', () => {
  const device = 'device-a';
  const bucket = rolloutBucket(device, 'salt');
  assert.equal(rolloutBucket(device, 'salt'), bucket);
  assert.ok(bucket >= 0 && bucket < 100);
  assert.equal(matchesRollout({ percent: 100 }, { deviceHash: device }), true);
  assert.equal(matchesRollout({ percent: 0 }, { deviceHash: device }), true === false);
  assert.equal(matchesRollout({ percent: 50 }, {}), false);
  assert.equal(matchesRollout({ percent: 100, cohorts: ['beta'] }, { cohort: 'stable' }), false);
  assert.equal(matchesRollout({ percent: 100, cohorts: ['beta'] }, { cohort: 'beta' }), true);
  // Find a percent that includes the device and one below it (deterministic).
  const above = Math.min(100, bucket + 0.5);
  assert.equal(matchesRollout({ percent: above, salt: 'salt' }, { deviceHash: device }), true);
  if (bucket > 0.2) {
    assert.equal(matchesRollout({ percent: bucket - 0.1, salt: 'salt' }, { deviceHash: device }), false);
  }
});

test('kill switch is global or pack-scoped', () => {
  assert.equal(isKilled(makeConfig(), 'com.nini.demo.blocks').killed, false);
  const doc = makeConfig((d) => (d.killSwitch = { packs: ['com.nini.demo.blocks'], reason: 'bad build' }));
  const check = isKilled(doc, 'com.nini.demo.blocks');
  assert.equal(check.killed, true);
  assert.equal(check.reason, 'bad build');
  assert.equal(isKilled(doc, 'other.pack').killed, false);
  assert.equal(isKilled(makeConfig((d) => (d.killSwitch = { global: true })), 'x').killed, true);
});

test('layered merge: schema default < pack default < remote < local override', () => {
  const remote = makeConfig().entries;
  const resolved = resolveConfig({
    packId: 'com.nini.demo.blocks',
    schema: SCHEMA,
    packDefaults: { 'game.limit': 12, music: false },
    remote: { ...makeConfig(), entries: remote },
    localOverrides: { 'game.limit': 77, banner: 'debug' },
    context: { deviceHash: 'device-a' },
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.killed, false);
  assert.equal(resolved.values['game.limit'], 77);
  assert.equal(resolved.sources['game.limit'], 'local');
  assert.equal(resolved.values.theme, 'night');
  assert.equal(resolved.sources.theme, 'remote');
  assert.equal(resolved.values.music, false);
  assert.equal(resolved.sources.music, 'pack-default');
  assert.equal(resolved.values.speed, 1);
  assert.equal(resolved.sources.speed, 'schema-default');
  assert.equal(resolved.values.banner, 'debug');
  // the other pack's entry (99) never applied
  assert.notEqual(resolved.values['game.limit'], 99);
});

test('merge skips undeclared keys and invalid values with warnings', () => {
  const resolved = resolveConfig({
    packId: 'com.nini.demo.blocks',
    schema: SCHEMA,
    packDefaults: { 'game.limit': 12 },
    remote: {
      ...makeConfig(),
      entries: [
        { key: 'not.declared', value: 1 },
        { key: 'game.limit', value: 999 },
        { key: 'theme', value: 'purple' },
      ],
    },
    localOverrides: { nope: 1, speed: 5 },
  });
  assert.equal(resolved.ok, true);
  const codes = resolved.warnings.map((w) => w.code);
  assert.ok(codes.includes('unknown_key'));
  assert.ok(codes.includes('invalid_value'));
  assert.equal(resolved.values['game.limit'], 12);
  assert.equal(resolved.values.theme, 'day');
  assert.equal(resolved.values.speed, 1);
});

test('rollout-filtered remote entries only apply when the context matches', () => {
  const doc = makeConfig((d) => {
    d.entries = [
      { key: 'game.limit', value: 33, rollout: { percent: 100, cohorts: ['beta'] } },
      { key: 'game.limit', value: 44, rollout: { percent: 0 } },
    ];
  });
  const stable = resolveConfig({ packId: 'p', schema: SCHEMA, remote: doc, context: { cohort: 'stable' } });
  assert.equal(stable.values['game.limit'], 10);
  const beta = resolveConfig({ packId: 'p', schema: SCHEMA, remote: doc, context: { cohort: 'beta' } });
  assert.equal(beta.values['game.limit'], 33);
});

test('kill switch is surfaced by resolveConfig', () => {
  const doc = makeConfig((d) => (d.killSwitch = { global: true, reason: 'incident' }));
  const resolved = resolveConfig({ packId: 'com.nini.demo.blocks', schema: SCHEMA, remote: doc });
  assert.equal(resolved.killed, true);
  assert.equal(resolved.killReason, 'incident');
});

test('live config: rollback on bad candidate, reject stale/equal version, LKG fallback', () => {
  let state = createLiveConfigState();
  const v1 = signDocument(makeConfig((d) => (d.version = 1)), KEY.privateKeyPem);
  const first = applyLiveConfig(state, v1, { keys: KEYS, now: NOW });
  assert.equal(first.applied, true);
  state = first.state;
  assert.equal(resolveActiveConfig(state, NOW).from, 'active');

  // same version → rejected, state untouched
  const same = applyLiveConfig(state, v1, { keys: KEYS, now: NOW });
  assert.equal(same.applied, false);
  assert.equal(same.reason, 'same_version');

  // stale version (older) → rejected
  const v0 = signDocument(makeConfig((d) => (d.version = 0)), KEY.privateKeyPem);
  const stale = applyLiveConfig(state, v0, { keys: KEYS, now: NOW });
  assert.equal(stale.applied, false);
  assert.equal(stale.reason, 'stale_version');
  assert.equal(stale.state.active.payload.version, 1);

  // invalid signature → active stays, error recorded
  const bad = applyLiveConfig(
    state,
    { payload: v1.payload, signature: { ...v1.signature, sig: 'A'.repeat(86) + '==' } },
    { keys: KEYS, now: NOW },
  );
  assert.equal(bad.applied, false);
  assert.equal(bad.reason, 'invalid');
  assert.equal(bad.state.active.payload.version, 1);
  assert.ok(bad.state.lastError);

  // valid v2 replaces active + LKG
  const v2 = signDocument(makeConfig((d) => (d.version = 2)), KEY.privateKeyPem);
  const upgrade = applyLiveConfig(state, v2, { keys: KEYS, now: NOW });
  assert.equal(upgrade.applied, true);
  state = upgrade.state;
  assert.equal(state.active.payload.version, 2);
  assert.equal(state.lastKnownGood.payload.version, 2);

  // while offline, active expires → last-known-good is served, marked stale
  const later = NOW + 3601 * 1000;
  const resolved = resolveActiveConfig(state, later);
  assert.equal(resolved.from, 'last-known-good');
  assert.equal(resolved.stale, true);
  assert.equal(resolved.reason, 'expired');
  assert.equal(resolved.document.version, 2);

  // no active + no LKG → none (never throws)
  assert.equal(resolveActiveConfig(createLiveConfigState(), NOW).from, 'none');
});

test('catalog validates, verifies and selects by platform', () => {
  const catalog = {
    dsl: DSL.catalog,
    version: 3,
    generatedAt: '2026-12-20T00:00:00Z',
    ttlSeconds: 3600,
    packs: [
      {
        id: 'com.nini.demo.blocks',
        version: '1.0.0',
        packHash: 'a'.repeat(64),
        sizeBytes: 4096,
        platforms: ['pico', 'web'],
        url: 'https://nini.flygpt.cc/games/com.nini.demo.blocks/1.0.0/pack.ngepack',
        title: 'Blocks Demo',
        kind: 'visual',
        keyId: KEY.keyId,
      },
    ],
  };
  const checked = validateCatalogDocument(catalog, { now: NOW });
  assert.equal(checked.ok, true, issueText(checked));
  const signed = signDocument(catalog, KEY.privateKeyPem);
  const verified = verifyCatalogDocument(signed, KEYS, { now: NOW });
  assert.equal(verified.ok, true, issueText(verified));
  assert.equal(findCatalogEntry(verified.value.payload, 'com.nini.demo.blocks', 'pico')?.title, 'Blocks Demo');
  assert.equal(findCatalogEntry(verified.value.payload, 'com.nini.demo.blocks', 'ios'), undefined);
  assert.equal(validateCatalogDocument(catalog, { now: NOW + 3601 * 1000 }).ok, false);
  assert.equal(
    validateCatalogDocument({ ...catalog, packs: [{ ...catalog.packs[0], url: 'javascript:alert(1)' }] }).ok,
    false,
  );
  assert.equal(validateCatalogDocument({ ...catalog, packs: [{ ...catalog.packs[0], id: 'BAD' }] }).ok, false);
});
