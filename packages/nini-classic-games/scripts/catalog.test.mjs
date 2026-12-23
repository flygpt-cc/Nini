#!/usr/bin/env node
/**
 * `classic-catalog` + `classic-wordbank` + `kernel/rng` tests.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createRng, shuffle } from '../src/kernel/rng.ts';
import {
  CATALOG_TOTAL,
  DAILY_COUNT,
  FAMILY_ORDER,
  FAMILY_QUOTAS,
  buildCatalog,
  catalogSummary,
  dailyGames,
  validateCatalog,
} from '../src/catalog.ts';
import { ACHIEVEMENTS, ACHIEVEMENT_IDS } from '../src/achievements.ts';
import { FIVE_LETTER_ANSWERS, FIVE_LETTER_GUESSES, isFiveLetterWord } from '../src/wordbank/index.ts';
import { CATALOG, GAMES } from '../src/index.ts';

const meta = (over = {}) => ({
  id: 'sample',
  slug: 'sample',
  titleZh: '样例',
  titleEn: 'Sample',
  family: 'board',
  tags: [],
  players: 1,
  modes: ['solo'],
  durationMin: 3,
  difficulty: 1,
  icon: 'star',
  version: 1,
  ...over,
});
const spec = (id, over = {}) => ({
  meta: meta({ id, slug: id, ...over }),
  create: () => ({}),
  reduce: (s) => ({ state: s, events: [] }),
  view: () => ({ kind: 'text', lines: [] }),
});

test('live catalog is built from GAMES and is valid (honest N/100)', () => {
  assert.equal(CATALOG.length, GAMES.length);
  assert.deepEqual(validateCatalog(GAMES), []);
  const summary = catalogSummary(CATALOG);
  assert.equal(summary.total, CATALOG_TOTAL);
  assert.equal(summary.live, CATALOG.length);
  assert.deepEqual(Object.keys(summary.byFamily), [...FAMILY_ORDER]);
  const quotaSum = FAMILY_ORDER.reduce((n, f) => n + FAMILY_QUOTAS[f], 0);
  assert.equal(quotaSum, CATALOG_TOTAL);
});

test('validateCatalog catches duplicate ids, bad slugs and quota overflow', () => {
  assert.ok(validateCatalog([spec('a'), spec('a')]).some((p) => p.code === 'duplicate-id'));
  assert.ok(validateCatalog([spec('a'), spec('b', { slug: 'a' })]).some((p) => p.code === 'duplicate-slug'));
  assert.ok(validateCatalog([spec('a', { family: 'chess' })]).some((p) => p.code === 'bad-family'));
  assert.ok(validateCatalog([spec('a', { modes: [] })]).some((p) => p.code === 'no-modes'));
  assert.ok(validateCatalog([spec('a', { titleZh: '' })]).some((p) => p.code === 'bad-title'));
  assert.ok(validateCatalog([spec('a', { players: 3 })]).some((p) => p.code === 'bad-players'));
  const overflow = Array.from({ length: FAMILY_QUOTAS.word + 1 }, (_, i) =>
    spec(`w${i}`, { family: 'word' }),
  );
  assert.ok(validateCatalog(overflow).some((p) => p.code === 'quota-exceeded'));
  assert.throws(() => buildCatalog([spec('a'), spec('a')]), /classic catalog invalid/);
});

test('buildCatalog orders by family then id; dailyGames is deterministic', () => {
  const games = [
    spec('z', { family: 'word' }),
    spec('b', { family: 'board' }),
    spec('a', { family: 'board' }),
    spec('c', { family: 'cards' }),
    spec('d', { family: 'cards' }),
  ];
  const cat = buildCatalog(games);
  assert.deepEqual(cat.map((e) => e.id), ['a', 'b', 'c', 'd', 'z']);

  const day1 = dailyGames('2026-12-23', cat);
  const day1b = dailyGames('2026-12-23', cat);
  assert.deepEqual(day1.map((e) => e.id), day1b.map((e) => e.id));
  assert.equal(day1.length, DAILY_COUNT);
  assert.equal(new Set(day1.map((e) => e.id)).size, DAILY_COUNT);
  const day2 = dailyGames('2026-12-24', cat);
  assert.equal(day2.length, DAILY_COUNT);
  assert.ok(dailyGames('2026-12-23', cat).length <= cat.length);
  assert.deepEqual(dailyGames('2026-12-23', [cat[0]]).map((e) => e.id), [cat[0]] ? [cat[0].id] : []);
});

test('rng is deterministic and stays in range', () => {
  const a = createRng(123);
  const b = createRng(123);
  const seqA = Array.from({ length: 20 }, () => a.next());
  const seqB = Array.from({ length: 20 }, () => b.next());
  assert.deepEqual(seqA, seqB);
  assert.notDeepEqual(seqA, Array.from({ length: 20 }, () => createRng(124).next()));
  for (const v of seqA) assert.ok(v >= 0 && v < 1);
  const rng = createRng(7);
  for (let i = 0; i < 500; i += 1) {
    const n = rng.int(6);
    assert.ok(Number.isInteger(n) && n >= 0 && n < 6);
    const r = rng.range(3, 5);
    assert.ok(r === 3 || r === 4 || r === 5);
  }
  assert.throws(() => rng.int(0), RangeError);
  assert.throws(() => rng.range(5, 1), RangeError);
});

test('shuffle keeps elements and is seed-reproducible', () => {
  const items = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const s1 = shuffle(items, createRng(99));
  const s2 = shuffle(items, createRng(99));
  assert.deepEqual(s1, s2);
  assert.deepEqual([...s1].sort((x, y) => x - y), items);
  assert.deepEqual(items, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 'input not mutated');
});

test('achievements have unique ids', () => {
  assert.ok(ACHIEVEMENTS.length >= 5);
  assert.equal(new Set(ACHIEVEMENT_IDS).size, ACHIEVEMENT_IDS.length);
  for (const a of ACHIEVEMENTS) {
    assert.ok(a.id && a.titleZh && a.description && a.icon);
  }
});

test('five-letter wordbank is clean', () => {
  assert.ok(FIVE_LETTER_ANSWERS.length >= 40);
  for (const w of FIVE_LETTER_ANSWERS) assert.match(w, /^[a-z]{5}$/);
  assert.equal(new Set(FIVE_LETTER_ANSWERS).size, FIVE_LETTER_ANSWERS.length);
  const answers = new Set(FIVE_LETTER_ANSWERS);
  for (const w of FIVE_LETTER_GUESSES) assert.ok(answers.has(w), `${w} must be a legal guess`);
  assert.equal(isFiveLetterWord('about'), true);
  assert.equal(isFiveLetterWord('ABOUT'), false);
  assert.equal(isFiveLetterWord('four'), false);
});
