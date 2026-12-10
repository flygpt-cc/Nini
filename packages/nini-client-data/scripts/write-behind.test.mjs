#!/usr/bin/env node
/**
 * write-behind (§6.4) on the real `src/*.ts`:
 *
 *   node packages/nini-client-data/scripts/write-behind.test.mjs
 *
 * Covered, one test per rule:
 *   merge by (store,key)  a burst of part deltas costs one row write per flush
 *   200ms / 128           the batching window fires, and one flush never exceeds
 *                         `maxBatch` (unless a single event needs more)
 *   I7 / §6.4             data + `persisted_seq` land in one `commitEvents`, and
 *                         the cursor never passes a mutation still in the queue
 *   failure               the queue survives, backoff doubles, 3 consecutive
 *                         failures report `storage_degraded`
 *   control-only advance  an applied seq without mutations still gets persisted
 *   local writes          snapshot/backfill rows are written but never move the
 *                         cursor (§5.4 C)
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';

import { hostFacade } from './_host.mjs';
import { buildPackage, loadPackage } from './_build.mjs';
import { NOW, messageDoc, partDoc, scope, sessionDoc } from './contract.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

const outDir = buildPackage();
const { HOST0, MemoryStorage, WriteBehind } = await loadPackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const now = () => NOW;
const put = (store, key, doc) => ({ store, key, op: 'put', doc });

/** Deterministic timer: nothing fires until `advance()` moves the clock. */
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
    /** Delays of the timers currently armed, in ms from "now". */
    pending() {
      return [...timers.values()].map((timer) => timer.at - time);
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
        await Promise.resolve();
      }
    },
  };
}

