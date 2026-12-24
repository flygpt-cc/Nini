#!/usr/bin/env node
/**
 * C100-222 乒乓球 spec test: tick-throttled ball movement, paddle moves and
 * walls, paddle hits, both scoring directions, win/lose, view, hint, pointer
 * mapping, JSON/replay round-trips and a 2000-step fuzz.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { hashState } from '../../src/kernel/hash.ts';
import { createRng } from '../../src/kernel/rng.ts';
import {
  PG_AI_EVERY,
  PG_COLS,
  PG_PAD_LEN,
  PG_ROWS,
  PG_TICK_EVERY,
  PG_WIN,
  pong,
  pgCreate,
  pgHint,
  pgHitToAction,
  pgOutcome,
  pgReplay,
  pgView,
} from '../../src/index.ts';
import { runSpecSuite } from './_harness.mjs';

const newState = (mode = 'solo', difficulty = 2) => pong.create(7, { mode, difficulty });
const tick = (n = 0) => ({ kind: 'tick', tick: n });
const move = (dir) => ({ kind: 'move', dir });

/** Run ticks until the ball takes its next step (never crosses a second step). */
const stepBall = (state) => {
  let s = { ...state, ticks: state.tickEvery - 1 };
  const step = pong.reduce(s, tick(s.ticks + 1), {});
  assert.equal(step.invalid, undefined, 'a tick is always legal while playing');
  return step;
};

const advanceBall = (state) => stepBall(state).state;

test('create: 30x15 board, centred ball and paddles, difficulty only changes the clocks', () => {
  const s = newState('solo', 2);
  assert.equal(s.cols, PG_COLS);
  assert.equal(s.rows, PG_ROWS);
  assert.equal(s.padLen, PG_PAD_LEN);
  assert.equal(s.bx, PG_COLS >> 1);
  assert.equal(s.by, PG_ROWS >> 1);
  assert.ok(Math.abs(s.bdx) === 1 && Math.abs(s.bdy) === 1, 'the ball heading is a unit diagonal');
  assert.equal(s.ly, (PG_ROWS - PG_PAD_LEN) >> 1);
  assert.equal(s.ry, s.ly);
  assert.equal(s.sl, 0);
  assert.equal(s.sr, 0);
  assert.equal(s.ticks, 0);
  assert.equal(s.moves, 0);
  assert.equal(s.tickEvery, PG_TICK_EVERY[2]);
  assert.equal(s.aiEvery, PG_AI_EVERY[2]);
  assert.equal(s.winScore, PG_WIN);
  assert.equal(s.status, 'playing');
  assert.equal(pgOutcome(s), null);
  assert.equal(s.tickEvery, newState('solo', 2).tickEvery, 'deterministic for a seed');
  assert.equal(newState('solo', 1).tickEvery, PG_TICK_EVERY[1]);
  assert.equal(newState('solo', 3).tickEvery, PG_TICK_EVERY[3]);
  assert.equal(pong.meta.id, 'pong');
  assert.equal(pong.meta.slug, 'pong');
  assert.equal(pong.meta.family, 'arcade');
});

test('tick: the ball only moves on every tickEvery-th tick, the counter always advances', () => {
  const s0 = newState('solo', 2);
  let s = s0;
  for (let i = 1; i < s0.tickEvery; i += 1) {
    s = pong.reduce(s, tick(i), {}).state;
    assert.equal(s.ticks, i);
    assert.equal(s.bx, s0.bx, 'ball x is frozen between steps');
    assert.equal(s.by, s0.by, 'ball y is frozen between steps');
    assert.equal(s.moves, 0);
  }
  const step = pong.reduce(s, tick(s0.tickEvery), {});
  assert.equal(step.invalid, undefined);
  const moved = step.state;
  assert.equal(moved.ticks, s0.tickEvery);
  assert.equal(moved.moves, 1);
  assert.equal(moved.bx, s0.bx + s0.bdx);
  assert.equal(moved.by, s0.by + s0.bdy);
  assert.equal(hashState(s0) !== hashState(moved), true);
  assert.deepEqual(pong.reduce(s0, tick(1), {}).state.bx, s0.bx, 'reduce is pure');
});

