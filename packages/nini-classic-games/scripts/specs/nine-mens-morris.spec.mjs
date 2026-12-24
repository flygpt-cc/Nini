#!/usr/bin/env node
/** C100-218 成三棋 / Nine Men's Morris spec. */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  NMM_POINTS_COUNT,
  NMM_QUIET_DRAW,
  nmmAi,
  nmmCount,
  nmmCreate,
  nmmHitToAction,
  nmmInMill,
  nmmLegal,
  nmmOutcome,
  nmmReduce,
  nmmReplay,
  nmmThreats,
  nineMensMorris,
} from '../../src/index.ts';
import { runSpecSuite } from './_harness.mjs';

const OPTS = { mode: 'hotseat', difficulty: 2 };
const place = (index) => ({ kind: 'place', index });
const remove = (index) => ({ kind: 'remove', index });
const slide = (from, to) => ({ kind: 'move', from, to });
const pointsOf = (p1, p2) => {
  const points = Array(NMM_POINTS_COUNT).fill(0);
  for (const i of p1) points[i] = 1;
  for (const i of p2) points[i] = 2;
  return points;
};
const crafted = (p1, p2, extra = {}) => ({
  ...nmmCreate(1, OPTS),
  points: pointsOf(p1, p2),
  placed1: extra.placed1 ?? p1.length,
  placed2: extra.placed2 ?? p2.length,
  turn: extra.turn ?? 1,
  quiet: extra.quiet ?? 0,
});

test('create: empty board, player 1 to place, deterministic', () => {
  const s = nmmCreate(1, OPTS);
  assert.equal(s.points.length, 24);
  assert.equal(nmmCount(s.points, 1), 0);
  assert.equal(nmmCount(s.points, 2), 0);
  assert.equal(s.turn, 1);
  assert.equal(s.placed1, 0);
  assert.equal(s.pendingRemove, false);
  assert.equal(nmmInMill(s.points, 0), false);
  assert.deepEqual(nmmCreate(1, OPTS), s);
});

test('place: a stone fills an empty point, flips the turn, rejects occupied', () => {
  const s = nmmCreate(1, OPTS);
  const r = nmmReduce(s, place(0), {});
  assert.equal(r.invalid, undefined);
  assert.equal(r.state.points[0], 1);
  assert.equal(r.state.turn, 2);
  assert.equal(r.state.placed1, 1);
  assert.equal(r.state.plies, 1);
  assert.equal(r.state.pendingRemove, false);
  assert.ok(nmmReduce(r.state, place(0), {}).invalid, 'occupied point');
  assert.ok(nmmReduce(s, place(24), {}).invalid, 'out of range');
  assert.ok(nmmReduce(s, remove(0), {}).invalid, 'remove without a mill');
});

test('mill: three in a line opens a removal phase and forbids taking a blocked stone', () => {
  const s = crafted([0, 1], [9, 10, 11, 5]);
  const milled = nmmReduce(s, place(2), {});
  assert.equal(milled.invalid, undefined);
  assert.equal(milled.state.pendingRemove, true);
  assert.equal(milled.state.turn, 1, 'the mover stays on move until the removal');
  assert.ok(milled.events.some((e) => e.kind === 'mill'));
  assert.equal(nmmInMill(milled.state.points, 9), true);
  assert.ok(nmmReduce(milled.state, remove(9), {}).invalid, 'a stone inside a mill cannot be taken');
  assert.ok(nmmReduce(milled.state, remove(5), {}).invalid === undefined);
  const taken = nmmReduce(milled.state, remove(5), {});
  assert.equal(taken.state.points[5], 0);
  assert.equal(taken.state.pendingRemove, false);
  assert.equal(taken.state.turn, 2);
  assert.equal(taken.state.quiet, 0);
});

test('remove: when every enemy stone sits in a mill any of them may be taken; below 3 loses', () => {
  const s = crafted([0, 1], [9, 10, 11]);
  const milled = nmmReduce(s, place(2), {});
  const choices = nmmLegal(milled.state).filter((a) => a.kind === 'remove').map((a) => a.index);
  assert.deepEqual(choices, [9, 10, 11]);
  const r = nmmReduce(milled.state, remove(10), {});
  assert.equal(r.state.winner, 1);
  assert.equal(nmmCount(r.state.points, 2), 2);
  assert.ok(r.events.some((e) => e.kind === 'win'));
  assert.deepEqual(nmmOutcome(r.state), { result: 'win', score: 100, detail: 'player-1' });
  assert.equal(nmmLegal(r.state).length, 0);
  assert.equal(nmmOutcome(s), null);
});

