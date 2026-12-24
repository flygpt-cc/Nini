#!/usr/bin/env node
/**
 * C100-105 记忆翻牌 / Memory spec test: seeded deal, flip/mismatch/match
 * transitions, the mismatch turn-back on the next flip, illegal flips, the
 * win outcome and the shared 2000-step fuzz suite.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MEM_SHAPES,
  MEM_SYMBOLS,
  memCols,
  memReplay,
  memRows,
  memory,
} from '../../src/index.ts';
import { jsonClone, runSpecSuite } from './_harness.mjs';

const newState = (difficulty = 1, seed = 7) => memory.create(seed, { mode: 'solo', difficulty });
const flip = (index) => ({ kind: 'flip', index });
const play = (indices, state) => {
  let s = state;
  for (const i of indices) {
    const step = memory.reduce(s, flip(i), {});
    assert.equal(step.invalid, undefined, `flip ${i} should be legal`);
    s = step.state;
  }
  return s;
};

/** Index of the twin of `index` (the other card with the same symbol). */
const twinOf = (state, index) =>
  state.cards.findIndex((sym, i) => i !== index && sym === state.cards[index]);

test('create: board shape per difficulty, every symbol appears exactly twice', () => {
  for (const difficulty of [1, 2, 3]) {
    const s = newState(difficulty);
    const [cols, rows] = MEM_SHAPES[difficulty];
    assert.equal(s.cols, cols);
    assert.equal(s.rows, rows);
    assert.equal(memCols(difficulty), cols);
    assert.equal(memRows(difficulty), rows);
    assert.equal(s.cards.length, cols * rows);
    assert.equal(s.pairsLeft, (cols * rows) / 2);
    assert.equal(s.moves, 0);
    const counts = {};
    for (const sym of s.cards) counts[sym] = (counts[sym] ?? 0) + 1;
    for (const [sym, n] of Object.entries(counts)) {
      assert.equal(n, 2, `symbol ${sym} must appear twice`);
      assert.ok(MEM_SYMBOLS.includes(sym));
    }
  }
  assert.deepEqual(jsonClone(newState(2, 99)), newState(2, 99), 'same seed → same deal');
  assert.notDeepEqual(newState(2, 99).cards, newState(2, 100).cards, 'different seed → different deal');
});

test('mismatch: both stay face-up, moves +1, pairsLeft unchanged', () => {
  const s0 = newState(1);
  const [a, b] = s0.cards.findIndex((sym, i) => s0.cards.indexOf(sym) !== i) >= 0
    ? [0, s0.cards.findIndex((sym, i) => i > 0 && sym !== s0.cards[0])]
    : [0, 1];
  assert.notEqual(s0.cards[a], s0.cards[b]);
  const s1 = memory.reduce(s0, flip(a), {}).state;
  assert.equal(s1.faceUp[a], true);
  assert.deepEqual(s1.flipped, [a]);
  assert.equal(s1.moves, 0);
  const s2 = memory.reduce(s1, flip(b), {}).state;
  assert.equal(s2.faceUp[a], true);
  assert.equal(s2.faceUp[b], true);
  assert.equal(s2.moves, 1);
  assert.equal(s2.pairsLeft, s0.pairsLeft);
  assert.deepEqual(s2.flipped, [a, b]);
});

test('mismatch turns back over when the next card is flipped', () => {
  const s0 = newState(1);
  const a = 0;
  const b = s0.cards.findIndex((sym) => sym !== s0.cards[0]);
  const c = s0.cards.findIndex((_, i) => i !== a && i !== b && s0.cards[i] !== s0.cards[a] && s0.cards[i] !== s0.cards[b]);
  const s2 = play([a, b], s0);
  const s3 = memory.reduce(s2, flip(c), {}).state;
  assert.equal(s3.faceUp[a], false, 'old mismatch is hidden again');
  assert.equal(s3.faceUp[b], false);
  assert.equal(s3.faceUp[c], true);
  assert.deepEqual(s3.flipped, [c]);
  assert.equal(s3.moves, 1, 'turning back is not an extra move');
});

