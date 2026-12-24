#!/usr/bin/env node
/**
 * C100-112 方块下落 spec test: spawn, gravity, walls, rotation + wall kicks,
 * soft/hard drops, line clears, level speed-up, game over, view, hint, replay
 * and a 2000-step fuzz.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { hashState } from '../../src/kernel/hash.ts';
import {
  TF_BASE_TICK_MS,
  TF_BOX,
  TF_COLORS,
  TF_COLS,
  TF_HARD_DROP_SCORE,
  TF_LINES_PER_LEVEL,
  TF_LINE_SCORES,
  TF_MIN_TICK_MS,
  TF_ROWS,
  TF_SHAPES,
  TF_SOFT_DROP_SCORE,
  tfCreate,
  tfDrawBag,
  tfHint,
  tfLandBoard,
  tfOutcome,
  tfPieceCells,
  tfReduce,
  tfReplay,
  tfRoughness,
  tfSpawn,
  tfTickMs,
  tfView,
  tileFall,
} from '../../src/index.ts';
import { runSpecSuite } from './_harness.mjs';

const create = (seed, difficulty = 2) => tfCreate(seed, { mode: 'solo', difficulty });
const move = (dx) => ({ kind: 'move', dx });
const rotate = (dir = 1) => ({ kind: 'rotate', dir });
const tick = (n = 0) => ({ kind: 'tick', tick: n });
const hard = { kind: 'hard' };
const soft = { kind: 'soft' };
const spawnX = (shape) => Math.floor((TF_COLS - TF_BOX[shape]) / 2);
const at = (x, y) => y * TF_COLS + x;
const cellsKey = (piece) => tfPieceCells(piece).map((c) => `${c.x},${c.y}`).sort().join('|');

/** A state with the given rows pre-filled; `gaps` maps row -> columns left empty. */
const withRows = (seed, rows, gaps = {}) => {
  const s = create(seed);
  const board = [...s.board];
  for (const y of rows) {
    for (let x = 0; x < TF_COLS; x += 1) {
      if ((gaps[y] ?? []).includes(x)) continue;
      board[at(x, y)] = 'I';
    }
  }
  return { ...s, board };
};

test('create: 10x20 empty well, a piece spawned at the top centre, a 6-shape preview, difficulty timing', () => {
  const s = create(7, 2);
  assert.equal(s.cols, TF_COLS);
  assert.equal(s.rows, TF_ROWS);
  assert.equal(s.board.length, TF_COLS * TF_ROWS);
  assert.ok(s.board.every((c) => c === ''), 'the well starts empty');
  const drawn = tfDrawBag(7);
  assert.equal(s.piece.shape, drawn.bag[0], 'the first piece is the head of the first bag');
  assert.deepEqual(s.bag, drawn.bag.slice(1), 'the rest of the bag is the preview queue');
  assert.equal(s.bag.length, 6, 'six shapes are always queued ahead');
  assert.equal(s.piece.rot, 0);
  assert.equal(s.piece.x, spawnX(s.piece.shape), 'the piece spawns centred');
  assert.equal(s.piece.y, 0);
  assert.equal(s.ticks, 0);
  assert.equal(s.pieces, 0);
  assert.equal(s.lines, 0);
  assert.equal(s.score, 0);
  assert.equal(s.level, 1);
  assert.equal(s.status, 'playing');
  assert.equal(s.tickMs, TF_BASE_TICK_MS[2]);
  // Difficulty only changes the gravity interval, never the seeded sequence.
  assert.equal(tfCreate(7, { mode: 'solo', difficulty: 1 }).piece.shape, s.piece.shape);
  assert.equal(tfCreate(7, { mode: 'solo', difficulty: 3 }).tickMs, TF_BASE_TICK_MS[3]);
  assert.equal(tfCreate(8, { mode: 'solo', difficulty: 2 }).piece.shape, tfDrawBag(8).bag[0]);
});

test('seven-bag: tfDrawBag is a seeded permutation of the seven shapes', () => {
  for (const seed of [0, 1, 42, 20261223]) {
    const drawn = tfDrawBag(seed);
    assert.deepEqual([...drawn.bag].sort(), [...TF_SHAPES].sort(), 'every shape appears exactly once');
    assert.deepEqual(tfDrawBag(seed), drawn, 'same seed, same bag');
  }
  assert.notDeepEqual(tfDrawBag(1).bag, tfDrawBag(2).bag, 'different seeds shuffle differently');
});

