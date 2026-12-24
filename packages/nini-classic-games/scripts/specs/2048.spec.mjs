#!/usr/bin/env node
/**
 * C100-107 2048 spec test: merge rules (one merge per tile), slide symmetry,
 * the deterministic spawn, win at 2048, lose on a stuck board, view flags and
 * the shared 2000-step fuzz suite.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { G2_DIRS, G2_TARGET, g2CanMove, g2MergeLine, g2Replay, g2Slide, g2Spawn, g2048 } from '../../src/index.ts';
import { jsonClone, runSpecSuite } from './_harness.mjs';

const newState = (difficulty = 2, seed = 7) => g2048.create(seed, { mode: 'solo', difficulty });
const slide = (dir) => ({ kind: 'slide', dir });
const step = (state, action) => g2048.reduce(state, action, {});

/** Build a board state directly for the win/lose scenarios. */
const board = (cells, extra = {}) => ({
  ...newState(2, 1),
  cells,
  size: 4,
  status: 'playing',
  ...extra,
});

test('create: size per difficulty, two starting tiles, clean counters, seeded determinism', () => {
  for (const difficulty of [1, 2, 3]) {
    const s = newState(difficulty, 11);
    const size = difficulty === 3 ? 5 : 4;
    assert.equal(s.size, size);
    assert.equal(s.cells.length, size * size);
    const tiles = s.cells.filter((v) => v !== 0);
    assert.equal(tiles.length, 2, 'two starting tiles');
    for (const v of tiles) assert.ok(v === 2 || v === 4, `starting tile is 2 or 4, got ${v}`);
    assert.equal(s.score, 0);
    assert.equal(s.moves, 0);
    assert.equal(s.status, 'playing');
    assert.deepEqual(jsonClone(newState(difficulty, 11)), newState(difficulty, 11), 'same seed → same state');
  }
  assert.notDeepEqual(newState(2, 1).cells, newState(2, 2).cells, 'different seeds deal different boards');
});

test('merge line: one merge per tile, zeros trail, score is the merged sum', () => {
  assert.deepEqual(g2MergeLine([2, 2, 0, 0]), { line: [4, 0, 0, 0], score: 4 });
  assert.deepEqual(g2MergeLine([0, 0, 2, 2]), { line: [4, 0, 0, 0], score: 4 });
  assert.deepEqual(g2MergeLine([2, 2, 2, 2]), { line: [4, 4, 0, 0], score: 8 });
  assert.deepEqual(g2MergeLine([2, 2, 2, 0]), { line: [4, 2, 0, 0], score: 4 });
  assert.deepEqual(g2MergeLine([4, 4, 8, 0]), { line: [8, 8, 0, 0], score: 8 }, 'a fresh 8 does not merge twice');
  assert.deepEqual(g2MergeLine([2, 4, 2, 4]), { line: [2, 4, 2, 4], score: 0 }, 'no equal neighbours → no merge');
  assert.deepEqual(g2MergeLine([0, 0, 0, 0]), { line: [0, 0, 0, 0], score: 0 });
});

const CRAFT = [2, 2, 0, 0, 0, 0, 0, 0, 2, 0, 2, 0, 4, 4, 4, 4];

