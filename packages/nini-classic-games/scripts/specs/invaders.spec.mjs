#!/usr/bin/env node
/**
 * C100-223 太空侵略者 spec test: tick-throttled formation march, wall drop and
 * direction flip, ship movement and its walls, the single-round player bullet,
 * alien kills and scoring, enemy fire and its hit on the ship, lives, landing
 * and clearing the sky (win), view, hint, pointer mapping, JSON/replay
 * round-trips and a 2000-step fuzz.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { hashState } from '../../src/kernel/hash.ts';
import { createRng } from '../../src/kernel/rng.ts';
import {
  IV_COLS,
  IV_FCOLS,
  IV_FIRE_EVERY,
  IV_FROWS,
  IV_LIVES,
  IV_ROWS,
  IV_TICK_EVERY,
  invaders,
  ivCreate,
  ivHint,
  ivHitToAction,
  ivOutcome,
  ivReplay,
  ivView,
} from '../../src/index.ts';
import { runSpecSuite } from './_harness.mjs';

const newState = (mode = 'solo', difficulty = 2) => invaders.create(7, { mode, difficulty });
const tick = (n = 0) => ({ kind: 'tick', tick: n });
const move = (dir) => ({ kind: 'move', dir });
const fire = () => ({ kind: 'fire' });

/** Run the next tick that actually steps the formation and every bullet. */
const stepOnce = (state) => {
  const s = { ...state, ticks: state.tickEvery - 1 };
  const step = invaders.reduce(s, tick(s.ticks + 1), {});
  assert.equal(step.invalid, undefined, 'a tick is always legal while playing');
  return step;
};
const advance = (state) => stepOnce(state).state;

/** The alive alien at column `x` in the current formation, or -1. */
const alienAt = (state, x, y) => {
  const c = x - state.fx;
  const r = y - state.fy;
  if (c < 0 || c >= state.fcols || r < 0 || r >= state.frows) return -1;
  const i = r * state.fcols + c;
  return state.alive[i] ? i : -1;
};

/** The lowest alive alien in the nearest alive column to the ship. */
const nearestColumn = (state) => {
  let best = null;
  for (let c = 0; c < state.fcols; c += 1) {
    let r = -1;
    for (let rr = state.frows - 1; rr >= 0; rr -= 1) {
      if (state.alive[rr * state.fcols + c]) {
        r = rr;
        break;
      }
    }
    if (r < 0) continue;
    const x = state.fx + c;
    const d = Math.abs(x - state.shipX);
    if (best === null || d < best.d) best = { x, y: state.fy + r, d };
  }
  return best;
};

test('create: 24x18 board, 8x4 formation centred, 3 lives, difficulty only changes the clocks', () => {
  const s = newState('solo', 2);
  assert.equal(s.cols, IV_COLS);
  assert.equal(s.rows, IV_ROWS);
  assert.equal(s.fcols, IV_FCOLS);
  assert.equal(s.frows, IV_FROWS);
  assert.equal(s.fx, (IV_COLS - IV_FCOLS) >> 1);
  assert.equal(s.fy, 2);
  assert.equal(s.alive.length, IV_FCOLS * IV_FROWS);
  assert.ok(s.alive.every((a) => a === true), 'a fresh sky is full of aliens');
  assert.equal(s.dir, 1);
  assert.equal(s.shipX, IV_COLS >> 1);
  assert.equal(s.shipY, IV_ROWS - 1);
  assert.equal(s.lives, IV_LIVES);
  assert.equal(s.score, 0);
  assert.equal(s.bx, -1, 'no round in flight');
  assert.equal(s.by, -1);
  assert.deepEqual(s.shots, []);
  assert.equal(s.ticks, 0);
  assert.equal(s.steps, 0);
  assert.equal(s.tickEvery, IV_TICK_EVERY[2]);
  assert.equal(s.fireEvery, IV_FIRE_EVERY[2]);
  assert.equal(s.status, 'playing');
  assert.equal(ivOutcome(s), null);
  assert.equal(newState('solo', 1).tickEvery, IV_TICK_EVERY[1]);
  assert.equal(newState('solo', 3).tickEvery, IV_TICK_EVERY[3]);
  assert.ok(IV_TICK_EVERY[1] > IV_TICK_EVERY[2] && IV_TICK_EVERY[2] > IV_TICK_EVERY[3], 'harder = faster');
  assert.ok(IV_FIRE_EVERY[1] > IV_FIRE_EVERY[2] && IV_FIRE_EVERY[2] > IV_FIRE_EVERY[3], 'harder = fires more often');
  assert.equal(invaders.meta.id, 'invaders');
  assert.equal(invaders.meta.slug, 'invaders');
  assert.equal(invaders.meta.family, 'arcade');
});

