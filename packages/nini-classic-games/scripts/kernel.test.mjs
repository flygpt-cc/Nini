#!/usr/bin/env node
/**
 * `classic-kernel` + `classic-ports` tests (node:test, zero dependencies).
 *
 *   node packages/nini-classic-games/scripts/kernel.test.mjs
 *
 * The kernel runs from TypeScript sources directly (Node >= 23 strips types),
 * so no build step is needed to test it.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  canonicalJson,
  dailySeed,
  finishKey,
  fnv1a,
  hashState,
  jsonClone,
  sha256Hex,
} from '../src/kernel/hash.ts';
import { INITIAL_TICKER, advanceTicker, createActionQueue } from '../src/kernel/ticker.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, '..', 'src');

test('fnv1a is stable and matches the FNV-1a offset basis', () => {
  assert.equal(fnv1a(''), 0x811c9dc5);
  assert.equal(fnv1a('a'), 0xe40c292c);
  assert.equal(fnv1a('hello'), 0x4f9f2cab);
  assert.equal(fnv1a('hello'), fnv1a('hello'));
  assert.notEqual(fnv1a('hello'), fnv1a('hellp'));
  assert.ok(Number.isInteger(fnv1a('x')) && fnv1a('x') >= 0);
});

test('canonicalJson sorts object keys and normalises -0', () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] }), '{"a":[2,{"c":4,"d":3}],"b":1}');
  assert.equal(canonicalJson(-0), '0');
  assert.equal(canonicalJson({ a: undefined, b: 1 }), '{"b":1}');
  assert.equal(canonicalJson(null), 'null');
  assert.equal(canonicalJson('x'), '"x"');
});

test('canonicalJson rejects values JSON cannot represent', () => {
  assert.throws(() => canonicalJson(NaN), TypeError);
  assert.throws(() => canonicalJson(Infinity), TypeError);
  assert.throws(() => canonicalJson([undefined]), TypeError);
  assert.throws(() => canonicalJson({ a: 1n }), TypeError);
});

test('sha256Hex matches node:crypto', () => {
  for (const text of ['', 'abc', 'a'.repeat(1000), '中文-🎮']) {
    const want = createHash('sha256').update(text, 'utf8').digest('hex');
    assert.equal(sha256Hex(text), want, `sha256(${JSON.stringify(text.slice(0, 12))})`);
  }
});

test('hashState is order-independent and changes with the state', () => {
  assert.equal(hashState({ a: 1, b: [2, 3] }), hashState({ b: [2, 3], a: 1 }));
  assert.notEqual(hashState({ a: 1 }), hashState({ a: 2 }));
  assert.match(hashState({ a: 1 }), /^[0-9a-f]{64}$/);
});

test('dailySeed / finishKey are deterministic', () => {
  assert.equal(dailySeed('2026-12-23', 'gomoku'), dailySeed('2026-12-23', 'gomoku'));
  assert.notEqual(dailySeed('2026-12-23', 'gomoku'), dailySeed('2026-12-24', 'gomoku'));
  const k1 = finishKey({ gameId: 'tic-tac-toe', seed: 7, moveCount: 9, outcome: 'win' });
  const k2 = finishKey({ gameId: 'tic-tac-toe', seed: 7, moveCount: 9, outcome: 'win' });
  const k3 = finishKey({ gameId: 'tic-tac-toe', seed: 7, moveCount: 8, outcome: 'win' });
  assert.equal(k1, k2);
  assert.notEqual(k1, k3);
  assert.match(k1, /^[0-9a-f]{64}$/);
});

test('jsonClone deep-copies', () => {
  const original = { a: [1, { b: 2 }] };
  const copy = jsonClone(original);
  assert.deepEqual(copy, original);
  copy.a[1].b = 99;
  assert.equal(original.a[1].b, 2);
});

test('advanceTicker emits whole fixed steps and keeps the remainder', () => {
  let r = advanceTicker(INITIAL_TICKER, 250, 100);
  assert.deepEqual(r.ticks, [1, 2]);
  assert.deepEqual(r.ticker, { accMs: 50, tick: 2 });

  r = advanceTicker(r.ticker, 50, 100);
  assert.deepEqual(r.ticks, [3]);
  assert.deepEqual(r.ticker, { accMs: 0, tick: 3 });
});

test('advanceTicker is deterministic and frame-rate independent', () => {
  // 1000 ms at 100 ms/step == 10 ticks, whether fed in 5 or 60 chunks.
  const feed = (deltas) => {
    let t = INITIAL_TICKER;
    const ticks = [];
    for (const d of deltas) {
      const r = advanceTicker(t, d, 100);
      t = r.ticker;
      ticks.push(...r.ticks);
    }
    return { ticks, ticker: t };
  };
  const coarse = feed([1000]);
  const fine = feed(Array.from({ length: 60 }, () => 1000 / 60));
  assert.deepEqual(coarse.ticks, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(fine.ticker.tick, 10);
  assert.equal(coarse.ticker.tick, fine.ticker.tick);
});

test('advanceTicker drops the excess instead of queueing it', () => {
  const r = advanceTicker(INITIAL_TICKER, 5000, 100, 4);
  assert.deepEqual(r.ticks, [1, 2, 3, 4]);
  assert.ok(r.ticker.accMs < 100, `accMs ${r.ticker.accMs} must stay below one step`);
  assert.equal(r.ticker.tick, 4);
});

test('advanceTicker rejects invalid arguments', () => {
  assert.throws(() => advanceTicker(INITIAL_TICKER, 10, 0), RangeError);
  assert.throws(() => advanceTicker(INITIAL_TICKER, -1, 100), RangeError);
  assert.throws(() => advanceTicker(INITIAL_TICKER, 10, 100, 0), RangeError);
});

test('action queue is FIFO and drain empties it', () => {
  const q = createActionQueue();
  q.push({ kind: 'left' });
  q.push({ kind: 'tick', tick: 1 });
  assert.equal(q.size(), 2);
  assert.deepEqual(q.drain(), [{ kind: 'left' }, { kind: 'tick', tick: 1 }]);
  assert.equal(q.size(), 0);
  assert.deepEqual(q.drain(), []);
});

test('kernel + ports stay pure (no wall clock, RNG, DOM or network)', () => {
  const forbidden = ['Date.now', 'Math.random', 'document', 'window', 'localStorage', 'fetch(', 'XMLHttpRequest'];
  const files = ['kernel', 'ports']
    .flatMap((dir) => readdirSync(path.join(srcDir, dir)).map((name) => path.join(srcDir, dir, name)))
    .filter((file) => file.endsWith('.ts'));
  assert.ok(files.length >= 6, `expected kernel+ports sources, found ${files.length}`);
  for (const file of files) {
    // Comments may name the banned APIs (e.g. "no Date.now here"); code may not.
    const text = readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    for (const token of forbidden) {
      assert.ok(!text.includes(token), `${path.basename(file)} must not contain ${token}`);
    }
  }
});
