#!/usr/bin/env node
/**
 * C100-111 贪吃蛇 spec test: movement, growth, walls, self-bite, turning rules,
 * food placement determinism, view, hint, replay and a 2000-step fuzz.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { hashState } from '../../src/kernel/hash.ts';
import { createRng } from '../../src/kernel/rng.ts';
import {
  SN_COLS,
  SN_DIR_ORDER,
  SN_FOOD_SCORE,
  SN_OPPOSITE,
  SN_ROWS,
  SN_START_LEN,
  SN_TICK_MS,
  snake,
  snCreate,
  snFreeCells,
  snHeading,
  snHint,
  snLegalTurns,
  snOutcome,
  snPlaceFood,
  snReplay,
  snSafeTurns,
  snStep,
  snView,
} from '../../src/index.ts';
import { runSpecSuite } from './_harness.mjs';

const newState = (mode = 'solo', difficulty = 1) => snake.create(0, { mode, difficulty });
const tick = (n = 0) => ({ kind: 'tick', tick: n });
const turn = (dir) => ({ kind: 'dir', dir });
const at = (x, y, cols = SN_COLS) => y * cols + x;

/** Advance `n` ticks, asserting each is legal. */
const run = (state, n) => {
  let s = state;
  for (let i = 0; i < n; i += 1) {
    const step = snake.reduce(s, tick(i), {});
    assert.equal(step.invalid, undefined, `tick ${i} should be legal`);
    s = step.state;
  }
  return s;
};

test('create: 15x15 board, a length-3 snake in the middle heading right, food off the body', () => {
  const s = newState('solo', 2);
  assert.equal(s.cols, SN_COLS);
  assert.equal(s.rows, SN_ROWS);
  assert.equal(s.snake.length, SN_START_LEN);
  assert.deepEqual(s.snake, [at(7, 7), at(6, 7), at(5, 7)]);
  assert.equal(s.dir, 'right');
  assert.deepEqual(s.queue, []);
  assert.equal(s.ticks, 0);
  assert.equal(s.eaten, 0);
  assert.equal(s.score, 0);
  assert.equal(s.status, 'playing');
  assert.equal(s.tickMs, SN_TICK_MS[2]);
  assert.ok(s.food >= 0 && s.food < SN_COLS * SN_ROWS);
  assert.equal(s.snake.includes(s.food), false, 'food never spawns on the snake');
  assert.deepEqual(snOutcome(s), null);
  // Difficulty only changes the timer interval, not the rules.
  assert.equal(newState('solo', 1).tickMs, SN_TICK_MS[1]);
  assert.equal(newState('solo', 3).tickMs, SN_TICK_MS[3]);
  assert.ok(SN_TICK_MS[1] > SN_TICK_MS[2] && SN_TICK_MS[2] > SN_TICK_MS[3]);
  assert.equal(snake.meta.id, 'snake');
  assert.equal(snake.meta.family, 'arcade');
});

test('tick: the head advances one cell, the tail follows, counters and food stay put', () => {
  const s0 = newState();
  const step = snake.reduce(s0, tick(1), {});
  assert.equal(step.invalid, undefined);
  const s1 = step.state;
  assert.equal(s1.ticks, 1);
  assert.equal(s1.snake.length, SN_START_LEN);
  assert.equal(s1.snake[0], at(8, 7));
  assert.deepEqual(s1.snake, [at(8, 7), at(7, 7), at(6, 7)]);
  assert.equal(s1.food, s0.food);
  assert.equal(s1.rng, s0.rng, 'no food eaten -> the PRNG is not consumed');
  assert.equal(s1.dir, 'right');
  assert.deepEqual(s0.snake, [at(7, 7), at(6, 7), at(5, 7)], 'reduce is pure');
  assert.equal(hashState(s0) !== hashState(s1), true);
});