test('tick: the formation only steps on every tickEvery-th tick, the counter always advances', () => {
  let s = newState('solo', 2);
  const every = s.tickEvery;
  for (let i = 1; i < every; i += 1) {
    const step = invaders.reduce(s, tick(i), {});
    assert.deepEqual(step.events, [], `tick ${i} must not move anything`);
    assert.equal(step.state.ticks, i);
    assert.equal(step.state.fx, s.fx, 'the formation waits');
    assert.equal(step.state.steps, 0);
    s = step.state;
  }
  const stepped = invaders.reduce(s, tick(every), {});
  assert.equal(stepped.state.ticks, every);
  assert.equal(stepped.state.steps, 1);
  assert.equal(stepped.state.fx, s.fx + 1, 'one column to the right');
  assert.ok(stepped.events.some((e) => e.kind === 'step'));
});

test('formation: marches sideways, drops a row and reverses at the right and the left wall', () => {
  let s = newState('solo', 2);
  // Right wall: fx climbs until fx + fcols would leave the board.
  while (s.fy === 2) s = advance(s);
  assert.equal(s.fx, IV_COLS - IV_FCOLS, 'stops flush against the right wall');
  assert.equal(s.fy, 3, 'then drops one row');
  assert.equal(s.dir, -1, 'and turns around');
  assert.equal(s.steps, IV_COLS - IV_FCOLS - ((IV_COLS - IV_FCOLS) >> 1) + 1);

  // Left wall: walk down to fx = 0 and step once more.
  let left = { ...s, fx: 0 };
  const dropped = stepOnce(left);
  assert.equal(dropped.state.fx, 0);
  assert.equal(dropped.state.fy, s.fy + 1);
  assert.equal(dropped.state.dir, 1);
  assert.ok(dropped.events.some((e) => e.kind === 'bounce' && e.wall === 'side'));
});

test('move: the ship walks the bottom row and refuses to leave the board', () => {
  const s = newState();
  const right = invaders.reduce(s, move('right'), {});
  assert.equal(right.invalid, undefined);
  assert.equal(right.state.shipX, s.shipX + 1);
  assert.equal(right.state.shipY, s.shipY, 'the ship never leaves the bottom row');
  assert.equal(invaders.reduce(s, move('left'), {}).state.shipX, s.shipX - 1);
  assert.equal(right.state.ticks, s.ticks, 'moving the ship costs no tick');

  const atLeft = { ...s, shipX: 0 };
  const badLeft = invaders.reduce(atLeft, move('left'), {});
  assert.equal(badLeft.invalid, true);
  assert.deepEqual(badLeft.state, atLeft, 'an illegal move leaves the state unchanged');

  const atRight = { ...s, shipX: IV_COLS - 1 };
  const badRight = invaders.reduce(atRight, move('right'), {});
  assert.equal(badRight.invalid, true);
  assert.deepEqual(badRight.state, atRight);

  assert.equal(invaders.reduce(s, move('up'), {}).invalid, true, 'the ship has no vertical move');
  assert.equal(invaders.reduce(s, move('down'), {}).invalid, true);
});

