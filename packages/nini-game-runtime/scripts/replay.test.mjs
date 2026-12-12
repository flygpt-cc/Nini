#!/usr/bin/env node
/**
 * Determinism, save/restore and the replay hash chain.
 *
 *   node packages/nini-game-runtime/scripts/replay.test.mjs
 *
 * The design (§3.4) promises: `hash_n = sha256(prev_hash + canonical_json(turn_n))`
 * and “replay only replays the record”. A hash chain that does not *detect* an
 * edit is worse than no chain, so every test below tampers with one field and
 * expects the verifier to point at it — including the “attacker recomputed the
 * hashes” case, which only the state re-execution can catch.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import test from 'node:test';

import { clone, fixture, loadEngine, makePack } from './_helpers.mjs';

const engine = loadEngine();
test.after(() => rmSync(engine.__outDir, { recursive: true, force: true }));

const {
  canonicalJson,
  sha256Hex,
  utf8ByteLength,
  createRunLog,
  playTurn,
  verifyRunLog,
  restoreState,
  snapshotState,
  hashTurnPayload,
} = engine;

const text = (value, answer) => ({ kind: 'text', text: value, answer });

test('sha256 matches node:crypto for ASCII, Chinese and emoji', () => {
  const samples = [
    '',
    'abc',
    '海龟汤',
    '🐢'.repeat(3),
    'line\nbreak\tand nul\u0000',
    'a'.repeat(54),
    'a'.repeat(55),
    'a'.repeat(56),
    'a'.repeat(64),
    'a'.repeat(119),
    'a'.repeat(120),
    'a'.repeat(128),
    '雨'.repeat(1000),
    'a'.repeat(4096),
  ];
  for (const sample of samples) {
    const expected = createHash('sha256').update(sample, 'utf8').digest('hex');
    assert.equal(sha256Hex(sample), expected, `length ${sample.length}`);
  }
  assert.equal(sha256Hex('').length, 64);
});

test('utf8 byte length counts code points, not UTF-16 units', () => {
  assert.equal(utf8ByteLength('abc'), 3);
  assert.equal(utf8ByteLength('海'), 3);
  assert.equal(utf8ByteLength('🐢'), 4);
  assert.equal(utf8ByteLength('a海🐢'), 8);
});

test('canonicalJson sorts keys recursively and rejects non-JSON values', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [], c: 2 } }), '{"a":{"c":2,"d":[]},"b":1}');
  assert.equal(canonicalJson([3, { z: 1, a: 2 }]), '[3,{"a":2,"z":1}]');
  assert.equal(canonicalJson({ n: -0 }), '{"n":0}');
  assert.throws(() => canonicalJson({ n: Number.NaN }));
  assert.throws(() => canonicalJson({ f: () => 1 }));
  assert.throws(() => canonicalJson({ u: undefined }));
});

test('a recorded run verifies and replays to the same final state', () => {
  const pack = fixture('soup-sea-turtle.json');
  const created = createRunLog(pack, { seed: 17 });
  let log = created.log;
  const inputs = [
    text('他认识汤里的人吗？', { ok: true, data: { verdict: 'yes', reply: '是' } }),
    text('他吃过人肉吗？', { ok: true, data: { verdict: 'no', reply: '无关' } }),
    { kind: 'choice', id: 'hint' },
    { kind: 'auto', answer: { ok: true, data: { hint: '想想海难' } } },
  ];
  for (const input of inputs) {
    const next = playTurn(pack, log, input);
    assert.equal(next.result.ok, true, JSON.stringify(input));
    log = next.log;
  }
  assert.equal(log.turns.length, 4);
  const verified = verifyRunLog(pack, log);
  assert.equal(verified.ok, true, verified.reason ?? '');
  assert.equal(verified.finalStateHash, log.finalStateHash);
  assert.equal(verified.state.vars.asked, 2);
  assert.equal(verified.state.vars.hint_level, 1);
});

test('the same seed + same inputs produce the same tail hash', () => {
  const pack = fixture('soup-sea-turtle.json');
  const runOnce = () => {
    let log = createRunLog(pack, { seed: 99 }).log;
    for (const input of [
      text('问一', { ok: true, data: { verdict: 'no', reply: '不是' } }),
      text('问二', { ok: true, data: { verdict: 'irrelevant', reply: '无关' } }),
    ]) {
      log = playTurn(pack, log, input).log;
    }
    return log;
  };
  const a = runOnce();
  const b = runOnce();
  assert.equal(a.turns.at(-1).hash, b.turns.at(-1).hash);
  assert.deepEqual(a, b);

  const different = createRunLog(pack, { seed: 100 }).log;
  assert.notEqual(different.genesisHash, a.genesisHash);
});

test('editing narration breaks the chain at that turn', () => {
  const pack = makePack((p) => {
    p.scenes.a.turn.then = [{ op: 'narrate', text: '第一回合' }];
  });
  let log = createRunLog(pack).log;
  log = playTurn(pack, log, { kind: 'auto' }).log;
  log = playTurn(pack, log, { kind: 'auto' }).log;

  const tampered = clone(log);
  tampered.turns[1].narration[0] = '被改过的叙述';
  const result = verifyRunLog(pack, tampered);
  assert.equal(result.ok, false);
  assert.equal(result.brokenAt, 1);
  assert.match(result.reason, /hash|narration/);
});

test('editing input breaks the chain', () => {
  const pack = fixture('soup-sea-turtle.json');
  let log = createRunLog(pack, { seed: 3 }).log;
  log = playTurn(
    pack,
    log,
    text('原问题', { ok: true, data: { verdict: 'no', reply: '不是' } }),
  ).log;

  const tampered = clone(log);
  tampered.turns[0].input.text = '另一个问题';
  const result = verifyRunLog(pack, tampered);
  assert.equal(result.ok, false);
  assert.equal(result.brokenAt, 0);
});

test('reordering turn records is caught', () => {
  const pack = makePack();
  let log = createRunLog(pack).log;
  log = playTurn(pack, log, { kind: 'auto' }).log;
  log = playTurn(pack, log, { kind: 'auto' }).log;

  const tampered = clone(log);
  [tampered.turns[0], tampered.turns[1]] = [tampered.turns[1], tampered.turns[0]];
  const result = verifyRunLog(pack, tampered);
  assert.equal(result.ok, false);
  assert.equal(result.brokenAt, 0);
});

test('a recomputed hash chain still fails when the state was edited', () => {
  const pack = makePack((p) => {
    p.scenes.a.turn.then = [{ op: 'add', var: 'hp', by: 1 }];
  });
  let log = createRunLog(pack).log;
  log = playTurn(pack, log, { kind: 'auto' }).log;
  log = playTurn(pack, log, { kind: 'auto' }).log;

  // Simulate a motivated editor: change the recorded state hash and rebuild
  // every link so the chain itself is internally consistent.
  const tampered = clone(log);
  let prev = tampered.genesisHash;
  for (const turn of tampered.turns) {
    turn.prevHash = prev;
    turn.stateHash = sha256Hex(`${turn.idx}:forged`);
    turn.hash = hashTurnPayload(prev, {
      idx: turn.idx,
      input: turn.input,
      narration: turn.narration,
      events: turn.events,
      stateHash: turn.stateHash,
    });
    prev = turn.hash;
  }
  tampered.finalStateHash = tampered.turns[tampered.turns.length - 1].stateHash;

  const chainOnly = verifyRunLog(pack, tampered, { chainOnly: true });
  assert.equal(chainOnly.ok, true, 'chain alone is forgeable — that is the point');

  const replay = verifyRunLog(pack, tampered);
  assert.equal(replay.ok, false);
  assert.equal(replay.brokenAt, 0);
  assert.match(replay.reason, /state|narration/);
});

test('a different pack version cannot replay an old log', () => {
  const pack = makePack();
  let log = createRunLog(pack).log;
  log = playTurn(pack, log, { kind: 'auto' }).log;

  const editedPack = makePack((p) => {
    p.title = '改了标题';
  });
  const result = verifyRunLog(editedPack, log);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'pack-hash-mismatch');
});

test('tampered finalStateHash is caught even with an intact chain', () => {
  const pack = makePack();
  let log = createRunLog(pack).log;
  log = playTurn(pack, log, { kind: 'auto' }).log;
  const tampered = clone(log);
  tampered.finalStateHash = sha256Hex('fake');
  const result = verifyRunLog(pack, tampered);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'final-state-hash');
});

test('roll replay is deterministic from the stored seed', () => {
  const pack = makePack((p) => {
    p.vars.dice = { type: 'int', init: 0, scope: 'public', min: 0, max: 1000000 };
    p.scenes.a.turn.then = [{ op: 'roll', var: 'dice', dice: { count: 3, sides: 6 } }];
  });
  const run = (seed) => {
    let log = createRunLog(pack, { seed }).log;
    for (let i = 0; i < 5; i += 1) log = playTurn(pack, log, { kind: 'auto' }).log;
    return log;
  };
  const a = run(1234);
  const b = run(1234);
  assert.deepEqual(a, b);
  assert.equal(verifyRunLog(pack, a).ok, true);
  const c = run(1235);
  assert.notEqual(a.turns.at(-1).hash, c.turns.at(-1).hash);
});

test('playTurn returns a new log and leaves the old one untouched', () => {
  const pack = makePack();
  const start = createRunLog(pack);
  const before = JSON.stringify(start.log);
  const next = playTurn(pack, start.log, { kind: 'auto' });
  assert.notEqual(next.log, start.log);
  assert.equal(JSON.stringify(start.log), before);
  assert.equal(start.log.turns.length, 0);
  assert.equal(next.log.turns.length, 1);
});

test('snapshot / restore round-trip, and restore rejects a different pack', () => {
  const pack = makePack((p) => {
    p.scenes.a.turn.then = [{ op: 'add', var: 'hp', by: 1 }];
  });
  const start = engine.startRun(pack, { seed: 8 });
  const state = engine.step(pack, start.state, { kind: 'auto' }).state;
  const snapshot = snapshotState(state);
  const restored = restoreState(pack, snapshot);
  assert.deepEqual(restored, state);

  const edited = makePack((p) => {
    p.title = '别的包';
  });
  assert.throws(() => restoreState(edited, snapshot), /pack/);

  const corrupted = JSON.parse(snapshot);
  corrupted.vars.hp = 'not-a-number';
  assert.throws(() => restoreState(pack, JSON.stringify(corrupted)), /hp/);

  const badOffer = JSON.parse(snapshot);
  badOffer.offers = [{ id: 'x', label: 'y', when: 'not-a-predicate' }];
  assert.throws(() => restoreState(pack, JSON.stringify(badOffer)), /when/);
});