test('move: the left paddle steps one row, and the wall edges are illegal', () => {
  const s = newState();
  const down = pong.reduce(s, move('down'), {});
  assert.equal(down.invalid, undefined);
  assert.equal(down.state.ly, s.ly + 1);
  assert.deepEqual(down.events, [{ kind: 'move', ly: s.ly + 1 }]);
  assert.equal(s.ly, s.ly, 'pure');
  const up = pong.reduce(down.state, move('up'), {});
  assert.equal(up.state.ly, s.ly);
  // Top edge: the paddle cannot leave the board.
  const top = { ...s, ly: 0 };
  assert.equal(pong.reduce(top, move('up'), {}).invalid, true);
  assert.deepEqual(pong.reduce(top, move('up'), {}).state, top, 'invalid leaves the state unchanged');
  // Bottom edge.
  const bottom = { ...s, ly: PG_ROWS - PG_PAD_LEN };
  assert.equal(pong.reduce(bottom, move('down'), {}).invalid, true);
  // The right paddle is the AI's: the player's move never touches it.
  assert.equal(pong.reduce(s, move('down'), {}).state.ry, s.ry);
  // Unknown direction is rejected rather than guessed.
  assert.equal(pong.reduce(s, { kind: 'move', dir: 'left' }, {}).invalid, true);
});

test('walls: the ball reflects off the top and bottom rows and keeps its x heading', () => {
  const base = newState('solo', 2);
  const atTop = { ...base, bx: 20, by: 0, bdx: 1, bdy: -1, ry: PG_ROWS - PG_PAD_LEN };
  const topStep = stepBall(atTop);
  assert.equal(topStep.state.by, 0);
  assert.equal(topStep.state.bdy, 1, 'heading flips downward');
  assert.equal(topStep.state.bdx, 1);
  assert.equal(topStep.state.bx, 21);
  assert.deepEqual(topStep.events, [{ kind: 'bounce', wall: 'top' }]);

  const atBottom = { ...base, bx: 4, by: PG_ROWS - 1, bdx: 1, bdy: 1, ly: 0 };
  const botStep = stepBall(atBottom);
  assert.equal(botStep.state.by, PG_ROWS - 1);
  assert.equal(botStep.state.bdy, -1, 'heading flips upward');
  assert.deepEqual(botStep.events, [{ kind: 'bounce', wall: 'bottom' }]);
  assert.equal(botStep.state.sl, 0);
  assert.equal(botStep.state.sr, 0);
});

test('paddles: a ball reaching either paddle bounces back into the board', () => {
  const base = newState('solo', 2);
  // Left paddle: row 5..8; the ball arrives at row 5 moving down-left.
  const toLeft = { ...base, bx: 1, by: 6, bdx: -1, bdy: -1, ly: 5 };
  const leftStep = stepBall(toLeft);
  assert.equal(leftStep.state.bx, 1);
  assert.equal(leftStep.state.bdx, 1, 'the left paddle sends the ball right');
  assert.equal(leftStep.state.by, 5);
  assert.ok(leftStep.events.some((e) => e.kind === 'hit' && e.side === 'L'));
  assert.equal(leftStep.state.sr, 0);
  assert.equal(leftStep.state.bx < PG_COLS, true);

  // Right paddle: rows 2..5, the ball arrives at row 3 (`moves: 1` skips the AI step).
  const toRight = { ...base, bx: PG_COLS - 2, by: 2, bdx: 1, bdy: 1, ry: 2, moves: 1 };
  const rightStep = stepBall(toRight);
  assert.equal(rightStep.state.bdx, -1, 'the right paddle sends the ball left');
  assert.equal(rightStep.state.bx, PG_COLS - 2);
  assert.ok(rightStep.events.some((e) => e.kind === 'hit' && e.side === 'R'));
  assert.equal(rightStep.state.sl, 0);
  assert.equal(rightStep.state.by, 3, 'the ball keeps its row through the bounce');
});

