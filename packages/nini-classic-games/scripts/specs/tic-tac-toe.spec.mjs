#!/usr/bin/env node
/**
 * C100-101 井字棋 spec test: rule assertions, illegal actions, AI, hint,
 * JSON/replay round-trips, a 2000-step fuzz and a state-hash snapshot.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { hashState } from '../../src/kernel/hash.ts';
import { createRng } from '../../src/kernel/rng.ts';
import {
  TTT_CELLS,
  actSession,
  startSession,
  ticTacToe,
  tttEmptyCells,
  tttReplay,
  tttWinner,
} from '../../src/index.ts';

const newState = (mode = 'solo', difficulty = 1) => ticTacToe.create(0, { mode, difficulty });
const place = (index) => ({ kind: 'place', index });

/** Play a move list through `reduce`, asserting every step is legal. */
const play = (moves, state = newState()) => {
  let s = state;
  for (const i of moves) {
    const step = ticTacToe.reduce(s, place(i), {});
    assert.equal(step.invalid, undefined, `move ${i} should be legal`);
    s = step.state;
  }
  return s;
};

test('create: 9 empty cells, x to move, no outcome yet', () => {
  const s = newState('vs-ai', 3);
  assert.equal(s.cells.length, TTT_CELLS);
  assert.deepEqual(s.cells, Array(9).fill(''));
  assert.equal(s.turn, 'x');
  assert.equal(s.winner, null);
  assert.equal(s.winLine, null);
  assert.deepEqual(s.moves, []);
  assert.equal(s.mode, 'vs-ai');
  assert.equal(s.difficulty, 3);
  assert.equal(ticTacToe.outcome(s), null);
  assert.equal(ticTacToe.meta.id, 'tic-tac-toe');
  assert.equal(ticTacToe.meta.family, 'board');
});

test('place: marks the cell, flips the turn, logs the move and emits an event', () => {
  const s0 = newState();
  const step = ticTacToe.reduce(s0, place(4), {});
  assert.equal(step.invalid, undefined);
  assert.equal(step.state.cells[4], 'x');
  assert.equal(step.state.turn, 'o');
  assert.deepEqual(step.state.moves, [4]);
  assert.deepEqual(step.events, [{ kind: 'place', index: 4, mark: 'x' }]);
  // Pure: the input state is untouched.
  assert.equal(s0.cells[4], '');
  assert.equal(s0.turn, 'x');
  const s2 = ticTacToe.reduce(step.state, place(0), {}).state;
  assert.equal(s2.cells[0], 'o');
  assert.equal(s2.turn, 'x');
  assert.equal(hashState(s0) !== hashState(s2), true);
});

test('illegal actions are rejected and leave the state untouched', () => {
  const s = play([0, 3]);
  for (const bad of [place(0), place(-1), place(9), place(1.5), place(NaN), { kind: 'nope', index: 1 }, { kind: 'place' }, null]) {
    const step = ticTacToe.reduce(s, bad, {});
    assert.equal(step.invalid, true, `expected ${JSON.stringify(bad)} to be invalid`);
    assert.equal(step.state, s, 'state object is returned unchanged');
  }
  // Actions after the game is over are rejected too.
  const won = play([0, 3, 1, 4, 2]);
  assert.equal(ticTacToe.outcome(won).result, 'win');
  assert.equal(ticTacToe.reduce(won, place(5), {}).invalid, true);
});

const LINES = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6],
];

test('win: all 8 lines are detected, with the line recorded', () => {
  for (const line of LINES) {
    const others = [0, 1, 2, 3, 4, 5, 6, 7, 8].filter((i) => !line.includes(i));
    const moves = [line[0], others[0], line[1], others[1], line[2]];
    const s = play(moves);
    assert.equal(s.winner, 'x', `line ${line.join(',')}`);
    assert.deepEqual([...s.winLine].sort((a, b) => a - b), [...line].sort((a, b) => a - b));
    assert.equal(ticTacToe.outcome(s).result, 'win');
    assert.deepEqual(tttWinner(s.cells), { mark: 'x', line });
  }
  // o can win too (hotseat: x plays a non-blocking move).
  const oWin = play([0, 4, 1, 2, 8, 6]);
  assert.equal(oWin.winner, 'o');
  assert.equal(oWin.turn, 'x', 'the turn flips once more after the winning move');
});