test('slide: left/right merge exactly the crafted rows and never changes the tile sum', () => {
  const sum = (cells) => cells.reduce((a, b) => a + b, 0);
  const left = g2Slide(CRAFT, 4, 'left');
  assert.deepEqual(left.cells, [4, 0, 0, 0, 0, 0, 0, 0, 4, 0, 0, 0, 8, 8, 0, 0]);
  assert.equal(left.score, 24);
  assert.equal(left.moved, true);
  assert.equal(sum(left.cells), sum(CRAFT), 'merging preserves the total tile value');
  const right = g2Slide(CRAFT, 4, 'right');
  assert.deepEqual(right.cells, [0, 0, 0, 4, 0, 0, 0, 0, 0, 0, 0, 4, 0, 0, 8, 8], 'right is the mirror of left');
  assert.equal(right.score, 24);
  assert.equal(sum(right.cells), sum(CRAFT));
  for (const dir of G2_DIRS) {
    const s = g2Slide(CRAFT, 4, dir);
    assert.equal(sum(s.cells), sum(CRAFT), `slide ${dir} preserves the sum`);
  }
  // A board with no equal neighbours and no gaps anywhere is already settled.
  const PACKED = [2, 4, 8, 16, 4, 8, 16, 32, 8, 16, 32, 64, 16, 32, 64, 128];
  for (const dir of G2_DIRS) {
    const s = g2Slide(PACKED, 4, dir);
    assert.equal(s.moved, false, `slide ${dir} of a packed board is a no-op`);
    assert.equal(s.score, 0);
    assert.deepEqual(s.cells, PACKED);
  }
});

test('reduce: an illegal or no-op slide is invalid and leaves the state untouched', () => {
  const s = board([2, 4, 8, 16, 4, 8, 16, 32, 8, 16, 32, 64, 16, 32, 64, 128], { score: 12, moves: 3 });
  for (const dir of G2_DIRS) {
    const r = step(s, slide(dir));
    assert.equal(r.invalid, true, `slide ${dir} on a packed board is a no-op`);
    assert.deepEqual(jsonClone(r.state), jsonClone(s));
    assert.deepEqual(r.events, []);
  }
  assert.equal(step(s, { kind: 'bogus' }).invalid, true);
  assert.equal(step(s, slide('diagonal')).invalid, true);

  const won = board(s.cells, { status: 'won' });
  assert.equal(step(won, slide('left')).invalid, true, 'no moves after the game is over');
  const lost = board(s.cells, { status: 'lost' });
  assert.equal(step(lost, slide('left')).invalid, true);
});

test('reduce: a legal slide scores the merge, spawns one 2/4 tile and bumps the counters', () => {
  const s = board([2, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], { spawns: 2, score: 0, moves: 0 });
  const r = step(s, slide('left'));
  assert.equal(r.invalid, undefined);
  const n = r.state;
  assert.equal(n.moves, 1);
  assert.equal(n.spawns, 3);
  assert.equal(n.score, 4);
  assert.equal(n.cells.filter((v) => v !== 0).length, 2, 'merged tile + one new spawn');
  assert.equal(n.cells[0], 4);
  assert.ok(n.cells[n.lastSpawn] === 2 || n.cells[n.lastSpawn] === 4);
  assert.equal(r.events[0].kind, 'slide');
  assert.equal(r.events[0].score, 4);
  assert.equal(r.events[0].spawn, n.lastSpawn);
});

test('spawn: deterministic per (seed, spawn index), never on an occupied cell, values are 2 or 4', () => {
  const empty = new Array(16).fill(0);
  const a = g2Spawn(42, 0, empty);
  const b = g2Spawn(42, 0, empty);
  assert.deepEqual(a, b);
  assert.ok(a.cells[a.index] === 2 || a.cells[a.index] === 4);
  const seen = new Set();
  for (let i = 0; i < 200; i += 1) {
    const r = g2Spawn(42, i, empty);
    seen.add(r.cells[r.index]);
  }
  assert.deepEqual([...seen].sort(), [2, 4], 'both 2 and 4 spawn');
  const blocked = empty.map((_, i) => (i === 5 ? 0 : 2));
  for (let i = 0; i < 50; i += 1) {
    const r = g2Spawn(9, i, blocked);
    assert.equal(r.index, 5, 'the only empty cell is always chosen');
    assert.equal(r.cells.filter((v) => v === 0).length, 0);
  }
  assert.equal(g2Spawn(1, 0, new Array(16).fill(2)).index, -1, 'a full board spawns nothing');
});

