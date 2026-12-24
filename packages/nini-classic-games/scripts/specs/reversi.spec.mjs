#!/usr/bin/env node
/**
 * C100-103 黑白棋 / Reversi spec test: flips in all eight directions, pass
 * handling, end-game counting, illegal actions, AI/hint, replay and the
 * shared 2000-step fuzz suite.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  REV_CELLS,
  REV_SIZE,
  revCount,
  revFlips,
  revHitToAction,
  revLegalMoves,
  revReplay,
  reversi,
} from '../../src/index.ts';
import { jsonClone, runSpecSuite } from './_harness.mjs';

const newState = (mode = 'solo', difficulty = 1) => reversi.create(0, { mode, difficulty });
const place = (index) => ({ kind: 'place', index });
const cell = (x, y) => y * REV_SIZE + x;

const play = (indices, state = newState()) => {
  let s = state;
  for (const i of indices) {
    const step = reversi.reduce(s, place(i), {});
    assert.equal(step.invalid, undefined, `move ${i} should be legal`);
    s = step.state;
  }
  return s;
};

// Seed 107's random game reaches a real "white plays, black must pass" spot.
const PASS_LOG = [44, 43, 42, 45, 46, 34, 18, 53, 26, 21, 14, 39, 62, 60, 47, 17, 8, 55];

test('create: 8x8 board with the four centre stones, black to move', () => {
  const s = newState();
  assert.equal(s.cells.length, REV_CELLS);
  assert.equal(s.cells.filter((v) => v !== '').length, 4);
  assert.equal(s.cells[cell(3, 3)], 'w');
  assert.equal(s.cells[cell(4, 4)], 'w');
  assert.equal(s.cells[cell(3, 4)], 'b');
  assert.equal(s.cells[cell(4, 3)], 'b');
  assert.equal(s.turn, 'b');
  assert.equal(s.done, false);
  assert.equal(s.passes, 0);
  assert.equal(reversi.outcome(s), null);
});

test('legal moves: only squares that flip at least one stone', () => {
  const s = newState();
  assert.deepEqual(revLegalMoves(s.cells, 'b').sort((a, b) => a - b), [cell(2, 3), cell(3, 2), cell(4, 5), cell(5, 4)].sort((a, b) => a - b));
  // A square with no captured stone either way is not legal.
  assert.deepEqual(revFlips(s.cells, cell(0, 0), 'b'), []);
  assert.deepEqual(revLegalMoves(s.cells, 'w').sort((a, b) => a - b), [cell(2, 4), cell(3, 5), cell(4, 2), cell(5, 3)].sort((a, b) => a - b));
});

test('flips: horizontal, vertical and both diagonals in one move', () => {
  // b at (1,1)..(5,1)-ish setup: use the centre opening and the diagonals after it.
  const s0 = newState();
  // (2,3) b flips (3,3) w horizontally; (5,4) b would flip (4,4) w diagonally.
  const s1 = play([cell(2, 3)], s0);
  assert.equal(s1.cells[cell(3, 3)], 'b');
  assert.equal(s1.cells[cell(4, 3)], 'b', 'the existing black stone is untouched');
  assert.equal(s1.turn, 'w');
  const s2 = play([cell(2, 4)], s1); // white flips (3,4) horizontally, (2,3) stays black
  assert.equal(s2.cells[cell(3, 4)], 'w');
  assert.equal(s2.cells[cell(2, 3)], 'b');
  // (4,2) for white captures (4,3) vertically against (4,4)=w and (3,3) diagonally against (2,4)=w.
  assert.deepEqual(revFlips(s2.cells, cell(4, 2), 'w').sort((a, b) => a - b), [cell(3, 3), cell(4, 3)].sort((a, b) => a - b));
  // Directed unit check: row 0 = [_, w, b, b, _] — white at (4,0) flips (3,0) and (2,0).
  const line = Array.from({ length: REV_CELLS }, () => '');
  line[1] = 'w';
  line[2] = 'b';
  line[3] = 'b';
  assert.deepEqual(revFlips(line, 4, 'w'), [3, 2]);
  assert.deepEqual(revFlips(line, 4, 'b'), [], 'the same square is not a black capture');
  assert.deepEqual(revFlips(line, 0, 'w'), [], 'a gap stops the line');
  const diag = Array.from({ length: REV_CELLS }, () => '');
  diag[cell(0, 0)] = 'b';
  diag[cell(1, 1)] = 'w';
  diag[cell(2, 2)] = 'w';
  assert.deepEqual(revFlips(diag, cell(3, 3), 'b'), [cell(2, 2), cell(1, 1)]);
  const col = Array.from({ length: REV_CELLS }, () => '');
  col[cell(6, 7)] = 'w';
  col[cell(6, 6)] = 'b';
  col[cell(6, 5)] = 'b';
  assert.deepEqual(revFlips(col, cell(6, 4), 'w'), [cell(6, 5), cell(6, 6)]);
});

test('illegal: occupied, no capture, out of grid, wrong kind and post-end moves', () => {
  const s = newState();
  const before = jsonClone(s);
  for (const action of [place(cell(3, 3)), place(cell(0, 0)), place(-1), place(64), place(3.5), { kind: 'flip', index: 19 }, { kind: 'place', index: '19' }]) {
    const step = reversi.reduce(s, action, {});
    assert.equal(step.invalid, true, `${JSON.stringify(action)} must be invalid`);
    assert.deepEqual(jsonClone(step.state), before);
  }
  const done = play(PASS_LOG);
  assert.equal(reversi.reduce(done, place(revLegalMoves(done.cells, done.turn)[0] ?? 0), {}).invalid, undefined);
});

test('pass: a side with no legal move is skipped, the other side moves again', () => {
  const s = play(PASS_LOG);
  assert.equal(s.passes, 1);
  assert.equal(s.turn, 'w', 'white moved last and black could not answer');
  assert.deepEqual(revLegalMoves(s.cells, 'b'), []);
  assert.ok(revLegalMoves(s.cells, 'w').length > 0);
  const next = revLegalMoves(s.cells, 'w')[0];
  const step = reversi.reduce(s, place(next), {});
  assert.equal(step.invalid, undefined);
  assert.equal(step.state.passes, 0, 'the pass counter resets when a move happens');
  assert.ok(step.state.moves.length === PASS_LOG.length + 1);
});

test('end game: two passes end it, stones are counted and the winner is set', () => {
  let s = play(PASS_LOG);
  while (!s.done) {
    const legal = revLegalMoves(s.cells, s.turn);
    assert.ok(legal.length > 0, 'a non-done state always has a legal move for the side to move');
    s = reversi.reduce(s, place(legal[0]), {}).state;
  }
  assert.equal(s.done, true);
  assert.equal(s.passes, 2);
  const cnt = revCount(s.cells);
  assert.equal(cnt.b + cnt.w + s.cells.filter((v) => v === '').length, REV_CELLS);
  const o = reversi.outcome(s);
  assert.ok(o !== null);
  if (cnt.b === cnt.w) assert.equal(o.result, 'draw');
  else assert.equal(o.result, 'win');
  assert.equal(reversi.reduce(s, place(0), {}).invalid, true, 'no moves after the end');
});

test('outcome: vs-ai scores from the human (black) side', () => {
  const blackAhead = newState('vs-ai');
  blackAhead.cells = Array.from({ length: REV_CELLS }, () => '');
  for (let i = 0; i < 40; i += 1) blackAhead.cells[i] = 'b';
  for (let i = 40; i < 50; i += 1) blackAhead.cells[i] = 'w';
  blackAhead.done = true;
  assert.equal(reversi.outcome(blackAhead).result, 'win');
  assert.equal(reversi.outcome(blackAhead).score, 100);
  const whiteAhead = jsonClone(blackAhead);
  whiteAhead.cells = blackAhead.cells.map((v) => (v === 'b' ? 'w' : v === 'w' ? 'b' : v));
  assert.equal(reversi.outcome(whiteAhead).result, 'lose');
  assert.equal(reversi.outcome(whiteAhead).score, 0);
  const even = jsonClone(blackAhead);
  even.cells = Array.from({ length: REV_CELLS }, (_, i) => (i < 20 ? 'b' : i < 40 ? 'w' : ''));
  assert.equal(reversi.outcome(even).result, 'draw');
});

test('ai and hint: legal moves only, deterministic, silent on the human turn', () => {
  const s = newState('vs-ai');
  assert.equal(reversi.ai(s, 2, 7), null, 'black is the human and moves first');
  let state = play([cell(2, 3)], s);
  assert.equal(state.turn, 'w');
  const a1 = reversi.ai(state, 2, 7);
  const a2 = reversi.ai(state, 2, 7);
  assert.deepEqual(a1, a2);
  assert.ok(revLegalMoves(state.cells, 'w').includes(a1.index));
  const step = reversi.reduce(state, a1, {});
  assert.equal(step.invalid, undefined);
  // Level 3 takes a corner when one is on offer.
  const corner = jsonClone(state);
  corner.cells = Array.from({ length: REV_CELLS }, () => '');
  corner.cells[cell(1, 0)] = 'w';
  corner.cells[cell(2, 0)] = 'b';
  corner.cells[cell(0, 1)] = 'w';
  corner.cells[cell(0, 2)] = 'b';
  corner.turn = 'b';
  // The empty corner flips two stones and is the highest-weighted square.
  assert.deepEqual(revFlips(corner.cells, cell(0, 0), 'b'), [cell(1, 0), cell(0, 1)]);
  assert.equal(reversi.hint(corner).index, cell(0, 0));
  const h = reversi.hint(corner);
  assert.ok(revLegalMoves(corner.cells, 'b').includes(h.index));
  assert.equal(reversi.hint(play(PASS_LOG)).kind, 'place');
  const last = revReplay(PASS_LOG, { mode: 'solo' });
  const lastHint = reversi.hint(last);
  assert.ok(revLegalMoves(last.cells, last.turn).includes(lastHint.index));
  assert.equal(reversi.reduce(last, lastHint, {}).invalid, undefined);
  assert.equal(reversi.hint(jsonClone({ ...last, done: true })), null);
});

test('replay: the move log rebuilds the state and stops at the first illegal move', () => {
  const s = play(PASS_LOG);
  const r = revReplay(PASS_LOG, { mode: 'solo', difficulty: 1 });
  assert.deepEqual(jsonClone(r), jsonClone(s));
  assert.equal(revReplay([], {},).cells.filter((v) => v !== '').length, 4);
  const stopped = revReplay([cell(2, 3), cell(2, 3), cell(2, 4)], { mode: 'solo' });
  assert.deepEqual(stopped.moves, [cell(2, 3)]);
});

test('hit: grid/cell hits map to a placement, everything else is null', () => {
  assert.deepEqual(revHitToAction({ kind: 'grid', x: 2, y: 3 }), place(cell(2, 3)));
  assert.deepEqual(revHitToAction({ kind: 'cell', index: 19 }), place(19));
  assert.equal(revHitToAction({ kind: 'grid', x: -1, y: 0 }), null);
  assert.equal(revHitToAction({ kind: 'grid', x: REV_SIZE, y: 0 }), null);
  assert.equal(revHitToAction({ kind: 'grid', x: 0, y: REV_SIZE }), null);
  assert.equal(revHitToAction({ kind: 'cell', index: REV_CELLS }), null);
  assert.equal(revHitToAction({ kind: 'nope' }), null);
  assert.equal(revHitToAction({ kind: 'grid', x: 1.5, y: 0 }), null);
});

test('fuzz / determinism / replay: shared 2000-step suite', () => {
  const pick = (state, rng) => {
    const legal = revLegalMoves(state.cells, state.turn);
    if (legal.length === 0) return null;
    return place(legal[rng.int(legal.length)]);
  };
  const res = runSpecSuite({
    spec: reversi,
    id: 'reversi',
    family: 'board',
    opts: { mode: 'solo', difficulty: 2 },
    pick,
    replay: (log, o) => revReplay(log.map((a) => a.index), { mode: o.mode, difficulty: o.difficulty }),
  });
  assert.ok(res.committed >= 8, 'the fuzz played a real game');
});