test('draw: a full board with no line ends 50/50, and a line on the last cell still wins', () => {
  // x o x / x o o / o x x — no line, full board (9 moves).
  const draw = play([0, 1, 2, 4, 3, 5, 7, 6, 8]);
  assert.equal(draw.winner, null);
  assert.equal(tttEmptyCells(draw.cells).length, 0);
  assert.deepEqual(ticTacToe.outcome(draw), { result: 'draw', score: 50 });
  assert.equal(ticTacToe.reduce(draw, place(0), {}).invalid, true);

  // x o x / x x o / o o x: x plays 0,2,3,4,8; o plays 1,5,6,7 -> the last x move (8) completes 0-4-8.
  const lastWin = play([0, 1, 2, 5, 3, 6, 4, 7, 8]);
  assert.equal(lastWin.cells.every((c) => c !== ''), true);
  assert.equal(lastWin.winner, 'x');
  assert.deepEqual(lastWin.winLine, [0, 4, 8]);
  assert.equal(ticTacToe.outcome(lastWin).result, 'win', 'a win on the last empty cell is not a draw');
});

test('outcome depends on mode: solo/hotseat report a win, vs-ai is from the human (x) side', () => {
  const xWin = [0, 3, 1, 4, 2];
  const oWin = [0, 4, 1, 2, 8, 6];
  assert.equal(ticTacToe.outcome(play(xWin, newState('solo'))).result, 'win');
  assert.equal(ticTacToe.outcome(play(oWin, newState('hotseat'))).result, 'win');
  assert.equal(ticTacToe.outcome(play(xWin, newState('vs-ai', 3))).result, 'win');
  const lost = ticTacToe.outcome(play(oWin, newState('vs-ai', 3)));
  assert.equal(lost.result, 'lose');
  assert.equal(lost.score, 0);
  assert.equal(ticTacToe.outcome(play([0, 1, 2, 4, 3, 5, 7, 6, 8], newState('vs-ai', 1))).result, 'draw');
});

test('view: a 3x3 board whose pieces are palette keys, with lastMove and the win line', () => {
  const s = play([4, 0, 2]);
  const v = ticTacToe.view(s);
  assert.equal(v.kind, 'board');
  assert.equal(v.cols, 3);
  assert.equal(v.rows, 3);
  assert.deepEqual(
    v.pieces.map((p) => [p.x, p.y, p.color, p.text]),
    [[0, 0, 'pieceB', 'O'], [2, 0, 'pieceA', 'X'], [1, 1, 'pieceA', 'X']],
  );
  assert.deepEqual(v.lastMove, { x: 2, y: 0 }, 'lastMove is the most recent move');
  assert.deepEqual(v.highlights, []);
  const won = ticTacToe.view(play([0, 3, 1, 4, 2]));
  assert.equal(won.highlights.length, 3, 'the winning line is highlighted');
  assert.deepEqual(won.highlights.map((h) => h.y * 3 + h.x).sort((a, b) => a - b), [0, 1, 2]);
  assert.equal(ticTacToe.view(newState()).lastMove, null);
});

test('ai: hard takes the immediate win, blocks the threat, and stays quiet when it is not its turn', () => {
  const open = newState('vs-ai', 3);
  assert.equal(ticTacToe.ai(open, 3, 1), null, 'x to move: the AI has no move');

  // o to move: o has 3,4 (wins at 5) while x threatens 0-1-2 (blocks at 2).
  // Taking the win must beat blocking.
  const winNow = play([0, 3, 1, 4, 8], newState('vs-ai', 3));
  assert.equal(winNow.turn, 'o');
  assert.deepEqual(ticTacToe.ai(winNow, 3, 1), place(5));

  // o to move, no win of its own: x threatens 0-1-2 with 0 and 1 -> o blocks at 2.
  const mustBlock = play([0, 4, 1], newState('vs-ai', 3));
  assert.deepEqual(ticTacToe.ai(mustBlock, 3, 1), place(2));

  // Easy (level 1) still returns a legal move, and a finished board yields null.
  const easy = ticTacToe.ai(winNow, 1, 5);
  assert.ok(Number.isInteger(easy.index) && winNow.cells[easy.index] === '');
  assert.equal(ticTacToe.ai(play([0, 3, 1, 4, 2], newState('vs-ai', 3)), 3, 1), null);

  // A position where every reply is legal only: the AI never returns an occupied cell.
  const mid = play([4], newState('vs-ai', 3));
  for (let seed = 1; seed <= 12; seed += 1) {
    const move = ticTacToe.ai(mid, (seed % 3) + 1, seed);
    assert.ok(move && mid.cells[move.index] === '', `seed ${seed}: legal move`);
  }
});

