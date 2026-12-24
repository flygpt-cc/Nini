#!/usr/bin/env node
/**
 * M1 harness test — the exit gate for 「经典 100」 M1 (C100-101..115).
 *
 * It does not re-run the games: it proves that every live game in `GAMES` has a
 * spec file, that every spec has at least 8 assertions, that all six families
 * are represented, and that the shell has a loader for every game id. The specs
 * themselves run with `node --test scripts/specs/*.spec.mjs`.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { FAMILY_ORDER } from '../src/catalog.ts';
import { GAMES } from '../src/index.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);
const SPEC_DIR = join(HERE, 'specs');
const M1_IDS = [
  'tic-tac-toe',
  'gomoku',
  'reversi',
  'klondike',
  'memory',
  'twenty-four',
  'minesweeper',
  '2048',
  'sudoku',
  'sokoban',
  'snake',
  'tile-fall',
  'breakout',
  'word-guess',
  'rock-paper-scissors',
];

test('M1: all 15 games are live in the catalog', () => {
  const ids = GAMES.map((g) => g.meta.id);
  assert.equal(GAMES.length, 15, `expected 15 live games, got ${GAMES.length}`);
  assert.deepEqual([...ids].sort(), [...M1_IDS].sort());
  assert.equal(new Set(ids).size, 15, 'game ids must be unique');
});

test('M1: every family has at least one game (15/15 across 6 families)', () => {
  const byFamily = new Map();
  for (const g of GAMES) byFamily.set(g.meta.family, (byFamily.get(g.meta.family) ?? 0) + 1);
  for (const family of FAMILY_ORDER) {
    assert.ok((byFamily.get(family) ?? 0) >= 1, `family ${family} has no M1 game`);
  }
  const total = FAMILY_ORDER.reduce((n, f) => n + (byFamily.get(f) ?? 0), 0);
  assert.equal(total, 15);
});

test('M1: every game has a spec file with at least 8 assertions', () => {
  const missing = [];
  const thin = [];
  for (const g of GAMES) {
    const id = g.meta.id;
    const file = join(SPEC_DIR, `${id}.spec.mjs`);
    if (!existsSync(file)) {
      missing.push(id);
      continue;
    }
    const src = readFileSync(file, 'utf8');
    const asserts = (src.match(/\bassert\.[a-zA-Z]+\s*\(/g) ?? []).length;
    if (asserts < 8) thin.push(`${id}: ${asserts}`);
    // Every spec must drive the shared 2000-step fuzz + replay round-trip.
    assert.ok(src.includes('runFuzzSuite') || src.includes('fuzz'), `${id}.spec.mjs has no fuzz suite`);
    assert.ok(src.includes('replay'), `${id}.spec.mjs has no replay round-trip`);
  }
  assert.deepEqual(missing, [], `games without a spec: ${missing.join(', ')}`);
  assert.deepEqual(thin, [], `specs with fewer than 8 assertions: ${thin.join(', ')}`);
});

test('M1: every game exports a pure meta/create/reduce/view surface', () => {
  for (const g of GAMES) {
    const id = g.meta.id;
    for (const fn of ['create', 'reduce', 'view']) {
      assert.equal(typeof g[fn], 'function', `${id} is missing ${fn}()`);
    }
    assert.equal(typeof g.meta.slug, 'string');
    assert.ok(g.meta.slug.length > 0, `${id} has an empty slug`);
  }
});

test('M1: the web shell has a loader for every live game', () => {
  const src = readFileSync(join(ROOT, 'src/shell/web/main.ts'), 'utf8');
  const loaders = src.slice(src.indexOf('const LOADERS'), src.indexOf('// ------------------------------------------------------------------ settings'));
  for (const g of GAMES) {
    const key = /^[a-z][a-z0-9-]*$/.test(g.meta.id) ? g.meta.id : `'${g.meta.id}'`;
    const quoted = `'${g.meta.id}': async () => {`;
    const bare = `${key}: async () => {`;
    assert.ok(loaders.includes(quoted) || loaders.includes(bare), `no loader for ${g.meta.id}`);
  }
  assert.ok(loaders.includes('hitToAction'), 'loaders must provide hitToAction');
});

test('M1: 15/15 — the M1 exit gate is satisfied', () => {
  const passing = GAMES.filter((g) => existsSync(join(SPEC_DIR, `${g.meta.id}.spec.mjs`))).length;
  assert.equal(passing, 15);
});
