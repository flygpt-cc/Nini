#!/usr/bin/env node
/**
 * engine.compat-v1 (real @nini/game-runtime + fixtures) and nini.hostbridge/1.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { contract, issueText } from './_fixtures.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const runtimeDir = path.join(repoRoot, 'packages', 'nini-game-runtime');
const runtimeOut = mkdtempSync(path.join(tmpdir(), 'nini-game-runtime-contract-test-'));

test.after(() => {
  rmSync(runtimeOut, { recursive: true, force: true });
  rmSync(contract.__outDir, { recursive: true, force: true });
});

execFileSync(
  tscBin,
  [
    path.join(runtimeDir, 'src/index.ts'),
    '--outDir',
    runtimeOut,
    '--rootDir',
    path.join(runtimeDir, 'src'),
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--lib',
    'es2022',
    '--skipLibCheck',
    '--noCheck',
    '--ignoreConfig',
    '--ignoreDeprecations',
    '6.0',
  ],
  { stdio: 'inherit' },
);
const require = createRequire(path.join(runtimeDir, 'package.json'));
const v1 = require(path.join(runtimeOut, 'index.js'));

const {
  isV1Pack,
  estimateV1Calls,
  adaptV1PackToCard,
  visualCardFromEntry,
  createCompatV1Adapter,
} = contract;

const {
  BRIDGE_VERSION,
  BRIDGE_CAPABILITIES,
  BRIDGE_ALL_CAPABILITIES,
  capabilityNames,
  capabilitiesFromNames,
  hasCapability,
  validateBridgeMessage,
  negotiateBridge,
} = contract;

const v1Port = {
  validatePack: (pack) => v1.validatePack(pack),
  startRun: (pack, options) => v1.startRun(pack, options),
  step: (pack, state, input, rng) => v1.step(pack, state, input, rng),
  packHash: (pack) => v1.packHash(pack),
};

function minimalV1Pack(mutate) {
  const pack = {
    dsl: 'nini.game/1',
    id: 'test-pack',
    version: 1,
    class: 'B',
    title: '测试包',
    players: { min: 1, max: 1, seats: [] },
    vars: { hp: { type: 'int', init: 5, scope: 'public', min: 0, max: 10 } },
    start: 'a',
    scenes: {
      a: {
        narration: '开始。',
        turn: { kind: 'auto', then: [{ op: 'end', outcome: 'done' }] },
      },
    },
    outcomes: { done: { title: '结束', text: '结束。', tone: 'neutral' } },
    endings: [],
  };
  if (mutate) mutate(pack);
  return pack;
}

test('compat-v1 validates the shipped fixtures and maps them to text cards', () => {
  for (const name of ['soup-sea-turtle.json', 'werewolf-6.json']) {
    const pack = JSON.parse(readFileSync(path.join(runtimeDir, 'fixtures', name), 'utf8'));
    assert.equal(isV1Pack(pack), true);
    assert.equal(v1Port.validatePack(pack).ok, true, `${name} should pass v1 validation`);
    const card = adaptV1PackToCard(pack, v1Port.packHash(pack));
    assert.equal(card.kind, 'text');
    assert.equal(card.gameFormat, 'nini.game/1');
    assert.equal(card.id, pack.id);
    assert.equal(card.title, pack.title);
    assert.equal(card.calls, estimateV1Calls(pack));
    assert.equal(card.offline, pack.requires_model === false);
    assert.ok(card.platforms.includes('web'));
    assert.match(card.packHash, /^[0-9a-f]{64}$/);
  }
  assert.equal(estimateV1Calls(minimalV1Pack()), 20);
  assert.equal(estimateV1Calls(minimalV1Pack((p) => (p.requires_model = false))), 0);
  assert.equal(estimateV1Calls(minimalV1Pack((p) => (p.estimate = { turns: 7 }))), 7);
  assert.equal(isV1Pack({ dsl: 'nge.pack/1' }), false);
  assert.throws(() => adaptV1PackToCard({ dsl: 'other' }));
});

test('compat-v1 session drives the real v1 engine start → apply', () => {
  const pack = minimalV1Pack();
  const session = createCompatV1Adapter(v1Port, pack, { seed: 7, validate: true });
  assert.equal(session.card.kind, 'text');
  assert.equal(session.packHash, v1Port.packHash(pack));

  let snap = session.snapshot();
  assert.equal(snap.started, false);
  snap = session.start();
  assert.equal(snap.started, true);
  assert.equal(snap.error, null);
  assert.ok(snap.stateHash === null);
  // auto turn is pending after start; driving `{kind:'auto'}` consumes it
  if (!snap.ended) {
    for (let i = 0; i < 6 && !snap.ended; i += 1) {
      snap = session.apply(snap.pending && snap.pending.kind === 'auto' ? { kind: 'auto' } : { kind: 'auto' });
    }
  }
  assert.equal(snap.ended, true);
  assert.equal(snap.outcome, 'done');
  assert.ok(snap.turn >= 1);

  const rejected = session.apply({ kind: 'auto' });
  assert.equal(rejected.error, 'run ended');

  const invalidPack = minimalV1Pack();
  delete invalidPack.scenes;
  const invalidSession = createCompatV1Adapter(v1Port, invalidPack, { validate: true });
  const invalidSnap = invalidSession.start();
  assert.equal(invalidSnap.started, false);
  assert.equal(invalidSnap.error, 'pack validation failed');
});

test('visualCardFromEntry produces a visual unified card', () => {
  const card = visualCardFromEntry({
    id: 'com.nini.demo.vr',
    title: 'VR Demo',
    version: '1.2.3',
    packHash: 'a'.repeat(64),
    platforms: ['pico', 'desktop'],
    sizeBytes: 2048,
  });
  assert.equal(card.kind, 'visual');
  assert.equal(card.gameFormat, 'nge.pack/1');
  assert.deepEqual(card.platforms, ['pico', 'desktop']);
  assert.match(card.oneLiner, /1\.2\.3/);
});

/* --------------------------------------------------------------- bridge */