test('win: merging two 1024 tiles reaches 2048 and finishes the game', () => {
  const s = board([1024, 1024, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], { spawns: 2 });
  const r = step(s, slide('left'));
  assert.equal(r.invalid, undefined);
  assert.equal(r.state.cells[0], G2_TARGET);
  assert.equal(r.state.status, 'won');
  assert.ok(r.events.some((e) => e.kind === 'win'));
  assert.equal(g2048.outcome(r.state).result, 'win');
  assert.equal(step(r.state, slide('left')).invalid, true, 'a finished game rejects further moves');
});

test('lose: a slide that leaves a full board with no equal neighbours ends the game', () => {
  const s = board([2, 2, 8, 16, 2, 4, 8, 16, 4, 8, 16, 32, 8, 16, 32, 64], { spawns: 4 });
  const r = step(s, slide('left'));
  assert.equal(r.invalid, undefined);
  assert.equal(r.state.cells.filter((v) => v === 0).length, 0, 'the spawn filled the last hole');
  assert.equal(g2CanMove(r.state.cells, 4), false);
  assert.equal(r.state.status, 'lost');
  assert.ok(r.events.some((e) => e.kind === 'lose'));
  assert.deepEqual(g2048.outcome(r.state), { result: 'lose', score: r.state.score, detail: 'no moves' });
});

test('view: every cell reports its tile text and the last spawn is selected', () => {
  const s = board([2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2048], { lastSpawn: 3 });
  const v = g2048.view(s);
  assert.equal(v.kind, 'grid');
  assert.equal(v.cols, 4);
  assert.equal(v.rows, 4);
  assert.equal(v.cells.length, 16);
  assert.equal(v.cells[0].text, '2');
  assert.equal(v.cells[0].state, 'tile');
  assert.equal(v.cells[1].text, '');
  assert.equal(v.cells[1].state, 'empty');
  assert.equal(v.cells[3].selected, true, 'the last spawn is highlighted');
  assert.equal(v.cells[0].selected, false);
  assert.equal(v.cells[15].color, 'success', 'a tile at or above the target is emphasised');
  for (const c of v.cells) assert.equal(c.hidden, false);
});

test('hint: always a legal slide (or null when the game is over) and it never loops', () => {
  const done = board([2, 4, 8, 16, 4, 8, 16, 32, 8, 16, 32, 64, 16, 32, 64, 128], { status: 'lost' });
  assert.equal(g2048.hint(done), null, 'no hint once the game is over');

  let s = newState(2, 31);
  let steps = 0;
  while (s.status === 'playing' && steps < 4000) {
    const h = g2048.hint(s);
    assert.ok(h !== null, 'a playing state always has a legal hint');
    assert.ok(G2_DIRS.includes(h.dir));
    assert.equal(g2Slide(s.cells, s.size, h.dir).moved, true, 'the hint is a move that changes the board');
    s = step(s, h).state;
    steps += 1;
  }
  assert.ok(steps > 0);
  assert.ok(steps < 4000, 'following hints terminates');
  assert.ok(s.status === 'won' || s.status === 'lost', 'the hinted play reaches a finished game');
});

test('replay: the action log rebuilds the same state', () => {
  const log = [slide('left'), slide('down'), slide('right'), slide('up'), slide('left')];
  let expect = newState(2, 12);
  for (const a of log) expect = step(expect, a).state;
  assert.deepEqual(jsonClone(g2Replay(log, { seed: 12, mode: 'solo', difficulty: 2 })), jsonClone(expect));
});

test('fuzz / determinism / replay: shared 2000-step suite', () => {
  const pick = (state, rng) => {
    if (state.status !== 'playing') return null;
    if (rng.int(4) === 0) return slide(G2_DIRS[rng.int(G2_DIRS.length)]);
    return g2048.hint(state);
  };
  const res = runSpecSuite({
    spec: g2048,
    id: '2048',
    family: 'puzzle',
    opts: { mode: 'solo', difficulty: 2 },
    pick,
    replay: (log, o) => g2Replay(log, { seed: o.seed, mode: o.mode, difficulty: o.difficulty }),
  });
  assert.ok(res.committed >= 10, 'the fuzz played real moves');
});
