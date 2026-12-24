#!/usr/bin/env node
/** C100-217 西洋跳棋 / Checkers spec. */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CK_CELLS,
  CK_SIZE,
  ckAi,
  ckApply,
  ckCreate,
  ckKing,
  ckMoves,
  ckOutcome,
  ckOwner,
  ckReplay,
  checkers,
} from '../../src/index.ts';
import { runSpecSuite } from './_harness.mjs';

const at = (x, y) => y * CK_SIZE + x;
const move = (from, to) => ({ kind: 'move', from, to });
const fresh = (mode = 'hotseat') => ckCreate(1, { mode, difficulty: 2 });
const sparse = (pieces) => {
  const board = Array(CK_CELLS).fill(0);
  for (const [x, y, p] of pieces) board[at(x, y)] = p;
  return { ...fresh(), board };
};

test('create: 12 men each on the dark squares, player 1 to move, deterministic', () => {
  const s = fresh();
  assert.equal(s.board.length, 64);
  assert.equal(s.board.filter((p) => ckOwner(p) === 1).length, 12);
  assert.equal(s.board.filter((p) => ckOwner(p) === 2).length, 12);
  assert.equal(s.turn, 1);
  assert.equal(s.winner, 0);
  assert.deepEqual(ckCreate(1, { mode: 'hotseat', difficulty: 2 }), s);
});

test('select: only own pieces can be selected, selecting again clears it', () => {
  const s = fresh();
  const own = ckMoves(s.board, 1)[0].from;
  const picked = checkers.reduce(s, { kind: 'select', index: own }, {});
  assert.equal(picked.invalid, undefined);
  assert.equal(picked.state.sel, own);
  const again = checkers.reduce(picked.state, { kind: 'select', index: own }, {});
  assert.equal(again.state.sel, -1);
  const enemy = ckMoves(s.board, 2)[0].from;
  assert.ok(checkers.reduce(s, { kind: 'select', index: enemy }, {}).invalid);
  assert.ok(checkers.reduce(s, { kind: 'select', index: 0 }, {}).invalid);
});

test('move: a generated move advances, flips the turn and clears selection', () => {
  const s = fresh();
  const mv = ckMoves(s.board, 1)[0];
  const r = checkers.reduce(s, move(mv.from, mv.to), {});
  assert.equal(r.invalid, undefined);
  assert.equal(r.state.board[mv.from], 0);
  assert.equal(ckOwner(r.state.board[mv.to]), 1);
  assert.equal(r.state.turn, 2);
  assert.equal(r.state.plies, 1);
  assert.equal(r.state.sel, -1);
  assert.ok(checkers.reduce(s, move(mv.from, mv.to + 1), {}).invalid, 'non-generated move');
});

test('capture: jumping removes the enemy piece from the board', () => {
  const s = sparse([[3, 5, 1], [2, 4, 3], [6, 0, 3]]);
  const moves = ckMoves(s.board, 1);
  assert.ok(moves.some((m) => m.cap === at(2, 4)), 'jump over the enemy must be generated');
  const mv = moves.find((m) => m.cap === at(2, 4));
  const r = checkers.reduce(s, move(mv.from, mv.to), {});
  assert.equal(r.invalid, undefined);
  assert.equal(r.state.board[at(2, 4)], 0);
  assert.equal(r.state.board[mv.to], 1);
  assert.equal(r.state.board[mv.from], 0);
  assert.ok(r.events.some((e) => e.kind === 'capture'));
});

test('promotion: a man reaching the far row becomes a king and may move back', () => {
  const s = sparse([[1, 1, 1]]);
  const next = ckApply(s.board, { from: at(1, 1), to: at(0, 0), cap: -1 });
  assert.equal(next[at(0, 0)], 2);
  assert.equal(ckKing(next[at(0, 0)]), true);
  const up = sparse([[4, 4, 1]]);
  const down = sparse([[4, 4, 2]]);
  assert.equal(ckMoves(up.board, 1).length, 2, 'a man may only step forward');
  assert.equal(ckMoves(down.board, 1).length, 4, 'a king steps in all four directions');
});

test('win: a move that leaves the opponent without a legal move wins', () => {
  const s = sparse([[0, 1, 1], [2, 1, 1], [3, 2, 1], [3, 5, 1], [1, 0, 3]]);
  assert.equal(ckMoves(s.board, 2).length, 0);
  const r = checkers.reduce(s, move(at(3, 5), at(2, 4)), {});
  assert.equal(r.invalid, undefined);
  assert.equal(r.state.winner, 1);
  assert.deepEqual(ckOutcome(r.state), { result: 'win', score: 100 });
  assert.deepEqual(r.events, [{ kind: 'win', player: 1 }]);
  assert.ok(checkers.reduce(r.state, move(at(2, 4), at(1, 3)), {}).invalid, 'no moves after the win');
  assert.equal(ckOutcome(s), null);
});

test('ai: level 3 prefers a capture over a quiet step', () => {
  const s = sparse([[3, 5, 1], [2, 4, 3], [6, 0, 3]]);
  const action = ckAi(s, 3, 0x51ed);
  assert.equal(action.kind, 'move');
  const mv = ckMoves(s.board, 1).find((m) => m.from === action.from && m.to === action.to);
  assert.ok(mv, 'the AI action is a legal move');
  assert.equal(mv.cap, at(2, 4));
  assert.equal(ckAi({ ...s, winner: 1 }, 3, 7), null);
});

test('fuzz + replay: 2000-step fuzz and replay round-trip', () => {
  const pick = (s, rng) => {
    if (s.winner || s.draw) return null;
    const moves = ckMoves(s.board, s.turn);
    if (moves.length === 0) return null;
    const mv = moves[rng.int(moves.length)];
    return { kind: 'move', from: mv.from, to: mv.to };
  };
  runSpecSuite({
    spec: { ...checkers, replay: ckReplay },
    replay: ckReplay,
    pick,
    id: 'checkers',
    family: 'board',
    opts: { mode: 'hotseat', difficulty: 2 },
  });
});
