#!/usr/bin/env node
/**
 * C100-115 石头剪刀布 / Rock Paper Scissors spec test: the cyclic counters, the
 * player-trend read the AI counters, first-to-two with replayed draws, the
 * difficulty counter rates over the state-carried LCG, invalid plays, the
 * choice/round view, pointer hits, replay/hash round-trips and the shared
 * 2000-step fuzz suite.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  RPS_LABELS,
  RPS_MAX_PLAYS,
  RPS_MAX_ROUNDS,
  RPS_MOVES,
  RPS_TARGET,
  rockPaperScissors,
  rpsAiPick,
  rpsCounter,
  rpsCreate,
  rpsHitToAction,
  rpsJudge,
  rpsNextRng,
  rpsOutcome,
  rpsReduce,
  rpsReplay,
  rpsTrend,
  rpsView,
} from '../../src/index.ts';
import { hashState } from '../../src/kernel/hash.ts';
import { jsonClone, runSpecSuite } from './_harness.mjs';

const newState = (seed = 5, difficulty = 1) => rockPaperScissors.create(seed, { mode: 'solo', difficulty });

/** Play one round and return the new state, asserting the play is legal. */
const play = (state, move) => {
  const step = rpsReduce(state, { kind: 'play', move });
  assert.equal(step.invalid, undefined, `playing ${move} should be legal`);
  return step;
};

/** The move that beats `ai` (so `me` wins the round). */
const beats = (ai) => rpsCounter(ai);
/** The move `ai` beats (so `me` loses the round). */
const losesTo = (ai) => rpsCounter(rpsCounter(ai));

// ------------------------------------------------------------------- create

test('create: a clean playing state with the LCG seeded from the run seed', () => {
  const s = newState(9, 2);
  assert.deepEqual(jsonClone(s), {
    seed: 9,
    mode: 'solo',
    difficulty: 2,
    rng: 9,
    rounds: [],
    wins: 0,
    loses: 0,
    draws: 0,
    status: 'playing',
  });
  assert.deepEqual(newState(9, 2), s, 'the same seed builds the same state');
  assert.equal(rpsCreate(9).difficulty, 1, 'difficulty defaults to 1');
  assert.equal(rpsOutcome(s), null, 'a fresh match has no outcome');
  assert.equal(rockPaperScissors.meta.id, 'rock-paper-scissors');
  assert.equal(rockPaperScissors.meta.family, 'casual');
  assert.equal(rockPaperScissors.meta.players, 1);
  assert.equal(RPS_MOVES.length, 3);
  assert.equal(RPS_TARGET, 2);
  assert.equal(RPS_MAX_ROUNDS, 3);
});

// ------------------------------------------------------------------- judge

test('judge: rock-paper-scissors cycles, draws only on equal moves', () => {
  assert.equal(rpsCounter('rock'), 'paper');
  assert.equal(rpsCounter('paper'), 'scissors');
  assert.equal(rpsCounter('scissors'), 'rock');
  assert.equal(rpsCounter(rpsCounter(rpsCounter('rock'))), 'rock', 'the counter has order three');
  for (const me of RPS_MOVES) {
    assert.equal(rpsJudge(me, me), 'draw');
    expectWinLose(rpsJudge(me, rpsCounter(me)), 'lose');
    expectWinLose(rpsJudge(me, rpsCounter(rpsCounter(me))), 'win');
  }
  // exactly three winning and three losing pairings out of the nine
  let wins = 0;
  let loses = 0;
  let draws = 0;
  for (const me of RPS_MOVES) {
    for (const ai of RPS_MOVES) {
      const r = rpsJudge(me, ai);
      if (r === 'win') wins += 1;
      else if (r === 'lose') loses += 1;
      else draws += 1;
      if (r === 'win') assert.equal(rpsJudge(ai, me), 'lose', 'the judge is antisymmetric');
      if (r === 'lose') assert.equal(rpsJudge(ai, me), 'win');
    }
  }
  assert.equal(wins, 3);
  assert.equal(loses, 3);
  assert.equal(draws, 3);
});

function expectWinLose(actual, want) {
  assert.equal(actual, want);
}

