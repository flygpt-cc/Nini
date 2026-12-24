#!/usr/bin/env node
/** C100-219 点格棋 / Dots and Boxes spec. */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DB_BOXES,
  DB_DOTS,
  DB_EDGES,
  DB_GRID,
  dbAi,
  dbBoxClosed,
  dbCompleteBy,
  dbCreate,
  dbEdgesDrawn,
  dbHitToAction,
  dbLegal,
  dbOutcome,
  dbReduce,
  dbReplay,
  dbView,
  dotsAndBoxes,
} from '../../src/index.ts';
import { runSpecSuite } from './_harness.mjs';

const OPTS = { mode: 'hotseat', difficulty: 2 };
const edge = (orient, x, y) => ({ kind: 'edge', orient, x, y });
const play = (state, edges) => edges.reduce((s, e) => dbReduce(s, e).state, state);
/** Craft a state with the given `['h'|'v', x, y]` edges already drawn (turns not simulated). */
const crafted = (edges, extra = {}) => {
  const s = dbCreate(1, OPTS);
  for (const [orient, x, y] of edges) {
    if (orient === 'h') s.h[y * DB_BOXES + x] = true;
    else s.v[y * DB_DOTS + x] = true;
  }
  return { ...s, ...extra };
};

test('create: 40 undrawn edges, 16 free boxes, player 1 to move', () => {
  const s = dbCreate(1, OPTS);
  assert.equal(s.h.length, 20);
  assert.equal(s.v.length, 20);
  assert.equal(s.boxes.length, 16);
  assert.equal(dbEdgesDrawn(s), 0);
  assert.equal(dbLegal(s).length, DB_EDGES);
  assert.equal(s.turn, 1);
  assert.equal(s.done, false);
  assert.deepEqual(dbCreate(1, OPTS), s);
});

test('edge: a drawn edge is recorded, rejected twice, and bounds are checked', () => {
  const s = dbCreate(1, OPTS);
  const r = dbReduce(s, edge('h', 0, 0));
  assert.equal(r.invalid, undefined);
  assert.equal(r.state.h[0], true);
  assert.equal(r.state.turn, 2);
  assert.deepEqual(r.events, [{ kind: 'edge', orient: 'h', x: 0, y: 0 }]);
  assert.ok(dbReduce(r.state, edge('h', 0, 0)).invalid, 'duplicate edge');
  assert.ok(dbReduce(s, edge('h', 4, 0)).invalid, 'h x must be < 4');
  assert.ok(dbReduce(s, edge('h', 0, 5)).invalid, 'h y must be < 5');
  assert.ok(dbReduce(s, edge('v', 5, 0)).invalid, 'v x must be < 5');
  assert.ok(dbReduce(s, edge('v', 0, 4)).invalid, 'v y must be < 4');
  assert.equal(dbReduce(s, edge('v', 4, 0)).invalid, undefined, 'rightmost column is legal');
  assert.equal(dbLegal(r.state).length, 39, 'one edge is gone after one move');
});

test('box: the fourth edge claims the box and keeps the turn', () => {
  const s = dbCreate(1, OPTS);
  assert.equal(dbBoxClosed(s.h, s.v, 0), false);
  const seq = [edge('h', 0, 0), edge('v', 0, 0), edge('v', 1, 0), edge('h', 0, 1)];
  const before = play(s, seq.slice(0, 3));
  assert.equal(before.turn, 2);
  assert.deepEqual(dbCompleteBy(before, { orient: 'h', x: 0, y: 1 }), [0]);
  const closed = dbReduce(before, seq[3]);
  assert.equal(closed.state.boxes[0], 2);
  assert.equal(closed.state.p2, 1);
  assert.equal(closed.state.p1, 0);
  assert.equal(closed.state.turn, 2, 'the scorer keeps the turn');
  assert.deepEqual(closed.events, [{ kind: 'claim', count: 1, player: 2 }]);
  assert.equal(dbBoxClosed(closed.state.h, closed.state.v, 0), true);
});

test('double claim: one edge can close two boxes at once', () => {
  // Box 0 and box 1 share the vertical edge v(1, 0); every other edge of both is drawn.
  const s = crafted([
    ['h', 0, 0],
    ['h', 0, 1],
    ['h', 1, 0],
    ['h', 1, 1],
    ['v', 0, 0],
    ['v', 2, 0],
  ], { turn: 1 });
  assert.deepEqual(dbCompleteBy(s, { orient: 'v', x: 1, y: 0 }), [0, 1]);
  const r = dbReduce(s, edge('v', 1, 0));
  assert.deepEqual([r.state.boxes[0], r.state.boxes[1]], [1, 1]);
  assert.equal(r.state.p1, 2);
  assert.equal(r.state.turn, 1, 'still player 1');
  assert.deepEqual(r.events, [{ kind: 'claim', count: 2, player: 1 }]);
  assert.equal(dbEdgesDrawn(r.state), 7);
});

test('finish: drawing all 40 edges ends the game and splits all 16 boxes', () => {
  let s = dbCreate(1, OPTS);
  for (let i = 0; i < DB_EDGES; i += 1) {
    const legal = dbLegal(s);
    assert.equal(legal.length, DB_EDGES - i);
    s = dbReduce(s, { kind: 'edge', orient: legal[0].orient, x: legal[0].x, y: legal[0].y }).state;
  }
  assert.equal(s.done, true);
  assert.equal(dbLegal(s).length, 0);
  assert.equal(s.p1 + s.p2, 16);
  assert.equal(s.boxes.filter((b) => b === 0).length, 0);
  assert.ok(dbReduce(s, edge('h', 0, 0)).invalid, 'no moves after the end');
  assert.equal(dbAi(s, 3, 1), null);
  const out = dbOutcome(s);
  assert.ok(out);
  if (s.p1 === s.p2) assert.equal(out.result, 'draw');
  else assert.equal(out.result, s.p1 > s.p2 ? 'win' : 'lose');
});

