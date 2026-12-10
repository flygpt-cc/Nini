#!/usr/bin/env node
/**
 * The production `writeMismatch` writer (§11.2 "差异只记录，不自动采纳"):
 *
 *   node packages/nini-client-data/scripts/mismatch-writer.test.mjs
 *
 * Before this slice the gate could only hold divergence in memory: with no
 * writer supplied, `writeMismatch` was never called and every sample vanished
 * with the tab. This file proves the account-scoped IndexedDB store:
 *
 *   persist + read back   write → close → reopen → the row is still there
 *   desensitised          only ids/fields/window/digests, never transcript text
 *   stable key            the same sample in the same window upserts, a new
 *                         window is a new row
 *   failing sink          a closed storage is reported through `onError` and
 *                         counted; the sampling loop is never thrown into
 *   composition default   `createWebDataLayer({ shadow })` without an explicit
 *                         writer lands the mismatch in `mismatches` by itself
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';

import { hostFacade } from './_host.mjs';
import { buildPackage, loadPackage } from './_build.mjs';
import { createFakeIndexedDB } from './fake-indexeddb.mjs';
import { NOW, scope } from './contract.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

const outDir = buildPackage();
const {
  HOST0,
  IndexedDbStorage,
  MISMATCH_STORE,
  MemoryStorage,
  createIndexedDbMismatchWriter,
  createWebDataLayer,
} = await loadPackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

/** Slice 0: the layer exposes the base port; data reads go through a host view. */
const viewOf = (layer) => layer.storage.for(HOST0);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, { timeout = 2000, step = 5 } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error('until(): condition not met in time');
    await sleep(step);
  }
}

const sample = {
  entity_id: 'session:ses_1',
  field: 'title',
  sample_point: 'w1',
  left_kind: 'string',
  right_kind: 'string',
  left_digest: '0123456789abcdef',
  right_digest: 'fedcba9876543210',
};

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

/* ------------------------------------------------------- persist + read back */

test('mismatch evidence lands in IndexedDB and survives a close/reopen', async () => {
  const factory = createFakeIndexedDB();
  const databaseName = 'nini-shadow-abc123';
  const open = async () => {
    const base = new IndexedDbStorage({ factory, databaseName, now: () => NOW });
    await base.open(scope);
    return hostFacade(base, HOST0);
  };

  const storage = await open();
  const writer = createIndexedDbMismatchWriter({ storage, accountId: 'acc_1', now: () => NOW });
  await writer.write(sample);

  assert.equal(writer.stats.written, 1);
  assert.equal(writer.stats.failed, 0);
  const [row] = await writer.readAll();
  assert.ok(row, 'the row is readable immediately');
  assert.match(row.id, /^m_[0-9a-f]{16}$/);
  assert.equal(row.kind, 'mismatch');
  assert.equal(row.account_id, 'acc_1');
  assert.equal(row.entity_id, 'session:ses_1');
  assert.equal(row.field, 'title');
  assert.equal(row.sample_point, 'w1');
  assert.match(row.digest16, /^[0-9a-f]{16}$/);
  assert.equal(row.created_at, NOW);
  assert.equal(row.deleted, 0);

  // Desensitised: a reader only ever sees ids, field names and digests.
  const serialised = JSON.stringify(await writer.readAll());
  assert.equal(serialised.includes('hello'), false);
  assert.equal(serialised.includes('007'), false);
  assert.equal(serialised.includes('text'), false);

  // Read it back through the storage port too (the store is in the schema).
  const direct = await storage.get(MISMATCH_STORE, row.id);
  assert.equal(direct.digest16, row.digest16);
  assert.equal(await storage.count(MISMATCH_STORE), 1);
  await storage.close();

  // A new tab: new storage instance, same database, same rows.
  const reopened = await open();
  const reread = await createIndexedDbMismatchWriter({
    storage: reopened,
    accountId: 'acc_1',
    now: () => NOW,
  }).readAll();
  assert.equal(reread.length, 1);
  assert.equal(reread[0].id, row.id);
  assert.equal(reread[0].digest16, row.digest16);
  assert.equal(reread[0].left_digest, '0123456789abcdef');
  await reopened.close();
});

/* ------------------------------------------- stable key + failing sink path */

test('the same sample upserts, a new window is a new row, and a closed sink only reports', async () => {
  const base = new MemoryStorage();
  await base.open(scope);
  const storage = hostFacade(base, HOST0);
  const errors = [];
  const writer = createIndexedDbMismatchWriter({
    storage,
    accountId: 'acc_1',
    now: () => NOW,
    onError: (error) => errors.push(error),
  });

  await writer.write(sample);
  await writer.write(sample);
  assert.equal(await writer.count(), 1, 'the same window+entity+field cannot duplicate');

  await writer.write({ ...sample, sample_point: 'w2' });
  assert.equal(await writer.count(), 2, 'a different sample point is separate evidence');
  assert.equal(writer.stats.written, 3);

  // Failure path: the sink is closed. The write must resolve (the shadow
  // sampler awaits it) and the failure must be visible, not swallowed silently.
  await storage.close();
  await writer.write({ ...sample, sample_point: 'w3' });
  assert.equal(writer.stats.failed, 1);
  assert.match(writer.lastError, /closed|open\(scope\)/);
  assert.equal(errors.length, 1, 'onError saw the failure');
  assert.equal(writer.stats.written, 3, 'a failed write is not counted as written');
});

/* ------------------------------------------------ composition default wiring */

test('createWebDataLayer without an explicit writer records mismatches itself', async () => {
  const timer = manualTimer();
  const layer = createWebDataLayer({
    scope,
    dataLayer: 'shadow',
    storage: () => new MemoryStorage(),
    timer,
    now: () => timer.now(),
    nowIso: () => NOW,
    shadow: {
      quietMs: 500,
      minCompared: 1,
      readOld: async () => {
        const sessions = await viewOf(layer).scan('sessions');
        const cursor = await viewOf(layer).getCursor();
        return {
          sessions: sessions.map((row) => ({ ...row, title: 'a different title' })),
          messages: await viewOf(layer).scan('messages'),
          parts: await viewOf(layer).scan('parts'),
          session_runtime: await viewOf(layer).scan('session_runtime'),
          stream_cursors: cursor
            ? [
                {
                  stream_id: 'global',
                  applied_seq: cursor.applied_seq,
                  persisted_seq: cursor.persisted_seq,
                },
              ]
            : [],
        };
      },
      // No `writeMismatch`: the production default must be wired by the root.
    },
  });

  try {
    await layer.start();
    await layer.feed({
      v: 1,
      seq: 1,
      ts: NOW,
      type: 'session.updated',
      session: 'ses_1',
      data: { session: { id: 'ses_1', title: 'hello', status: 'idle', updated_at: NOW } },
    });
    await timer.advance(500);
    await until(async () => (await viewOf(layer).count(MISMATCH_STORE)) === 1);

    const rows = await viewOf(layer).scan(MISMATCH_STORE);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, 'mismatch');
    assert.equal(rows[0].entity_id, 'session:ses_1');
    assert.equal(rows[0].field, 'title');
    assert.equal(rows[0].sample_point, 'w1');
    assert.match(rows[0].digest16, /^[0-9a-f]{16}$/);
    assert.equal(
      JSON.stringify(rows).includes('a different title'),
      false,
      'the value never leaves the gate, even in the evidence row',
    );
    assert.equal(
      layer.shadow.windows[0].mismatch,
      1,
      'the window that produced it really mismatched',
    );
  } finally {
    await layer.stop();
  }
});