// ------------------------------------------------------------------- trend

test('trend: the move the player repeats most, or null on an empty log or a tie', () => {
  const round = (me) => ({ me, ai: 'rock', result: 'draw' });
  assert.equal(rpsTrend([]), null);
  assert.equal(rpsTrend([round('rock')]), 'rock');
  assert.equal(rpsTrend([round('paper'), round('paper')]), 'paper');
  assert.equal(rpsTrend([round('rock'), round('paper')]), null, 'a one-one tie reads as no trend');
  assert.equal(rpsTrend([round('rock'), round('paper'), round('rock')]), 'rock');
  assert.equal(
    rpsTrend([round('scissors'), round('scissors'), round('rock'), round('paper')]),
    'scissors',
    'a plurality still reads as a trend',
  );
});

// ------------------------------------------------------------------ aiPick

test('aiPick: the draw is a pure function of (rng, difficulty, trend)', () => {
  for (let seed = 0; seed < 30; seed += 1) {
    const s0 = newState(seed, 1);
    // Round one has no trend yet, so every difficulty plays the raw LCG draw.
    const r1 = rpsNextRng(s0.rng);
    const r2 = rpsNextRng(r1);
    const expected = RPS_MOVES[r2 % 3];
    const picked = rpsAiPick(s0);
    assert.equal(picked.move, expected, `seed ${seed} first play is the LCG draw`);
    assert.equal(picked.rng, r2, 'the rng advances twice per play');
    assert.ok(RPS_MOVES.includes(picked.move));
  }
  // With a known trend, difficulty 1 never counters it, 2 counters on r1 % 2 !== 0,
  // 3 counters on r1 % 4 !== 0 — three quarters of the time.
  const trended = (difficulty, seed) => ({
    ...newState(seed, difficulty),
    rounds: [
      { me: 'rock', ai: 'paper', result: 'lose' },
      { me: 'rock', ai: 'scissors', result: 'win' },
    ],
  });
  let counters3 = 0;
  for (let seed = 0; seed < 40; seed += 1) {
    const raw = rpsNextRng(rpsNextRng(seed) === 0 ? 0 : ((seed) >>> 0));
    void raw;
    const r1 = rpsNextRng(seed >>> 0);
    const r2 = rpsNextRng(r1);
    const random = RPS_MOVES[r2 % 3];

    const easy = rpsAiPick(trended(1, seed));
    assert.equal(easy.move, random, 'difficulty 1 ignores the trend');
    assert.equal(easy.rng, r2);

    const mid = rpsAiPick(trended(2, seed));
    assert.equal(mid.move, r1 % 2 !== 0 ? 'paper' : random, 'difficulty 2 counters half the time');
    assert.equal(mid.rng, r2);

    const hard = rpsAiPick(trended(3, seed));
    const want = r1 % 4 !== 0 ? 'paper' : random;
    assert.equal(hard.move, want, 'difficulty 3 counters on r1 % 4 !== 0');
    assert.equal(hard.rng, r2);
    if (r1 % 4 !== 0) counters3 += 1;
  }
  assert.ok(counters3 > 20, `difficulty 3 should counter most of the time, got ${counters3}/40`);
});

// -------------------------------------------------------------------- play

test('play: a round records both moves, advances the rng and emits one round event', () => {
  const s0 = newState(11, 1);
  const ai = rpsAiPick(s0);
  const step = play(s0, beats(ai.move));
  assert.equal(step.state.rounds.length, 1);
  assert.deepEqual(step.state.rounds[0], { me: beats(ai.move), ai: ai.move, result: 'win' });
  assert.equal(step.state.wins, 1);
  assert.equal(step.state.loses, 0);
  assert.equal(step.state.draws, 0);
  assert.equal(step.state.rng, ai.rng, 'the rng carries over from the AI pick');
  assert.equal(step.state.status, 'playing', 'one win is not the match');
  assert.deepEqual(step.events, [{ kind: 'round', me: beats(ai.move), ai: ai.move, result: 'win' }]);
  // nothing in the input state was mutated
  assert.equal(s0.rounds.length, 0);
  assert.equal(s0.rng, 11);
});