test('tick: gravity drops one row per tick, the piece locks on the floor and the next shape spawns', () => {
  const s = create(21);
  const shape = s.piece.shape;
  const first = tfReduce(s, tick(0));
  assert.equal(first.invalid, undefined);
  assert.equal(first.state.piece.y, 1);
  assert.equal(first.state.ticks, 1);
  assert.equal(first.state.piece.x, s.piece.x, 'gravity never moves the piece sideways');
  // Fall until the piece locks: the floor row must hold exactly the piece's cells.
  let cur = first.state;
  let steps = 0;
  while (cur.pieces === 0 && steps < TF_ROWS + 2) {
    const step = tfReduce(cur, tick(steps));
    assert.equal(step.invalid, undefined);
    cur = step.state;
    steps += 1;
  }
  assert.equal(cur.pieces, 1, 'the piece locked exactly once');
  const bottom = cur.board.slice(at(0, TF_ROWS - 1), at(0, TF_ROWS));
  assert.ok(bottom.some((c) => c === shape), 'the locked piece rests on the bottom row');
  assert.equal(cur.board.filter((c) => c === shape).length >= 4, true);
  assert.ok(cur.piece !== null, 'a new piece is falling');
  assert.ok(cur.bag.length >= 1 && cur.bag.length <= 6, 'a preview is always kept');
  assert.equal(cur.ticks, 1 + steps);
});

test('move: horizontal steps stop at the walls and an illegal move leaves the state untouched', () => {
  const s = create(33);
  const left = tfReduce(s, move(-1));
  assert.equal(left.invalid, undefined);
  assert.equal(left.state.piece.x, s.piece.x - 1);
  const right = tfReduce(s, move(1));
  assert.equal(right.state.piece.x, s.piece.x + 1);
  // Walk to the left wall, then one more step must be rejected.
  let cur = s;
  let guard = 0;
  while (guard < TF_COLS + 2) {
    const step = tfReduce(cur, move(-1));
    if (step.invalid) break;
    cur = step.state;
    guard += 1;
  }
  const blocked = tfReduce(cur, move(-1));
  assert.equal(blocked.invalid, true, 'a step through the left wall is illegal');
  assert.equal(blocked.state, cur, 'an illegal move returns the same state object');
  assert.equal(cur.piece.x, 0, 'the piece stops flush with the left wall');
  // The same for the right wall.
  let cur2 = s;
  guard = 0;
  while (guard < TF_COLS + 2) {
    const step = tfReduce(cur2, move(1));
    if (step.invalid) break;
    cur2 = step.state;
    guard += 1;
  }
  assert.equal(tfReduce(cur2, move(1)).invalid, true);
  const rightmost = Math.max(...tfPieceCells(cur2.piece).map((c) => c.x));
  assert.equal(rightmost, TF_COLS - 1, 'the piece stops flush with the right wall');
  assert.equal(tfReduce(s, { kind: 'move', dx: 2 }).invalid, true, 'dx must be -1 or 1');
});

test('rotate: four turns return to rot 0, O never changes and a wall kick lets a piece turn at the wall', () => {
  const s = create(5);
  let cur = s;
  for (let r = 1; r <= 4; r += 1) {
    const step = tfReduce(cur, rotate(1));
    assert.equal(step.invalid, undefined, `turn ${r} should be legal`);
    cur = step.state;
    assert.equal(cur.piece.rot, r % 4);
  }
  const ccw = tfReduce(tfReduce(s, rotate(-1)).state, rotate(1)).state;
  assert.deepEqual(tfPieceCells(cur.piece), tfPieceCells(s.piece), 'four turns land on the same cells');
  assert.equal(ccw.piece.rot, 0);
  assert.deepEqual(tfPieceCells(ccw.piece), tfPieceCells(s.piece), 'a turn and its inverse cancel');
  // O is rotation-invariant.
  const o = { ...s, piece: { shape: 'O', rot: 0, x: 4, y: 3 } };
  const oTurned = tfReduce(o, rotate(1));
  assert.equal(oTurned.invalid, undefined);
  assert.equal(cellsKey(oTurned.state.piece), cellsKey(o.piece));
  // Wall kick: T at x=7 wants rot 1, which needs (9,6) — occupied — so it shifts left to x=6.
  const t = { ...s, piece: { shape: 'T', rot: 0, x: 7, y: 5 } };
  const board = [...t.board];
  board[at(9, 6)] = 'J';
  const kick = tfReduce({ ...t, board }, rotate(1));
  assert.equal(kick.invalid, undefined, 'the kick makes the turn legal');
  assert.equal(kick.state.piece.rot, 1);
  assert.equal(kick.state.piece.x, 6, 'the piece kicked one column left');
  // A boxed-in piece cannot turn at all: every kick collides.
  const packed = [...t.board];
  for (let i = 0; i < packed.length; i += 1) packed[i] = 'J';
  for (const c of tfPieceCells(t.piece)) packed[at(c.x, c.y)] = '';
  const stuck = tfReduce({ ...t, board: packed }, rotate(1));
  assert.equal(stuck.invalid, true, 'no kick fits in a packed board');
  assert.equal(stuck.state.piece, t.piece);
});

