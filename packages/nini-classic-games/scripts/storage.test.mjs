#!/usr/bin/env node
/**
 * `classic-storage` tests: MemoryStore / LocalStorage / AsyncStorage adapters,
 * the single progress document, and the idempotent finish transaction.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { KEYS, MAX_FINISHED_KEYS } from '../src/ports/index.ts';
import { finishKey } from '../src/kernel/hash.ts';
import {
  applyFinish,
  clearSave,
  commitFinish,
  commitSave,
  createLocalStorageAdapter,
  createMemoryStore,
  emptyProgress,
  hydrateAsyncStorageStore,
  loadProgress,
  loadSave,
  normalizeProgress,
} from '../src/storage/index.ts';

const TODAY = '2026-12-23';

const finish = (over = {}) => ({
  gameId: 'tic-tac-toe',
  outcome: { result: 'win', score: 5 },
  moveCount: 9,
  seed: 42,
  mode: 'vs-ai',
  difficulty: 2,
  idempotencyKey: finishKey({ gameId: 'tic-tac-toe', seed: 42, moveCount: 9, outcome: 'win' }),
  finishedAt: 1_700_000_000_000,
  ...over,
});

const envelope = (over = {}) => ({
  gameId: 'tic-tac-toe',
  version: 1,
  seed: 42,
  mode: 'vs-ai',
  difficulty: 2,
  state: { board: [0] },
  moveCount: 3,
  savedAt: 1_700_000_000_000,
  ...over,
});

function fakeWebStorage() {
  const data = new Map();
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => void data.set(k, String(v)),
    removeItem: (k) => void data.delete(k),
    key: (i) => [...data.keys()][i] ?? null,
    get length() {
      return data.size;
    },
    data,
  };
}

test('MemoryStore round-trips JSON and survives corrupt raw data', () => {
  const store = createMemoryStore({ 'nini.classic.x': { a: 1 } });
  assert.deepEqual(store.load('nini.classic.x'), { a: 1 });
  assert.equal(store.load('missing'), null);
  store.commit('nini.classic.y', [1, 2]);
  assert.deepEqual(store.keys(), ['nini.classic.x', 'nini.classic.y']);
  store.remove('nini.classic.x');
  assert.equal(store.load('nini.classic.x'), null);
  assert.deepEqual(store.keys(), ['nini.classic.y']);
  assert.deepEqual(Object.keys(store.snapshot()), ['nini.classic.y']);
});

test('LocalStorage adapter wraps a Web Storage backend', () => {
  const backend = fakeWebStorage();
  const store = createLocalStorageAdapter(backend);
  store.commit('nini.classic.a', { v: 1 });
  assert.deepEqual(store.load('nini.classic.a'), { v: 1 });
  assert.deepEqual(store.keys(), ['nini.classic.a']);
  assert.equal(store.available(), true);
  backend.setItem('nini.classic.broken', '{not json');
  assert.equal(store.load('nini.classic.broken'), null);
  store.remove('nini.classic.a');
  assert.equal(store.load('nini.classic.a'), null);
});

test('LocalStorage adapter swallows quota errors instead of crashing', () => {
  const backend = fakeWebStorage();
  backend.setItem = () => {
    throw new Error('QuotaExceededError');
  };
  const store = createLocalStorageAdapter(backend);
  assert.doesNotThrow(() => store.commit('nini.classic.a', { v: 1 }));
  assert.equal(store.available(), false);
});

test('AsyncStorage adapter hydrates the namespace once, then writes through', async () => {
  const backendData = new Map([
    ['other.app.key', '"ignore me"'],
    [KEYS.progress, JSON.stringify(emptyProgress(TODAY))],
    ['nini.classic.save.gomoku', '{broken'],
  ]);
  const writes = [];
  const backend = {
    async getItem(k) {
      return backendData.has(k) ? backendData.get(k) : null;
    },
    async setItem(k, v) {
      writes.push(['set', k, v]);
      backendData.set(k, v);
    },
    async removeItem(k) {
      writes.push(['del', k]);
      backendData.delete(k);
    },
    async getAllKeys() {
      return [...backendData.keys()];
    },
  };
  const store = await hydrateAsyncStorageStore(backend);
  assert.deepEqual(store.keys(), [KEYS.progress]);
  assert.equal(store.load('other.app.key'), null);
  store.commit('nini.classic.z', { ok: true });
  store.remove('nini.classic.z');
  assert.equal(store.pending() > 0, true);
  await store.flush();
  assert.equal(store.pending(), 0);
  assert.deepEqual(
    writes.map((w) => w[0]),
    ['set', 'del'],
  );
  assert.equal(backendData.has('nini.classic.z'), false);
});

test('progress: empty / normalize / rollover', () => {
  assert.deepEqual(emptyProgress(TODAY), {
    revision: 0,
    games: {},
    achievements: [],
    daily: { date: TODAY, completed: [] },
    finishedKeys: [],
  });
  assert.deepEqual(normalizeProgress('garbage', TODAY), emptyProgress(TODAY));
  assert.deepEqual(normalizeProgress({ games: 'nope' }, TODAY).games, {});
  const rolled = normalizeProgress(
    { revision: 3, daily: { date: '2026-12-22', completed: ['gomoku'] }, finishedKeys: ['k'] },
    TODAY,
  );
  assert.deepEqual(rolled.daily, { date: TODAY, completed: [] });
  assert.equal(rolled.revision, 3);
  assert.deepEqual(rolled.finishedKeys, ['k']);
});

test('applyFinish merges a finish and is idempotent on idempotencyKey', () => {
  const start = emptyProgress(TODAY);
  const r1 = finish({
    outcome: { result: 'win', score: 5 },
    stats: { achievements: ['first-win'], dailyDate: TODAY },
  });
  const one = applyFinish(start, r1, TODAY);
  assert.equal(one.applied, true);
  assert.equal(one.progress.revision, 1);
  assert.deepEqual(one.progress.games['tic-tac-toe'], {
    plays: 1,
    best: 5,
    cleared: true,
    lastPlayedAt: r1.finishedAt,
  });
  assert.deepEqual(one.progress.achievements, ['first-win']);
  assert.deepEqual(one.progress.daily.completed, ['tic-tac-toe']);

  const again = applyFinish(one.progress, r1, TODAY);
  assert.equal(again.applied, false);
  assert.equal(again.progress, one.progress);

  const lower = finish({
    seed: 43,
    idempotencyKey: finishKey({ gameId: 'tic-tac-toe', seed: 43, moveCount: 9, outcome: 'win' }),
    outcome: { result: 'win', score: 2 },
    stats: { achievements: ['first-win', 'second-win'] },
  });
  const two = applyFinish(one.progress, lower, TODAY);
  assert.equal(two.progress.games['tic-tac-toe'].best, 5);
  assert.equal(two.progress.games['tic-tac-toe'].plays, 2);
  assert.deepEqual(two.progress.achievements, ['first-win', 'second-win']);
  assert.deepEqual(two.progress.daily.completed, ['tic-tac-toe']);
});

test('commitFinish commits once, removes the save, ignores a repeat', () => {
  const store = createMemoryStore();
  commitSave(store, envelope());
  const first = commitFinish(store, finish(), TODAY);
  assert.equal(first.applied, true);
  assert.equal(store.load(KEYS.save('tic-tac-toe')), null);
  assert.deepEqual(Object.keys(store.snapshot()), [KEYS.progress]);

  const snapshot = store.snapshot();
  const second = commitFinish(store, finish(), TODAY);
  assert.equal(second.applied, false);
  assert.deepEqual(store.snapshot(), snapshot);
  assert.equal(loadProgress(store, TODAY).games['tic-tac-toe'].plays, 1);
});

test('finishedKeys is bounded at MAX_FINISHED_KEYS', () => {
  let p = emptyProgress(TODAY);
  for (let i = 0; i < MAX_FINISHED_KEYS + 5; i += 1) {
    p = applyFinish(p, finish({ seed: i, idempotencyKey: `key-${i}` }), TODAY).progress;
  }
  assert.equal(p.finishedKeys.length, MAX_FINISHED_KEYS);
  assert.equal(p.finishedKeys[p.finishedKeys.length - 1], `key-${MAX_FINISHED_KEYS + 4}`);
  assert.equal(p.finishedKeys.includes('key-0'), false);
});

test('loadSave / commitSave / clearSave round-trip and version-gate', () => {
  const store = createMemoryStore();
  commitSave(store, envelope());
  assert.deepEqual(loadSave(store, 'tic-tac-toe', 1).state, { board: [0] });
  assert.equal(loadSave(store, 'tic-tac-toe', 2), null, 'older/newer version is stale');
  assert.equal(loadSave(store, 'gomoku', 1), null, 'wrong game id');
  clearSave(store, 'tic-tac-toe');
  assert.equal(loadSave(store, 'tic-tac-toe', 1), null);
});
