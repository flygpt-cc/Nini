#!/usr/bin/env node
/**
 * C100-109 扫雷 / Minesweeper spec test: per-difficulty shape, first-click
 * safety, flood fill, flags, boom → lose, full clear → win, view flags and the
 * shared 2000-step fuzz suite.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { MS_SHAPES, minesweeper, msLayout, msReplay } from '../../src/index.ts';
import { jsonClone, runSpecSuite } from './_harness.mjs';

const newState = (difficulty = 1, seed = 5) => minesweeper.create(seed, { mode: 'solo', difficulty });
const reveal = (index) => ({ kind: 'reveal', index });
const flag = (index) => ({ kind: 'flag', index });
const step = (state, action) => minesweeper.reduce(state, action, {});

test('create: shape and counters per difficulty, no mine field before the first reveal', () => {
  for (const difficulty of [1, 2, 3]) {
    const s = newState(difficulty);
    const [cols, rows, mines] = MS_SHAPES[difficulty];
    assert.equal(s.cols, cols);
    assert.equal(s.rows, rows);
    assert.equal(s.mineCount, mines);
    assert.equal(s.revealed.length, cols * rows);
    assert.equal(s.flagged.length, cols * rows);
    assert.equal(s.placed, false);
    assert.deepEqual(s.adj, []);
    assert.equal(s.status, 'playing');
    assert.equal(s.exploded, -1);
    assert.equal(s.moves, 0);
  }
  assert.deepEqual(jsonClone(newState(1, 9)), newState(1, 9), 'same seed → same state');
});

test('layout: exact mine count, safe cell is never a mine, counts match the neighbourhood', () => {
  const s = newState(2, 3);
  const total = s.cols * s.rows;
  for (const safe of [0, 7, total - 1]) {
    const adj = msLayout(s.seed, s.cols, s.rows, s.mineCount, safe);
    assert.equal(adj.length, total);
    assert.notEqual(adj[safe], -1, 'the first reveal is always safe');
    assert.equal(adj.filter((v) => v === -1).length, s.mineCount);
    for (let i = 0; i < total; i += 1) {
      if (adj[i] === -1) continue;
      // recompute the adjacent count by hand from the mask
      const x = i % s.cols;
      const y = Math.floor(i / s.cols);
      let n = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= s.cols || ny >= s.rows) continue;
          if (adj[ny * s.cols + nx] === -1) n += 1;
        }
      }
      assert.equal(adj[i], n, `cell ${i} adjacent count`);
    }
    assert.ok(adj.every((v) => v === -1 || (v >= 0 && v <= 8)));
  }
  assert.deepEqual(
    msLayout(s.seed, s.cols, s.rows, s.mineCount, 12),
    msLayout(s.seed, s.cols, s.rows, s.mineCount, 12),
    'the layout is deterministic',
  );
  assert.notDeepEqual(
    msLayout(3, s.cols, s.rows, s.mineCount, 12),
    msLayout(4, s.cols, s.rows, s.mineCount, 12),
    'a different seed gives a different layout',
  );
});

test('first reveal: placed flips true, the opened cell is safe, moves +1, opened >= 1', () => {
  const s0 = newState(1, 2);
  const r = step(s0, reveal(40));
  assert.equal(r.invalid, undefined);
  assert.equal(r.state.placed, true);
  assert.equal(r.state.revealed[40], true);
  assert.notEqual(r.state.adj[40], -1);
  assert.equal(r.state.adj.length, 81);
  assert.equal(r.state.moves, 1);
  assert.ok(r.events.some((e) => e.kind === 'reveal'));
  const opened = r.state.revealed.filter(Boolean).length;
  assert.ok(opened >= 1);
  assert.equal(r.events.find((e) => e.kind === 'reveal').opened, opened);
});

test('flood fill: a zero cell opens its whole connected zero region and its border', () => {
  const s0 = newState(1, 2);
  // The field is laid out on the first reveal with that cell kept safe, so the
  // zero cell must be picked from the layout that starts at the same index.
  let zero = -1;
  for (let i = 0; i < 81 && zero < 0; i += 1) {
    const adj = msLayout(s0.seed, s0.cols, s0.rows, s0.mineCount, i);
    if (adj[i] === 0) zero = i;
  }
  assert.ok(zero >= 0, 'a 9x9 board with 10 mines has a zero cell');
  const opened = step(s0, reveal(zero)).state;
  assert.equal(opened.revealed[zero], true);
  const zeros = [];
  for (let i = 0; i < opened.adj.length; i += 1) if (opened.adj[i] === 0 && opened.revealed[i]) zeros.push(i);
  assert.ok(zeros.length >= 1);
  for (const z of zeros) {
    const x = z % s0.cols;
    const y = Math.floor(z / s0.cols);
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= s0.cols || ny >= s0.rows) continue;
        const k = ny * s0.cols + nx;
        assert.equal(opened.revealed[k], true, `neighbour ${k} of zero ${z} is open`);
        assert.notEqual(opened.adj[k], -1, 'no mine is ever opened by the flood');
      }
    }
  }
});

test('flag: toggles, blocks reveal, does not open the cell; illegal flags rejected', () => {
  const s0 = newState(1, 2);
  const f = step(s0, flag(3));
  assert.equal(f.invalid, undefined);
  assert.equal(f.state.flagged[3], true);
  assert.equal(f.state.revealed[3], false);
  assert.equal(f.state.placed, false, 'a flag does not place the field');
  assert.deepEqual(f.events.map((e) => e.kind), ['flag']);
  const un = step(f.state, flag(3));
  assert.equal(un.state.flagged[3], false);
  assert.deepEqual(un.events.map((e) => e.kind), ['unflag']);
  assert.equal(step(f.state, reveal(3)).invalid, true, 'a flagged cell cannot be revealed');
  for (const bad of [flag(-1), flag(81), flag(1.5), reveal(-1), reveal(81), { kind: 'nope' }, null]) {
    const r = step(s0, bad);
    assert.equal(r.invalid, true);
    assert.deepEqual(jsonClone(r.state), s0);
  }
  const r = step(s0, reveal(40)).state;
  assert.equal(step(r, reveal(40)).invalid, true, 'an open cell cannot be revealed again');
  assert.equal(step(r, flag(40)).invalid, true, 'an open cell cannot be flagged');
});

test('boom: revealing a mine loses the game and reports the index', () => {
  const s0 = newState(1, 2);
  const first = step(s0, reveal(40)).state;
  const mine = first.adj.findIndex((v) => v === -1);
  assert.ok(mine >= 0);
  const r = step(first, reveal(mine));
  assert.equal(r.state.status, 'lost');
  assert.equal(r.state.exploded, mine);
  assert.equal(r.state.revealed[mine], true);
  assert.ok(r.events.some((e) => e.kind === 'lose'));
  assert.equal(minesweeper.outcome(r.state).result, 'lose');
  assert.equal(step(r.state, reveal(0)).invalid, true, 'no moves after a loss');
  assert.equal(minesweeper.outcome(first), null, 'a running game has no outcome');
});

test('solve: opening every safe cell wins with a score', () => {
  let s = newState(1, 2);
  // open the field, then walk the safe cells one at a time
  s = step(s, reveal(0)).state;
  for (let i = 0; i < s.adj.length && s.status === 'playing'; i += 1) {
    if (s.adj[i] === -1 || s.revealed[i]) continue;
    s = step(s, reveal(i)).state;
  }
  assert.equal(s.status, 'won');
  assert.equal(s.adj.some((v, i) => v !== -1 && !s.revealed[i]), false, 'every safe cell is open');
  const out = minesweeper.outcome(s);
  assert.equal(out.result, 'win');
  assert.ok(Number.isInteger(out.score) && out.score > 0);
  assert.equal(step(s, reveal(0)).invalid, true, 'no moves after a win');
  assert.equal(lenientView(s).cells.length, s.adj.length);
});

const lenientView = (s) => minesweeper.view(s);

test('view: hidden / flag / number / mine states are reported per cell', () => {
  let s = newState(1, 2);
  const v0 = minesweeper.view(s);
  assert.equal(v0.kind, 'grid');
  assert.equal(v0.cols, 9);
  assert.equal(v0.rows, 9);
  assert.ok(v0.cells.every((c) => c.hidden === true && c.text === ''));
  s = step(s, flag(9)).state;
  s = step(s, reveal(40)).state;
  const v = minesweeper.view(s);
  assert.equal(v.cells[9].flagged, true);
  assert.equal(v.cells[9].hidden, true);
  assert.equal(v.cells[40].hidden, false);
  assert.equal(v.cells[40].text, s.adj[40] === 0 ? '' : String(s.adj[40]));
  assert.equal(v.cells[40].state, 'open');
  const mine = s.adj.findIndex((n, i) => n === -1 && i !== 9);
  const lost = step(s, reveal(mine)).state;
  const vl = minesweeper.view(lost);
  assert.equal(vl.cells[mine].state, 'mine');
  assert.equal(vl.cells[mine].hidden, false);
});

test('hint: always a safe, unrevealed, unflagged cell (or null)', () => {
  const s0 = newState(1, 2);
  const h0 = minesweeper.hint(s0);
  assert.equal(h0.kind, 'reveal');
  assert.equal(step(s0, h0).invalid, undefined, 'the first hint is legal');
  let s = step(s0, h0).state;
  for (let i = 0; i < 200; i += 1) {
    const h = minesweeper.hint(s);
    if (h === null || s.status !== 'playing') break;
    assert.equal(s.flagged[h.index], false);
    assert.equal(s.revealed[h.index], false);
    assert.notEqual(s.adj[h.index], -1, 'the hint never points at a mine');
    s = step(s, h).state;
  }
  assert.equal(s.status, 'won', 'following the hint to the end clears the board');
});

test('replay: the action log rebuilds the same state', () => {
  const s0 = newState(2, 8);
  const log = [60, flag(2), 61, 62];
  const expect = log.reduce((acc, a) => (typeof a === 'number' ? step(acc, reveal(a)).state : step(acc, a).state), s0);
  assert.deepEqual(jsonClone(msReplay(log.map((a) => (typeof a === 'number' ? reveal(a) : a)), { seed: 8, difficulty: 2 })), jsonClone(expect));
});

test('fuzz / determinism / replay: shared 2000-step suite', () => {
  const pick = (state, rng) => {
    if (state.status !== 'playing') return null;
    const closed = [];
    for (let i = 0; i < state.revealed.length; i += 1) if (!state.revealed[i]) closed.push(i);
    if (closed.length === 0) return null;
    if (rng.int(6) === 0) return flag(closed[rng.int(closed.length)]);
    // Reveal only cells the state already knows to be safe, so the fuzz plays
    // full boards (flags + flood fills) instead of ending on the first boom.
    const safe = closed.filter((i) => (state.placed ? state.adj[i] !== -1 : true) && !state.flagged[i]);
    if (safe.length === 0) return flag(closed[rng.int(closed.length)]);
    return reveal(safe[rng.int(safe.length)]);
  };
  const res = runSpecSuite({
    spec: minesweeper,
    id: 'minesweeper',
    family: 'puzzle',
    opts: { mode: 'solo', difficulty: 1 },
    pick,
    replay: (log, o) => msReplay(log, { seed: o.seed, mode: o.mode, difficulty: o.difficulty }),
  });
  assert.ok(res.committed >= 10, 'the fuzz revealed/flagged real cells');
});