test('fire: one round in flight, it climbs one row per step and leaves the sky at the top', () => {
  const s = newState();
  const shot = invaders.reduce(s, fire(), {});
  assert.equal(shot.invalid, undefined);
  assert.equal(shot.state.bx, s.shipX);
  assert.equal(shot.state.by, s.shipY - 1, 'the round starts just above the ship');
  assert.ok(shot.events.some((e) => e.kind === 'shoot'));
  assert.deepEqual(s.shots, [], 'fire does not mutate the input');

  const second = invaders.reduce(shot.state, fire(), {});
  assert.equal(second.invalid, true, 'one round at a time');
  assert.deepEqual(second.state, shot.state, 'a refused shot leaves the state unchanged');

  // Clear the sky so nothing is in the way, then watch the round climb out.
  let s2 = { ...shot.state, alive: shot.state.alive.map(() => false) };
  s2 = { ...s2, status: 'playing', by: 0, bx: shot.state.bx };
  const gone = stepOnce(s2);
  assert.equal(gone.state.bx, -1, 'the round is spent once it passes the top row');
  assert.equal(gone.state.by, -1);
  assert.ok(gone.events.some((e) => e.kind === 'miss'));
  const stillOn = { ...gone.state, status: 'playing', alive: gone.state.alive.map((a, i) => (i === 0 ? true : a)) };
  assert.equal(invaders.reduce(stillOn, fire(), {}).invalid, undefined, 'the gun is free again');
});

test('hit: a round landing on an alien kills it, scores by row and is spent', () => {
  // fx=10 -> after the step fx=11; the round moves 6 -> 5 and meets the alien
  // at c = 12 - 11 = 1, r = 5 - 2 = 3 (index 25), the bottom of the formation.
  const base = newState();
  const crafted = { ...base, fx: 10, fy: 2, bx: 12, by: 6, ticks: base.tickEvery - 1 };
  assert.equal(alienAt({ ...crafted }, 12, 6), -1, 'nothing sits on the round yet');
  const step = invaders.reduce(crafted, tick(crafted.ticks + 1), {});
  const kill = step.events.find((e) => e.kind === 'kill');
  assert.ok(kill, 'the round kills the alien it climbs into');
  assert.equal(kill.x, 12);
  assert.equal(kill.y, 5);
  assert.equal(kill.points, 10 * (IV_FROWS - 3), 'row 3 is worth one row above the bottom');
  assert.equal(step.state.alive[3 * IV_FCOLS + 1], false);
  assert.equal(step.state.score, kill.points);
  assert.equal(step.state.bx, -1, 'the round is spent on the hit');
  assert.equal(step.state.alive.filter(Boolean).length, IV_FCOLS * IV_FROWS - 1);

  // The top row pays more than the bottom row.
  const top = { ...base, fx: 10, fy: 2, bx: 12, by: 3, ticks: base.tickEvery - 1 };
  const topStep = invaders.reduce(top, tick(top.ticks + 1), {});
  const topKill = topStep.events.find((e) => e.kind === 'kill');
  assert.ok(topKill, 'the round reaches the top row too');
  assert.equal(topKill.y, 2);
  assert.ok(topKill.points > kill.points, 'the top row scores more');
  assert.equal(topStep.state.alive[0 * IV_FCOLS + 1], false);

  // A round that passes between the aliens is simply lost.
  let air = { ...base, fx: 12, fy: 2, dir: 1, bx: 12, by: 3, ticks: base.tickEvery - 1 };
  let airMiss = false;
  for (let i = 0; i < 4; i += 1) {
    const steppedAir = invaders.reduce({ ...air, ticks: air.tickEvery - 1 }, tick(air.ticks + 1), {});
    if (steppedAir.events.some((e) => e.kind === 'miss')) airMiss = true;
    air = steppedAir.state;
  }
  assert.equal(air.score, 0, 'an air round scores nothing');
  assert.ok(airMiss, 'the round keeps climbing until it runs out');
  assert.equal(air.bx, -1, 'and it is spent at the top');
});