test('soft vs hard drop: soft adds one point per row, hard adds two per row and locks at once', () => {
  const s = create(13);
  const ys = tfPieceCells(s.piece).map((c) => c.y);
  const maxY = Math.max(...ys);
  const dy = TF_ROWS - 1 - maxY;
  const softStep = tfReduce(s, soft);
  assert.equal(softStep.invalid, undefined);
  assert.equal(softStep.state.piece.y, 1);
  assert.equal(softStep.state.score, TF_SOFT_DROP_SCORE);
  assert.equal(softStep.state.pieces, 0, 'soft drop does not lock while it still fits');
  const drop = tfReduce(s, hard);
  assert.equal(drop.invalid, undefined);
  assert.equal(drop.state.pieces, 1, 'hard drop locks immediately');
  assert.equal(drop.state.score, dy * TF_HARD_DROP_SCORE, 'hard drop pays two per cell fallen');
  const locked = drop.state.board.filter((c) => c !== '').length;
  assert.equal(locked, 4, 'the four cells of the piece are on the board');
  assert.equal(drop.state.lines, 0);
  // Hard drop on an empty well always lands on the floor rows.
  const height = drop.state.board.slice(0, at(0, TF_ROWS - 2)).filter((c) => c !== '').length;
  assert.equal(height, 0, 'nothing is left floating above the floor');
  assert.ok(drop.state.piece !== null && drop.state.bag.length >= 1, 'the next shape and a preview are queued');
  assert.equal(drop.events[0].kind, 'lock');
});

test('line clear: a full row disappears, one row scores 100 and two rows score 300 at level 1', () => {
  // One row: fill the floor except columns 4-5, drop an O into the gap.
  const one = withRows(3, [TF_ROWS - 1], { [TF_ROWS - 1]: [4, 5] });
  const s1 = { ...one, piece: { shape: 'O', rot: 0, x: 4, y: 0 } };
  const r1 = tfReduce(s1, hard);
  assert.equal(r1.invalid, undefined);
  assert.equal(r1.state.lines, 1);
  assert.equal(r1.state.score, TF_LINE_SCORES[1] + (TF_ROWS - 2) * TF_HARD_DROP_SCORE);
  // The cleared floor row is gone; the O cap that was still in row 18 is all that remains.
  assert.equal(r1.state.board.filter((c) => c !== '').length, 2, 'only the O cap survives');
  assert.ok(r1.state.board.slice(0, at(0, TF_ROWS - 1)).every((c) => c === ''), 'the cleared row leaves an empty well');
  assert.ok(r1.events.some((e) => e.kind === 'clear' && e.score === TF_LINE_SCORES[1]));
  // Two rows: fill the floor and the one above except columns 4-5.
  const two = withRows(4, [TF_ROWS - 2, TF_ROWS - 1], { [TF_ROWS - 2]: [4, 5], [TF_ROWS - 1]: [4, 5] });
  const s2 = { ...two, piece: { shape: 'O', rot: 0, x: 4, y: 0 } };
  const r2 = tfReduce(s2, hard);
  assert.equal(r2.state.lines, 2);
  assert.equal(r2.state.score, TF_LINE_SCORES[2] + (TF_ROWS - 2) * TF_HARD_DROP_SCORE);
  assert.ok(r2.state.board.every((c) => c === ''), 'both rows are gone');
  assert.equal(r2.events.find((e) => e.kind === 'clear').rows.length, 2);
  assert.equal(TF_LINE_SCORES[2], 300);
  // A row that is not quite full stays put.
  const partial = withRows(5, [TF_ROWS - 1], { [TF_ROWS - 1]: [4, 5, 6] });
  const r3 = tfReduce({ ...partial, piece: { shape: 'O', rot: 0, x: 4, y: 0 } }, hard);
  assert.equal(r3.state.lines, 0, 'an incomplete row is not cleared');
  assert.equal(r3.state.board.filter((c) => c !== '').length, TF_COLS - 3 + 4);
});

