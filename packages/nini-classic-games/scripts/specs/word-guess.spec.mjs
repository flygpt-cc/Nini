#!/usr/bin/env node
/**
 * C100-114 猜词 / Word Guess spec test: the five-letter answer pool, the
 * Wordle feedback algorithm including its duplicate-letter edges, six-try
 * win/lose, hint accounting, invalid typing/submits, the tile-grid view,
 * replay/hash round-trips and the shared 2000-step fuzz suite.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  FIVE_LETTER_ANSWERS,
  WG_LEN,
  WG_MAX_GUESSES,
  wgCreate,
  wgFeedback,
  wgHint,
  wgHitToAction,
  wgKeyStates,
  wgOutcome,
  wgReduce,
  wgReplay,
  wgView,
  wordGuess,
} from '../../src/index.ts';
import { hashState } from '../../src/kernel/hash.ts';
import { jsonClone, runSpecSuite } from './_harness.mjs';

const newState = (seed = 7, difficulty = 2) => wordGuess.create(seed, { mode: 'solo', difficulty });

const typeWord = (state, word) => {
  let s = state;
  for (const ch of word) {
    const step = wgReduce(s, { kind: 'letter', letter: ch });
    assert.equal(step.invalid, undefined, `typing ${ch} should be legal`);
    s = step.state;
  }
  return s;
};

const guess = (state, word) => {
  const typed = typeWord(state, word);
  const step = wgReduce(typed, { kind: 'submit' });
  assert.equal(step.invalid, undefined, `submitting ${word} should be legal`);
  return step;
};

/** Six words from the shared bank that differ from `answer`. */
const wrongWords = (answer) => FIVE_LETTER_ANSWERS.filter((w) => w !== answer).slice(0, WG_MAX_GUESSES);

// ------------------------------------------------------------------- create

test('create: a five-letter answer from the shared bank, seeded and deterministic', () => {
  for (let seed = 0; seed < 12; seed += 1) {
    const s = newState(seed);
    assert.equal(s.answer.length, WG_LEN);
    assert.ok(FIVE_LETTER_ANSWERS.includes(s.answer), `seed ${seed} answer ${s.answer} must be in the bank`);
    assert.match(s.answer, /^[a-z]{5}$/);
    assert.deepEqual(s.guesses, []);
    assert.deepEqual(s.marks, []);
    assert.equal(s.current, '');
    assert.equal(s.status, 'playing');
    assert.equal(s.hints, 0);
    assert.equal(s.seed, seed);
    assert.equal(s.mode, 'solo');
    assert.equal(s.difficulty, 2);
  }
  assert.deepEqual(jsonClone(newState(5)), newState(5), 'the same seed deals the same answer');
  const answers = new Set([...Array(20).keys()].map((seed) => newState(seed).answer));
  assert.ok(answers.size >= 8, 'seeds spread over the bank instead of pinning one answer');
  assert.equal(wgOutcome(newState(1)), null, 'a fresh state has no outcome yet');
});

// ---------------------------------------------------------- feedback edges

test('feedback: greens first, then yellows consume only unmatched answer slots', () => {
  assert.deepEqual(wgFeedback('apple', 'apple'), ['ok', 'ok', 'ok', 'ok', 'ok']);
  assert.deepEqual(wgFeedback('crane', 'crane'), ['ok', 'ok', 'ok', 'ok', 'ok']);
  // No letter of the guess is in the answer at all.
  assert.deepEqual(wgFeedback('zzzzz', 'apple'), ['absent', 'absent', 'absent', 'absent', 'absent']);
  // 'allee' vs 'apple': the green e and a claim their slots; then only one l
  // is left in the answer, so the first l is yellow and the second is grey.
  assert.deepEqual(wgFeedback('allee', 'apple'), ['ok', 'warn', 'absent', 'absent', 'ok']);
  // 'paper' vs 'apple': a yellow (one a at index 1), p yellow at index 1? no:
  // index 2 is a green p, the remaining p is at index 1 → warning at index 1.
  assert.deepEqual(wgFeedback('paper', 'apple'), ['warn', 'warn', 'ok', 'warn', 'absent']);
});

