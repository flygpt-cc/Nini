#!/usr/bin/env node
/**
 * C100-108 数独 spec test: generator validity + uniqueness, mistake/erase rules,
 * hint, win/lose, view flags and the shared 2000-step fuzz suite.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SU_CELLS,
  SU_MAX_MISTAKES,
  SU_N,
  suCountSolutions,
  suEmptyCells,
  suHitToAction,
  suHoles,
  suPeers,
  sudoku,
  suReplay,
  suValidGrid,
} from '../../src/index.ts';
import { jsonClone, runSpecSuite } from './_harness.mjs';

const newState = (difficulty = 2, seed = 7) => sudoku.create(seed, { mode: 'solo', difficulty });
const step = (state, action) => sudoku.reduce(state, action, {});

/** First cell that is empty and not yet solved. */
const firstOpen = (s) => suEmptyCells(s.grid).find((i) => s.given[i] === 0 && s.grid[i] !== s.solution[i]);
const firstGiven = (s) => s.given.findIndex((v) => v !== 0);

test('create: a full valid solution, the puzzle is a subset of it, holes per difficulty', () => {
  for (const difficulty of [1, 2, 3]) {
    const s = newState(difficulty, 21);
    assert.equal(s.solution.length, SU_CELLS);
    assert.equal(s.given.length, SU_CELLS);
    assert.ok(suValidGrid(s.solution), 'the generator emits a conflict-free complete grid');
    for (let i = 0; i < SU_CELLS; i += 1) {
      assert.ok(s.given[i] === 0 || s.given[i] === s.solution[i], `given[${i}] agrees with the solution`);
    }
    assert.equal(s.given.filter((v) => v !== 0).length, SU_CELLS - suHoles(difficulty), 'givens = 81 - holes');
    assert.deepEqual(s.grid, s.given, 'the player grid starts as a copy of the givens');
    assert.equal(s.status, 'playing');
    assert.equal(s.mistakes, 0);
    assert.equal(s.hints, 0);
  }
  assert.deepEqual(jsonClone(newState(2, 5)), newState(2, 5), 'same seed → same puzzle');
  assert.notDeepEqual(newState(2, 5).given, newState(2, 6).given, 'different seeds deal different puzzles');
});

test('generator: every published puzzle has exactly one solution', () => {
  for (const difficulty of [1, 2, 3]) {
    for (const seed of [1, 2, 3, 99]) {
      const s = newState(difficulty, seed);
      assert.equal(suCountSolutions(s.given, 2), 1, `difficulty ${difficulty} seed ${seed} must be unique`);
      assert.equal(suCountSolutions(s.given, 3), 1, 'the cap does not change the answer');
    }
  }
});

test('peers: each cell has 20 peers and never itself', () => {
  const peers = suPeers(40);
  assert.equal(peers.length, 20);
  assert.ok(!peers.includes(40));
  assert.ok(peers.includes(36) && peers.includes(4), 'same row / same column');
  assert.ok(peers.includes(30) && peers.includes(31), 'same 3×3 box');
  for (const j of peers) assert.ok(suPeers(j).includes(40), 'peers are symmetric');
});

test('place: a correct digit lands in the cell; givens and no-op writes are invalid', () => {
  const s = newState(1, 3);
  const i = firstOpen(s);
  const res = step(s, { kind: 'place', index: i, value: s.solution[i] });
  assert.ok(!res.invalid);
  assert.equal(res.state.grid[i], s.solution[i]);
  assert.deepEqual(res.state.wrong, []);
  assert.equal(res.state.mistakes, 0);

  const g = firstGiven(s);
  assert.equal(step(s, { kind: 'place', index: g, value: s.solution[g] }).invalid, true, 'givens are locked');
  assert.equal(step(s, { kind: 'place', index: i, value: s.grid[i] }).invalid, true, 'no-op write');
  assert.equal(step(s, { kind: 'place', index: i, value: 10 }).invalid, true, 'digit out of range');
  assert.equal(step(s, { kind: 'place', index: SU_CELLS, value: 1 }).invalid, true, 'index out of range');
  assert.equal(step(s, { kind: 'select', index: -1 }).invalid, true);
  assert.equal(step(s, { kind: 'nope' }).invalid, true);
});

test('mistakes: a wrong digit is flagged, erase clears it, three mistakes end the game', () => {
  const s = newState(1, 3);
  const i = firstOpen(s);
  const wrong = (s.solution[i] % SU_N) + 1;
  const r1 = step(s, { kind: 'place', index: i, value: wrong });
  assert.ok(!r1.invalid);
  assert.equal(r1.state.grid[i], wrong);
  assert.deepEqual(r1.state.wrong, [i]);
  assert.equal(r1.state.mistakes, 1);
  assert.ok(r1.events.some((e) => e.kind === 'mistake'));

  const r2 = step(r1.state, { kind: 'place', index: i, value: 0 });
  assert.equal(r2.state.grid[i], 0);
  assert.deepEqual(r2.state.wrong, []);
  assert.equal(r2.state.mistakes, 1, 'erasing does not refund the mistake');
  assert.ok(r2.events.some((e) => e.kind === 'erase'));

  const empties = suEmptyCells(r1.state.grid);
  let cur = r1.state;
  let count = 1;
  for (const j of empties) {
    if (count >= SU_MAX_MISTAKES) break;
    const bad = (r1.state.solution[j] % SU_N) + 1;
    cur = step(cur, { kind: 'place', index: j, value: bad }).state;
    count += 1;
  }
  assert.equal(cur.mistakes, SU_MAX_MISTAKES);
  assert.equal(cur.status, 'lost');
  assert.deepEqual(sudoku.outcome(cur), { result: 'lose', score: 0, detail: 'three mistakes' });
  assert.equal(step(cur, { kind: 'place', index: i, value: s.solution[i] }).invalid, true, 'a lost game is frozen');
});

