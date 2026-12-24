#!/usr/bin/env node
/** C100-218 六角棋 / Hex spec. */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  HEX_CELLS,
  HEX_SIZE,
  hex,
  hexAi,
  hexCreate,
  hexNeighbors,
  hexOutcome,
  hexReplay,
  hexWins,
} from '../../src/index.ts';
import { runSpecSuite } from './_harness.mjs';

const place = (index) => ({ kind: 'place', index });
const fresh = () => hexCreate(1, { mode: 'hotseat', difficulty: 2 });
const play = (state, cells) => {
  let s = state;
  for (const i of cells) {
    const step = hex.reduce(s, place(i), {});
    assert.equal(step.invalid, undefined, `place ${i}`);
    s = step.state;
  }
  return s;
};

test('create: empty 7x7 rhombus, player 1 to move, deterministic', () => {
  const s = fresh();
  assert.equal(s.cells.length, HEX_CELLS);
  assert.equal(HEX_SIZE, 7);
  assert.ok(s.cells.every((v) => v === 0));
  assert.equal(s.turn, 1);
  assert.equal(s.winner, 0);
  assert.deepEqual(hexCreate(1, { mode: 'hotseat', difficulty: 2 }), s);
});

test('place: empty cell takes the stone, turn flips, occupancy is refused', () => {
  const s = play(fresh(), [24, 25]);
  assert.equal(s.cells[24], 1);
  assert.equal(s.cells[25], 2);
  assert.equal(s.turn, 1);
  assert.equal(s.moves, 2);
  const bad = hex.reduce(s, place(24), {});
  assert.ok(bad.invalid, 'occupied cell must be invalid');
  assert.ok(hex.reduce(s, place(49), {}).invalid, 'out of range');
  assert.ok(hex.reduce(s, place(-1), {}).invalid, 'negative index');
});

test('neighbours: centre has six, corners have fewer', () => {
  assert.equal(hexNeighbors(24).length, 6);
  assert.equal(hexNeighbors(0).length, 2);
  assert.equal(hexNeighbors(6).length, 3);
});

test('win: player 1 connects top to bottom once a full column is filled', () => {
  const column = Array.from({ length: HEX_SIZE }, (_, r) => r * HEX_SIZE); // col 0
  const six = play(fresh(), column.slice(0, 6));
  let s = { ...six, cells: [...six.cells] };
  for (const i of column.slice(0, 6)) s.cells[i] = 1;
  s.turn = 1;
  const crafted = new Array(HEX_CELLS).fill(0);
  for (const i of column) crafted[i] = 1;
  assert.equal(hexWins(crafted, 1), true);
  crafted[column[6]] = 0;
  assert.equal(hexWins(crafted, 1), false, 'six in a column is not a chain yet');
  const won = hex.reduce(s, place(column[6]), {});
  assert.equal(won.invalid, undefined);
  assert.equal(won.state.winner, 1);
  assert.equal(hexOutcome(won.state)?.result, 'win');
  assert.ok(hex.reduce(won.state, place(1), {}).invalid, 'no move after the win');
});

test('ai: finishes its own top-bottom chain when one stone away', () => {
  const col0 = Array.from({ length: HEX_SIZE }, (_, r) => r * HEX_SIZE);
  const base = fresh();
  const cells = [...base.cells];
  for (const i of col0.slice(0, 6)) cells[i] = 1;
  const s = { ...base, cells, turn: 1, moves: 6 };
  const mv = hexAi(s, 3, 11);
  assert.equal(mv?.kind, 'place');
  const after = hex.reduce(s, mv, {});
  assert.equal(after.state.winner, 1, `ai move ${JSON.stringify(mv)} should win`);
});

test('fuzz + replay: 2000-step fuzz and replay round-trip', () => {
  const pick = (s, rng) => {
    if (s.winner || s.draw) return null;
    const open = [];
    for (let i = 0; i < HEX_CELLS; i += 1) if (s.cells[i] === 0) open.push(i);
    if (open.length === 0) return null;
    return place(open[rng.int(open.length)]);
  };
  runSpecSuite({
    spec: hex,
    replay: hexReplay,
    pick,
    id: 'hex',
    family: 'board',
    opts: { mode: 'hotseat', difficulty: 2 },
  });
});
