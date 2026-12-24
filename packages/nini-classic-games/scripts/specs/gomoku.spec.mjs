#!/usr/bin/env node
/**
 * C100-102 五子棋 / Gomoku spec test: rule assertions, illegal actions, AI,
 * hint, replay round-trip, a 2000-step fuzz and the shared suite checks.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  GM_CELLS,
  GM_SIZE,
  gmBestMove,
  gmEmptyCells,
  gmHitToAction,
  gmReplay,
  gmRun,
  gomoku,
} from '../../src/index.ts';
import { jsonClone, runSpecSuite } from './_harness.mjs';

const newState = (mode = 'solo', difficulty = 1) => gomoku.create(0, { mode, difficulty });
const place = (x, y) => ({ kind: 'place', x, y });
const at = (i) => place(i % GM_SIZE, Math.floor(i / GM_SIZE));
const cell = (x, y) => y * GM_SIZE + x;

/** Play cell indices through `reduce`, asserting every step is legal. */
const play = (cells, state = newState()) => {
  let s = state;
  for (const i of cells) {
    const step = gomoku.reduce(s, at(i), {});
    assert.equal(step.invalid, undefined, `move ${i} should be legal`);
    s = step.state;
  }
  return s;
};

/** White filler stones for `blackWins`: bottom row, spaced out, no five. */
const FILLER = [210, 212, 214, 216, 218];

/** Black places `targets`, white answers with FILLER, black moves last. */
const blackWins = (targets, state = newState()) => {
  const seq = [];
  targets.forEach((t, i) => {
    seq.push(t);
    if (i < targets.length - 1) seq.push(FILLER[i]);
  });
  return play(seq, state);
};

/** A state with the given stones pre-placed and `turn` to move. */
const withBoard = (stones, turn, mode = 'solo', difficulty = 2) => {
  const s = newState(mode, difficulty);
  const cells = Array.from({ length: GM_CELLS }, () => '');
  for (const [i, mark] of stones) cells[i] = mark;
  s.cells = cells;
  s.turn = turn;
  s.moves = [];
  return s;
};

const sorted = (a) => [...a].sort((x, y) => x - y);

test('create: 225 empty cells, black to move, no outcome yet', () => {
  const s = newState('vs-ai', 2);
  assert.equal(s.cells.length, GM_CELLS);
  assert.ok(s.cells.every((v) => v === ''));
  assert.equal(s.turn, 'b');
  assert.equal(s.winner, null);
  assert.equal(s.winLine, null);
  assert.deepEqual(s.moves, []);
  assert.equal(s.mode, 'vs-ai');
  assert.equal(s.difficulty, 2);
  assert.equal(gomoku.outcome(s), null);
  assert.equal(gomoku.meta.family, 'board');
  assert.equal(gomoku.meta.players, 2);
  assert.deepEqual(jsonClone(gomoku.create(7, { mode: 'hotseat', difficulty: 1 })), gomoku.create(7, { mode: 'hotseat', difficulty: 1 }));
});

test('place: marks the cell, flips the turn, logs the move and emits an event', () => {
  const s0 = newState();
  const step = gomoku.reduce(s0, place(7, 7), {});
  assert.equal(step.invalid, undefined);
  assert.equal(step.state.cells[cell(7, 7)], 'b');
  assert.equal(step.state.turn, 'w');
  assert.deepEqual(step.state.moves, [cell(7, 7)]);
  assert.deepEqual(step.events, [{ kind: 'place', index: cell(7, 7), mark: 'b' }]);
  assert.equal(s0.cells[cell(7, 7)], '', 'reduce must not mutate its input');
  const after = gomoku.reduce(step.state, place(0, 0), {}).state;
  assert.equal(after.cells[0], 'w');
  assert.equal(after.turn, 'b');
  assert.deepEqual(after.moves, [cell(7, 7), 0]);
});