test('match: both cleared, pairsLeft -1, a match event is emitted', () => {
  const s0 = newState(1);
  const a = 0;
  const b = twinOf(s0, a);
  const step = memory.reduce(play([a], s0), flip(b), {});
  assert.deepEqual(step.events.map((e) => e.kind), ['match']);
  assert.equal(step.state.matched[a], true);
  assert.equal(step.state.matched[b], true);
  assert.equal(step.state.faceUp[a], false);
  assert.equal(step.state.pairsLeft, s0.pairsLeft - 1);
  assert.equal(step.state.moves, 1);
  assert.deepEqual(step.state.flipped, []);
});

test('illegal flips are rejected and leave the state untouched', () => {
  const s0 = newState(1);
  const a = 0;
  const b = twinOf(s0, a);
  for (const bad of [flip(-1), flip(s0.cards.length), flip(1.5), { kind: 'nope' }, null]) {
    const step = memory.reduce(s0, bad, {});
    assert.equal(step.invalid, true);
    assert.deepEqual(jsonClone(step.state), s0);
  }
  const matched = play([a, b], s0);
  assert.equal(memory.reduce(matched, flip(a), {}).invalid, true, 'a matched card cannot be flipped');
  const open = play([a], s0);
  assert.equal(memory.reduce(open, flip(a), {}).invalid, true, 'an open card cannot be flipped again');
});

test('solve: clearing every pair ends the game with a move-based score', () => {
  let s = newState(1, 3);
  // Walk the deal pair by pair; never flip a card that is already gone.
  const seen = new Map();
  const order = [];
  for (let i = 0; i < s.cards.length; i += 1) {
    const sym = s.cards[i];
    if (seen.has(sym)) {
      order.push(seen.get(sym), i);
      seen.delete(sym);
    } else {
      seen.set(sym, i);
    }
  }
  let step;
  for (const i of order) {
    step = memory.reduce(s, flip(i), {});
    assert.equal(step.invalid, undefined);
    s = step.state;
  }
  assert.equal(s.pairsLeft, 0);
  assert.equal(s.moves, s.cards.length / 2);
  const out = memory.outcome(s);
  assert.equal(out.result, 'win');
  assert.equal(out.score, Math.max(0, 1000 - s.moves * 10));
  const lastEvents = step.events.map((e) => e.kind);
  assert.ok(lastEvents.includes('win'), 'the last match emits a win event');
  assert.equal(memory.reduce(s, flip(0), {}).invalid, true, 'no flips after the win');
});

test('view: down cards are hidden, matched cards show their symbol', () => {
  const s0 = newState(1);
  const v0 = memory.view(s0);
  assert.equal(v0.kind, 'grid');
  assert.equal(v0.cols, s0.cols);
  assert.equal(v0.rows, s0.rows);
  assert.ok(v0.cells.every((c) => c.hidden === true && c.text === ''));
  const a = 0;
  const b = twinOf(s0, a);
  const s1 = play([a, b], s0);
  const v1 = memory.view(s1);
  assert.equal(v1.cells[a].hidden, false);
  assert.equal(v1.cells[a].text, s0.cards[a]);
  assert.equal(v1.cells[a].state, 'matched');
  assert.equal(v1.cells[b].text, s0.cards[b]);
  const open = memory.view(play([a], s0));
  assert.equal(open.cells[a].hidden, false);
  assert.equal(open.cells[a].state, 'open');
});

test('replay: the flip log rebuilds the same state', () => {
  const s0 = newState(2, 11);
  const log = [0, twinOf(s0, 0), 2];
  assert.deepEqual(jsonClone(memReplay(log, { seed: 11, difficulty: 2 })), jsonClone(play(log, s0)));
});

test('fuzz / determinism / replay: shared 2000-step suite', () => {
  const pick = (state, rng) => {
    const open = [];
    for (let i = 0; i < state.cards.length; i += 1) {
      if (!state.matched[i] && !state.faceUp[i]) open.push(i);
    }
    if (open.length === 0) return null;
    return flip(open[rng.int(open.length)]);
  };
  const res = runSpecSuite({
    spec: memory,
    id: 'memory',
    family: 'cards',
    opts: { mode: 'solo', difficulty: 2 },
    pick,
    replay: (log, o) => memReplay(log.map((a) => a.index), { seed: o.seed, mode: o.mode, difficulty: o.difficulty }),
  });
  assert.ok(res.committed >= 10, 'the fuzz flipped real cards');
});