test('enemy fire: the formation shoots on its clock, the column is seeded and the shot falls', () => {
  const s = newState('solo', 2);
  const every = s.fireEvery;
  // Land on the step where `steps % fireEvery === 0` and a shot must appear.
  const ready = { ...s, steps: every - 1 };
  const stepped = stepOnce(ready);
  const shot = stepped.events.find((e) => e.kind === 'enemyShoot');
  assert.ok(shot, 'the formation fires on its clock');
  assert.equal(stepped.state.shots.length, 1);
  assert.deepEqual(stepped.state.shots[0], { x: shot.x, y: shot.y }, 'the shot lands in the state');
  assert.ok(shot.x >= stepped.state.fx && shot.x < stepped.state.fx + IV_FCOLS, 'a shot comes from an alien column');
  assert.ok(shot.y > stepped.state.fy && shot.y <= stepped.state.fy + IV_FROWS, 'from just below the shooter');

  // Deterministic: the same seed and the same step always pick the same column.
  const again = stepOnce({ ...newState('solo', 2), steps: every - 1 });
  assert.deepEqual(again.events.find((e) => e.kind === 'enemyShoot'), shot);

  // A shot falls one row per step and is dropped once it leaves the board.
  const falling = { ...stepped.state, ticks: stepped.state.tickEvery - 1, steps: 1 };
  const next = stepOnce(falling);
  const moved = next.state.shots.find((b) => b.x === shot.x && b.y === shot.y + 1);
  assert.ok(moved || next.events.some((e) => e.kind === 'loseLife'), 'the shot descends one row per step');
  const bottom = { ...stepped.state, ticks: stepped.state.tickEvery - 1, steps: 1, shipX: (stepped.state.shipX + 5) % IV_COLS };
  bottom.shots = [{ x: bottom.shipX, y: IV_ROWS - 1 }];
  const gone = stepOnce(bottom);
  assert.equal(gone.state.shots.length, 0, 'a shot that reaches the floor is gone');
});

test('lives: an enemy shot on the ship costs a life, three hits end the run', () => {
  const base = newState('solo', 2);
  const aimed = { ...base, ticks: base.tickEvery - 1, steps: 1, shots: [{ x: base.shipX, y: base.shipY - 1 }] };
  const hit = stepOnce(aimed);
  assert.equal(hit.state.lives, IV_LIVES - 1);
  assert.ok(hit.events.some((e) => e.kind === 'loseLife'));
  assert.equal(hit.state.shots.length, 0, 'the shot is spent on the ship');
  assert.equal(hit.state.status, 'playing');

  const missed = { ...base, ticks: base.tickEvery - 1, steps: 1, shots: [{ x: (base.shipX + 1) % IV_COLS, y: base.shipY - 1 }] };
  const soak = stepOnce(missed);
  assert.equal(soak.state.lives, IV_LIVES, 'a near miss costs nothing');
  assert.equal(soak.state.shots.length, 1);

  let s = { ...base, lives: 1, ticks: base.tickEvery - 1, steps: 1, shots: [{ x: base.shipX, y: base.shipY - 1 }] };
  const last = stepOnce(s);
  assert.equal(last.state.lives, 0);
  assert.equal(last.state.status, 'over');
  const lose = last.events.find((e) => e.kind === 'lose');
  assert.ok(lose);
  assert.equal(lose.reason, 'ship');
  assert.deepEqual(ivOutcome(last.state), { result: 'lose', score: 0, detail: 'lives-0' });
  assert.equal(invaders.reduce(last.state, tick(1), {}).invalid, true, 'a finished run takes no actions');
  assert.equal(invaders.reduce(last.state, fire(), {}).invalid, true);
  assert.equal(invaders.reduce(last.state, move('left'), {}).invalid, true);
  s = last.state;
  assert.deepEqual(s.shots, []);
});