test('session: vs-ai play through actSession + ai until the board is over', () => {
  let s = startSession(ticTacToe, { seed: 42, mode: 'vs-ai', difficulty: 3, now: 1000 });
  let humanMoves = 0;
  while (!s.finished && humanMoves < 5) {
    const free = tttEmptyCells(s.state.cells);
    const pick = free[(humanMoves * 3) % free.length];
    const step = actSession(ticTacToe, s, place(pick));
    assert.equal(step.invalid, false);
    s = step.session;
    humanMoves += 1;
    const reply = ticTacToe.ai(s.state, 3, 42);
    if (reply && !s.finished) s = actSession(ticTacToe, s, reply).session;
  }
  assert.equal(s.finished, true, 'the game ends inside five human moves');
  const outcome = ticTacToe.outcome(s.state);
  assert.ok(outcome && ['win', 'lose', 'draw'].includes(outcome.result));
  // Hard AI never loses to this line of play (perfect play from the first reply).
  assert.notEqual(outcome.result, 'win', 'hard AI does not hand the game over');
  // An action after the finish is rejected by actSession.
  assert.equal(actSession(ticTacToe, s, place(0)).invalid, true);
});

test('undo and save/restore keep the game playable', async () => {
  const { undoSession, saveSession, restoreSession } = await import('../../src/index.ts');
  let s = startSession(ticTacToe, { seed: 7, mode: 'hotseat', difficulty: 1, now: 2000 });
  for (const i of [0, 4, 8]) s = actSession(ticTacToe, s, place(i)).session;
  const before = hashState(s.state);
  const undone = undoSession(s);
  assert.equal(hashState(undone.state), hashState(tttReplay([0, 4], { mode: 'hotseat' })));
  assert.equal(undone.moveCount, 2);
  assert.equal(hashState(s.state), before, 'undo does not mutate the original session');

  const env = saveSession(s, 3000);
  assert.equal(env.gameId, 'tic-tac-toe');
  assert.equal(env.version, 1);
  assert.equal(env.moveCount, 3);
  assert.equal(env.seed, 7);
  assert.equal(env.mode, 'hotseat');

  const restored = restoreSession(ticTacToe, env, 4000);
  assert.ok(restored, 'a save of an unfinished game restores');
  assert.equal(hashState(restored.state), before);
  assert.equal(restored.finished, false);
  assert.equal(restored.moveCount, 3);
  assert.equal(ticTacToe.reduce(restored.state, place(1), {}).invalid, undefined, 'the restored game keeps playing');

  // JSON round-trip of the envelope is all a storage adapter does.
  const again = restoreSession(ticTacToe, JSON.parse(JSON.stringify(env)), 4000);
  assert.ok(again);
  assert.equal(hashState(again.state), before);

  // Stale rules version, wrong game id and a finished state are dropped.
  assert.equal(restoreSession(ticTacToe, { ...env, version: 99 }, 4000), null);
  assert.equal(restoreSession(ticTacToe, { ...env, gameId: 'other' }, 4000), null);
  const done = actSession(ticTacToe, s, place(1)).session;
  assert.equal(done.finished, false);
  const fresh = startSession(ticTacToe, { seed: 7, mode: 'hotseat', difficulty: 1, now: 2000 });
  const won = [0, 3, 1, 4, 2].reduce((cur, i) => actSession(ticTacToe, cur, place(i)).session, fresh);
  assert.equal(won.finished, true);
  assert.equal(restoreSession(ticTacToe, saveSession(won, 5000), 6000), null, 'a finished game is not resumed');
});

test('JSON and replay round-trips: the move log rebuilds the exact state and view', () => {
  const moves = [4, 0, 8, 2, 6, 3];
  const s = play(moves);
  const rt = JSON.parse(JSON.stringify(s));
  assert.deepEqual(rt, s);
  assert.equal(hashState(rt), hashState(s));
  assert.deepEqual(ticTacToe.view(rt), ticTacToe.view(s));
  // reduce on the round-tripped state behaves identically.
  assert.deepEqual(ticTacToe.reduce(rt, place(1), {}).state, ticTacToe.reduce(s, place(1), {}).state);
  // Replay from the log equals playing forward.
  const replayed = tttReplay(moves);
  assert.equal(hashState(replayed), hashState(s));
  assert.deepEqual(replayed.moves, moves);
  // A replay that keeps going past the end is harmless (illegal moves stop it).
  const stopped = tttReplay([0, 3, 1, 4, 2, 5, 6]);
  assert.equal(stopped.winner, 'x');
  assert.deepEqual(stopped.moves, [0, 3, 1, 4, 2]);
});

