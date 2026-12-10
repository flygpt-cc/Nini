#!/usr/bin/env node
/**
 * composition-web shadow wiring (§11.1 P0, §11.3 kill switch) on the real
 * `src/*.ts`:
 *
 *   node packages/nini-client-data/scripts/composition-web.test.mjs
 *
 * Covered:
 *   kill switch      `dataLayer=off` never opens storage and `feed()` is skipped
 *   shadow DB only   the engine opens/writes `nini-shadow-<accountKey>`; the
 *                    production `nini-client-<accountKey>` database is never named
 *   start/stop       idempotent start, stop releases storage, restart reads the
 *                    persisted rows back (the §11.2 read-back requirement)
 *   sampler wiring   the 500ms quiet window samples the new engine and counts
 *                    mismatches (flush-gated)
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';

import { buildPackage, loadPackage } from './_build.mjs';
import { createFakeIndexedDB } from './fake-indexeddb.mjs';
import { NOW, scope } from './contract.mjs';

const outDir = buildPackage();
const { IndexedDbStorage, MemoryStorage, createWebDataLayer } = await loadPackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const now = () => NOW;

function manualTimer() {
  let time = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => time,
    setTimeout(handler, ms) {
      const id = nextId;
      nextId += 1;
      timers.set(id, { handler, at: time + ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    async advance(ms) {
      time += ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= time)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        due[1].handler();
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
      }
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    },
  };
}

const sessionFrame = (seq, overrides = {}) => ({
  v: 1,
  seq,
  ts: NOW,
  type: 'session.created',
  session: 'ses_1',
  data: {
    session: {
      id: 'ses_1',
      title: 'hello',
      status: 'idle',
      created_at: NOW,
      updated_at: NOW,
      ...overrides,
    },
  },
});

test('kill switch: dataLayer=off opens nothing and feed() is skipped', async () => {
  const requested = [];
  const layer = createWebDataLayer({
    scope,
    dataLayer: 'off',
    storage: (name) => {
      requested.push(name);
      return new MemoryStorage();
    },
  });

  const status = await layer.start();
  assert.equal(status.mode, 'off');
  assert.equal(status.started, false);
  assert.deepEqual(requested, []);
  assert.equal(await layer.feed(sessionFrame(1)), 'skipped');
  assert.equal(layer.query, null);
  assert.equal(layer.sync, null);
  await layer.stop();
});

test('shadow mode opens and writes only nini-shadow-<accountKey>', async () => {
  const factory = createFakeIndexedDB();
  const requested = [];
  const layer = createWebDataLayer({
    scope,
    dataLayer: 'shadow',
    storage: (name) => {
      requested.push(name);
      return new IndexedDbStorage({ factory, databaseName: name, now });
    },
    timer: manualTimer(),
    nowIso: () => NOW,
  });

  const status = await layer.start();
  assert.equal(status.started, true);
  assert.equal(status.database_name, 'nini-shadow-abc123');
  assert.deepEqual(requested, ['nini-shadow-abc123']);
  assert.deepEqual(factory.databaseNames(), ['nini-shadow-abc123']);

  assert.equal(await layer.feed(sessionFrame(1)), 'applied');
  await layer.writeBehind.flushNow();

  const row = await layer.storage.get('sessions', 'ses_1');
  assert.equal(row.title, 'hello');
  assert.equal(layer.query.select({ store: 'sessions' }).items.length, 1);
  assert.equal(layer.applier.cursor.applied_seq, 1);

  await layer.stop();
  assert.equal(layer.started, false);
  assert.equal(layer.storage, null);
  assert.deepEqual(factory.databaseNames(), ['nini-shadow-abc123']);
});

test('start is idempotent and a restart reads the shadow rows back', async () => {
  const factory = createFakeIndexedDB();
  const make = () =>
    createWebDataLayer({
      scope,
      dataLayer: 'shadow',
      storage: (name) => new IndexedDbStorage({ factory, databaseName: name, now }),
      timer: manualTimer(),
      nowIso: () => NOW,
    });

  const first = make();
  await first.start();
  const again = await first.start();
  assert.equal(again.started, true);
  await first.feed(sessionFrame(1));
  await first.writeBehind.flushNow();
  await first.stop();

  const second = make();
  const status = await second.start();
  assert.equal(status.persisted_seq, 1);
  assert.equal(second.query.get('sessions', 'ses_1').title, 'hello');
  await second.stop();
});

test('setMode is the kill switch: allowed while stopped, refused while running', async () => {
  const layer = createWebDataLayer({
    scope,
    dataLayer: 'off',
    storage: () => new MemoryStorage(),
  });
  layer.setMode('shadow');
  await layer.start();
  assert.throws(() => layer.setMode('off'), /stop\(\) before changing dataLayer/);
  await layer.stop();
  layer.setMode('off');
  assert.equal(layer.mode, 'off');
});

test('shadow sampler is flush-gated and counts a mismatch', async () => {
  const timer = manualTimer();
  let right = 'hello';
  const layer = createWebDataLayer({
    scope,
    dataLayer: 'shadow',
    storage: () => new MemoryStorage(),
    timer,
    nowIso: () => NOW,
    shadowSample: () => [
      {
        entity: 'session:ses_1',
        id: 'ses_1',
        field: 'title',
        left: layer.query.get('sessions', 'ses_1')?.title,
        right,
      },
    ],
    shadow: { quietMs: 500, minCompared: 1 },
  });

  await layer.start();
  await layer.feed(sessionFrame(1));
  await layer.writeBehind.flushNow();
  await timer.advance(500);

  assert.equal(layer.shadow.windows.length, 1);
  assert.equal(layer.shadow.windows[0].flushed, true);
  assert.equal(layer.shadow.windows[0].compared, 1);
  assert.equal(layer.shadow.windows[0].passed, true);

  right = 'something else';
  await layer.feed(sessionFrame(2, { title: 'hello again' }));
  await layer.writeBehind.flushNow();
  await timer.advance(500);

  assert.equal(layer.shadow.windows.length, 2);
  assert.equal(layer.shadow.windows[1].mismatch, 1);
  assert.equal(layer.shadow.windows[1].passed, false);
  assert.equal(layer.shadow.windows[1].mismatches[0].field, 'title');
  await layer.stop();
});
