#!/usr/bin/env node
/**
 * `classic-ai` tests: alpha-beta search, greedy, random, chooseMove levels.
 * Fixture: a tiny tic-tac-toe MiniGame (x = current player, o = opponent).
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AI_LEVELS,
  MAX_MOVE_BUDGET_MS,
  chooseMove,
  greedyMove,
  mctsSearch,
  minimaxSearch,
  randomMove,
} from '../src/ai/index.ts';

const LINES = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6],
];

const winner = (b) => {
  for (const [a, c, d] of LINES) {
    if (b[a] && b[a] === b[c] && b[a] === b[d]) return b[a];
  }
  return null;
};

const ttt = {
  moves: (b) => (winner(b) ? [] : b.map((v, i) => (v === '' ? i : -1)).filter((i) => i >= 0)),
  apply: (b, move) => {
    const next = [...b];
    next[move] = b.filter((v) => v === 'x').length <= b.filter((v) => v === 'o').length ? 'x' : 'o';
    return next;
  },
  terminal: (b) => winner(b) !== null || b.every((v) => v !== ''),
  // Negamax: score for the player to move in `b`; `ply` = plies since the root,
  // so a faster win (smaller ply) scores higher.
  evaluate: (b, ply) => {
    const toMove = b.filter((v) => v === 'x').length <= b.filter((v) => v === 'o').length ? 'x' : 'o';
    const other = toMove === 'x' ? 'o' : 'x';
    const w = winner(b);
    if (w === toMove) return 100 - ply;
    if (w === other) return -100 + ply;
    return 0;
  },
};

const empty = () => Array(9).fill('');

const board = (moves) => {
  let b = empty();
  for (const m of moves) b = ttt.apply(b, m);
  return b;
};

test('minimax takes the immediate win and blocks the opponent', () => {
  // x x . / o o . / . . . — x to move, must win at 2.
  const win = board([0, 3, 1, 4]);
  const r = minimaxSearch(ttt, win, { maxDepth: 5, timeBudgetMs: 500 });
  assert.equal(r.move, 2);
  assert.ok(r.score >= 90, `winning score, got ${r.score}`);

  // x x . / . o . / . . o — x to move, must block at 2 (else o wins at 2).
  const block = board([0, 4, 1, 8]);
  const b = minimaxSearch(ttt, block, { maxDepth: 5, timeBudgetMs: 500 });
  assert.equal(b.move, 2);
});

test('minimax draws from an empty board and never loses to itself', () => {
  const r = minimaxSearch(ttt, empty(), { maxDepth: 9, timeBudgetMs: 2000 });
  assert.notEqual(r.move, null);
  assert.equal(r.score, 0, 'a perfect tic-tac-toe is a draw');
  assert.equal(r.aborted, false);
  assert.ok(r.nodes > 10);
  assert.ok(r.depth >= 5);
  // Two independent runs agree (deterministic move ordering).
  const r2 = minimaxSearch(ttt, empty(), { maxDepth: 9, timeBudgetMs: 2000 });
  assert.equal(r2.move, r.move);
});

test('minimax respects a fake clock budget and still returns a move', () => {
  let ticks = 0;
  const now = () => {
    ticks += 1;
    return ticks;
  };
  const r = minimaxSearch(ttt, empty(), { maxDepth: 9, timeBudgetMs: 0, now });
  assert.notEqual(r.move, null, 'a move from the last completed depth');
  assert.equal(r.aborted, true);
  assert.ok(r.nodes > 0);
});

test('minimax on a finished position returns null', () => {
  const done = board([0, 3, 1, 4, 2]);
  const r = minimaxSearch(ttt, done, { maxDepth: 3 });
  assert.equal(r.move, null);
  assert.equal(r.depth, 0);
});

test('greedyMove takes the winning cell', () => {
  const win = board([0, 3, 1, 4]);
  assert.equal(greedyMove(ttt, win), 2);
  assert.equal(greedyMove(ttt, board([0, 3, 1, 4, 2])), null);
});

test('randomMove is deterministic per seed and always legal', () => {
  const start = empty();
  for (let s = 1; s <= 20; s += 1) {
    const m = randomMove(ttt, start, s);
    assert.ok(ttt.moves(start).includes(m));
    assert.equal(randomMove(ttt, start, s), m);
  }
  assert.equal(randomMove(ttt, board([0, 3, 1, 4, 2]), 1), null);
});

test('chooseMove: levels are wired to budgets <= 300 ms and stay legal', () => {
  for (const level of [1, 2, 3]) {
    assert.ok(AI_LEVELS[level].timeBudgetMs <= MAX_MOVE_BUDGET_MS);
    assert.equal(MAX_MOVE_BUDGET_MS, 300);
  }
  const start = empty();
  const hard = chooseMove(ttt, start, 3, 7);
  assert.equal(hard.used, 'search');
  assert.ok(ttt.moves(start).includes(hard.move));
  assert.ok(hard.elapsedMs <= 300);

  // Normal with a deterministic clock: jitter is seeded, so the same seed
  // gives the same decision path.
  const n1 = chooseMove(ttt, start, 2, 12345);
  const n2 = chooseMove(ttt, start, 2, 12345);
  assert.deepEqual(n1.move, n2.move);
  assert.ok(['search', 'random'].includes(n1.used));

  // Easy uses jitter/greedy and never searches deeper than 1.
  const easy = chooseMove(ttt, board([0, 3, 1, 4]), 1, 3);
  assert.ok(['greedy', 'random'].includes(easy.used));
  assert.ok(ttt.moves(board([0, 3, 1, 4])).includes(easy.move));
  assert.equal(chooseMove(ttt, board([0, 3, 1, 4, 2]), 3, 1).used, 'none');
  assert.equal(chooseMove(ttt, board([0, 3, 1, 4, 2]), 3, 1).move, null);
});

test('minimax prefers the faster win when two wins exist', () => {
  // x at 0,1 / o at 4,8: winning at 2 is immediate; winning at 3 takes two more plies.
  const b = board([0, 4, 1, 8]);
  for (const depth of [3, 5, 7]) {
    const r = minimaxSearch(ttt, b, { maxDepth: depth, timeBudgetMs: 1000 });
    assert.equal(r.move, 2, `depth ${depth} should take the immediate win`);
  }
});

test('hard vs easy: hard never loses to a random opponent', () => {
  let b = empty();
  let seed = 1;
  let xTurn = true;
  while (!ttt.terminal(b)) {
    const move = xTurn ? chooseMove(ttt, b, 3, 1).move : randomMove(ttt, b, seed++);
    b = ttt.apply(b, move);
    xTurn = !xTurn;
  }
  assert.notEqual(winner(b), 'o', 'hard (x) must never lose to random (o)');
});

test('mctsSearch: deterministic per seed, takes the immediate win', () => {
  const win = board([0, 3, 1, 4]); // x x . / o o .
  const a = mctsSearch(ttt, win, { iterations: 200, rolloutPlies: 20, seed: 1, timeBudgetMs: 5000 });
  const b = mctsSearch(ttt, win, { iterations: 200, rolloutPlies: 20, seed: 1, timeBudgetMs: 5000 });
  assert.equal(a.move, 2, 'immediate win');
  assert.equal(b.move, a.move, 'same seed -> same move');
  assert.ok(a.nodes > 0);
  assert.equal(a.aborted, false);
  assert.ok(a.score >= 90, `winning score, got ${a.score}`);
});

test('mctsSearch blocks an immediate threat and honours a fake-clock budget', () => {
  // x0 o2 x4 o8: o threatens 2-5-8 and x has no win of its own -> x must block 5.
  const threat = (() => {
    let b = empty();
    for (const m of [0, 2, 4, 8]) b = ttt.apply(b, m);
    return b;
  })();
  const r = mctsSearch(ttt, threat, { iterations: 800, rolloutPlies: 30, seed: 3, timeBudgetMs: 5000 });
  assert.equal(r.move, 5, 'blocks the 2-5-8 threat');

  let ticks = 0;
  const fakeNow = () => {
    ticks += 7;
    return ticks;
  };
  const budgeted = mctsSearch(ttt, empty(), { iterations: 100000, timeBudgetMs: 10, now: fakeNow, seed: 5 });
  assert.equal(budgeted.aborted, true);
  assert.ok(ttt.moves(empty()).includes(budgeted.move), 'still returns a legal move');

  const finished = board([0, 3, 1, 4, 2]);
  assert.equal(mctsSearch(ttt, finished, { iterations: 10 }).move, null);
});
