#!/usr/bin/env node
/**
 * `classic-session` tests — pure lifecycle over two tiny fixture games:
 * a turn-based guess game (`guess`) and a real-time tick game (`runner`).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  MAX_UNDO,
  actSession,
  finishSession,
  pauseSession,
  restoreSession,
  resumeSession,
  saveSession,
  sessionAiMove,
  sessionHint,
  sessionOutcome,
  sessionView,
  startSession,
  tickSession,
  undoSession,
} from '../src/session.ts';
import { finishKey, hashState } from '../src/kernel/hash.ts';

// --------------------------------------------------------------- fixtures
const meta = (over = {}) => ({
  id: 'guess',
  slug: 'guess',
  titleZh: '猜数',
  titleEn: 'Guess',
  family: 'casual',
  tags: [],
  players: 1,
  modes: ['solo', 'vs-ai'],
  durationMin: 1,
  difficulty: 1,
  icon: 'star',
  version: 1,
  ...over,
});

const guess = {
  meta: meta(),
  create: (seed) => ({ target: seed % 10, guesses: [], tick: 0 }),
  reduce: (s, action) => {
    if (action.kind === 'pick') {
      if (!Number.isInteger(action.value) || action.value < 0 || action.value > 9) {
        return { state: s, events: [{ kind: 'invalid' }], invalid: true };
      }
      return { state: { ...s, guesses: [...s.guesses, action.value] }, events: [{ kind: 'guess' }] };
    }
    return { state: s, events: [], invalid: true };
  },
  view: (s) => ({ kind: 'text', lines: [{ text: `tries=${s.guesses.length}` }] }),
  outcome: (s) =>
    s.guesses.length > 0 && s.guesses[s.guesses.length - 1] === s.target
      ? { result: 'win', score: Math.max(0, 100 - s.guesses.length * 10) }
      : null,
  hint: (s) => ({ kind: 'pick', value: s.target }),
  ai: (s) => ({ kind: 'pick', value: s.target }),
};

const runner = {
  meta: meta({ id: 'runner', slug: 'runner', family: 'arcade' }),
  create: () => ({ pos: 0, ticks: 0 }),
  reduce: (s, action, ctx) => {
    if (action.kind !== 'tick') return { state: s, events: [], invalid: true };
    return { state: { pos: s.pos + 1, ticks: ctx.tick ?? 0 }, events: [{ kind: 'step' }] };
  },
  view: (s) => ({ kind: 'text', lines: [{ text: `pos=${s.pos}` }] }),
  outcome: (s) => (s.pos >= 3 ? { result: 'lose', score: s.pos } : null),
};

const start = (over = {}) =>
  startSession(guess, { seed: 42, mode: 'solo', difficulty: 1, now: 1000, ...over });

test('startSession: deterministic state, hash, counters', () => {
  const a = start();
  const b = start();
  assert.deepEqual(a, b);
  assert.equal(a.gameId, 'guess');
  assert.equal(a.version, 1);
  assert.equal(a.moveCount, 0);
  assert.equal(a.finished, false);
  assert.equal(a.hash, hashState(a.state));
  assert.deepEqual(a.ticker, { accMs: 0, tick: 0 });
  assert.deepEqual(a.undo, []);
});

test('actSession: counts moves, keeps hash in sync, rejects illegal actions', () => {
  const s0 = start();
  const r1 = actSession(guess, s0, { kind: 'pick', value: 1 });
  assert.equal(r1.invalid, false);
  assert.equal(r1.session.moveCount, 1);
  assert.equal(r1.session.hash, hashState(r1.session.state));
  assert.notEqual(r1.session.hash, s0.hash);
  assert.equal(r1.events[0].kind, 'guess');

  const bad = actSession(guess, r1.session, { kind: 'pick', value: 99 });
  assert.equal(bad.invalid, true);
  assert.equal(bad.session, r1.session, 'state untouched on an illegal action');
  assert.equal(actSession(guess, r1.session, { kind: 'nope' }).invalid, true);
});

test('a finished session ignores further actions', () => {
  // seed 42 -> target 2
  let s = start();
  s = actSession(guess, s, { kind: 'pick', value: 2 }).session;
  assert.equal(s.finished, true);
  assert.deepEqual(sessionOutcome(guess, s), { result: 'win', score: 90 });
  const after = actSession(guess, s, { kind: 'pick', value: 3 });
  assert.equal(after.invalid, true);
  assert.equal(after.session, s);
  assert.equal(sessionHint(guess, s), null);
});

test('undoSession restores state + hash and is bounded by MAX_UNDO', () => {
  let s = start();
  const empty = undoSession(s);
  assert.equal(empty, s, 'no-op with an empty undo stack');
  const h0 = s.hash;
  for (let i = 0; i < MAX_UNDO + 5; i += 1) {
    s = actSession(guess, s, { kind: 'pick', value: (i % 5) + 3 }).session;
  }
  assert.equal(s.undo.length, MAX_UNDO);
  assert.equal(s.moveCount, MAX_UNDO + 5);
  const back = undoSession(s);
  assert.equal(back.moveCount, MAX_UNDO + 4);
  assert.equal(back.hash, hashState(back.state));
  assert.notEqual(back.hash, s.hash);
  let all = back;
  while (all.undo.length > 0) all = undoSession(all);
  assert.equal(all.moveCount, 5, 'earliest snapshots were dropped');
  assert.notEqual(all.hash, h0);
});

test('pause/resume: a paused session ignores time', () => {
  const s = pauseSession(startSession(runner, { seed: 1, mode: 'solo', difficulty: 1, now: 0 }));
  const t = tickSession(runner, s, 5000, 100);
  assert.deepEqual(t.ticks, []);
  assert.equal(t.session.state.pos, 0);
  const live = resumeSession(s);
  assert.equal(live.paused, false);
  const t2 = tickSession(runner, live, 250, 100);
  assert.deepEqual(t2.ticks, [1, 2]);
  assert.equal(t2.session.state.pos, 2);
  assert.equal(t2.session.ticker.accMs, 50);
  assert.equal(resumeSession(live), live, 'resume on a running session is a no-op');
});

test('tickSession: fixed-step ticks, leftover accumulator, stops at finish', () => {
  let s = startSession(runner, { seed: 1, mode: 'solo', difficulty: 1, now: 0 });
  const a = tickSession(runner, s, 150, 100);
  assert.deepEqual(a.ticks, [1]);
  assert.equal(a.session.ticker.accMs, 50);
  s = a.session;
  const b = tickSession(runner, s, 60, 100);
  assert.deepEqual(b.ticks, [2]);
  assert.equal(b.session.ticker.accMs, 10);
  s = b.session;
  const c = tickSession(runner, s, 100, 100);
  assert.deepEqual(c.ticks, [3]);
  assert.equal(c.session.finished, true, 'pos 3 ends the game');
  assert.equal(c.events.length, 1);
  const d = tickSession(runner, c.session, 1000, 100);
  assert.deepEqual(d.ticks, [], 'a finished session ignores time');
});

test('finishSession: null while running, idempotency key + score on win', () => {
  const running = start();
  assert.equal(finishSession(guess, running, { now: 5000 }).result, null);
  let s = start();
  s = actSession(guess, s, { kind: 'pick', value: 2 }).session;
  const { result } = finishSession(guess, s, { now: 5000, today: '2026-12-23' });
  assert.ok(result);
  assert.equal(result.gameId, 'guess');
  assert.equal(result.outcome.result, 'win');
  assert.equal(result.moveCount, 1);
  assert.equal(result.seed, 42);
  assert.equal(result.finishedAt, 5000);
  assert.equal(
    result.idempotencyKey,
    finishKey({ gameId: 'guess', seed: 42, moveCount: 1, outcome: 'win' }),
  );
  // Two finishes of the same game agree on the key (the shell dedupes on it).
  const again = finishSession(guess, s, { now: 9999, today: '2026-12-23' }).result;
  assert.equal(again.idempotencyKey, result.idempotencyKey);
  assert.equal(again.finishedAt, 9999);
});

const winAt = (seed, now = 1) => {
  const s = start({ seed });
  // guess.game picks the target directly, so one action always wins.
  return actSession(guess, s, { kind: 'pick', value: seed % 10 }).session;
};

test('stats: first-play, first-clear, ten-plays, five-games, daily-three', () => {
  const fresh = finishSession(guess, winAt(42), { now: 1 }).result.stats;
  assert.equal(fresh.cleared, true);
  assert.deepEqual(fresh.achievements, ['first-play', 'first-clear']);

  // 9 prior plays -> the 10th play unlocks ten-plays; the game was never cleared.
  const nine = {
    revision: 1,
    games: { guess: { plays: 9, best: 0, cleared: false, lastPlayedAt: 1 } },
    achievements: ['first-play'],
    daily: { date: '2026-12-23', completed: [] },
    finishedKeys: [],
  };
  const ten = finishSession(guess, winAt(42), { now: 2, progress: nine }).result.stats;
  assert.deepEqual(ten.achievements, ['first-clear', 'ten-plays']);

  // 4 distinct games already played -> this is the 5th.
  const four = {
    revision: 2,
    games: { a: { plays: 1, best: 0, cleared: false, lastPlayedAt: 1 }, b: { plays: 1, best: 0, cleared: false, lastPlayedAt: 1 }, c: { plays: 1, best: 0, cleared: false, lastPlayedAt: 1 }, d: { plays: 1, best: 0, cleared: false, lastPlayedAt: 1 } },
    achievements: ['first-play', 'first-clear'],
    daily: { date: '2026-12-23', completed: ['a'] },
    finishedKeys: [],
  };
  const five = finishSession(guess, winAt(42), {
    now: 3,
    today: '2026-12-23',
    dailyGames: ['a', 'b', 'guess'],
    progress: four,
  }).result.stats;
  assert.ok(five.achievements.includes('five-games'));
  assert.equal(five.dailyDate, '2026-12-23');
  assert.ok(!five.achievements.includes('daily-three'), 'b is missing today');

  const dailyDone = { ...four, daily: { date: '2026-12-23', completed: ['a', 'b'] } };
  const three = finishSession(guess, winAt(42), {
    now: 3,
    today: '2026-12-23',
    dailyGames: ['a', 'b', 'guess'],
    progress: dailyDone,
  }).result.stats;
  assert.ok(three.achievements.includes('daily-three'));

  // An achievement already owned is never re-awarded.
  const owned = { ...four, achievements: ['first-play', 'first-clear', 'five-games'] };
  const again = finishSession(guess, winAt(42), { now: 3, progress: owned }).result.stats;
  assert.ok(!again.achievements.includes('five-games'));
});

test('saveSession / restoreSession round-trip and reject corrupt saves', () => {
  const s = actSession(guess, start(), { kind: 'pick', value: 5 }).session;
  const env = saveSession(s, 7000);
  assert.equal(env.gameId, 'guess');
  assert.equal(env.version, 1);
  assert.equal(env.moveCount, 1);
  assert.equal(env.savedAt, 7000);
  assert.deepEqual(env.ticker, { accMs: 0, tick: 0 });
  const back = restoreSession(guess, JSON.parse(JSON.stringify(env)), 9000);
  assert.ok(back);
  assert.deepEqual(back.state, s.state);
  assert.equal(back.hash, s.hash);
  assert.equal(back.moveCount, 1);
  assert.equal(back.startedAt, 7000, 'startedAt falls back to savedAt');

  assert.equal(restoreSession(runner, env, 9000), null, 'wrong game id');
  assert.equal(restoreSession(guess, { ...env, version: 2 }, 9000), null, 'stale rules version');
  assert.equal(restoreSession(guess, { ...env, state: null }, 9000), null, 'missing state');
  assert.equal(restoreSession(guess, { ...env, mode: 'bogus' }, 9000), null);
  assert.equal(restoreSession(guess, { ...env, difficulty: 9 }, 9000), null);
  assert.equal(restoreSession(guess, { ...env, seed: 1.5 }, 9000), null);
  // A save that is already finished is dropped rather than resumed.
  const done = actSession(guess, start(), { kind: 'pick', value: 2 }).session;
  assert.equal(restoreSession(guess, saveSession(done, 1), 2), null);
});

test('view / hint / ai stay behind the session API', () => {
  const s = start({ mode: 'vs-ai', difficulty: 2 });
  assert.deepEqual(sessionView(guess, s), { kind: 'text', lines: [{ text: 'tries=0' }] });
  assert.deepEqual(sessionHint(guess, s), { kind: 'pick', value: 2 });
  assert.deepEqual(sessionAiMove(guess, s, 7), { kind: 'pick', value: 2 });
  assert.equal(sessionAiMove(guess, start({ mode: 'solo' }), 7), null, 'solo has no AI');
  assert.equal(sessionAiMove(runner, startSession(runner, { seed: 1, mode: 'vs-ai', difficulty: 1, now: 0 })), null);
});

test('session.ts stays pure: no storage import, no ambient clock or randomness', () => {
  const src = readFileSync(fileURLToPath(new URL('../src/session.ts', import.meta.url)), 'utf8');
  assert.doesNotMatch(src, /storage\//, 'classic-session must not import classic-storage');
  assert.doesNotMatch(src, /localStorage|sessionStorage|globalThis/);
  assert.doesNotMatch(src, /Date\.now|Math\.random/);
});