test('slide: after placing nine stones a move must follow a line, and no move before then', () => {
  const p1 = [0, 1, 3, 4, 6, 7, 9, 10, 12];
  const p2 = [2, 5, 8, 11, 13, 14, 15, 16, 17];
  const s = crafted(p1, p2);
  assert.equal(s.placed1, 9);
  // 10 -> 18 is one step along the 3-10-18 line
  const ok = nmmReduce(s, slide(10, 18), {});
  assert.equal(ok.invalid, undefined);
  assert.equal(ok.state.points[10], 0);
  assert.equal(ok.state.points[18], 1);
  assert.equal(ok.state.turn, 2);
  assert.equal(ok.state.plies, 1);
  assert.ok(nmmReduce(s, slide(10, 22), {}).invalid, '22 is not on a line through 10');
  assert.ok(nmmReduce(s, slide(10, 9), {}).invalid, 'target is occupied');
  const placing = crafted([0, 1], [9, 10]);
  assert.ok(nmmReduce(placing, slide(0, 3), {}).invalid, 'no sliding before the placement phase ends');
});

test('fly: with only three stones left the side to move may jump anywhere empty', () => {
  const flyState = crafted([0, 1, 3], [2, 5, 8, 11, 13], { placed1: 9, placed2: 9 });
  assert.equal(nmmReduce(flyState, slide(0, 23), {}).invalid, undefined, 'flying 0 → 23 is legal');
  const four = crafted([0, 1, 3, 4], [2, 5, 8, 11, 13], { placed1: 9, placed2: 9 });
  assert.ok(nmmReduce(four, slide(0, 23), {}).invalid, 'with four stones 0 → 23 is not on a line');
});

test('draw: 60 quiet plies without a capture end the game in a draw', () => {
  const p1 = [0, 1, 3, 4, 6, 7, 9, 10, 12];
  const p2 = [2, 5, 8, 11, 13, 14, 15, 16, 17];
  const quiet = crafted(p1, p2, { quiet: NMM_QUIET_DRAW - 1 });
  const r = nmmReduce(quiet, slide(10, 18), {});
  assert.equal(r.invalid, undefined);
  assert.equal(r.state.draw, true);
  assert.deepEqual(r.events, [{ kind: 'draw' }]);
  assert.deepEqual(nmmOutcome(r.state), { result: 'draw', score: 0 });
  const early = crafted(p1, p2, { quiet: 0 });
  const r2 = nmmReduce(early, slide(10, 18), {});
  assert.equal(r2.state.draw, false);
});

test('ai + threats: the AI completes a mill and threats count two-in-a-line gaps', () => {
  const s = crafted([0, 1], [9, 15]);
  assert.equal(nmmThreats(s.points, 1), 1, '0-1 only needs point 2');
  assert.equal(nmmThreats(s.points, 2), 0);
  const action = nmmAi(s, 3, 0x9e37);
  assert.deepEqual(action, { kind: 'place', index: 2 });
  assert.equal(nmmAi({ ...s, winner: 1 }, 3, 7), null);
  const hinted = nineMensMorris.hint(s);
  assert.ok(nmmLegal(s).some((a) => a.kind === hinted.kind && a.index === hinted.index));
});

test('hitToAction: grid hits map to points for place / remove / select / move', () => {
  const start = nmmCreate(1, OPTS);
  // grid (0,0) is point 0, grid (3,0) is point 1
  assert.deepEqual(nmmHitToAction({ kind: 'board', x: 0, y: 0 }, start), { kind: 'place', index: 0 });
  assert.deepEqual(nmmHitToAction({ kind: 'cell', index: 3 }, start), { kind: 'place', index: 1 });
  assert.deepEqual(nmmHitToAction({ kind: 'cell', index: 0 }, start), { kind: 'place', index: 0 });
  assert.equal(nmmHitToAction({ kind: 'board', x: 1, y: 0 }, start), null, 'no point on the canvas');
  const milled = nmmReduce(crafted([0, 1], [9, 5]), place(2), {}).state;
  assert.deepEqual(nmmHitToAction({ kind: 'board', x: 0, y: 3 }, milled), { kind: 'remove', index: 9 });
  const sliding = crafted([0, 3], [9, 15], { placed1: 9, placed2: 9 });
  assert.deepEqual(nmmHitToAction({ kind: 'board', x: 0, y: 0 }, sliding), { kind: 'select', index: 0 });
  assert.deepEqual(
    nmmHitToAction({ kind: 'board', x: 3, y: 0 }, { ...sliding, sel: 0 }),
    { kind: 'move', from: 0, to: 1 },
  );
  assert.equal(nmmHitToAction({ kind: 'select', index: 0 }, sliding), null);
});

test('fuzz + replay: 2000-step fuzz and replay round-trip', () => {
  const pick = (s, rng) => {
    const legal = nmmLegal(s);
    if (legal.length === 0) return null;
    return legal[rng.int(legal.length)];
  };
  runSpecSuite({
    spec: { ...nineMensMorris, replay: nmmReplay },
    replay: nmmReplay,
    pick,
    id: 'nine-mens-morris',
    family: 'board',
    opts: OPTS,
  });
});