test('a drawn round is replayed: it bumps only the draw counter', () => {
  let st = newState(3, 1);
  const ai = rpsAiPick(st);
  const step = play(st, ai.move);
  assert.deepEqual(step.state.rounds[0], { me: ai.move, ai: ai.move, result: 'draw' });
  assert.equal(step.events.length, 1, 'a draw emits no win/lose event');
  assert.equal(step.state.draws, 1);
  assert.equal(step.state.wins, 0);
  assert.equal(step.state.loses, 0);
  assert.equal(step.state.status, 'playing', 'a draw never ends the match');
  st = step.state;
  assert.equal(rpsOutcome(st), null);
});

// -------------------------------------------------------------- win / lose

test('win: first to two wins takes the match, a draw in between costs 10 points', () => {
  let st = newState(21, 1);
  // round 1: a draw (replayed), then two wins
  const d = play(st, rpsAiPick(st).move);
  assert.equal(d.state.status, 'playing');
  st = d.state;
  const w1 = play(st, beats(rpsAiPick(st).move));
  assert.equal(w1.state.status, 'playing');
  st = w1.state;
  const w2 = play(st, beats(rpsAiPick(st).move));
  assert.equal(w2.state.status, 'won');
  assert.equal(w2.state.wins, 2);
  assert.equal(w2.state.draws, 1);
  assert.equal(w2.state.rounds.length, 3);
  assert.deepEqual(w2.events.map((e) => e.kind), ['round', 'win']);
  const out = rpsOutcome(w2.state);
  assert.deepEqual(out, { result: 'win', score: 300 - 2 * 40 - 1 * 10, detail: '2:0' });
  assert.equal(out.score, 210);
});

test('lose: two losses end the match with a zero score and the 0:2 detail', () => {
  let st = newState(13, 1);
  const l1 = play(st, losesTo(rpsAiPick(st).move));
  assert.equal(l1.state.status, 'playing');
  st = l1.state;
  const l2 = play(st, losesTo(rpsAiPick(st).move));
  assert.equal(l2.state.status, 'lost');
  assert.equal(l2.state.loses, 2);
  assert.equal(l2.state.wins, 0);
  assert.deepEqual(l2.events.map((e) => e.kind), ['round', 'lose']);
  assert.deepEqual(rpsOutcome(l2.state), { result: 'lose', score: 0, detail: '0:2' });
});

test('the win score falls by 40 per decided round and 10 per draw, floored at 60', () => {
  const state = {
    ...newState(2, 1),
    wins: 2,
    loses: 1,
    draws: 9,
    status: 'won',
    rounds: [],
  };
  // 2 wins + 1 loss + 9 draws is a full 12-play match: 300 - 3*40 - 9*10 = 90.
  assert.equal(rpsOutcome(state).score, 90);
  assert.equal(rpsOutcome({ ...state, wins: 2, loses: 0, draws: 0 }).score, 220);
  // the floor itself: an artificially longer match cannot score below 60
  assert.equal(rpsOutcome({ ...state, draws: 20 }).score, 60);
});

// ----------------------------------------------------------------- invalid

test('invalid: a finished match, an unknown move and the play cap are refused without change', () => {
  let st = newState(4, 1);
  st = play(st, beats(rpsAiPick(st).move)).state;
  st = play(st, beats(rpsAiPick(st).move)).state;
  assert.equal(st.status, 'won');
  for (const move of RPS_MOVES) {
    const step = rpsReduce(st, { kind: 'play', move });
    assert.equal(step.invalid, true, 'no play after the match is decided');
    assert.equal(step.state, st, 'an invalid play returns the very same state');
    assert.deepEqual(step.events, []);
  }
  const fresh = newState(4, 1);
  assert.equal(rpsReduce(fresh, { kind: 'play', move: 'lizard' }).invalid, true);
  assert.equal(rpsReduce(fresh, { kind: 'play' }).invalid, true);
  assert.equal(rpsReduce(fresh, { kind: 'bogus' }).invalid, true);
  const long = { ...fresh, rounds: new Array(RPS_MAX_PLAYS).fill({ me: 'rock', ai: 'rock', result: 'draw' }), draws: RPS_MAX_PLAYS };
  assert.equal(rpsReduce(long, { kind: 'play', move: 'rock' }).invalid, true, 'the safety cap stops a runaway draw game');
  assert.equal(rpsReduce(long, { kind: 'restart' }).invalid, undefined, 'restart is still allowed');
});