test('landing: a formation that reaches the ship row loses the run', () => {
  const base = newState('solo', 2);
  const low = { ...base, fy: base.shipY - IV_FROWS, fx: 0, dir: -1, ticks: base.tickEvery - 1, steps: 1 };
  const step = invaders.reduce(low, tick(low.ticks + 1), {});
  assert.equal(step.state.fy, base.shipY - IV_FROWS + 1, 'the wall turns it down one row');
  assert.equal(step.state.status, 'over');
  const lose = step.events.find((e) => e.kind === 'lose');
  assert.ok(lose);
  assert.equal(lose.reason, 'land');
  assert.equal(step.state.lives, IV_LIVES, 'losing the ground costs no life');
  assert.equal(ivOutcome(step.state).result, 'lose');

  // One row higher up is still safe.
  const safe = { ...base, fy: base.shipY - IV_FROWS - 1, fx: 0, dir: -1, ticks: base.tickEvery - 1, steps: 1 };
  const ok = invaders.reduce(safe, tick(safe.ticks + 1), {});
  assert.equal(ok.state.status, 'playing');
});

test('win: clearing the last alien ends the run with a win and the score', () => {
  const base = newState('solo', 2);
  const alive = base.alive.map(() => false);
  alive[3 * IV_FCOLS + 1] = true;
  const crafted = { ...base, fx: 10, fy: 2, alive, bx: 12, by: 6, ticks: base.tickEvery - 1 };
  const step = invaders.reduce(crafted, tick(crafted.ticks + 1), {});
  assert.equal(step.state.alive.filter(Boolean).length, 0);
  assert.equal(step.state.status, 'won');
  const win = step.events.find((e) => e.kind === 'win');
  assert.ok(win);
  assert.equal(step.state.score, 10 * (IV_FROWS - 3));
  assert.deepEqual(ivOutcome(step.state), { result: 'win', score: step.state.score });
  assert.equal(step.state.shots.length, 0, 'a won sky fires no more');
  assert.equal(invaders.reduce(step.state, tick(1), {}).invalid, true);
});

test('view: aliens, ship, the player round and enemy shots each have a cell', () => {
  const base = newState('solo', 2);
  const s = { ...base, bx: base.shipX, by: base.shipY - 1, shots: [{ x: 3, y: 9 }] };
  const v = ivView(s);
  assert.equal(v.kind, 'grid');
  assert.equal(v.cols, IV_COLS);
  assert.equal(v.rows, IV_ROWS);
  assert.equal(v.cells.length, IV_COLS * IV_ROWS);
  const cell = (x, y) => v.cells[y * IV_COLS + x];
  assert.equal(cell(s.fx, s.fy).state, 'alien');
  assert.equal(cell(s.fx + IV_FCOLS - 1, s.fy + IV_FROWS - 1).state, 'alien');
  assert.equal(cell(s.shipX, s.shipY).state, 'ship');
  assert.equal(cell(s.bx, s.by).state, 'bullet');
  assert.equal(cell(3, 9).state, 'shot');
  assert.equal(cell(s.fx - 1, s.fy).state, undefined, 'the sky around the formation is empty');
  const aliens = v.cells.filter((c) => c.state === 'alien').length;
  assert.equal(aliens, IV_FCOLS * IV_FROWS);

  const dead = { ...s, alive: s.alive.map(() => false) };
  assert.equal(ivView(dead).cells.filter((c) => c.state === 'alien').length, 0, 'dead aliens are not drawn');
});