test('turns: legal turns are queued, reversals and no-ops are rejected, at most two are buffered', () => {
  const s = newState();
  const up = snake.reduce(s, turn('up'), {});
  assert.equal(up.invalid, undefined);
  assert.deepEqual(up.state.queue, ['up']);
  assert.equal(up.state.dir, 'right', 'the heading only changes on a tick');
  assert.deepEqual(up.events, [{ kind: 'turn', dir: 'up' }]);
  assert.equal(s.queue.length, 0, 'pure');

  // Same direction and the 180° reversal are both invalid.
  assert.equal(snake.reduce(s, turn('right'), {}).invalid, true, 'no-op turn');
  assert.equal(snake.reduce(s, turn('left'), {}).invalid, true, '180° reversal');
  // Against the queued direction too.
  assert.equal(snake.reduce(up.state, turn('down'), {}).invalid, true, 'reversal of the queued heading');
  const second = snake.reduce(up.state, turn('left'), {});
  assert.equal(second.invalid, undefined);
  assert.deepEqual(second.state.queue, ['up', 'left']);
  assert.equal(snake.reduce(second.state, turn('up'), {}).invalid, true, 'queue is capped at two');
  // Unknown directions are rejected, not stored.
  assert.equal(snake.reduce(s, turn('sideways'), {}).invalid, true);
  assert.equal(snake.reduce(s, turn(undefined), {}).invalid, true);

  // The queued turn is applied, in order, one per tick.
  const s1 = snake.reduce(up.state, tick(1), {}).state;
  assert.equal(s1.dir, 'up');
  assert.deepEqual(s1.queue, []);
  assert.equal(s1.snake[0], at(7, 6));
  const s2 = snake.reduce(second.state, tick(1), {}).state;
  assert.equal(s2.dir, 'up');
  assert.deepEqual(s2.queue, ['left']);
  assert.equal(snHeading(s2), 'left');
});

test('eating: the snake grows, the score rises, and a fresh food spawns off the body', () => {
  // Put the food right in front of the head (two cells away) to script the eat.
  const base = newState('solo', 2);
  const seeded = { ...base, food: at(8, 7) };
  const step = snake.reduce(seeded, tick(1), {});
  assert.equal(step.invalid, undefined);
  const s1 = step.state;
  assert.equal(s1.snake.length, SN_START_LEN + 1, 'the tail stays put when eating');
  assert.deepEqual(s1.snake, [at(8, 7), at(7, 7), at(6, 7), at(5, 7)]);
  assert.equal(s1.eaten, 1);
  assert.equal(s1.score, SN_FOOD_SCORE * 2, 'difficulty 2 multiplies the food score');
  assert.equal(s1.ticks, 1);
  assert.equal(s1.snake.includes(s1.food), false, 'new food is placed off the body');
  assert.notEqual(s1.rng, seeded.rng, 'placing food consumes the PRNG');
  assert.deepEqual(step.events.map((e) => e.kind), ['eat']);
  assert.equal(step.events[0].at, at(8, 7));

  // Score scales with difficulty: the same eat on difficulty 1 is worth one unit.
  const easy = snake.reduce({ ...newState('solo', 1), food: at(8, 7) }, tick(1), {}).state;
  assert.equal(easy.score, SN_FOOD_SCORE);
  // Food placement is deterministic for a given state (state.rng drives it).
  assert.equal(easy.food, snake.reduce({ ...newState('solo', 1), food: at(8, 7) }, tick(1), {}).state.food);
});

test('wall: driving into a border ends the game and the outcome is a loss with the score kept', () => {
  // Head at x=13 heading right: one tick lands on x=14, the next one leaves the board.
  const s = { ...newState('solo', 1), snake: [at(13, 7), at(12, 7), at(11, 7)] };
  const s1 = run(s, 1);
  assert.equal(s1.status, 'playing');
  assert.equal(s1.snake[0], at(14, 7));
  const step = snake.reduce(s1, tick(2), {});
  assert.equal(step.invalid, undefined, 'a fatal tick is still a legal action');
  assert.equal(step.state.status, 'over');
  assert.deepEqual(step.events, [{ kind: 'crash', reason: 'wall' }]);
  assert.deepEqual(step.state.snake, s1.snake, 'the body does not move on the fatal tick');
  assert.equal(step.state.ticks, s1.ticks + 1, 'the fatal tick is still counted');
  const out = snOutcome(step.state);
  assert.equal(out.result, 'lose');
  assert.equal(out.score, 0);
  // Every border: stepping off the edge reports -1.
  assert.equal(snStep(at(0, 5), 'left', SN_COLS, SN_ROWS), -1);
  assert.equal(snStep(at(14, 5), 'right', SN_COLS, SN_ROWS), -1);
  assert.equal(snStep(at(5, 0), 'up', SN_COLS, SN_ROWS), -1);
  assert.equal(snStep(at(5, 14), 'down', SN_COLS, SN_ROWS), -1);
  assert.equal(snStep(at(5, 5), 'down', SN_COLS, SN_ROWS), at(5, 6));
  // No actions are accepted after the game is over, not even a restart-less turn.
  assert.equal(snake.reduce(step.state, tick(3), {}).invalid, true);
  assert.equal(snake.reduce(step.state, turn('up'), {}).invalid, true);
});

