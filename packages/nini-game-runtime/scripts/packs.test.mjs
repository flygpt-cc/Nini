#!/usr/bin/env node
/**
 * Built-in pack *behaviour* tests — the eight packs as played, not just as data.
 *
 *   node packages/nini-game-runtime/scripts/packs.test.mjs
 *
 * T810 put the string and state primitives to work in real packs:
 *
 *   idiom-chain   `bind_input` + `starts_with` / `ends_with` replace the
 *                 per-turn `ask(host)` judge — the same word takes the same
 *                 path whether it is typed or clicked, with **zero** calls.
 *   escape-room   `toggle` (wall switch), `push` (key into the bag) and `pop`
 *                 (using the key) are real state, not narration props.
 *
 * The engine-level unit tests for the five primitives already live in
 * `ops.test.mjs`; this file pins the pack-level contracts the clients rely on.
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';

import { loadEngine, loadPacks, runScript } from './_helpers.mjs';

const engine = loadEngine();
const packsModule = loadPacks(engine.__outDir);
test.after(() => rmSync(engine.__outDir, { recursive: true, force: true }));

const { startRun, step, validatePack } = engine;
const { BUILT_IN_PACKS, builtInPack } = packsModule;

/** The six bank idioms, in ladder order. */
const LADDER = ['意气风发', '发扬光大', '大器晚成', '成千上万', '万象更新', '新陈代谢'];

const typeWord = (text) => ({ kind: 'text', text });
const click = (id) => ({ kind: 'choice', id });

function play(pack, inputs, options = {}) {
  return runScript(engine, pack, inputs, options);
}

/* ------------------------------------------------------------------ packs */

test('all eight built-in packs validate and open a first turn', () => {
  assert.equal(BUILT_IN_PACKS.length, 8);
  for (const pack of BUILT_IN_PACKS) {
    const check = validatePack(pack);
    assert.equal(
      check.ok,
      true,
      `${pack.id}: ${(check.issues ?? []).map((i) => `${i.path}: ${i.message}`).join(' | ')}`,
    );
    const start = startRun(pack, { seed: 3 });
    assert.ok(
      start.pending !== null || start.finished,
      `${pack.id} opened with neither a turn nor a finished run`,
    );
  }
  assert.equal(builtInPack('idiom-chain').title, '成语接龙');
});

test('the five T810 primitives are exercised by shipped pack data', () => {
  const ops = new Set();
  const predicates = new Set();
  const walkPredicate = (predicate) => {
    if (predicate && typeof predicate === 'object') predicates.add(predicate.op);
  };
  const walkOps = (list) => {
    if (!list) return;
    for (const op of list) {
      ops.add(op.op);
      if (op.op === 'branch') {
        walkPredicate(op.if);
        walkOps(op.then);
        walkOps(op.else);
      }
    }
  };
  for (const pack of BUILT_IN_PACKS) {
    for (const scene of Object.values(pack.scenes)) {
      walkOps(scene.on_enter);
      walkOps(scene.timeout?.ops);
      if (!scene.turn) continue;
      walkOps(scene.turn.then);
      for (const choice of [...(scene.choices ?? []), ...(scene.turn.choices ?? [])]) {
        walkPredicate(choice.when);
        walkOps(choice.ops);
      }
      const handler = scene.turn.handler;
      if (handler?.kind === 'ask') {
        walkOps(handler.ask.then);
        walkOps(handler.ask.on_error);
      }
    }
    for (const ending of pack.endings ?? []) walkPredicate(ending.when);
  }
  for (const op of ['toggle', 'push', 'pop']) {
    assert.ok(ops.has(op), `no shipped pack uses the \`${op}\` atom`);
  }
  for (const predicate of ['starts_with', 'ends_with']) {
    assert.ok(predicates.has(predicate), `no shipped pack uses the \`${predicate}\` predicate`);
  }
});

/* ------------------------------------------------------------- idiom-chain */

test('idiom-chain: typing the ladder needs no model and reaches "clear"', () => {
  const pack = builtInPack('idiom-chain');
  const { results, state } = play(pack, LADDER.map(typeWord));

  for (const result of results.slice(1)) {
    assert.equal(result.ok, true);
    assert.ok(
      !result.events.some((event) => event.type === 'warn' && event.code === 'ask-failed'),
      'the rule path must not ask the model',
    );
  }
  assert.equal(state.outcome, 'clear');
  assert.equal(state.scene, 'clear');
  assert.equal(state.vars.score, 60, 'six bank idioms score 10 each');
  assert.equal(state.vars.strikes, 0);
  // No ask handler left to call: the pack is a pure rule game.
  const textTurns = Object.values(pack.scenes).filter((scene) => scene.turn?.kind === 'text');
  assert.equal(textTurns.length, 6);
  for (const scene of textTurns) {
    assert.equal(scene.turn.bind_input, 'answer');
    assert.equal(scene.turn.handler, undefined);
  }
});

test('idiom-chain: the same word typed or clicked takes the same path', () => {
  const pack = builtInPack('idiom-chain');
  const typed = play(pack, [typeWord('意气风发')]);
  const clicked = play(pack, [click('right')]);

  // `bind_input` writes the same value the button writes, so only the bookkeeping
  // differs — scene, score, tail and narration are identical.
  assert.deepEqual(typed.state.vars.answer, clicked.state.vars.answer);
  assert.deepEqual(
    {
      scene: typed.state.scene,
      turn: typed.state.turn,
      score: typed.state.vars.score,
      strikes: typed.state.vars.strikes,
      last_char: typed.state.vars.last_char,
    },
    {
      scene: clicked.state.scene,
      turn: clicked.state.turn,
      score: clicked.state.vars.score,
      strikes: clicked.state.vars.strikes,
      last_char: clicked.state.vars.last_char,
    },
  );
  assert.deepEqual(typed.state.vars.score, 10);
  assert.equal(typed.state.scene, 'r2');
  assert.deepEqual(typed.results[1].narration, clicked.results[1].narration);
});