test('hint: fires when the gun is free, then steers under the aliens, always a legal action', () => {
  const base = newState('solo', 2);
  const first = ivHint(base);
  assert.deepEqual(first, { kind: 'fire' }, 'a free gun should shoot');

  let s = { ...base, bx: base.shipX, by: 12, shipX: 0 };
  const steer = ivHint(s);
  assert.equal(steer.kind, 'move');
  assert.equal(steer.dir, 'right');
  assert.equal(invaders.reduce(s, steer, {}).invalid, undefined);

  const target = nearestColumn({ ...base, shipX: base.shipX });
  const aligned = { ...base, bx: target.x, by: 10, shipX: target.x };
  assert.deepEqual(ivHint(aligned), { kind: 'tick', tick: aligned.ticks });
  assert.equal(invaders.reduce(aligned, ivHint(aligned), {}).invalid, undefined);

  const won = { ...base, status: 'won' };
  assert.equal(ivHint(won), null);
  assert.equal(ivHint({ ...base, status: 'over' }), null);
});

test('pointer: a tap left or right of the ship moves it, a tap on the ship fires', () => {
  const base = newState('solo', 2);
  const sx = base.shipX;
  assert.deepEqual(ivHitToAction({ kind: 'cell', index: base.shipY * IV_COLS + sx - 1 }, base), move('left'));
  assert.deepEqual(ivHitToAction({ kind: 'cell', index: base.shipY * IV_COLS + sx + 1 }, base), move('right'));
  assert.deepEqual(ivHitToAction({ kind: 'cell', index: base.shipY * IV_COLS + sx }, base), fire());
  assert.deepEqual(ivHitToAction({ kind: 'board', x: sx - 2, y: 0 }, base), move('left'));
  assert.deepEqual(ivHitToAction({ kind: 'board', x: sx, y: 3 }, base), fire());
  assert.equal(ivHitToAction({ kind: 'cell', index: base.shipY * IV_COLS + sx }, { ...base, bx: 4, by: 8 }), null, 'one round at a time');
  assert.equal(ivHitToAction({ kind: 'board', x: IV_COLS + 5, y: 0 }, base), null);
  assert.equal(ivHitToAction({ kind: 'board' }, base), null);
  assert.equal(ivHitToAction({ kind: 'cell', index: base.shipY * IV_COLS + sx }, { ...base, status: 'over' }), null);
});

test('determinism: the same seed and inputs rebuild the same state, and reduce is pure', () => {
  let s = newState('solo', 2);
  const log = [];
  for (let i = 0; i < 40 && s.status === 'playing'; i += 1) {
    const action = i % 7 === 0 ? fire() : i % 3 === 0 ? move(i % 2 ? 'left' : 'right') : tick(i);
    log.push(action);
    s = invaders.reduce(s, action, {}).state;
  }
  assert.ok(s.ticks > 0 && s.steps > 0);
  assert.deepEqual(ivReplay(log, { seed: 7, mode: 'solo', difficulty: 2 }), s);
  assert.equal(hashState(ivCreate(7, { mode: 'solo', difficulty: 2 })), hashState(newState()));
  assert.deepEqual(ivReplay(log, { seed: 7, difficulty: 2 }).alive, s.alive);

  const before = JSON.stringify(s);
  invaders.reduce(s, tick(1), {});
  assert.equal(JSON.stringify(s), before, 'reduce must not touch its input');
});

runSpecSuite({
  spec: invaders,
  id: 'invaders',
  family: 'arcade',
  opts: { mode: 'solo', difficulty: 2 },
  replay: (log, options) => ivReplay(log, options),
  pick: (state, rng) => {
    if (state.status !== 'playing') return null;
    const col = nearestColumn(state);
    if (col === null) return tick(state.ticks);
    if (state.bx < 0 && Math.abs(col.x - state.shipX) <= 1) return fire();
    if (state.shipX < col.x) return move('right');
    if (state.shipX > col.x) return move('left');
    if (state.bx < 0 && rng.chance(0.5)) return fire();
    return tick(state.ticks);
  },
});