test('state hash snapshot: initial state and a fixed game are stable', () => {
  const initial = hashState(newState());
  assert.equal(initial, 'e64418c578ac8fceee6892c08146a424ea2044718745017bcf804d95efc20152');
  assert.equal(hashState(play([4, 0, 8, 2, 6, 3])), '1adb2ae035db70f0bb00dda973e1f78fdd85270cf8fb512fd0a5f40084e93e64');
});

test('fuzz: 2000 random actions keep every invariant (pure, legal, consistent)', () => {
  const rng = createRng(20261223);
  let state = newState('solo');
  let steps = 0;
  let games = 1;
  let seenWins = 0;
  let seenDraws = 0;
  const before = new Map();
  while (steps < 2000) {
    const frozen = JSON.stringify(state);
    if (!before.has(state.moves.length)) before.clear();
    const action = rng.chance(0.08)
      ? place(rng.int(TTT_CELLS)) // may be illegal: exercises the rejection path
      : (() => {
          const free = tttEmptyCells(state.cells);
          return free.length === 0 ? place(rng.int(TTT_CELLS)) : place(free[rng.int(free.length)]);
        })();
    const step = ticTacToe.reduce(state, action, {});
    steps += 1;
    if (step.invalid) {
      assert.equal(step.state, state, 'an invalid action never changes the state');
      assert.equal(JSON.stringify(state), frozen);
    } else {
      const next = step.state;
      assert.equal(next.cells.length, 9);
      const xs = next.cells.filter((c) => c === 'x').length;
      const os = next.cells.filter((c) => c === 'o').length;
      assert.ok(xs === os || xs === os + 1, `counts x=${xs} o=${os}`);
      assert.equal(next.moves.length, xs + os);
      assert.equal(next.cells[action.index], next.turn === 'x' ? 'o' : 'x', 'the placed mark belongs to the previous turn');
      const won = tttWinner(next.cells);
      assert.equal(next.winner, won ? won.mark : null);
      if (next.winner) {
        assert.ok(tttWinner(next.cells), 'a winner always has a line');
        assert.equal(ticTacToe.outcome(next).result, next.mode === 'vs-ai' && next.winner === 'o' ? 'lose' : 'win');
      } else if (isFullBoard(next.cells)) {
        assert.equal(ticTacToe.outcome(next).result, 'draw');
      } else {
        assert.equal(ticTacToe.outcome(next), null);
      }
      state = next;
    }
    if (ticTacToe.outcome(state)) {
      if (state.winner) seenWins += 1;
      else seenDraws += 1;
      state = newState(rng.chance(0.5) ? 'hotseat' : 'solo');
      games += 1;
      before.clear();
    }
  }
  assert.ok(games > 50, `expected many complete games, got ${games}`);
  assert.ok(seenWins > 0, 'fuzz reaches winning games');
  assert.ok(seenDraws + seenWins > 50, `terminal games ${seenDraws + seenWins}`);
  assert.equal(steps, 2000);
});

const isFullBoard = (cells) => cells.every((c) => c !== '');

test('hit → action: a board/cell hit maps to place, everything else is null', async () => {
  const { tttHitToAction } = await import('../../src/index.ts');
  assert.deepEqual(tttHitToAction({ kind: 'board', x: 2, y: 1 }), { kind: 'place', index: 5 });
  assert.deepEqual(tttHitToAction({ kind: 'cell', index: 7 }), { kind: 'place', index: 7 });
  assert.equal(tttHitToAction({ kind: 'board', x: 3, y: 0 }), null, 'x is outside the 3x3 grid');
  assert.equal(tttHitToAction({ kind: 'board', x: 0, y: 3 }), null);
  assert.equal(tttHitToAction({ kind: 'hud', index: 1 }), null);
  assert.equal(tttHitToAction({ kind: 'cell', index: 9 }), null);
});