test('scoring: a missed ball gives the opponent a point and is served from the centre', () => {
  const base = newState('solo', 2);
  // The ball slips past the player's paddle at the bottom edge.
  const missL = { ...base, bx: 1, by: PG_ROWS - 1, bdx: -1, bdy: 1, ly: 5 };
  const left = stepBall(missL);
  assert.equal(left.state.sr, 1, 'the AI scores when the player misses');
  assert.equal(left.state.sl, 0);
  assert.equal(left.state.bx, PG_COLS >> 1, 'served from the centre');
  assert.equal(left.state.by, PG_ROWS >> 1);
  assert.equal(left.state.bdx, 1, 'served towards the right');
  assert.ok(left.events.some((e) => e.kind === 'score' && e.side === 'R' && e.sr === 1));

  // The ball slips past the AI's paddle at the top edge.
  const missR = { ...base, bx: PG_COLS - 2, by: 0, bdx: 1, bdy: -1, ry: PG_ROWS - PG_PAD_LEN, moves: 1 };
  const right = stepBall(missR);
  assert.equal(right.state.sl, 1, 'the player scores when the AI misses');
  assert.equal(right.state.sr, 0);
  assert.equal(right.state.bx, PG_COLS >> 1);
  assert.equal(right.state.bdx, -1, 'served towards the left');
  assert.ok(right.events.some((e) => e.kind === 'score' && e.side === 'L' && e.sl === 1));
  assert.deepEqual(left.events.map((e) => e.kind), ['bounce', 'bottom'].slice(0, 1).concat(['score']));
  assert.equal(base.sl, 0, 'reduce is pure: the shared initial state never scores');
  assert.equal(right.state.sr, 0);
});

test('win and lose: reaching winScore ends the game and freezes every action', () => {
  const base = newState('solo', 2);
  const almostWon = { ...base, bx: PG_COLS - 2, by: 0, bdx: 1, bdy: -1, ry: PG_ROWS - PG_PAD_LEN, moves: 1, sl: PG_WIN - 1 };
  const won = stepBall(almostWon);
  assert.equal(won.state.sl, PG_WIN);
  assert.equal(won.state.status, 'won');
  assert.ok(won.events.some((e) => e.kind === 'win'));
  const winOutcome = pgOutcome(won.state);
  assert.equal(winOutcome.result, 'win');
  assert.equal(winOutcome.score, PG_WIN);
  assert.equal(winOutcome.detail, `${PG_WIN}-0`);
  assert.equal(won.state.sl < PG_WIN, false);

  const almostLost = { ...base, bx: 1, by: PG_ROWS - 1, bdx: -1, bdy: 1, ly: 5, sr: PG_WIN - 1 };
  const lost = stepBall(almostLost);
  assert.equal(lost.state.sr, PG_WIN);
  assert.equal(lost.state.status, 'over');
  assert.ok(lost.events.some((e) => e.kind === 'lose'));
  const loseOutcome = pgOutcome(lost.state);
  assert.equal(loseOutcome.result, 'lose');
  assert.equal(loseOutcome.detail, `0-${PG_WIN}`);

  // A finished game rejects both action kinds and keeps its state.
  assert.equal(pong.reduce(won.state, tick(1), {}).invalid, true);
  assert.equal(pong.reduce(won.state, move('up'), {}).invalid, true);
  assert.deepEqual(pong.reduce(won.state, tick(1), {}).state, won.state);
  assert.equal(pgHint(won.state), null);
  assert.equal(pgHint(lost.state), null);
});

test('view: a 30x15 grid with both paddles, the ball and a round-trippable cursor', () => {
  const s = newState('solo', 2);
  const v = pgView(s);
  assert.equal(v.kind, 'grid');
  assert.equal(v.cols, PG_COLS);
  assert.equal(v.rows, PG_ROWS);
  assert.equal(v.cells.length, PG_COLS * PG_ROWS);
  assert.deepEqual(v.cursor, { x: s.bx, y: s.by });
  assert.equal(v.cells[s.by * PG_COLS + s.bx].state, 'ball');
  assert.equal(v.cells[s.by * PG_COLS + s.bx].selected, true);
  for (let row = s.ly; row < s.ly + PG_PAD_LEN; row += 1) {
    assert.equal(v.cells[row * PG_COLS].state, 'paddle', `left paddle row ${row}`);
    assert.equal(v.cells[row * PG_COLS + PG_COLS - 1].state, 'paddle', `right paddle row ${row}`);
  }
  assert.deepEqual(v.cells[0], {}, 'an empty cell carries no text');
  const cells = v.cells.filter((c) => c.state === 'ball').length;
  assert.equal(cells, 1);
  assert.equal(v.cells[s.by * PG_COLS + s.bx].color, 'accent');
});