test('idiom-chain: a wrong tail is rejected by ends_with, a wrong head by starts_with', () => {
  const pack = builtInPack('idiom-chain');

  // Starts on 「意」 but does not end on 「发」 → ends_with fails.
  const wrongTail = play(pack, [typeWord('意气用事')]);
  assert.equal(wrongTail.state.scene, 'r1', 'a rejected word must not advance the ladder');
  assert.equal(wrongTail.state.vars.strikes, 1);
  assert.equal(wrongTail.state.vars.score, 0);
  assert.deepEqual(wrongTail.results[1].narration, ['「意气用事」接不上「意」。']);

  // Ends on the right character but starts elsewhere → starts_with fails.
  const wrongHead = play(pack, [typeWord('三心二意')]);
  assert.equal(wrongHead.state.scene, 'r1');
  assert.equal(wrongHead.state.vars.strikes, 1);
  assert.deepEqual(wrongHead.results[1].narration, ['「三心二意」接不上「意」。']);
});

test('idiom-chain: three rejections end the run on the "stuck" ending', () => {
  const pack = builtInPack('idiom-chain');
  const { state, results } = play(pack, [
    typeWord('意气用事'),
    typeWord('意气用事'),
    typeWord('意气用事'),
  ]);
  assert.equal(state.vars.strikes, 3);
  assert.equal(state.ended, true);
  assert.equal(state.outcome, 'stuck');
  assert.equal(results.at(-1).finished, true);
});

test('idiom-chain: a clicked decoy narrates exactly what the typed decoy did', () => {
  const pack = builtInPack('idiom-chain');
  const typed = play(pack, [typeWord('半途而废')]);
  const clicked = play(pack, [click('no2')]);
  assert.deepEqual(typed.results[1].narration, clicked.results[1].narration);
  assert.equal(typed.state.vars.strikes, clicked.state.vars.strikes);
});

/* ------------------------------------------------------------- escape-room */

test('escape-room: the wall switch is a real toggle', () => {
  const pack = builtInPack('escape-room');
  const start = startRun(pack, { seed: 5 });
  assert.equal(start.state.vars.lamp, true, 'the bulb starts on');

  const off = step(pack, start.state, click('lamp'));
  assert.equal(off.ok, true);
  assert.equal(off.state.vars.lamp, false);
  assert.deepEqual(off.narration, ['灯灭了。只有地毯下面那个声音还在响。']);

  const on = step(pack, off.state, click('lamp'));
  assert.equal(on.state.vars.lamp, true);
  assert.deepEqual(on.narration, ['灯亮了。墙皮上的裂缝看得很清楚。']);
});

test('escape-room: the main puzzle route (note -> 7) still reaches the stair', () => {
  const pack = builtInPack('escape-room');
  // T881: the brass key is a second route (chosen option B), never a
  // replacement — the intended note -> digit-pad path must stay playable.
  let state = startRun(pack, { seed: 5 }).state;
  state = step(pack, state, click('note')).state;
  assert.equal(state.scene, 'note');
  assert.equal(state.vars.note_read, true);
  state = step(pack, state, click('remember')).state;
  assert.equal(state.vars.clue, 7);
  assert.equal(state.scene, 'hall');
  state = step(pack, state, click('door')).state;
  assert.equal(state.scene, 'door');
  const choices = engine.projectView(pack, state, { kind: 'public' }).choices.map((c) => c.id);
  assert.ok(choices.includes('seven'), 'the digit pad still offers 7');
  assert.ok(!choices.includes('unlock'), 'without the key the key route is not offered');
  const opened = step(pack, state, click('seven'));
  assert.equal(opened.ok, true);
  assert.equal(opened.state.vars.open, true);
  assert.equal(opened.state.scene, 'stair');
});

test('escape-room: the key is pushed into the bag and popped when it unlocks the door', () => {
  const pack = builtInPack('escape-room');
  let state = startRun(pack, { seed: 5 }).state;
  assert.deepEqual(state.vars.bag, []);

  state = step(pack, state, click('rug')).state;
  assert.equal(state.vars.has_key, true);
  assert.deepEqual(state.vars.bag, ['黄铜钥匙'], 'push puts the key in the bag');

  state = step(pack, state, click('door')).state;
  assert.equal(state.scene, 'door');
  const choices = engine.projectView(pack, state, { kind: 'public' }).choices.map((c) => c.id);
  assert.ok(choices.includes('unlock'), 'with the key in hand the unlock action is offered');

  const opened = step(pack, state, click('unlock'));
  assert.equal(opened.ok, true);
  assert.deepEqual(opened.state.vars.bag, [], 'pop takes the key back out');
  assert.equal(opened.state.vars.has_key, false, 'the key is now in the lock');
  assert.equal(opened.state.scene, 'stair');
  // T881 option B: the second route is narrated as an intentional way out
  // (key opens the lock, the stair is right behind it), not as an oversight.
  assert.deepEqual(opened.narration, [
    '你用口袋里的黄铜钥匙打开了门锁——门后就是通往楼下的楼梯。钥匙留在了锁孔里。',
    '门后是一段没有灯的楼梯，往下走三步就看不见脚了。',
  ]);
});