test('outcome: win/lose/draw with the p1 score, and null while playing', () => {
  const live = dbCreate(1, OPTS);
  assert.equal(dbOutcome(live), null);
  assert.deepEqual(dbOutcome({ ...live, done: true, p1: 9, p2: 7 }), { result: 'win', score: 90, detail: '9-7' });
  assert.deepEqual(dbOutcome({ ...live, done: true, p1: 6, p2: 10 }), { result: 'lose', score: 60, detail: '6-10' });
  assert.deepEqual(dbOutcome({ ...live, done: true, p1: 8, p2: 8 }), { result: 'draw', score: 80 });
});

test('ai: level 3 takes a free box instead of opening a third side', () => {
  const s = crafted([['h', 0, 0], ['v', 0, 0], ['v', 1, 0]], { turn: 1 });
  const a = dbAi(s, 3, 7);
  assert.ok(a, 'ai returns a move');
  assert.equal(a.kind, 'edge');
  assert.equal(a.orient, 'h');
  assert.equal(a.x, 0);
  assert.equal(a.y, 1);
  const r = dbReduce(s, a);
  assert.equal(r.state.p1, 1);
  assert.equal(r.state.turn, 1, 'the ai keeps the turn after scoring');
  // Level 1 is random but still legal over many seeds.
  for (let seed = 1; seed <= 20; seed += 1) {
    const a1 = dbAi(dbCreate(seed, OPTS), 1, seed);
    assert.ok(a1 && a1.kind === 'edge');
    assert.equal(dbReduce(dbCreate(seed, OPTS), a1).invalid, undefined);
  }
});

test('hitToAction: grid cells map to horizontal, vertical and box edges', () => {
  const s = dbCreate(1, OPTS);
  assert.deepEqual(dbHitToAction({ kind: 'board', x: 1, y: 0 }), edge('h', 0, 0));
  assert.deepEqual(dbHitToAction({ kind: 'cell', index: 1 }), edge('h', 0, 0));
  assert.deepEqual(dbHitToAction({ kind: 'cell', index: DB_GRID }), edge('v', 0, 0));
  assert.equal(dbHitToAction({ kind: 'cell', index: 0 }), null, 'a dot is not an edge');
  assert.equal(dbHitToAction({ kind: 'cell', index: DB_GRID * DB_GRID }), null);
  assert.equal(dbHitToAction({ kind: 'cell', index: 10 }), null, 'a box needs a state');
  const inBox = dbHitToAction({ kind: 'cell', index: 10 }, s);
  assert.ok(inBox && inBox.kind === 'edge');
  assert.equal(dbReduce(s, inBox).invalid, undefined, 'the box hit returns a legal edge');
  const drawn = play(s, [edge('h', 0, 0), edge('h', 0, 1)]);
  const next = dbHitToAction({ kind: 'cell', index: 10 }, drawn);
  assert.ok(next && next.kind === 'edge');
  assert.notEqual(next.orient + next.x + next.y, 'h00', 'a drawn edge is skipped');
});

test('view: a 9x9 grid with dots, drawn edges and claimed boxes', () => {
  const s = dbCreate(1, OPTS);
  const v0 = dbView(s);
  assert.equal(v0.kind, 'grid');
  assert.equal(v0.cells.length, DB_GRID * DB_GRID);
  assert.equal(v0.cells[0].text, '·');
  assert.equal(v0.cells[1].text, '', 'undrawn edge is blank');
  const closed = play(s, [edge('h', 0, 0), edge('v', 0, 0), edge('v', 1, 0), edge('h', 0, 1)]);
  const v1 = dbView(closed);
  assert.equal(v1.cells[1].text, '─', 'h edge at grid (1, 0)');
  assert.equal(v1.cells[DB_GRID * 1].text, '│', 'v edge at grid (0, 1)');
  assert.equal(v1.cells[DB_GRID * 1 + 1].text, '●', 'box 0 belongs to player 2');
  assert.equal(v1.cells[DB_GRID * 1 + 1].color, 'pieceB');
});

test('replay: replaying the action list reproduces the state', () => {
  const actions = [edge('h', 0, 0), edge('v', 0, 0), edge('v', 1, 0), edge('h', 0, 1), edge('h', 2, 3)];
  const s = play(dbCreate(5, OPTS), actions);
  assert.deepEqual(dbReplay(actions, { ...OPTS, seed: 5 }), s);
  assert.deepEqual(dbReplay(actions, { ...OPTS, seed: 5 }), s);
  assert.equal(dotsAndBoxes.meta.id, 'dots-and-boxes');
});

test('fuzz + replay: 2000-step fuzz and replay round-trip', () => {
  runSpecSuite({
    spec: dotsAndBoxes,
    replay: dbReplay,
    pick: (s, rng) => {
      const legal = dbLegal(s);
      if (legal.length === 0) return null;
      const e = legal[rng.int(legal.length)];
      return edge(e.orient, e.x, e.y);
    },
    id: 'dots-and-boxes',
    family: 'board',
    opts: OPTS,
  });
});
