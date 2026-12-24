#!/usr/bin/env node
/** C100-219 尼姆取子 / Nim spec. */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  NIM_PILES,
  nim,
  nimAi,
  nimCreate,
  nimLegal,
  nimOutcome,
  nimReplay,
  nimTotal,
} from '../../src/index.ts';
import { runSpecSuite } from './_harness.mjs';

const take = (pile, count) => ({ kind: 'take', pile, count });
const fresh = () => nimCreate(1, { mode: 'hotseat', difficulty: 2 });
const play = (state, moves) => {
  let s = state;
  for (const [pile, count] of moves) {
    const step = nim.reduce(s, take(pile, count), {});
    assert.equal(step.invalid, undefined, `take ${count} from pile ${pile}`);
    s = step.state;
  }
  return s;
};

test('create: three piles [3,4,5], player 1 to move, deterministic', () => {
  const s = fresh();
  assert.deepEqual(s.piles, [...NIM_PILES]);
  assert.equal(nimTotal(s.piles), 12);
  assert.equal(s.turn, 1);
  assert.equal(s.winner, 0);
  assert.equal(s.moves, 0);
  assert.deepEqual(nimCreate(1, { mode: 'hotseat', difficulty: 2 }), s);
});

test('take: removes stones from one pile, turns alternate, total shrinks', () => {
  const s = play(fresh(), [[2, 3], [0, 1]]);
  assert.deepEqual(s.piles, [2, 4, 2]);
  assert.equal(nimTotal(s.piles), 8);
  assert.equal(s.turn, 1);
  assert.equal(s.moves, 2);
});

test('illegal: taking more than the pile holds or a finished game is rejected', () => {
  const s = fresh();
  for (const bad of [take(0, 4), take(0, 0), take(9, 1), take(-1, 1)]) {
    const r = nim.reduce(s, bad, {});
    assert.ok(r.invalid, `${JSON.stringify(bad)} must be invalid`);
    assert.deepEqual(r.state, s);
  }
  assert.equal(nimLegal(s.piles).length, 12);
});

test('win: taking the last stone ends the game for the mover', () => {
  let s = nimCreate(3, { mode: 'hotseat', difficulty: 1 });
  s = { ...s, piles: [0, 0, 2], turn: 2 };
  const r = nim.reduce(s, take(2, 2), {});
  assert.equal(r.invalid, undefined);
  assert.equal(r.state.winner, 2);
  assert.equal(nimOutcome(r.state)?.result, 'lose');
  assert.ok(nim.reduce(r.state, take(0, 1), {}).invalid, 'no move after the win');
});

test('ai: from a losing-looking pile set it leaves a zero-xor position', () => {
  const s = { ...nimCreate(4, { mode: 'vs-ai', difficulty: 3 }), piles: [3, 4, 5] };
  const mv = nimAi(s, 3, 9);
  assert.equal(mv.kind, 'take');
  const next = nim.reduce(s, mv, {});
  assert.equal(next.invalid, undefined);
  const after = next.state.piles;
  assert.equal(after.reduce((a, b) => a ^ b, 0), 0, `xor must be 0, got ${after}`);
});

test('fuzz + replay: 2000-step fuzz and replay round-trip', () => {
  const pick = (s, rng) => {
    if (s.winner || s.draw) return null;
    const legal = nimLegal(s.piles);
    return legal[rng.int(legal.length)];
  };
  runSpecSuite({
    spec: nim,
    replay: nimReplay,
    pick,
    id: 'nim',
    family: 'board',
    opts: { mode: 'hotseat', difficulty: 2 },
  });
});