test('restart: a fresh match from the same seed and difficulty, from any status', () => {
  let st = newState(17, 2);
  st = play(st, beats(rpsAiPick(st).move)).state;
  st = play(st, beats(rpsAiPick(st).move)).state;
  assert.equal(st.status, 'won');
  const restarted = rpsReduce(st, { kind: 'restart' });
  assert.equal(restarted.invalid, undefined);
  assert.deepEqual(jsonClone(restarted.state), newState(17, 2));
  assert.deepEqual(restarted.events, [{ kind: 'restart' }]);
  assert.equal(rpsOutcome(restarted.state), null);
  // restart works mid-match too, and replaces the state instead of mutating it
  const mid = play(newState(17, 2), 'rock').state;
  assert.equal(mid.rounds.length, 1);
  assert.equal(rpsReduce(mid, { kind: 'restart' }).state.rounds.length, 0);
  assert.equal(mid.rounds.length, 1);
});

// ------------------------------------------------------------ view & hits

test('view: a choice row over the played rounds, with the result colours and a cursor', () => {
  const s0 = newState(6, 1);
  const empty = rpsView(s0);
  assert.equal(empty.kind, 'grid');
  assert.equal(empty.cols, 3);
  assert.equal(empty.rows, 1 + RPS_MAX_ROUNDS);
  assert.equal(empty.cells.length, 3 * empty.rows);
  for (let c = 0; c < 3; c += 1) {
    assert.equal(empty.cells[c].text, RPS_LABELS[RPS_MOVES[c]]);
    assert.equal(empty.cells[c].state, 'choice');
    assert.equal(empty.cells[c].color, 'accent');
  }
  assert.ok(empty.cells.slice(3).every((cell) => cell.state === 'empty' && cell.text === ''));
  assert.deepEqual(empty.cursor, { x: 1, y: 0 }, 'the cursor rests on the choice row');
  assert.deepEqual(jsonClone(empty), empty, 'view must be JSON round-trippable');

  // a win, a loss and a draw, each rendered in its own colour
  let st = play(s0, beats(rpsAiPick(s0).move)).state;
  st = play(st, losesTo(rpsAiPick(st).move)).state;
  const drawn = rpsAiPick(st).move;
  st = play(st, drawn).state;
  const v = rpsView(st);
  assert.equal(v.rows, 1 + 3);
  assert.deepEqual(v.cells.slice(3, 6), [
    { text: RPS_LABELS[st.rounds[0].me], state: 'played' },
    { text: RPS_LABELS[st.rounds[0].ai], state: 'ai' },
    { text: '胜', state: 'win', color: 'ok' },
  ]);
  assert.deepEqual(v.cells.slice(6, 9), [
    { text: RPS_LABELS[st.rounds[1].me], state: 'played' },
    { text: RPS_LABELS[st.rounds[1].ai], state: 'ai' },
    { text: '负', state: 'lose', color: 'danger' },
  ]);
  assert.deepEqual(v.cells.slice(9, 12), [
    { text: RPS_LABELS[st.rounds[2].me], state: 'selected' },
    { text: RPS_LABELS[st.rounds[2].ai], state: 'ai' },
    { text: '平', state: 'draw', color: 'textDim' },
  ]);
  assert.deepEqual(v.cursor, { x: 1, y: 0 }, 'still playing after 1:1 and a draw');
  assert.deepEqual(jsonClone(v), v);

  // the deciding round flips the match to won and drops the cursor
  const won = play(st, beats(rpsAiPick(st).move)).state;
  assert.equal(won.status, 'won');
  const wv = rpsView(won);
  assert.equal(wv.rows, 1 + 4, 'the grid grows with the rounds');
  assert.deepEqual(wv.cells[14], { text: '胜', state: 'win', color: 'ok' });
  assert.equal(wv.cursor, undefined, 'no cursor once the match is over');
  assert.deepEqual(jsonClone(wv), wv);
  assert.deepEqual(rpsView(won), wv, 'the view is a pure function of the state');
});