test('feedback: a repeated guess letter goes grey once the answer has no copy left', () => {
  // 'eerie' vs 'eagle': both e's in the guess are green (index 0 and 4), so
  // there is nothing left to make the second guess-e yellow.
  assert.deepEqual(wgFeedback('eerie', 'eagle'), ['ok', 'absent', 'absent', 'absent', 'ok']);
  // 'speed' vs 'abide': one e and the d match existing answer letters (yellow).
  assert.deepEqual(wgFeedback('speed', 'abide'), ['absent', 'absent', 'warn', 'absent', 'warn']);
  // Two guess e's, one unmatched answer e: the left-most non-green copy wins.
  assert.deepEqual(wgFeedback('erase', 'these'), ['warn', 'absent', 'absent', 'ok', 'ok']);
});

// --------------------------------------------------------------- submit

test('submit: a legal guess appends a row, clears the typing row and emits events', () => {
  const s0 = newState(3);
  const word = wrongWords(s0.answer)[0];
  const step = guess(s0, word);
  assert.equal(step.state.guesses.length, 1);
  assert.equal(step.state.guesses[0], word);
  assert.equal(step.state.marks.length, 1);
  assert.deepEqual(step.state.marks[0], wgFeedback(word, s0.answer));
  assert.equal(step.state.current, '');
  assert.equal(step.state.status, 'playing');
  assert.deepEqual(
    step.events.map((e) => e.kind),
    ['submit'],
  );
  assert.equal(step.events[0].word, word);
  assert.equal(step.events[0].marks, step.state.marks[0].join(''));
  // reduce never mutates the state it was given
  assert.deepEqual(jsonClone(s0.guesses), []);
  assert.equal(hashState(step.state) !== hashState(s0), true, 'the state hash moved');
});

test('invalid: short, unknown, overlong and non-letter input is refused without change', () => {
  const s0 = newState(4);
  const typed = typeWord(s0, 'ab');
  const short = wgReduce(typed, { kind: 'submit' });
  assert.ok(short.invalid, 'a two-letter word cannot be submitted');
  assert.deepEqual(jsonClone(short.state), jsonClone(typed));

  const bogus = typeWord(s0, 'zzzzz');
  const unknown = wgReduce(bogus, { kind: 'submit' });
  assert.ok(unknown.invalid, 'a word outside the bank cannot be submitted');
  assert.deepEqual(jsonClone(unknown.state), jsonClone(bogus));

  const full = typeWord(s0, 'about');
  const sixth = wgReduce(full, { kind: 'letter', letter: 's' });
  assert.ok(sixth.invalid, 'the typing row holds at most five letters');

  for (const bad of ['1', '-', '', 'é', 'A1']) {
    const step = wgReduce(s0, { kind: 'letter', letter: bad });
    assert.ok(step.invalid, `letter ${JSON.stringify(bad)} is not a-z`);
    assert.deepEqual(jsonClone(step.state), jsonClone(s0));
  }
  assert.ok(wgReduce(s0, { kind: 'backspace' }).invalid, 'nothing to erase on an empty row');
  assert.ok(wgReduce(s0, { kind: 'nope' }).invalid, 'an unknown action kind is invalid');

  // letters are lower-cased before validation
  const upper = wgReduce(s0, { kind: 'letter', letter: 'A' });
  assert.equal(upper.invalid, undefined);
  assert.equal(upper.state.current, 'a');
});

// ------------------------------------------------------------- win / lose

test('win: guessing the answer ends the game with a scored outcome', () => {
  const s0 = newState(7);
  const first = guess(s0, wrongWords(s0.answer)[0]);
  const second = guess(first.state, s0.answer);
  assert.equal(second.state.status, 'won');
  assert.deepEqual(second.state.marks[1], ['ok', 'ok', 'ok', 'ok', 'ok']);
  assert.deepEqual(
    second.events.map((e) => e.kind),
    ['submit', 'win'],
  );
  assert.equal(second.events[1].tries, 2);
  const out = wgOutcome(second.state);
  assert.equal(out.result, 'win');
  assert.equal(out.score, 700 - 2 * 100, 'two tries cost two steps of the 700-point ladder');
  assert.ok(out.detail.includes('2'));

  // No further moves once the game is over; restart is still legal.
  assert.ok(wgReduce(second.state, { kind: 'letter', letter: 'a' }).invalid);
  assert.ok(wgReduce(second.state, { kind: 'submit' }).invalid);
  const again = wgReduce(second.state, { kind: 'restart' });
  assert.equal(again.invalid, undefined);
  assert.equal(again.state.status, 'playing');
  assert.equal(again.state.answer, s0.answer, 'restart re-deals the same seed answer');
  assert.deepEqual(again.state.guesses, []);
});