test('self-bite: hitting your own body loses, but the tail cell is safe when it is vacating', () => {
  // A 2x2 loop: head at (7,7) heading up, body curls right/up/left so that the
  // next cell (7,6) is the cell the tail is leaving.
  const loop = {
    ...newState('solo', 1),
    dir: 'up',
    queue: [],
    food: at(0, 0),
    snake: [at(7, 7), at(8, 7), at(8, 6), at(7, 6)],
  };
  // The tail at (7,6) is vacated this tick, so moving into it is legal.
  const safe = snake.reduce(loop, tick(1), {});
  assert.equal(safe.invalid, undefined);
  assert.equal(safe.state.status, 'playing', 'the vacating tail cell is not a bite');
  assert.deepEqual(safe.state.snake, [at(7, 6), at(7, 7), at(8, 7), at(8, 6)]);

  // Growing keeps the tail in place, so the same move does bite.
  const growing = { ...loop, food: at(7, 6) };
  const bite = snake.reduce(growing, tick(1), {});
  assert.equal(bite.state.status, 'over');
  assert.equal(snOutcome(bite.state).result, 'lose');

  // A longer snake bitten in the middle: head at (7,5) heading down into (7,6).
  const wide = {
    ...newState('solo', 1),
    dir: 'down',
    queue: [],
    food: at(0, 0),
    snake: [at(7, 5), at(6, 5), at(6, 6), at(6, 7), at(7, 7), at(7, 6), at(8, 6)],
  };
  const dead = snake.reduce(wide, tick(1), {});
  assert.equal(dead.state.status, 'over', 'the body cell in the middle is a bite');
  assert.deepEqual(dead.events, [{ kind: 'crash', reason: 'self' }]);
  assert.deepEqual(dead.state.snake, wide.snake);
});

test('free cells, food placement and the level-up win: a full board is a win, not a loss', () => {
  const s = newState();
  assert.equal(snFreeCells(s).length, SN_COLS * SN_ROWS - SN_START_LEN);
  assert.equal(snFreeCells(s).includes(s.snake[0]), false);

  // A board with a single free cell: eating there fills it and wins.
  const all = [];
  for (let i = 0; i < SN_COLS * SN_ROWS; i += 1) all.push(i);
  const nearlyFull = { ...s, snake: all.slice(1).reverse(), food: all[0], dir: 'up' };
  assert.deepEqual(snFreeCells(nearlyFull), [all[0]]);
  const placed = snPlaceFood({ ...s, snake: all });
  assert.deepEqual(placed, { food: -1, rng: s.rng }, 'a full board has no food cell and does not burn the PRNG');

  const winStep = snake.reduce(
    { ...newState('solo', 1), snake: [at(1, 0), at(0, 0)], food: at(2, 0), dir: 'right' },
    tick(1),
    {},
  );
  assert.equal(winStep.state.status, 'playing', 'still 222 free cells: not a win');
  // Force the win through the helper path: snake occupying everything but `food`.
  const board = [];
  for (let i = 0; i < SN_COLS * SN_ROWS; i += 1) board.push(i);
  const lastFree = board.pop();
  const winning = {
    ...newState('solo', 1),
    dir: 'right',
    queue: [],
    // head sits directly left of lastFree, the rest of the board is the body.
    snake: [lastFree - 1, ...board.filter((i) => i !== lastFree - 1).reverse()],
    food: lastFree,
    rng: 1,
  };
  assert.equal(winning.snake.length, SN_COLS * SN_ROWS - 1);
  const won = snake.reduce(winning, tick(1), {});
  assert.equal(won.invalid, undefined);
  assert.equal(won.state.status, 'won');
  assert.equal(won.state.food, -1);
  assert.deepEqual(won.events.map((e) => e.kind), ['eat', 'win']);
  const out = snOutcome(won.state);
  assert.equal(out.result, 'win');
  assert.ok(out.score > 0);
  // A won game accepts nothing further.
  assert.equal(snake.reduce(won.state, tick(2), {}).invalid, true);
});

test('restart: a restart action rebuilds the board from the same seed and difficulty', () => {
  const s0 = newState('solo', 3);
  const dead = run({ ...s0, snake: [at(14, 0), at(13, 0)], dir: 'right' }, 1);
  assert.equal(dead.status, 'over');
  const step = snake.reduce(dead, { kind: 'restart' }, {});
  assert.equal(step.invalid, undefined);
  assert.deepEqual(step.events, [{ kind: 'restart' }]);
  assert.deepEqual(step.state, s0, 'same seed + difficulty -> identical fresh state');
});