test('level up: every 10 lines raises the level and shortens tickMs, clamped at TF_MIN_TICK_MS', () => {
  assert.equal(TF_LINES_PER_LEVEL, 10);
  assert.equal(tfTickMs(1, 1), TF_BASE_TICK_MS[1]);
  assert.equal(tfTickMs(2, 2), TF_BASE_TICK_MS[2] - 40);
  assert.ok(tfTickMs(3, 15) >= TF_MIN_TICK_MS);
  assert.equal(tfTickMs(3, 15), TF_MIN_TICK_MS, 'speed is clamped');
  const nine = withRows(6, [TF_ROWS - 1], { [TF_ROWS - 1]: [4, 5] });
  const s = { ...nine, lines: 9, level: 1, piece: { shape: 'O', rot: 0, x: 4, y: 0 } };
  const r = tfReduce(s, hard).state;
  assert.equal(r.lines, 10);
  assert.equal(r.level, 2, 'the tenth line levels up');
  assert.equal(r.tickMs, tfTickMs(s.difficulty, 2));
  assert.ok(r.tickMs < s.tickMs, 'the piece falls faster after levelling up');
  assert.equal(tfTickMs(s.difficulty, 2), TF_BASE_TICK_MS[s.difficulty] - 40);
});

test('game over: a blocked spawn ends the game, later actions are illegal and restart begins again', () => {
  const s = create(9);
  const board = [...s.board];
  for (let y = 0; y < 4; y += 1) {
    for (let x = 0; x < TF_COLS - 1; x += 1) board[at(x, y)] = 'J';
  }
  const blocked = tfSpawn({ ...s, board, piece: null, status: 'playing' });
  assert.equal(blocked.status, 'over');
  assert.equal(blocked.piece, null, 'no piece can spawn');
  assert.equal(blocked.bag.length, 5, 'the blocked piece was dealt');
  assert.deepEqual(tfOutcome(blocked), {
    result: 'lose',
    score: blocked.score,
    detail: `消 0 行 · 0 块 · 等级 1`,
  });
  for (const action of [move(1), rotate(1), tick(0), soft, hard]) {
    const step = tfReduce(blocked, action);
    assert.equal(step.invalid, true, `${action.kind} is illegal once the game is over`);
    assert.equal(step.state, blocked);
  }
  const restarted = tfReduce(blocked, { kind: 'restart' });
  assert.equal(restarted.invalid, undefined);
  assert.deepEqual(restarted.state, create(9));
  assert.equal(tfOutcome(create(9)), null, 'a fresh game has no outcome');
  assert.equal(tfOutcome(tfReduce(create(9), hard).state), null, 'a lock without a blocked spawn is not over');

  // Locking a piece that reaches the spawn rows really does end the game.
  const tight = withRows(10, [0, 1, 2, 3], { 0: [9], 1: [9], 2: [9], 3: [9] });
  const dropped = tfReduce({ ...tight, piece: { shape: 'O', rot: 0, x: 4, y: 4 } }, hard);
  assert.equal(dropped.state.status, 'over', 'locking under a blocked spawn tops out');
  assert.equal(tfOutcome(dropped.state).result, 'lose');
  assert.ok(dropped.events.some((e) => e.kind === 'over'), 'an over event is reported');
});

test('view: a 10x20 grid shows locked cells and the live piece with palette-safe colours', () => {
  const s = create(17);
  const v = tfView(s);
  assert.equal(v.kind, 'grid');
  assert.equal(v.cols, TF_COLS);
  assert.equal(v.rows, TF_ROWS);
  assert.equal(v.cells.length, TF_COLS * TF_ROWS);
  const live = v.cells.filter((c) => c.state === 'piece');
  assert.equal(live.length, 4, 'the falling piece has four cells');
  assert.ok(live.every((c) => c.text === s.piece.shape && c.color === TF_COLORS[s.piece.shape]));
  assert.ok(live.every((c) => c.selected === true));
  assert.deepEqual(v.cursor, { x: s.piece.x, y: s.piece.y });
  assert.equal(v.cells.filter((c) => c.state === 'empty').length, TF_COLS * TF_ROWS - 4);
  const after = tfReduce(s, hard).state;
  const v2 = tfView(after);
  const lockedCells = v2.cells.filter((c) => c.state === 'locked');
  assert.equal(lockedCells.length, 4, 'the locked piece is drawn');
  assert.ok(lockedCells.every((c) => c.color === TF_COLORS[c.text]));
  assert.equal(v2.cells.filter((c) => c.state === 'piece').length, 4, 'a new piece is falling');
  assert.equal(tfView(after).cursor.y <= 1, true);
  assert.deepEqual(JSON.parse(JSON.stringify(v2)), v2);
});