const hostHello = {
  t: 'host.hello',
  protocol: BRIDGE_VERSION,
  host: 'desktop',
  platform: 'desktop',
  capabilities:
    BRIDGE_CAPABILITIES.packDelivery | BRIDGE_CAPABILITIES.room | BRIDGE_CAPABILITIES.save,
  appVersion: '0.8.0',
};
const runtimeHello = {
  t: 'runtime.hello',
  protocol: BRIDGE_VERSION,
  runtime: 'godot',
  engineVersion: '4.3.0',
  capabilities: BRIDGE_CAPABILITIES.packDelivery | BRIDGE_CAPABILITIES.room,
};

test('hostbridge hello / negotiation intersects capability bits', () => {
  assert.equal(validateBridgeMessage(hostHello, 'host-to-runtime').ok, true);
  assert.equal(validateBridgeMessage(runtimeHello, 'runtime-to-host').ok, true);
  const negotiated = negotiateBridge(hostHello, runtimeHello);
  assert.equal(negotiated.ok, true);
  assert.equal(negotiated.version, BRIDGE_VERSION);
  assert.equal(negotiated.capabilities, BRIDGE_CAPABILITIES.packDelivery | BRIDGE_CAPABILITIES.room);
  assert.equal(hasCapability(negotiated.capabilities, BRIDGE_CAPABILITIES.save), false);

  assert.equal(capabilitiesFromNames(['save', 'xr']), BRIDGE_CAPABILITIES.save | BRIDGE_CAPABILITIES.xr);
  assert.deepEqual(capabilityNames(BRIDGE_ALL_CAPABILITIES).length, Object.keys(BRIDGE_CAPABILITIES).length);
});

test('hostbridge rejects bad protocol, unknown capability bits, direction and types', () => {
  assert.equal(validateBridgeMessage({ ...hostHello, protocol: 'nini.hostbridge/2' }).ok, false);
  assert.equal(validateBridgeMessage({ ...hostHello, capabilities: 1 << 30 }).ok, false);
  assert.equal(validateBridgeMessage({ ...hostHello, platform: 'switch' }).ok, false);
  assert.equal(validateBridgeMessage(hostHello, 'runtime-to-host').ok, false);
  assert.equal(validateBridgeMessage(runtimeHello, 'host-to-runtime').ok, false);
  assert.equal(validateBridgeMessage({ ...runtimeHello, runtime: 'unity' }).ok, false);
  assert.equal(validateBridgeMessage({ t: 'nope' }).ok, false);
  assert.equal(negotiateBridge({ ...hostHello, protocol: 'x' }, runtimeHello).ok, false);
  assert.equal(negotiateBridge(hostHello, { t: 'host.launch', packId: 'a', mode: 'play' }).ok, false);
});

test('hostbridge launch/control/game/perf frames validate', () => {
  const launch = validateBridgeMessage(
    { t: 'host.launch', packId: 'com.nini.demo.blocks', mode: 'play', platform: 'pico' },
    'host-to-runtime',
  );
  assert.equal(launch.ok, true, issueText(launch));
  assert.equal(
    validateBridgeMessage({ t: 'host.launch', packId: 'Bad Id', mode: 'play' }).ok,
    false,
  );
  assert.equal(
    validateBridgeMessage({ t: 'host.launch', packId: 'com.p', mode: 'room' }).ok,
    false,
  );
  assert.equal(
    validateBridgeMessage({ t: 'host.launch', packId: 'com.p', mode: 'room', roomCode: '123456' }).ok,
    true,
  );
  for (const t of ['host.pause', 'host.resume', 'host.stop']) {
    assert.equal(validateBridgeMessage({ t }, 'host-to-runtime').ok, true);
  }
  assert.equal(validateBridgeMessage({ t: 'host.ping', ts: 1 }, 'host-to-runtime').ok, true);
  assert.equal(validateBridgeMessage({ t: 'runtime.pong', ts: 1 }, 'runtime-to-host').ok, true);

  const state = validateBridgeMessage(
    { t: 'game.state', tick: 5, state: { score: 3 } },
    'runtime-to-host',
  );
  assert.equal(state.ok, true, issueText(state));
  assert.equal(
    validateBridgeMessage({ t: 'game.state', tick: -1, state: {} }, 'runtime-to-host').ok,
    false,
  );
  assert.equal(
    validateBridgeMessage({ t: 'game.event', name: 'level_complete', payload: { n: 1 } }).ok,
    true,
  );
  assert.equal(validateBridgeMessage({ t: 'game.exit', reason: 'user_quit', outcome: null }).ok, true);
  assert.equal(
    validateBridgeMessage({ t: 'perf.sample', fps: 120, frameMs: 8.1, dropped: 0, refreshHz: 120 }).ok,
    true,
  );
  assert.equal(
    validateBridgeMessage({ t: 'perf.sample', fps: 120, frameMs: 8.1, dropped: -1, refreshHz: 120 }).ok,
    false,
  );
});