test('lose: six wrong guesses end the game, the answer is revealed and the score is 0', () => {
  let state = newState(11);
  const wrong = wrongWords(state.answer);
  let last = null;
  for (const w of wrong) {
    assert.equal(state.status, 'playing');
    last = guess(state, w);
    state = last.state;
  }
  assert.equal(state.guesses.length, WG_MAX_GUESSES);
  assert.equal(state.status, 'lost');
  assert.deepEqual(
    last.events.map((e) => e.kind),
    ['submit', 'lose'],
  );
  assert.equal(last.events[1].word, state.answer);
  const out = wgOutcome(state);
  assert.equal(out.result, 'lose');
  assert.equal(out.score, 0);
  assert.ok(out.detail.includes(state.answer), 'the losing detail reveals the answer');
  assert.ok(wgReduce(state, { kind: 'letter', letter: 'a' }).invalid);
});

// ---------------------------------------------------------------- hint

test('hint: fills the next slot with the answer letter and counts against the score', () => {
  const s0 = newState(6);
  const hint = wgHint(s0);
  assert.deepEqual(hint, { kind: 'hint' });
  const step = wgReduce(s0, hint);
  assert.equal(step.invalid, undefined);
  assert.equal(step.state.current, s0.answer[0]);
  assert.equal(step.state.hints, 1);
  assert.deepEqual(
    step.events.map((e) => e.kind),
    ['hint'],
  );
  // hinting the whole word then submitting still wins, with a lower score
  let s = step.state;
  for (let i = 1; i < WG_LEN; i += 1) s = wgReduce(s, wgHint(s)).state;
  assert.equal(s.current, s0.answer);
  assert.equal(s.hints, WG_LEN);
  assert.equal(wgHint(s), null, 'nothing left to hint once the row is full');
  const won = wgReduce(s, { kind: 'submit' }).state;
  assert.equal(won.status, 'won');
  assert.equal(wgOutcome(won).score, 700 - 100 - WG_LEN * 30, 'hints cost 30 points each');
  assert.equal(wgHint(won), null, 'no hint after the game is over');
  assert.equal(wgOutcome(won).score >= 100, true, 'the win score never drops below 100');
});

// ------------------------------------------------------------- key states

test('key states: green beats yellow beats grey, and old letters keep their mark', () => {
  let st = { ...newState(2), answer: 'adopt' };
  st = guess(st, 'audio').state;
  let keys = wgKeyStates(st);
  assert.equal(keys.a, 'ok');
  assert.equal(keys.d, 'warn');
  assert.equal(keys.o, 'warn');
  assert.equal(keys.u, 'absent');
  assert.equal(keys.i, 'absent');

  st = guess(st, 'about').state;
  keys = wgKeyStates(st);
  assert.equal(keys.o, 'ok', 'a later green overrides the earlier yellow');
  assert.equal(keys.d, 'warn', 'a letter missing from the newest guess keeps its mark');
  assert.equal(keys.b, 'absent');
  assert.equal(keys.t, 'ok', 'a later green t overrides nothing and lands as green');
});

// ------------------------------------------------------------------- view

test('view: a 5×6 tile grid shows submitted marks, the typing row and the cursor', () => {
  const s0 = newState(4);
  const empty = wgView(s0);
  assert.equal(empty.kind, 'grid');
  assert.equal(empty.cols, WG_LEN);
  assert.equal(empty.rows, WG_MAX_GUESSES);
  assert.equal(empty.cells.length, WG_LEN * WG_MAX_GUESSES);
  assert.ok(empty.cells.every((c) => c.state === 'empty' && c.text === ''));
  assert.deepEqual(jsonClone(empty), empty, 'view must be JSON round-trippable');

  const typed = typeWord(s0, 'ab');
  const tv = wgView(typed);
  assert.equal(tv.cells[0].text, 'A');
  assert.equal(tv.cells[0].state, 'draft');
  assert.equal(tv.cells[1].text, 'B');
  assert.equal(tv.cells[2].text, '');
  assert.equal(tv.cells[2].state, 'empty');
  assert.deepEqual(tv.cursor, { x: 1, y: 0 });
  assert.deepEqual(jsonClone(tv), tv);

  const word = wrongWords(s0.answer)[0];
  const submitted = guess(s0, word).state;
  const sv = wgView(submitted);
  for (let c = 0; c < WG_LEN; c += 1) {
    const cell = sv.cells[c];
    assert.equal(cell.text, word[c].toUpperCase());
    assert.equal(cell.state, submitted.marks[0][c]);
    const wanted = submitted.marks[0][c] === 'ok' ? 'ok' : submitted.marks[0][c] === 'warn' ? 'warn' : 'textDim';
    assert.equal(cell.color, wanted);
  }
  assert.equal(sv.cells[WG_LEN].state, 'empty', 'the next row starts blank');
  assert.equal(sv.cursor, undefined, 'no cursor while nothing is being typed');
  assert.deepEqual(jsonClone(sv), sv);

  const won = guess(submitted, s0.answer).state;
  const wv = wgView(won);
  assert.ok(wv.cells.slice(WG_LEN, 2 * WG_LEN).every((c) => c.state === 'ok' && c.color === 'ok'));
  assert.deepEqual(wv.cursor, { x: WG_LEN - 1, y: 1 });
  assert.deepEqual(jsonClone(wv), wv);
  // the view is derived only from the state: same state, same view
  assert.deepEqual(wgView(won), wv);
});