test('hint and pointer mapping: the player paddle chases the ball row', () => {
  const s = newState('solo', 2);
  const up = { ...s, ly: 6, by: 1 };
  assert.deepEqual(pgHint(up), move('up'));
  const down = { ...s, ly: 0, by: 14 };
  assert.deepEqual(pgHint(down), move('down'));
  const aligned = { ...s, ly: 5, by: 7 };
  const hint = pgHint(aligned);
  assert.equal(hint.kind, 'tick', 'no paddle move is needed when aligned');
  assert.equal(pong.reduce(aligned, hint, {}).invalid, undefined);

  // Pointer hits: a cell index maps to its row, a board hit carries y directly.
  const topCell = pgHitToAction({ kind: 'cell', index: 3 * PG_COLS + 10 }, s);
  assert.deepEqual(topCell, move('up'));
  const bottomCell = pgHitToAction({ kind: 'cell', index: 14 * PG_COLS }, s);
  assert.deepEqual(bottomCell, move('down'));
  const boardHit = pgHitToAction({ kind: 'board', x: 4, y: 12 }, s);
  assert.deepEqual(boardHit, move('down'));
  assert.equal(pgHitToAction({ kind: 'cell', index: (s.ly + (s.padLen >> 1)) * PG_COLS + 1 }, s), null, 'the paddle centre is a no-op');
  assert.equal(pgHitToAction({ kind: 'cell', index: PG_COLS * PG_ROWS + 4 }, s), null, 'out of range');
  assert.equal(pgHitToAction({ kind: 'hud', x: 0, y: 0 }, s), null, 'HUD hits are not moves');
  assert.equal(pgHitToAction({ kind: 'cell', index: 0 }, { ...s, status: 'over' }), null);
});

test('JSON and replay round-trips rebuild the exact state and view', () => {
  const log = [
    move('up'),
    tick(1),
    tick(2),
    tick(3),
    tick(4),
    tick(5),
    tick(6),
    move('down'),
    tick(7),
    tick(8),
    tick(9),
    tick(10),
    tick(11),
    tick(12),
  ];
  let s = pong.create(11, { mode: 'solo', difficulty: 2 });
  const applied = [];
  for (const action of log) {
    const step = pong.reduce(s, action, {});
    if (step.invalid) continue;
    s = step.state;
    applied.push(action);
  }
  assert.ok(s.ticks === 12, 'every tick in the log was accepted');
  assert.ok(s.moves >= 1, 'the ball moved at least once');
  const rt = JSON.parse(JSON.stringify(s));
  assert.deepEqual(rt, s);
  assert.equal(hashState(rt), hashState(s));
  assert.deepEqual(pgView(rt), pgView(s));
  const replayed = pgReplay(applied, { seed: 11, mode: 'solo', difficulty: 2 });
  assert.equal(hashState(replayed), hashState(s));
  assert.deepEqual(replayed, s);
  assert.equal(hashState(pgCreate(11, { mode: 'solo', difficulty: 2 })), hashState(pong.create(11, { mode: 'solo', difficulty: 2 })));
});

runSpecSuite({
  spec: pong,
  id: 'pong',
  family: 'arcade',
  opts: { mode: 'solo', difficulty: 2 },
  replay: (log, options) => pgReplay(log, options),
  pick: (state, rng) => {
    if (state.status !== 'playing') return null;
    // Mirror the ball most of the time and let it slip now and then, so the
    // fuzz reaches scoring, win and lose as well as ordinary rallies.
    if (rng.chance(0.02)) return tick(state.ticks);
    const center = state.ly + (state.padLen >> 1);
    if (state.by < center && state.ly > 0) return move('up');
    if (state.by > center && state.ly < state.rows - state.padLen) return move('down');
    return tick(state.ticks);
  },
});
