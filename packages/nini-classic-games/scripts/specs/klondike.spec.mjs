#!/usr/bin/env node
/**
 * C100-104 接龙 / Klondike spec test: the deal, drawing and recycling, stacking
 * rules, face-down flips, foundation order, win detection, illegal actions,
 * hint, replay and the shared 2000-step fuzz suite.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  KL_ORDER,
  KL_RANKS,
  KL_SUITS,
  klCanFound,
  klCanStack,
  klCandidates,
  klDrawCount,
  klIsRed,
  klRank,
  klReplay,
  klSuit,
  klondike,
  klTableauRunLen,
} from '../../src/index.ts';
import { jsonClone, runSpecSuite } from './_harness.mjs';

const SEED = 20261223;
const SOLO = { mode: 'solo', difficulty: 2 };

/** Card id: suit 0..3 × 13 + rank 0..12 (0 = ace, 12 = king). */
const card = (suit, rank) => suit * 13 + rank;
const SPADE = 0;
const HEART = 1;
const DIAMOND = 2;
const CLUB = 3;
const name = (c) => `${KL_RANKS[klRank(c)]}${KL_SUITS[klSuit(c)]}`;

const newState = (difficulty = 2) => klondike.create(SEED, { mode: 'solo', difficulty });

/** A hand-built state: only the fields the rule under test needs. */
const blank = (over = {}) => ({
  stock: [],
  waste: [],
  foundations: [[], [], [], []],
  tableau: [[], [], [], [], [], [], []],
  moves: 0,
  won: false,
  mode: 'solo',
  difficulty: 2,
  ...over,
});
const up = (c) => ({ c, up: true });
const down = (c) => ({ c, up: false });
const mv = (from, to, count = 1) => ({ kind: 'move', from, to, count });
const W = (index = 0) => ({ zone: 'waste', index });
const T = (index) => ({ zone: 'tableau', index });
const F = (index) => ({ zone: 'foundation', index });

const allCards = (s) => [
  ...s.stock,
  ...s.waste,
  ...s.foundations.flat(),
  ...s.tableau.flat().map((c) => c.c),
];

test('create: 52 distinct cards dealt into 7 piles, 24 in the stock', () => {
  const s = newState();
  assert.equal(allCards(s).length, KL_ORDER);
  assert.deepEqual([...allCards(s)].sort((a, b) => a - b), Array.from({ length: KL_ORDER }, (_, i) => i));
  assert.equal(s.stock.length, 24);
  assert.equal(s.waste.length, 0);
  assert.equal(s.foundations.length, 4);
  assert.ok(s.foundations.every((p) => p.length === 0));
  assert.deepEqual(
    s.tableau.map((p) => p.length),
    [1, 2, 3, 4, 5, 6, 7],
  );
  for (const pile of s.tableau) {
    assert.equal(pile[pile.length - 1].up, true, 'only the last card of a pile is face-up');
    assert.ok(pile.slice(0, -1).every((c) => c.up === false));
  }
  assert.equal(s.moves, 0);
  assert.equal(s.won, false);
  assert.equal(klondike.outcome(s), null);
  assert.deepEqual(jsonClone(newState()), s, 'the same seed deals the same cards');
  assert.notDeepEqual(jsonClone(newState(1)), s, 'the difficulty is part of the state');
  const other = klondike.create(SEED + 1, SOLO);
  assert.notDeepEqual(other.tableau, s.tableau, 'a different seed deals differently');
});

test('view: 13 piles tagged stock/waste/foundation/tableau, face-down cards hidden', () => {
  const s = newState();
  const v = klondike.view(s);
  assert.equal(v.kind, 'cards');
  assert.equal(v.piles.length, 13);
  assert.equal(v.piles[0].slot, 'stock');
  assert.equal(v.piles[0].cards.length, 24);
  assert.ok(v.piles[0].cards.every((c) => c.faceUp === false));
  assert.equal(v.piles[1].slot, 'waste');
  const tab = v.piles.filter((p) => p.slot === 'tableau');
  assert.equal(tab.length, 7);
  assert.equal(tab[0].cards[0].faceUp, true);
  assert.equal(tab[6].cards.filter((c) => c.faceUp).length, 1);
  assert.deepEqual(jsonClone(v), v);
});