test('illegal: occupied cell, out of grid, wrong kind, non-integer and post-win moves', () => {
  const s = play([112]);
  for (const bad of [place(7, 7), place(-1, 0), place(0, GM_SIZE), place(GM_SIZE, 0), place(1.5, 2), place(NaN, 0), { kind: 'undo' }, { kind: 'place' }, null]) {
    const step = gomoku.reduce(s, bad, {});
    assert.equal(step.invalid, true, `expected ${JSON.stringify(bad)} to be invalid`);
    assert.equal(step.state, s, 'an invalid action returns the state unchanged');
  }
  const won = blackWins([47, 48, 49, 50, 51]);
  assert.equal(won.winner, 'b');
  assert.equal(gomoku.reduce(won, place(10, 10), {}).invalid, true);
});

test('win: five horizontally, vertically and on both diagonals', () => {
  const horizontal = blackWins([cell(2, 3), cell(3, 3), cell(4, 3), cell(5, 3), cell(6, 3)]);
  assert.equal(horizontal.winner, 'b');
  assert.deepEqual(horizontal.winLine, [47, 48, 49, 50, 51]);
  assert.equal(horizontal.turn, 'w', 'the turn flips once more after the winning move');

  const vertical = blackWins([cell(2, 2), cell(2, 3), cell(2, 4), cell(2, 5), cell(2, 6)]);
  assert.equal(vertical.winner, 'b');
  assert.deepEqual(vertical.winLine, [32, 47, 62, 77, 92]);

  const diag = blackWins([cell(0, 0), cell(1, 1), cell(2, 2), cell(3, 3), cell(4, 4)]);
  assert.equal(diag.winner, 'b');
  assert.deepEqual(diag.winLine, [0, 16, 32, 48, 64]);

  const anti = blackWins([cell(4, 0), cell(3, 1), cell(2, 2), cell(1, 3), cell(0, 4)]);
  assert.equal(anti.winner, 'b');
  assert.deepEqual(anti.winLine, [4, 18, 32, 46, 60]);

  // White wins too: the winning stone is white's fifth.
  const white = play([0, cell(5, 10), 2, cell(6, 10), 4, cell(7, 10), 6, cell(8, 10), 8, cell(9, 10)]);
  assert.equal(white.winner, 'w');
  assert.deepEqual(white.winLine, [155, 156, 157, 158, 159]);
});

