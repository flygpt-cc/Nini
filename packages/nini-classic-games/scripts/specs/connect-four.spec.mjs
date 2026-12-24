#!/usr/bin/env node
/** C100-216 四子连珠 / Connect Four spec. */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  C4_COLS,
  C4_META,
  C4_ROWS,
  c4Ai,
  c4Create,
  c4Landing,
  c4Replay,
  c4Wins,
  connectFour,
} from '../../src/index.ts';
import { runSpecSuite } from './_harness.mjs';

const drop = (col) => ({ kind: 'drop', col });
const fresh = () => c4Create(1, { mode: 'hotseat', difficulty: 2 });
const play = (state, cols) => {
  let s = state;
  for (const c of cols) {
    const step = connectFour.reduce(s, drop(c), {});
    assert.equal(step.invalid, undefined, `drop ${c} should be legal`);
    s = step.state;
  }
  return s;
};
const blank = () => Array(C4_COLS * C4_ROWS).fill(0);

test('create: empty 7x6 board, player 1 to move, deterministic', () => {
  const s = fresh();
  assert.equal(s.cells.length, C4_COLS * C4_ROWS);
  assert.ok(s.cells.every((v) => v === 0));
  assert.equal(s.turn, 1);
  assert.equal(s.winner, 0);
  assert.equal(s.draw, false);
  assert.deepEqual(c4Create(1, { mode: 'hotseat', difficulty: 2 }), s);
  assert.equal(C4_META.id, 'connect-four');
  assert.equal(C4_ROWS, 6);
});

test('drop: gravity stacks in the column and turns alternate', () => {
  const s = play(fresh(), [0, 0, 0]);
  assert.equal(s.cells.filter((v) => v !== 0).length, 3);
  assert.deepEqual(s.moves, [0, 0, 0]);
  assert.equal(s.cells[c4Landing(blank(), 0)], 1);
  assert.equal(s.turn, 2);
  assert.equal(s.winner, 0);
});

test('win: four in a row finishes the game (horizontal and vertical)', () => {
  const h = play(fresh(), [0, 0, 1, 1, 2, 2, 3]);
  assert.equal(h.winner, 1);
  assert.ok(h.moves.length === 7);
  const v = play(fresh(), [0, 1, 0, 1, 0, 1, 0]);
  assert.equal(v.winner, 1);
  const cells = blank();
  for (const idx of [35, 29, 23, 17]) cells[idx] = 1;
  assert.equal(c4Wins(cells, 35), true, 'diagonal run of four wins');
  cells[17] = 0;
  assert.equal(c4Wins(cells, 35), false, 'only three in a diagonal is not a win');
});

test('illegal: full column / out-of-range column / move after the win are invalid', () => {
  const full = play(fresh(), [0, 0, 0, 0, 0, 0]);
  assert.equal(c4Landing(full.cells, 0), -1);
  const over = play(fresh(), [0, 0, 1, 1, 2, 2, 3]);
  for (const col of [-1, 7]) {
    const r = connectFour.reduce(fresh(), drop(col), {});
    assert.ok(r.invalid, `col ${col} must be rejected`);
  }
  const r2 = connectFour.reduce(over, drop(4), {});
  assert.ok(r2.invalid, 'no drops after the win');
});

test('ai: takes the winning drop and blocks an immediate loss', () => {
  const withWin = play(fresh(), [0, 0, 1, 1, 2, 2]);
  // p1 already has the bottom row at cols 0,1,2 — col 3 or 6 wins, col 6 is open too
  const win = c4Ai(withWin, 3, 7);
  assert.equal(win.kind, 'drop');
  assert.ok([3, 6].includes(win.col), `expected winning col, got ${win.col}`);
  const threat = play(fresh(), [0, 1, 0, 2, 6, 3]);
  // p2 holds the bottom row at cols 1,2,3 → only col 4 blocks
  const block = c4Ai(threat, 3, 7);
  assert.equal(block.kind, 'drop');
  assert.equal(block.col, 4);
});

test('fuzz + replay: 2000-step fuzz and replay round-trip', () => {
  const pick = (s, rng) => (s.winner || s.draw ? null : { kind: 'drop', col: rng.int(C4_COLS) });
  runSpecSuite({
    spec: connectFour,
    replay: c4Replay,
    pick,
    id: 'connect-four',
    family: 'board',
    opts: { mode: 'hotseat', difficulty: 2 },
  });
});