test('draw: one card at difficulty 1/2, three at difficulty 3, deterministic order', () => {
  assert.equal(klDrawCount(1), 1);
  assert.equal(klDrawCount(2), 1);
  assert.equal(klDrawCount(3), 3);
  const s = newState(2);
  const top = s.stock[s.stock.length - 1];
  const step = klondike.reduce(s, { kind: 'draw' }, {});
  assert.equal(step.invalid, undefined);
  assert.equal(step.state.stock.length, 23);
  assert.deepEqual(step.state.waste, [top], 'the draw takes the top of the stock');
  assert.equal(step.state.moves, 1);
  assert.deepEqual(step.events[0], { kind: 'draw', cards: [top] });

  const hard = newState(3);
  const three = klondike.reduce(hard, { kind: 'draw' }, {});
  assert.equal(three.state.waste.length, 3);
  assert.equal(three.state.stock.length, 21);
  assert.deepEqual(three.state.waste, [...hard.stock.slice(-3)].reverse(), 'three cards come over in draw order');
  assert.deepEqual(three.events[0].cards, three.state.waste);
});

test('recycle: an empty stock turns the waste back over, oldest card first', () => {
  let s = newState(2);
  for (let i = 0; i < 24; i += 1) s = klondike.reduce(s, { kind: 'draw' }, {}).state;
  assert.equal(s.stock.length, 0);
  assert.equal(s.waste.length, 24);
  const step = klondike.reduce(s, { kind: 'draw' }, {});
  assert.equal(step.invalid, undefined);
  assert.equal(step.state.stock.length, 24);
  assert.equal(step.state.waste.length, 0);
  assert.equal(step.events[0].kind, 'recycle');
  // The first card put into the waste is on top of the recycled stock, so it is
  // drawn again at once.
  const first = s.waste[0];
  const again = klondike.reduce(step.state, { kind: 'draw' }, {});
  assert.deepEqual(again.state.waste, [first]);
  // With nothing in either pile a draw is illegal.
  const empty = blank();
  assert.equal(klondike.reduce(empty, { kind: 'draw' }, {}).invalid, true);
});

test('stacking: descending rank and alternating colour, kings on an empty pile', () => {
  assert.equal(klCanStack(card(HEART, 4), card(SPADE, 5)), true);
  assert.equal(klCanStack(card(CLUB, 4), card(DIAMOND, 5)), true);
  assert.equal(klCanStack(card(HEART, 4), card(DIAMOND, 5)), false, 'same colour cannot stack');
  assert.equal(klCanStack(card(CLUB, 4), card(SPADE, 5)), false, 'two black cards cannot stack');
  assert.equal(klCanStack(card(HEART, 6), card(SPADE, 5)), false, 'rank must go down by one');
  assert.equal(klCanStack(card(HEART, 5), card(SPADE, 5)), false);
  assert.equal(klCanStack(card(SPADE, 12), undefined), true, 'a king fills an empty pile');
  assert.equal(klCanStack(card(SPADE, 11), undefined), false);
  assert.equal(klIsRed(card(HEART, 0)), true);
  assert.equal(klIsRed(card(DIAMOND, 7)), true);
  assert.equal(klIsRed(card(SPADE, 0)), false);
  assert.equal(klIsRed(card(CLUB, 7)), false);
});