test('win: four is not enough; a run of six wins and reports all six stones', () => {
  const four = blackWins([cell(0, 5), cell(1, 5), cell(2, 5), cell(3, 5)]);
  assert.equal(four.winner, null);
  assert.equal(gomoku.outcome(four), null);
  assert.equal(gmRun(four.cells, 0, 5, 'b'), null);

  // The middle stone (3,0) lands last: no five exists before it, then six in a row.
  const six = blackWins([cell(0, 0), cell(1, 0), cell(2, 0), cell(4, 0), cell(5, 0), cell(3, 0)]);
  assert.equal(six.winner, 'b');
  assert.equal(six.winLine.length, 6);
  assert.deepEqual(six.winLine, [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(gmRun(six.cells, 3, 0, 'b'), [0, 1, 2, 3, 4, 5]);
  assert.equal(gmRun(six.cells, 3, 0, 'w'), null);
});

test('outcome: solo win, vs-ai win/lose, and a full board with no five is a draw', () => {
  const win = [cell(0, 0), cell(1, 0), cell(2, 0), cell(3, 0), cell(4, 0)];
  assert.equal(gomoku.outcome(blackWins(win)).result, 'win');
  assert.equal(gomoku.outcome(blackWins(win, newState('vs-ai', 2))).result, 'win', 'black is the human');

  // White (the AI side) completes five on row 13 while black plays elsewhere.
  const lost = play([0, 200, 2, 201, 4, 202, 6, 203, 8, 204], newState('vs-ai', 2));
  assert.equal(lost.winner, 'w');
  assert.equal(gomoku.outcome(lost).result, 'lose');
  assert.equal(gomoku.outcome(lost).score, 0);

  // Checkerboard fill: no two same-coloured stones are adjacent, so no five.
  const full = withBoard(
    Array.from({ length: GM_CELLS }, (_, i) => {
      const x = i % GM_SIZE;
      const y = Math.floor(i / GM_SIZE);
      return [i, (x + y) % 2 === 0 ? 'b' : 'w'];
    }),
    'b',
  );
  assert.equal(gmEmptyCells(full.cells).length, 0);
  assert.equal(full.winner, null);
  assert.deepEqual(gomoku.outcome(full), { result: 'draw', score: 50 });
  assert.equal(gomoku.reduce(full, place(0, 0), {}).invalid, true);
});

test('view: a 15x15 grid with palette-keyed stones and the win line highlighted', () => {
  const v = gomoku.view(play([cell(7, 7), cell(0, 0)]));
  assert.equal(v.kind, 'grid');
  assert.equal(v.cols, GM_SIZE);
  assert.equal(v.rows, GM_SIZE);
  assert.equal(v.cells.length, GM_CELLS);
  assert.equal(v.cells[cell(7, 7)].color, 'pieceA');
  assert.equal(v.cells[0].color, 'pieceB');
  assert.equal(v.cells[cell(7, 7)].text, '●');
  assert.equal(v.cells[0].text, '○');
  assert.equal(v.cells[1].text, '');
  assert.equal(v.cells[1].state, 'empty');
  assert.deepEqual(v.cursor, { x: 0, y: 0 }, 'the cursor sits on the last move');
  assert.deepEqual(v.highlight, []);

  const won = blackWins([cell(2, 3), cell(3, 3), cell(4, 3), cell(5, 3), cell(6, 3)]);
  const wv = gomoku.view(won);
  assert.deepEqual(wv.highlight, [47, 48, 49, 50, 51]);
  assert.ok(wv.cells[47].selected && wv.cells[51].selected, 'winning stones are selected');
  assert.equal(wv.cells[46].selected, undefined);
  assert.deepEqual(jsonClone(wv), wv, 'the view is JSON round-trippable');
});

test('hit: pointer hits map to placement actions and garbage is rejected', () => {
  assert.deepEqual(gmHitToAction({ kind: 'grid', x: 3, y: 4 }), place(3, 4));
  assert.deepEqual(gmHitToAction({ kind: 'cell', index: cell(1, 2) }), place(1, 2));
  assert.equal(gmHitToAction({ kind: 'grid', x: -1, y: 0 }), null);
  assert.equal(gmHitToAction({ kind: 'grid', x: GM_SIZE, y: 0 }), null);
  assert.equal(gmHitToAction({ kind: 'cell', index: GM_CELLS }), null);
  assert.equal(gmHitToAction({ kind: 'nope' }), null);
});

test('ai: takes the immediate win, blocks a four, and never plays an occupied cell', () => {
  const open = newState('vs-ai', 3);
  assert.equal(gomoku.ai(open, 3, 1), null, 'black to move: the AI has no move');

  // White to move with four in a row: it completes its own five.
  const winNow = withBoard([[200, 'w'], [201, 'w'], [202, 'w'], [203, 'w']], 'w', 'vs-ai', 3);
  const wMove = gomoku.ai(winNow, 3, 1);
  assert.ok(wMove && wMove.kind === 'place');
  const wStep = gomoku.reduce(winNow, wMove, {});
  assert.equal(wStep.state.winner, 'w', 'the AI finishes a five when it has one');

  // Black threatens 200..203; white has no five of its own → block an end.
  const mustBlock = withBoard([[200, 'b'], [201, 'b'], [202, 'b'], [203, 'b']], 'w', 'vs-ai', 3);
  const bMove = gomoku.ai(mustBlock, 3, 1);
  assert.ok(bMove && [199, 204].includes(bMove.y * GM_SIZE + bMove.x), `blocks at an end, got ${JSON.stringify(bMove)}`);
  assert.equal(mustBlock.cells[bMove.y * GM_SIZE + bMove.x], '', 'never plays an occupied cell');

  // Win beats block: white's own four on row 13 while black threatens on row 2.
  const both = withBoard(
    [[200, 'w'], [201, 'w'], [202, 'w'], [203, 'w'], [30, 'b'], [31, 'b'], [32, 'b'], [33, 'b']],
    'w',
    'vs-ai',
    3,
  );
  const best = gomoku.ai(both, 3, 1);
  assert.equal(gomoku.reduce(both, best, {}).state.winner, 'w', 'a win now beats blocking');

  // Easy (level 1) returns a legal move for every seed; a finished board yields null.
  const mid = withBoard([[112, 'b'], [0, 'w']], 'w', 'vs-ai', 1);
  for (let seed = 1; seed <= 12; seed += 1) {
    const move = gomoku.ai(mid, (seed % 3) + 1, seed);
    assert.ok(move && mid.cells[move.y * GM_SIZE + move.x] === '', `seed ${seed}: legal move`);
  }
  assert.equal(gomoku.ai(blackWins([47, 48, 49, 50, 51], newState('vs-ai', 3)), 3, 1), null);
});

test('hint: suggests a legal move and falls back to the best threat', () => {
  const s = blackWins([cell(0, 0), cell(1, 0), cell(2, 0), cell(3, 0)]);
  assert.equal(s.turn, 'w');
  const h = gomoku.hint(s);
  assert.ok(h && s.cells[h.y * GM_SIZE + h.x] === '', 'the hint is an empty cell');
  assert.equal(gomoku.reduce(s, h, {}).invalid, undefined, 'the hint is always a legal action');
  assert.equal(gomoku.hint(blackWins([47, 48, 49, 50, 51])), null, 'no hint on a finished game');

  const opening = gomoku.hint(newState());
  assert.ok(opening && opening.kind === 'place');
  assert.equal(gmBestMove(Array(GM_CELLS).fill('b'), 'b', 1, 1), null, 'a full board has no move');
});

test('replay: gmReplay rebuilds the same state from the move log', () => {
  const moves = [cell(7, 7), cell(7, 8), cell(8, 7), cell(6, 7), cell(9, 7)];
  const s = play(moves);
  const r = gmReplay(moves, { mode: 'solo', difficulty: 1 });
  assert.deepEqual(jsonClone(r), jsonClone(s));
  assert.equal(gmReplay([], {}).cells.length, GM_CELLS);
  // An illegal move stops the replay at the last legal state.
  const stopped = gmReplay([cell(7, 7), cell(7, 7), cell(0, 0)], { mode: 'solo' });
  assert.deepEqual(stopped.moves, [cell(7, 7)]);
});

test('fuzz / determinism / replay: shared 2000-step suite', () => {
  const pick = (state, rng) => {
    const free = gmEmptyCells(state.cells);
    if (free.length === 0) return null;
    // Bias early moves towards the centre so the fuzz reaches wins as well.
    let index;
    if (state.moves.length < 12) {
      const near = free.filter((c) => Math.abs((c % GM_SIZE) - 7) <= 3 && Math.abs(Math.floor(c / GM_SIZE) - 7) <= 3);
      const pool = near.length > 0 ? near : free;
      index = pool[rng.int(pool.length)];
    } else {
      index = free[rng.int(free.length)];
    }
    return place(index % GM_SIZE, Math.floor(index / GM_SIZE));
  };
  const res = runSpecSuite({
    spec: gomoku,
    id: 'gomoku',
    family: 'board',
    opts: { mode: 'solo', difficulty: 2 },
    pick,
    replay: (log, o) => gmReplay(log.map((a) => a.y * GM_SIZE + a.x), { mode: o.mode, difficulty: o.difficulty }),
  });
  assert.ok(res.committed >= 9, 'the fuzz played a real game');
});