test('view: a 15x15 grid with head, body, food and cursor on the head', () => {
  const s = newState();
  const v = snView(s);
  assert.equal(v.kind, 'grid');
  assert.equal(v.cols, 15);
  assert.equal(v.rows, 15);
  assert.equal(v.cells.length, 225);
  assert.deepEqual(v.cells[at(7, 7)], { text: '@', state: 'head', color: 'player', selected: true });
  assert.deepEqual(v.cells[at(6, 7)], { text: 'o', state: 'body', color: 'snake' });
  assert.deepEqual(v.cells[at(5, 7)], { text: 'o', state: 'body', color: 'snake' });
  assert.deepEqual(v.cells[s.food], { text: '*', state: 'food', color: 'food' });
  assert.deepEqual(v.cursor, { x: 7, y: 7 });
  const floor = v.cells.filter((c) => c.state === 'floor');
  assert.equal(floor.length, 225 - 4, 'snake(3) + food(1) are the only non-floor cells');
  // The view follows the state after a tick.
  const v1 = snView(snake.reduce(s, tick(1), {}).state);
  assert.equal(v1.cells[at(8, 7)].state, 'head');
  assert.equal(v1.cells[at(5, 7)].state, 'floor');
});

test('hint and legal turns: the straight move is preferred while safe, walls force a turn', () => {
  const s = newState();
  assert.deepEqual(snHint(s), tick(0), 'straight ahead is safe -> keep going');
  assert.deepEqual(snLegalTurns(s).sort(), ['down', 'up']);
  for (const d of SN_DIR_ORDER) assert.notEqual(SN_OPPOSITE[d], d);
  assert.equal(SN_OPPOSITE[SN_OPPOSITE['up']], 'up');

  // Facing the right wall with the body behind: straight is fatal, a turn is not.
  const facingWall = { ...newState(), snake: [at(14, 7), at(13, 7), at(12, 7)], dir: 'right' };
  const hint = snHint(facingWall);
  assert.equal(hint.kind, 'dir');
  assert.ok(snLegalTurns(facingWall).includes(hint.dir));
  assert.ok(snSafeTurns(facingWall).includes(hint.dir));
  assert.equal(snSafeTurns(facingWall).includes('right'), false, 'straight is not safe');
  // Applying the hint keeps the snake alive for at least one tick.
  const alive = snake.reduce(snake.reduce(facingWall, hint, {}).state, tick(1), {}).state;
  assert.equal(alive.status, 'playing');

  // A hint never proposes an illegal turn, and a dead game has no hint.
  let probe = newState();
  for (let i = 0; i < 12; i += 1) {
    const h = snHint(probe);
    if (!h) break;
    probe = snake.reduce(probe, h, {}).state;
  }
  assert.equal(snHint({ ...newState(), status: 'over' }), null);
  assert.equal(snLegalTurns({ ...newState(), queue: ['up'] }).includes('down'), false);
  assert.deepEqual(snLegalTurns({ ...newState(), queue: ['up'] }), ['left', 'right']);
});

test('JSON and replay round-trips rebuild the exact state and view', () => {
  const log = [turn('up'), tick(1), tick(2), turn('left'), tick(3), tick(4), tick(5), turn('down'), tick(6)];
  let s = snake.create(11, { mode: 'solo', difficulty: 2 });
  const applied = [];
  for (const action of log) {
    const step = snake.reduce(s, action, {});
    if (step.invalid) continue;
    s = step.state;
    applied.push(action);
  }
  const rt = JSON.parse(JSON.stringify(s));
  assert.deepEqual(rt, s);
  assert.equal(hashState(rt), hashState(s));
  assert.deepEqual(snView(rt), snView(s));
  // Replay from the accepted log equals playing forward.
  const replayed = snReplay(applied, { seed: 11, mode: 'solo', difficulty: 2 });
  assert.equal(hashState(replayed), hashState(s));
  assert.deepEqual(replayed.snake, s.snake);
  assert.equal(replayed.score, s.score);
  // The initial state hash is stable for a seed (no hidden randomness).
  assert.equal(hashState(snCreate(11, { mode: 'solo', difficulty: 2 })), hashState(snake.create(11, { mode: 'solo', difficulty: 2 })));
});

runSpecSuite({
  spec: snake,
  id: 'snake',
  family: 'arcade',
  opts: { mode: 'solo', difficulty: 2 },
  replay: (log, options) => snReplay(log, options),
  pick: (state, rng) => {
    if (state.status !== 'playing') return null;
    // Steer like a decent player: mostly safe turns, otherwise tick.
    const safe = snSafeTurns(state);
    if (safe.length > 0 && rng.chance(0.35)) return turn(safe[rng.int(safe.length)]);
    if (safe.length === 0 && rng.chance(0.5)) {
      const legal = snLegalTurns(state);
      return legal.length > 0 ? turn(legal[rng.int(legal.length)]) : tick(state.ticks);
    }
    return tick(state.ticks);
  },
});