/** Fails the first `failures` `commitEvents` calls, then behaves normally. */
function flakyStorage(storage, failures = 1) {
  let remaining = failures;
  const calls = [];
  return new Proxy(storage, {
    get(target, prop, receiver) {
      if (prop === 'commitEvents') {
        return async (mutations, upTo) => {
          calls.push(upTo);
          if (remaining > 0) {
            remaining -= 1;
            throw new Error('injected storage failure');
          }
          return target.commitEvents(mutations, upTo);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

async function openStorage(options = {}) {
  const base = new MemoryStorage({ now, ...options });
  await base.open(scope);
  return hostFacade(base, HOST0);
}

/* ------------------------------------------------------------------- merge */

test('mutations are merged by (store, key): one row, last value wins', async () => {
  const storage = await openStorage();
  const timer = manualTimer();
  const writeBehind = new WriteBehind({ storage, timer });

  writeBehind.enqueue([put('parts', 'prt_1', partDoc('prt_1', 'msg_1', 'he', 0, 1))], 1);
  writeBehind.enqueue([put('parts', 'prt_1', partDoc('prt_1', 'msg_1', 'hello', 0, 2))], 2);
  writeBehind.enqueue([put('parts', 'prt_1', partDoc('prt_1', 'msg_1', 'hello!', 0, 3))], 3);
  assert.equal(writeBehind.stats.pending, 1, 'three deltas coalesce into one pending write');

  const result = await writeBehind.flushNow();
  assert.equal(result.kind, 'flushed');
  assert.equal(result.up_to, 3);
  assert.equal(result.mutations, 1);
  assert.equal(writeBehind.stats.mutations_written, 1);

  const rows = await storage.scan('parts');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, 'hello!');
  const cursor = await storage.getCursor();
  assert.equal(cursor.persisted_seq, 3);
  assert.equal(cursor.applied_seq, 3);
});

test('a put followed by a delete for the same key writes only the delete', async () => {
  const storage = await openStorage();
  const writeBehind = new WriteBehind({ storage, timer: manualTimer() });

  writeBehind.enqueue([put('sessions', 'ses_1', sessionDoc(1))], 1);
  writeBehind.enqueue([{ store: 'sessions', key: 'ses_1', op: 'delete' }], 2);
  await writeBehind.flushNow();

  assert.equal(writeBehind.stats.mutations_written, 1);
  assert.equal(await storage.count('sessions'), 0);
  assert.equal((await storage.getCursor()).persisted_seq, 2);
});

/* ---------------------------------------------------------------- batching */

test('the 200ms window flushes once for a burst of events', async () => {
  const storage = await openStorage();
  const timer = manualTimer();
  const writeBehind = new WriteBehind({ storage, timer, intervalMs: 200 });
  writeBehind.start();
  test.after(() => writeBehind.stop());

  writeBehind.enqueue([put('sessions', 'ses_1', sessionDoc(1))], 1);
  writeBehind.enqueue([put('messages', 'msg_1', messageDoc('msg_1', 2, NOW))], 2);
  assert.deepEqual(timer.pending(), [200], 'one window, not one timer per event');
  assert.equal(writeBehind.stats.batches, 0, 'nothing is written before the window closes');

  await timer.advance(200);
  await writeBehind.idle();

  assert.equal(writeBehind.stats.batches, 1);
  assert.equal(writeBehind.stats.mutations_written, 2);
  assert.equal((await storage.getCursor()).persisted_seq, 2);
  assert.equal((await storage.scan('sessions')).length, 1);
  assert.equal((await storage.scan('messages')).length, 1);
});

test('one flush never exceeds maxBatch, so a huge burst drains in batches', async () => {
  const storage = await openStorage();
  const writeBehind = new WriteBehind({ storage, timer: manualTimer(), maxBatch: 128 });

  for (let seq = 1; seq <= 200; seq += 1) {
    writeBehind.enqueue([put('messages', `msg_${seq}`, messageDoc(`msg_${seq}`, seq, NOW))], seq);
  }
  assert.equal(writeBehind.stats.pending, 200);

  const result = await writeBehind.flushNow();
  assert.equal(result.kind, 'flushed');
  assert.equal(writeBehind.stats.batches, 2, '128 + 72');
  assert.equal(writeBehind.stats.mutations_written, 200);
  assert.equal(writeBehind.stats.pending, 0);
  assert.equal(await storage.count('messages'), 200);
  assert.equal((await storage.getCursor()).persisted_seq, 200);
});

test('mutations that share one event seq are never split across batches', async () => {
  const storage = await openStorage();
  const writeBehind = new WriteBehind({ storage, timer: manualTimer(), maxBatch: 2 });

  // turn.started projects two rows (turns + session_runtime) at the same seq;
  // splitting them would let the cursor cover half an event.
  writeBehind.enqueue(
    [
      put('turns', 'msg_1', { message_id: 'msg_1', session_id: 'ses_1', started_at: NOW }),
      put('session_runtime', 'ses_1', { session_id: 'ses_1', phase: 'running' }),
    ],
    1,
  );
  writeBehind.enqueue([put('messages', 'msg_2', messageDoc('msg_2', 2, NOW))], 2);

  await writeBehind.flushNow();
  assert.equal(writeBehind.stats.batches, 2);
  assert.equal(writeBehind.stats.mutations_written, 3);
  assert.equal((await storage.getCursor()).persisted_seq, 2);
});

/* --------------------------------------------------- cursor-vs-queue guard */

test('the cursor never passes a mutation that is still queued', async () => {
  const storage = await openStorage();
  const writeBehind = new WriteBehind({ storage, timer: manualTimer(), maxBatch: 1 });

  writeBehind.enqueue([put('messages', 'msg_10', messageDoc('msg_10', 10, NOW))], 10);
  // An out-of-order enqueue (e.g. a re-delivered older event) lands behind seq 10.
  writeBehind.enqueue([put('messages', 'msg_5', messageDoc('msg_5', 5, NOW))], 5);

  await writeBehind.flushOnce();
  const afterFirst = await storage.getCursor();
  assert.equal(afterFirst.persisted_seq, 4, 'clamped to min(remaining) - 1, never optimistic');
  assert.equal(await storage.count('messages'), 1);

  // Draining the rest writes the older row and only then lets the cursor catch up.
  await writeBehind.flushNow();
  const afterSecond = await storage.getCursor();
  assert.equal(afterSecond.persisted_seq, 10);
  assert.equal(await storage.count('messages'), 2);
  assert.equal(writeBehind.degraded, false);
});

/* ----------------------------------------------------------------- failure */

test('a failed flush keeps the queue and the next attempt commits everything', async () => {
  const storage = flakyStorage(await openStorage(), 1);
  const writeBehind = new WriteBehind({ storage, timer: manualTimer() });

  writeBehind.enqueue(
    [
      put('sessions', 'ses_1', sessionDoc(1)),
      put('messages', 'msg_1', messageDoc('msg_1', 1, NOW)),
    ],
    1,
  );

  const failed = await writeBehind.flushNow();
  assert.equal(failed.kind, 'failed', 'the batch did not land');
  assert.equal(writeBehind.stats.pending, 2, 'nothing is dropped on failure');
  assert.equal(
    await storage.getCursor(),
    undefined,
    'no half state: cursor and rows stay invisible',
  );
  assert.deepEqual(await storage.scan('sessions'), []);

  const retried = await writeBehind.flushNow();
  assert.equal(retried.kind, 'flushed');
  assert.equal((await storage.getCursor()).persisted_seq, 1);
  assert.equal((await storage.scan('sessions')).length, 1);
  assert.equal((await storage.scan('messages')).length, 1);
  assert.equal(writeBehind.stats.consecutive_failures, 0);
});

test('backoff doubles and 3 consecutive failures report storage_degraded', async () => {
  const storage = flakyStorage(await openStorage(), 3);
  const timer = manualTimer();
  const degraded = [];
  const writeBehind = new WriteBehind({
    storage,
    timer,
    backoffBaseMs: 200,
    backoffMaxMs: 30_000,
    maxFailures: 3,
    onDegraded: (info) => degraded.push(info.consecutive_failures),
  });
  writeBehind.start();
  test.after(() => writeBehind.stop());

  writeBehind.enqueue([put('sessions', 'ses_1', sessionDoc(1))], 1);

  assert.equal((await writeBehind.flushNow()).kind, 'failed');
  assert.deepEqual(timer.pending(), [200], 'first retry waits one base interval');
  assert.equal((await writeBehind.flushNow()).kind, 'failed');
  assert.deepEqual(timer.pending(), [400], 'exponential: 200 → 400');
  assert.equal((await writeBehind.flushNow()).kind, 'failed');
  assert.deepEqual(timer.pending(), [800]);

  assert.equal(writeBehind.degraded, true, 'memory-only after maxFailures');
  assert.deepEqual(degraded, [3], 'the transition is reported exactly once');
  assert.equal(writeBehind.stats.consecutive_failures, 3);

  const recovered = await writeBehind.flushNow();
  assert.equal(recovered.kind, 'flushed', 'the 4th attempt succeeds');
  assert.equal(writeBehind.degraded, false);
  assert.equal((await storage.getCursor()).persisted_seq, 1);
});

/* --------------------------------------------------- control-only / local */

test('an applied seq without mutations still advances persisted_seq', async () => {
  const storage = await openStorage();
  const writeBehind = new WriteBehind({ storage, timer: manualTimer() });

  // e.g. an unknown event type or an event fully covered by a snapshot waterline.
  writeBehind.advance(3);
  assert.equal(writeBehind.stats.pending, 0);
  assert.equal(writeBehind.stats.pending_advance, 3);

  const result = await writeBehind.flushNow();
  assert.equal(result.kind, 'flushed');
  assert.equal(writeBehind.stats.mutations_written, 0);
  assert.equal((await storage.getCursor()).persisted_seq, 3);
});

test('local writes (snapshot / backfill) are persisted but never move the cursor', async () => {
  const storage = await openStorage();
  const writeBehind = new WriteBehind({ storage, timer: manualTimer() });

  writeBehind.enqueue([put('sessions', 'ses_1', sessionDoc(7))], 7);
  await writeBehind.flushNow();
  assert.equal((await storage.getCursor()).persisted_seq, 7);

  writeBehind.enqueueLocal([
    put('messages', 'msg_old', messageDoc('msg_old', 0, '2026-12-01T00:00:00.000Z')),
  ]);
  await writeBehind.flushNow();

  assert.equal((await storage.scan('messages')).length, 1, 'the backfilled row is on disk');
  assert.equal(
    (await storage.getCursor()).persisted_seq,
    7,
    '§5.4 C: backfill never advances the cursor',
  );
  assert.equal(writeBehind.stats.persisted_seq, 7);
});

test('flushNow is a no-op when there is nothing to write', async () => {
  const storage = await openStorage();
  const writeBehind = new WriteBehind({ storage, timer: manualTimer() });
  assert.equal((await writeBehind.flushNow()).kind, 'idle');
  assert.equal(await storage.getCursor(), undefined, 'an empty queue never creates a cursor row');
});