test('hitToAction: only the three choice cells (row 0) become a play', () => {
  assert.deepEqual(rpsHitToAction({ kind: 'cell', index: 0 }), { kind: 'play', move: 'rock' });
  assert.deepEqual(rpsHitToAction({ kind: 'cell', index: 1 }), { kind: 'play', move: 'paper' });
  assert.deepEqual(rpsHitToAction({ kind: 'cell', index: 2 }), { kind: 'play', move: 'scissors' });
  assert.deepEqual(rpsHitToAction({ kind: 'cell', x: 2, y: 0 }), { kind: 'play', move: 'scissors' });
  assert.equal(rpsHitToAction({ kind: 'cell', index: 3 }), null, 'round rows are not buttons');
  assert.equal(rpsHitToAction({ kind: 'cell', x: 0, y: 1 }), null);
  assert.equal(rpsHitToAction({ kind: 'cell', index: -1 }), null);
  assert.equal(rpsHitToAction({ kind: 'cell', index: 1.5 }), null);
  assert.equal(rpsHitToAction({ kind: 'hud', index: 0 }), null);
  // a hit turns into a legal move that the reducer accepts
  const action = rpsHitToAction({ kind: 'cell', index: 1 });
  assert.deepEqual(play(newState(1, 1), action.move).state.rounds[0].me, 'paper');
});

// --------------------------------------------------------- replay and hash

test('replay: the action log rebuilds the same state, and create has no hidden randomness', () => {
  const log = [
    { kind: 'play', move: 'rock' },
    { kind: 'play', move: 'paper' },
    { kind: 'play', move: 'scissors' },
    { kind: 'play', move: 'paper' },
  ];
  let direct = newState(8, 2);
  for (const act of log) {
    const step = rpsReduce(direct, act);
    if (!step.invalid) direct = step.state;
  }
  assert.ok(direct.rounds.length >= 2, 'the log should have played at least two deciding rounds');
  const replayed = rpsReplay(log, { seed: 8, mode: 'solo', difficulty: 2 });
  assert.deepEqual(jsonClone(replayed), jsonClone(direct));
  assert.equal(hashState(replayed), hashState(direct));
  assert.equal(rpsReplay([], { seed: 8, difficulty: 2 }).rng, 8);
  assert.equal(hashState(rpsCreate(8, { mode: 'solo', difficulty: 2 })), hashState(rockPaperScissors.create(8, { mode: 'solo', difficulty: 2 })));
  assert.deepEqual(jsonClone(rpsReplay([], { seed: 8 })), jsonClone(rpsCreate(8)), 'the replay defaults match create defaults');
  // a different seed deals a different match
  assert.notEqual(hashState(rpsReplay(log, { seed: 8, difficulty: 2 })), hashState(rpsReplay(log, { seed: 80, difficulty: 2 })));
  assert.equal(hashState(direct), hashState(jsonClone(direct)), 'the state hashes as plain JSON');
});

// -------------------------------------------------------------------- fuzz

test('fuzz / determinism / replay: shared 2000-step suite', () => {
  const pick = (state, rng) => {
    if (state.status !== 'playing') return null;
    const roll = rng.int(10);
    if (roll === 0) return { kind: 'restart' };
    if (roll === 1) return { kind: 'play', move: 'lizard' };
    return { kind: 'play', move: RPS_MOVES[rng.int(3)] };
  };
  const res = runSpecSuite({
    spec: rockPaperScissors,
    replay: (log, opts) => rpsReplay(log, opts),
    family: 'casual',
    id: 'rock-paper-scissors',
    pick,
  });
  assert.ok(res.committed > 0, 'the fuzz must drive at least one action through');
  assert.ok(RPS_TARGET * 2 >= 2, 'the match target is reachable');
  assert.ok(RPS_MAX_PLAYS >= RPS_TARGET * 3, 'the play cap leaves room for draws');
});