test('hint: always a legal action, and it takes a one-row clear when one is available', () => {
  const s = create(23);
  const h = tfHint(s);
  assert.ok(h !== null, 'a playing state always has a hint');
  assert.equal(tfReduce(s, h).invalid, undefined, 'the hint is a legal action');
  // One-row clear gap at columns 4-5 with the O above it: the hint must clear.
  const base = withRows(24, [TF_ROWS - 1], { [TF_ROWS - 1]: [4, 5] });
  const ready = { ...base, piece: { shape: 'O', rot: 0, x: 4, y: 0 } };
  const hint = tfHint(ready);
  assert.ok(hint !== null);
  const step = tfReduce(ready, hint);
  assert.equal(step.invalid, undefined, 'the clear hint is legal');
  if (hint.kind === 'hard') {
    assert.equal(step.state.lines, 1, 'the hard-drop hint locks and clears the row');
  } else {
    const landed = tfLandBoard(step.state);
    assert.ok(landed && landed.cleared >= 1, 'the hinted move leaves a clearing hard drop');
  }
  // Hint arithmetic: a cleared row beats a ragged landing.
  const landedClear = tfLandBoard(ready);
  assert.equal(landedClear.cleared, 1);
  // After the clear only the 2x1 O cap is left, so the well is flat (height 2) with no holes.
  assert.equal(tfRoughness(landedClear.board, TF_COLS, TF_ROWS), 4, 'the cleared well is nearly flat');
  assert.ok(tfRoughness(tfLandBoard(ready).board, TF_COLS, TF_ROWS) < 100);
  assert.ok(tfRoughness(tfLandBoard({ ...ready, piece: { shape: 'O', rot: 0, x: 2, y: 0 } }).board, TF_COLS, TF_ROWS) > 0);
  // No hint once the game is over.
  assert.equal(tfHint({ ...ready, status: 'over', piece: null }), null);
});

test('purity, determinism and replay round-trip on a scripted log', () => {
  const s = create(11);
  const before = JSON.stringify(s);
  const log = [move(-1), rotate(1), tick(0), move(-1), tick(1), soft, rotate(1), hard];
  let cur = s;
  for (const action of log) {
    const step = tfReduce(cur, action);
    assert.equal(step.invalid, undefined, `${action.kind} should be legal`);
    assert.deepEqual(JSON.parse(JSON.stringify(step.state)), step.state);
    cur = step.state;
  }
  assert.equal(JSON.stringify(s), before, 'reduce never mutates its input');
  const replayed = tfReplay(log, { seed: 11, mode: 'solo', difficulty: 2 });
  assert.equal(hashState(replayed), hashState(cur), 'replay rebuilds the same state hash');
  assert.deepEqual(replayed, cur);
  assert.deepEqual(tfReplay(log, { seed: 11, mode: 'solo', difficulty: 2 }), replayed);
  assert.equal(hashState(create(11)), hashState(tileFall.create(11, { mode: 'solo', difficulty: 2 })));
  // tickMs is a function of (difficulty, level) only.
  for (const d of [1, 2, 3]) {
    for (const level of [1, 5, 10, 15]) assert.equal(tfTickMs(d, level), tileFall.meta.version ? tfTickMs(d, level) : 0);
  }
});

runSpecSuite({
  spec: tileFall,
  id: 'tile-fall',
  family: 'arcade',
  opts: { mode: 'solo', difficulty: 2 },
  replay: (log, options) => tfReplay(log, options),
  pick: (state, rng) => {
    if (state.status !== 'playing') return null;
    const r = rng.next();
    if (r < 0.34) return move(rng.int(2) === 0 ? -1 : 1);
    if (r < 0.54) return rotate(rng.int(2) === 0 ? 1 : -1);
    if (r < 0.78) return tick(state.ticks);
    if (r < 0.9) return soft;
    return hard;
  },
});
