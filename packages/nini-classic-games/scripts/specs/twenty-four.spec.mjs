#!/usr/bin/env node
/**
 * C100-106 24 点 / Twenty-Four spec test: seeded solvable deals, difficulty
 * gates, rational combine arithmetic, illegal moves, win/lose outcomes on the
 * last merge, the text view and the shared 2000-step fuzz suite.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  T24_OPS,
  canMake24,
  rat,
  ratIs24,
  ratOp,
  ratText,
  t24Hint,
  t24Replay,
  twentyFour,
} from '../../src/index.ts';
import { jsonClone, runSpecSuite } from './_harness.mjs';

const newState = (difficulty = 2, seed = 11) => twentyFour.create(seed, { mode: 'solo', difficulty });
const combine = (a, b, op) => ({ kind: 'combine', a, b, op });
const play = (actions, state) => {
  let s = state;
  for (const act of actions) {
    const step = twentyFour.reduce(s, act, {});
    assert.equal(step.invalid, undefined, `combine ${JSON.stringify(act)} should be legal`);
    s = step.state;
  }
  return s;
};

test('create: four numbers, always solvable, honours the difficulty gates', () => {
  for (const difficulty of [1, 2, 3]) {
    for (let seed = 0; seed < 12; seed += 1) {
      const s = newState(difficulty, seed);
      assert.equal(s.cards.length, 4);
      assert.equal(s.values.length, 4);
      assert.equal(s.exprs.length, 4);
      assert.equal(s.moves, 0);
      assert.equal(s.won, null);
      for (const n of s.cards) {
        assert.ok(Number.isInteger(n) && n >= 1, `card ${n} must be a positive int`);
        assert.ok(n <= (difficulty === 1 ? 9 : 13), `card ${n} exceeds the ${difficulty} pool`);
      }
      assert.deepEqual(s.values, s.cards.map((n) => [n, 1]));
      assert.deepEqual(s.exprs, s.cards.map(String));
      const rats = s.cards.map((n) => [n, 1]);
      assert.ok(canMake24(rats), `seed ${seed} difficulty ${difficulty} must be solvable`);
      if (difficulty === 3) {
        assert.ok(!canMake24(rats, true), 'difficulty 3 must need a fractional intermediate');
      }
    }
  }
  assert.deepEqual(jsonClone(newState(2, 5)), newState(2, 5), 'same seed → same deal');
  assert.notDeepEqual(newState(2, 5).cards, newState(2, 6).cards, 'different seed → different deal');
});

test('rational arithmetic: exact fractions, signs and division by zero', () => {
  assert.deepEqual(rat(6, 4), [3, 2]);
  assert.deepEqual(rat(-6, 4), [-3, 2]);
  assert.equal(ratText([3, 2]), '3/2');
  assert.equal(ratText([8, 1]), '8');
  assert.deepEqual(ratOp([1, 3], [8, 1], '/'), [1, 24]);
  assert.deepEqual(ratOp([8, 1], [3, 1], '/'), [8, 3]);
  assert.equal(ratOp([1, 1], [0, 1], '/'), null, 'division by zero is null');
  assert.equal(ratIs24([48, 2]), true);
  assert.equal(ratIs24([24, 3]), false);
  assert.throws(() => rat(1, 0), RangeError);
});

test('combine: merges two values into one, shrinks the list, bumps moves', () => {
  const s0 = { ...newState(2, 3), cards: [3, 4, 5, 6], values: [[3, 1], [4, 1], [5, 1], [6, 1]], exprs: ['3', '4', '5', '6'] };
  const s1 = twentyFour.reduce(s0, combine(0, 1, '+'), {}).state;
  assert.deepEqual(s1.values, [[7, 1], [5, 1], [6, 1]]);
  assert.deepEqual(s1.exprs, ['(3+4)', '5', '6']);
  assert.equal(s1.moves, 1);
  assert.equal(s1.won, null);
  assert.deepEqual(s0.values, [[3, 1], [4, 1], [5, 1], [6, 1]], 'input state is untouched');
  const s2 = twentyFour.reduce(s1, combine(2, 1, '*'), {}).state;
  assert.deepEqual(s2.values, [[7, 1], [30, 1]]);
  assert.deepEqual(s2.exprs, ['(3+4)', '(6×5)']);
});

test('illegal combines are rejected and leave the state untouched', () => {
  const s0 = { ...newState(2, 3), cards: [3, 4, 5, 6], values: [[3, 1], [4, 1], [5, 1], [0, 1]], exprs: ['3', '4', '5', '0'] };
  const bad = [
    combine(0, 0, '+'),
    combine(0, 9, '+'),
    combine(-1, 2, '+'),
    combine(0, 1, '%'),
    combine(0, 1, '^'),
    combine(0, 3, '/'),
    combine(1.5, 2, '+'),
    combine('0', 1, '+'),
    { kind: 'nope', a: 0, b: 1, op: '+' },
    null,
  ];
  for (const act of bad) {
    const step = twentyFour.reduce(s0, act, {});
    assert.equal(step.invalid, true, `${JSON.stringify(act)} must be invalid`);
    assert.deepEqual(step.state, s0);
    assert.deepEqual(step.events, []);
  }
});

test('win: merging down to 24 ends the game with a move-based score', () => {
  const s0 = { ...newState(2, 3), cards: [3, 4, 5, 6], values: [[3, 1], [4, 1], [5, 1], [6, 1]], exprs: ['3', '4', '5', '6'] };
  // (6 − 5) = 1, (3 + 1) * 6? build a real 24: 6 * 4 * (5 - 3) = 48 no; 6 * 4 = 24, then (5-3)=2, 24*2=48 no.
  // Use (5 + 3 - 4) * 6 = 24: (5+3)=8, (8-4)=4, 4*6=24.
  const s1 = play([combine(2, 0, '+'), combine(0, 1, '-'), combine(0, 1, '*')], s0);
  assert.equal(s1.values.length, 1);
  assert.equal(s1.won, true);
  assert.deepEqual(s1.values[0], [24, 1]);
  assert.equal(s1.moves, 3);
  assert.equal(s1.exprs[0], '(((5+3)-4)×6)');
  const out = twentyFour.outcome(s1);
  assert.equal(out.result, 'win');
  assert.equal(out.score, 400 - 3 * 20);
  assert.equal(out.detail, '(((5+3)-4)×6)');
  assert.equal(twentyFour.reduce(s1, combine(0, 0, '+'), {}).invalid, true, 'no moves after the win');
  assert.equal(t24Hint(s1), null);
});

test('lose: a final value that is not 24 ends the game with score 0', () => {
  const s0 = { ...newState(2, 3), cards: [3, 4, 5, 6], values: [[3, 1], [4, 1], [5, 1], [6, 1]], exprs: ['3', '4', '5', '6'] };
  const s1 = play([combine(0, 1, '+'), combine(0, 1, '+'), combine(0, 1, '+')], s0);
  assert.deepEqual(s1.values[0], [18, 1]);
  assert.equal(s1.won, false);
  const out = twentyFour.outcome(s1);
  assert.equal(out.result, 'lose');
  assert.equal(out.score, 0);
  assert.equal(out.detail, '18');
});

test('hint: every hinted move is legal and keeps 24 reachable', () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    let s = newState(2, seed);
    let guard = 0;
    while (s.won === null && guard < 5) {
      const h = t24Hint(s);
      assert.ok(h && T24_OPS.includes(h.op), 'a solvable deal always has a hint');
      const step = twentyFour.reduce(s, h, {});
      assert.equal(step.invalid, undefined, 'the hint must be a legal move');
      s = step.state;
      guard += 1;
    }
    assert.equal(s.won, true, `following hints solves seed ${seed}`);
  }
});

test('view: one line per value plus a prompt, digits keyboard, win state', () => {
  const s0 = newState(2, 4);
  const v0 = twentyFour.view(s0);
  assert.equal(v0.kind, 'text');
  assert.equal(v0.lines.length, 5);
  assert.equal(v0.keyboard, 'digits');
  assert.equal(v0.lines[0].text, `${s0.exprs[0]} = ${s0.cards[0]}`);
  assert.equal(v0.lines[4].state, 'prompt');
  const won = { ...s0, values: [[24, 1]], exprs: ['(6×4)'], won: true, moves: 1 };
  const v1 = twentyFour.view(won);
  assert.equal(v1.lines.length, 2);
  assert.equal(v1.lines[0].state, 'win');
  assert.equal(v1.lines[1].text, '24! solved');
  const lost = { ...won, values: [[18, 1]], won: false };
  assert.equal(twentyFour.view(lost).lines[1].text, 'not 24 — try again');
});

test('replay: a combine log rebuilds the same state', () => {
  const s0 = newState(2, 7);
  const log = [combine(0, 1, '+'), combine(0, 2, '-')];
  const s1 = play(log, s0);
  const s2 = t24Replay(log, { seed: 7, mode: 'solo', difficulty: 2 });
  assert.deepEqual(s2, s1);
});

test('fuzz / determinism / replay: shared 2000-step suite', () => {
  const pick = (state, rng) => {
    if (state.won !== null) return null;
    const h = t24Hint(state);
    if (h) return h;
    const n = state.values.length;
    for (let tries = 0; tries < 20; tries += 1) {
      const a = rng.int(n);
      const b = rng.int(n);
      if (a === b) continue;
      const op = T24_OPS[rng.int(T24_OPS.length)];
      if (ratOp(state.values[a], state.values[b], op) === null) continue;
      return combine(a, b, op);
    }
    return null;
  };
  const res = runSpecSuite({
    spec: twentyFour,
    id: 'twenty-four',
    family: 'cards',
    opts: { mode: 'solo', difficulty: 2 },
    pick,
    replay: (log, o) =>
      t24Replay(
        log.map((x) => ({ a: x.a, b: x.b, op: x.op })),
        { seed: o.seed, mode: o.mode, difficulty: o.difficulty },
      ),
  });
  assert.ok(res.committed >= 3, 'the fuzz combined real values');
});