test('foundation: ace first, then the same suit in order, one card at a time', () => {
  assert.equal(klCanFound(card(SPADE, 0), []), true);
  assert.equal(klCanFound(card(SPADE, 1), []), false);
  assert.equal(klCanFound(card(SPADE, 1), [card(SPADE, 0)]), true);
  assert.equal(klCanFound(card(HEART, 1), [card(SPADE, 0)]), false, 'another suit cannot follow');
  assert.equal(klCanFound(card(SPADE, 2), [card(SPADE, 0)]), false, 'rank must go up by one');
  const s = blank({ waste: [card(HEART, 0)] });
  const step = klondike.reduce(s, mv(W(), F(1)), {});
  assert.equal(step.invalid, undefined);
  assert.deepEqual(step.state.foundations[1], [card(HEART, 0)]);
  assert.equal(step.state.waste.length, 0);
  assert.equal(step.state.moves, 1);
  assert.deepEqual(step.events[0].cards, [card(HEART, 0)]);
  // Two cards at once never go to a foundation.
  assert.equal(klondike.reduce(blank({ waste: [card(HEART, 0), card(HEART, 1)] }), mv(W(), F(0), 2), {}).invalid, true);
  // A foundation card can come back out onto a tableau pile.
  const back = blank({ foundations: [[card(SPADE, 0)], [], [], []], tableau: [[up(card(HEART, 1))], [], [], [], [], [], []] });
  const pulled = klondike.reduce(back, mv(F(0), T(0)), {});
  assert.equal(pulled.invalid, undefined);
  assert.deepEqual(pulled.state.tableau[0].map((c) => c.c), [card(HEART, 1), card(SPADE, 0)]);
  assert.equal(pulled.state.foundations[0].length, 0);
});

test('tableau: a run moves together and exposes and flips the card below it', () => {
  const s = blank({
    tableau: [
      [down(card(CLUB, 9)), up(card(SPADE, 5)), up(card(HEART, 4)), up(card(CLUB, 3))],
      [up(card(DIAMOND, 6))],
      ...Array.from({ length: 5 }, () => []),
    ],
  });
  assert.equal(klTableauRunLen(s.tableau[0]), 3);
  assert.equal(klTableauRunLen([down(card(SPADE, 5)), up(card(HEART, 4))]), 1, 'a face-down card stops the run');
  assert.equal(klTableauRunLen([up(card(SPADE, 5)), up(card(SPADE, 4))]), 1, 'same colour stops the run');
  const step = klondike.reduce(s, mv(T(0), T(1), 3), {});
  assert.equal(step.invalid, undefined);
  assert.deepEqual(step.state.tableau[0].map((c) => c.c), [card(CLUB, 9)]);
  assert.equal(step.state.tableau[0][0].up, true, 'the exposed card is flipped face-up');
  assert.deepEqual(step.state.tableau[1].map((c) => c.c), [card(DIAMOND, 6), card(SPADE, 5), card(HEART, 4), card(CLUB, 3)]);
  assert.ok(step.state.tableau[1].every((c) => c.up));
  assert.deepEqual(step.events.map((e) => e.kind), ['flip', 'move']);
  // Taking more cards than the run allows is illegal, and nothing changes.
  const bad = klondike.reduce(s, mv(T(0), T(1), 4), {});
  assert.equal(bad.invalid, true);
  assert.deepEqual(bad.state, s);
  // A non-king cannot start a pile; a king can.
  assert.equal(klondike.reduce(blank({ tableau: [[up(card(SPADE, 5))], [], ...Array.from({ length: 5 }, () => [])] }), mv(T(0), T(1)), {}).invalid, true);
  const king = blank({ tableau: [[up(card(SPADE, 12))], [], ...Array.from({ length: 5 }, () => [])] });
  assert.equal(klondike.reduce(king, mv(T(0), T(1)), {}).invalid, undefined);
});

test('illegal actions: bad zones, empty piles and impossible targets are refused', () => {
  const s = blank({ stock: [1, 2], waste: [card(HEART, 7)], tableau: [[up(card(SPADE, 7))], ...Array.from({ length: 6 }, () => [])] });
  const bad = [
    mv(W(1), T(0)),
    mv(T(7), T(0)),
    mv(T(-1), T(0)),
    mv(F(4), T(0)),
    mv(T(0), T(7)),
    mv(W(), F(5)),
    mv(W(), F(0), 2),
    mv(T(0), T(0)),
    mv(F(0), F(1)),
    mv(W(), { zone: 'stock', index: 0 }),
    mv(W(), F(0)),
    mv(T(0), F(3)),
    mv(W(), T(0)),
    { kind: 'move', from: undefined, to: T(0), count: 1 },
    { kind: 'move', from: W(), to: T(0), count: 0 },
    { kind: 'nope' },
  ];
  for (const action of bad) {
    const step = klondike.reduce(s, action, {});
    assert.equal(step.invalid, true, `refused: ${JSON.stringify(action)}`);
    assert.deepEqual(step.state, s, 'an invalid action never changes the state');
  }
  // Moving from an empty foundation or empty waste is refused too.
  assert.equal(klondike.reduce(blank(), mv(F(0), T(0)), {}).invalid, true);
  assert.equal(klondike.reduce(blank(), mv(W(), T(0)), {}).invalid, true);
});