test('hitToAction: pointer hits are never moves — the word is typed', () => {
  assert.equal(wgHitToAction({ kind: 'cell', index: 0 }), null);
  assert.equal(wgHitToAction({ kind: 'cell', x: 2, y: 3 }), null);
  assert.equal(wgHitToAction({ kind: 'hud' }), null);
});

// --------------------------------------------------------- replay and hash

test('replay: the action log rebuilds the same state, and the seed alone decides the deal', () => {
  const s0 = newState(9);
  const w1 = wrongWords(s0.answer)[0];
  const w2 = wrongWords(s0.answer)[1];
  const log = [
    ...[...w1].map((letter) => ({ kind: 'letter', letter })),
    { kind: 'submit' },
    ...[...w2].map((letter) => ({ kind: 'letter', letter })),
    { kind: 'submit' },
    { kind: 'hint' },
    { kind: 'backspace' },
    { kind: 'letter', letter: 'a' },
    { kind: 'backspace' },
  ];
  let direct = s0;
  for (const act of log) direct = wgReduce(direct, act).state;
  const replayed = wgReplay(log, { seed: 9, mode: 'solo', difficulty: 2 });
  assert.deepEqual(jsonClone(replayed), jsonClone(direct));
  assert.equal(hashState(replayed), hashState(direct));
  assert.equal(direct.guesses.length, 2);
  assert.equal(direct.hints, 1);

  // create() is the same as the spec entry point: no hidden randomness.
  assert.equal(hashState(wgCreate(9, { mode: 'solo', difficulty: 2 })), hashState(wordGuess.create(9, { mode: 'solo', difficulty: 2 })));
  assert.deepEqual(jsonClone(wgReplay([], { seed: 9 })), jsonClone(wgCreate(9, { mode: 'solo', difficulty: 2 })));
});

// -------------------------------------------------------------------- fuzz

test('fuzz / determinism / replay: shared 2000-step suite', () => {
  const pick = (state, rng) => {
    if (state.status !== 'playing') return null;
    if (state.current.length === WG_LEN) {
      const roll = rng.int(8);
      return roll === 0 ? { kind: 'backspace' } : { kind: 'submit' };
    }
    const roll = rng.int(10);
    if (roll === 0) return { kind: 'submit' };
    if (roll === 1) return { kind: 'backspace' };
    if (roll === 2) return { kind: 'hint' };
    if (roll < 7) {
      // spell a real word, half the time the answer itself, so the fuzz both
      // wins and loses games instead of only fumbling with random letters
      const word = rng.int(2) === 0 ? state.answer : FIVE_LETTER_ANSWERS[rng.int(FIVE_LETTER_ANSWERS.length)];
      return { kind: 'letter', letter: word[state.current.length] };
    }
    return { kind: 'letter', letter: 'abcdefghijklmnopqrstuvwxyz'[rng.int(26)] };
  };
  const res = runSpecSuite({
    spec: wordGuess,
    id: 'word-guess',
    family: 'word',
    opts: { mode: 'solo', difficulty: 2 },
    pick,
    replay: (log, o) => wgReplay(log, { seed: o.seed, mode: o.mode, difficulty: o.difficulty }),
  });
  assert.ok(res.committed >= 6, 'the fuzz typed and submitted real guesses');
  assert.ok(wgOutcome(res.state) !== null || res.state.guesses.length > 0, 'the fuzz reached a real position');
});