test('hint: fills the solution digit of the selected cell and bumps the hint counter', () => {
  const s = newState(2, 8);
  const i = firstOpen(s);
  const h = sudoku.hint(s);
  assert.ok(h !== null);
  assert.ok(!step(s, h).invalid, 'the hinted action is legal');
  const r = step({ ...s, selected: i }, { kind: 'hint' });
  assert.ok(!r.invalid);
  assert.equal(r.state.grid[i], s.solution[i]);
  assert.equal(r.state.hints, 1);
  assert.deepEqual(r.state.wrong, []);
  assert.ok(r.events.some((e) => e.kind === 'hint' && e.index === i));
});

test('win: filling every cell with the solution digit ends the game and scores it', () => {
  let s = newState(1, 12);
  for (const i of suEmptyCells(s.given)) s = step(s, { kind: 'place', index: i, value: s.solution[i] }).state;
  assert.equal(s.status, 'won');
  assert.deepEqual(suEmptyCells(s.grid), []);
  const o = sudoku.outcome(s);
  assert.equal(o.result, 'win');
  assert.equal(o.score, 1000);
  assert.equal(step(s, { kind: 'select', index: 0 }).invalid, true, 'a won game is frozen');
});

test('tick: real-time ticks count while playing only', () => {
  const s = newState(1, 4);
  const t = step(s, { kind: 'tick', tick: 1 });
  assert.ok(!t.invalid);
  assert.equal(t.state.elapsedTicks, 1);
  assert.equal(step(s, { kind: 'tick', tick: Number.NaN }).invalid, true);
});

test('view + hit test: 9×9 grid, given/user/empty/wrong tags, tap selects', () => {
  const s = newState(1, 9);
  const i = firstOpen(s);
  const bad = (s.solution[i] % SU_N) + 1;
  const r = step(s, { kind: 'place', index: i, value: bad }).state;
  const v = sudoku.view(r);
  assert.equal(v.kind, 'grid');
  assert.equal(v.cols, SU_N);
  assert.equal(v.rows, SU_N);
  assert.equal(v.cells.length, SU_CELLS);
  assert.equal(v.cells[firstGiven(s)].state, 'given');
  assert.equal(v.cells[i].state, 'wrong');
  assert.equal(v.cells[i].color, 'danger');
  assert.equal(v.cells[i].selected, true);
  assert.equal(v.cursor.x, i % SU_N);
  assert.equal(v.cursor.y, Math.floor(i / SU_N));
  assert.equal(v.cells[suEmptyCells(r.grid).find((j) => j !== i)].state, 'empty');
  assert.deepEqual(suHitToAction({ kind: 'cell', index: 12 }), { kind: 'select', index: 12 });
  assert.deepEqual(suHitToAction({ kind: 'cell', x: 3, y: 2 }), { kind: 'select', index: 21 });
  assert.equal(suHitToAction({ kind: 'cell', index: 99 }), null);
  assert.equal(suHitToAction({ kind: 'board' }), null);
});

test('replay: a place/hint log rebuilds the same state', () => {
  const log = [];
  let s = newState(2, 33);
  for (let k = 0; k < 4; k += 1) {
    const i = firstOpen(s);
    const act = k % 2 === 0 ? { kind: 'place', index: i, value: s.solution[i] } : { kind: 'hint' };
    s = step(s, act).state;
    log.push(act);
  }
  assert.deepEqual(suReplay(log, { seed: 33, difficulty: 2, mode: 'solo' }), s);
});

const pick = (state, rng, i) => {
  const open = suEmptyCells(state.grid).filter((j) => state.given[j] === 0);
  if (open.length === 0) return null;
  const roll = rng.int(10);
  if (roll === 0) return { kind: 'tick', tick: i };
  if (roll === 1) return { kind: 'select', index: open[0] };
  if (roll === 2) return { kind: 'place', index: firstGiven(state), value: 1 };
  if (roll === 3) return { kind: 'hint' };
  const j = open[rng.int(open.length)];
  if (roll === 4) return { kind: 'place', index: j, value: 0 };
  return { kind: 'place', index: j, value: state.solution[j] };
};

test('fuzz / determinism / replay: shared 2000-step suite', () => {
  const res = runSpecSuite({
    spec: sudoku,
    replay: suReplay,
    pick,
    id: 'sudoku',
    family: 'puzzle',
    seed: 20261224,
    opts: { mode: 'solo', difficulty: 1 },
  });
  assert.ok(res.committed > 0);
});