test('win: all four foundations at 13 cards ends the game and stops further moves', () => {
  const full = (suit) => Array.from({ length: 13 }, (_, r) => suit * 13 + r);
  const won = blank({ foundations: [full(SPADE), full(HEART), full(DIAMOND), full(CLUB)], won: true });
  assert.equal(klondike.outcome(won)?.result, 'win');
  assert.deepEqual(klondike.hint(won), null);
  assert.equal(klCandidates(won).length, 0);
  const three = blank({ foundations: [full(SPADE), full(HEART), full(DIAMOND), full(CLUB).slice(0, 12)], waste: [card(CLUB, 12)] });
  assert.equal(klondike.outcome(three), null);
  const last = klondike.reduce(three, mv(W(), F(3)), {});
  assert.equal(last.invalid, undefined);
  assert.equal(last.state.won, true);
  assert.equal(klondike.outcome(last.state)?.result, 'win');
  assert.equal(klondike.reduce(last.state, { kind: 'draw' }, {}).invalid, true, 'no draw after the win');
});

test('candidates and hint: useful moves first, hint is always legal, draw when stuck', () => {
  const s = blank({
    waste: [card(HEART, 12)],
    tableau: [[up(card(SPADE, 0))], [down(card(CLUB, 9)), up(card(SPADE, 5))], ...Array.from({ length: 5 }, () => [])],
  });
  const cands = klCandidates(s);
  assert.ok(cands.length >= 3);
  assert.deepEqual(cands[0], mv(T(0), F(0)), 'tableau ace to its foundation comes first');
  const tip = klondike.hint(s);
  assert.ok(tip);
  assert.equal(klondike.reduce(s, tip, {}).invalid, undefined, 'the hint is a legal action');
  const onlyDraw = blank({ stock: [card(SPADE, 3)] });
  assert.deepEqual(klCandidates(onlyDraw), [{ kind: 'draw' }]);
  assert.deepEqual(klondike.hint(onlyDraw), { kind: 'draw' });
  assert.equal(klCandidates(blank()).length, 0, 'nothing to do with empty piles and an empty stock');
  assert.equal(klondike.hint(blank()), null);
  const dead = blank();
  assert.equal(klondike.reduce(dead, { kind: 'draw' }, {}).invalid, true);
});

test('replay: klReplay rebuilds the same state from the move log', () => {
  const log = [{ kind: 'draw' }, { kind: 'draw' }, { kind: 'draw' }];
  let s = newState(2);
  for (const a of log) s = klondike.reduce(s, a, {}).state;
  const r = klReplay(log, { seed: SEED, mode: 'solo', difficulty: 2 });
  assert.deepEqual(jsonClone(r), jsonClone(s));
  assert.deepEqual(jsonClone(klReplay([], { seed: SEED, mode: 'solo', difficulty: 2 })), jsonClone(newState(2)));
  // An illegal action stops the replay at the last legal state.
  const stopped = klReplay([{ kind: 'draw' }, { kind: 'bogus' }, { kind: 'draw' }], { seed: SEED, mode: 'solo', difficulty: 2 });
  assert.equal(stopped.moves, 1);
});

test('fuzz / determinism / replay: shared 2000-step suite', () => {
  const pick = (state, rng) => {
    const cands = klCandidates(state);
    if (cands.length === 0) return null;
    const nonDraw = cands.filter((a) => a.kind !== 'draw');
    if (nonDraw.length > 0 && rng.int(4) !== 0) return nonDraw[rng.int(nonDraw.length)];
    return cands[rng.int(cands.length)];
  };
  const res = runSpecSuite({
    spec: klondike,
    id: 'klondike',
    family: 'cards',
    opts: SOLO,
    pick,
    replay: (log, o) => klReplay(log, { seed: o.seed, mode: o.mode, difficulty: o.difficulty }),
  });
  assert.ok(res.committed >= 10, 'the fuzz played a real game');
});
