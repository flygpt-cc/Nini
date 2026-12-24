#!/usr/bin/env node
/**
 * tab-coordinator + write-gateway (§11.3, P1-4, R8):
 *
 *   node packages/nini-client-data/scripts/tab-coordinator.test.mjs
 *
 * Covered, one test per rule:
 *   no Web Locks    degraded single writer = itself; leader writes directly
 *   election        A holds the lock → B is a follower; follower commands are
 *                   forwarded, executed once by the leader, and answered
 *   follower writes never touch the DB (execute is only called on the leader)
 *   heartbeat       leader heartbeats keep the follower a follower
 *   2s loss         no heartbeat for 2000ms → `electing`; new commands are
 *                   refused with 「正在切换写者」 (and requeued)
 *   takeover        the lock is granted → leader, epoch bumps, commands flow
 *   no ack          a forwarded command with no ack resolves 「未发送」 after
 *                   ackTimeoutMs and is requeued — never silently dropped
 *   leader lost     mid-flight commands fail explicitly when the writer dies
 *   idempotency     the same command id replayed by a follower executes once
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';

import { buildPackage, loadPackage } from './_build.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

const outDir = buildPackage();
const { TabCoordinator, WriteGateway } = await loadPackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

/* ------------------------------------------------------------------ helpers */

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
      // Step the clock to each due timer, like real time: a re-armed 500ms
      // watchdog must tick at 500/1000/1500/2000, not once at the far end.
      const target = time + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        time = due[1].at;
        due[1].handler();
        for (let i = 0; i < 20; i += 1) await Promise.resolve();
      }
      time = target;
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
    },
  };
}

/** Web Locks subset: FIFO waiters, a held lease, `crash()` drops it silently. */
function createLock() {
  let current = null;
  const waiters = [];
  function grant(onGranted) {
    const lease = {};
    lease.release = () => {
      if (current !== lease) return;
      current = null;
      const next = waiters.shift();
      if (next) grant(next);
    };
    current = lease;
    onGranted(lease.release);
  }
  return {
    port: {
      request(_name, onGranted) {
        if (current) waiters.push(onGranted);
        else grant(onGranted);
      },
    },
    get held() {
      return current !== null;
    },
    get waiting() {
      return waiters.length;
    },
    release() {
      current?.release();
    },
    /** A tab crashed: the lock vanishes and the next waiter is granted. */
    crash() {
      current = null;
      const next = waiters.shift();
      if (next) grant(next);
    },
  };
}

/** BroadcastChannel fan-out: every channel sees every other channel's posts. */
function createBus() {
  const channels = new Set();
  return {
    channel() {
      const handlers = new Set();
      const channel = {
        handlers,
        post(message) {
          const copy = structuredClone(message);
          for (const other of channels) {
            if (other === channel) continue;
            for (const handler of [...other.handlers]) handler(copy);
          }
        },
        subscribe(handler) {
          handlers.add(handler);
          return () => handlers.delete(handler);
        },
        close() {
          channels.delete(channel);
          handlers.clear();
        },
      };
      channels.add(channel);
      return channel;
    },
  };
}

function makeTab(context, tabId, options = {}) {
  const coordinator = new TabCoordinator({
    tabId,
    lock: context.lock.port,
    channel: context.channel.channel(),
    timer: context.timer,
    now: context.timer.now,
    ...(options.coordinator ?? {}),
  });
  const executed = [];
  const requeued = [];
  const invalidated = [];
  const gateway = new WriteGateway({
    coordinator,
    execute: async (command) => {
      executed.push(command);
      return { client_request_id: command.client_request_id ?? command.id };
    },
    requeue: (command, reason) => {
      requeued.push({ command, reason });
    },
    timer: {
      setTimeout: context.timer.setTimeout,
      clearTimeout: context.timer.clearTimeout,
    },
    onInvalidate: (stores, keys) => invalidated.push({ stores, keys }),
    ...(options.gateway ?? {}),
  });
  return { coordinator, gateway, executed, requeued, invalidated };
}

/* ----------------------------------------------------------------- degraded */

test('no Web Locks: degraded single writer = itself', async () => {
  const coordinator = new TabCoordinator({ tabId: 'A', lock: null, channel: null });
  assert.equal(await coordinator.start(), 'leader');
  assert.equal(coordinator.degraded, true);
  assert.equal(coordinator.writable, true);

  const executed = [];
  const gateway = new WriteGateway({
    coordinator,
    execute: async (command) => {
      executed.push(command);
      return { client_request_id: command.client_request_id };
    },
  });
  const receipt = await gateway.submit({
    kind: 'prompt',
    payload: { text: 'hi' },
    client_request_id: 'cr1',
  });
  assert.equal(receipt.status, 'sent');
  assert.equal(executed.length, 1);
  assert.deepEqual(receipt.value, { client_request_id: 'cr1' });
});

/* ---------------------------------------------------- leader + follower relay */

test('leader writes, follower forwards, follower never executes', async () => {
  const context = { timer: manualTimer(), lock: createLock(), channel: null };
  context.channel = createBus();
  const A = makeTab(context, 'A');
  const B = makeTab(context, 'B');

  assert.equal(await A.coordinator.start(), 'leader');
  assert.equal(await B.coordinator.start(), 'electing', 'B is queued behind A');
  assert.equal(context.lock.held, true);

  await context.timer.advance(500); // A's first heartbeat
  assert.equal(B.coordinator.role, 'follower');
  assert.equal(B.coordinator.leaderEpoch, A.coordinator.epoch);

  const receipt = await B.gateway.submit({
    kind: 'prompt',
    payload: { text: 'from B' },
    client_request_id: 'cr-forwarded',
  });

  assert.equal(receipt.status, 'sent');
  assert.deepEqual(receipt.value, { client_request_id: 'cr-forwarded' });
  assert.equal(A.executed.length, 1, 'the leader executed the forwarded command');
  assert.equal(B.executed.length, 0, 'the follower never touched the write path');
  assert.equal(A.coordinator.role, 'leader');
  assert.equal(B.invalidated.length, 1, 'the follower was told to invalidate outbox rows');
  assert.deepEqual(B.invalidated[0], { stores: ['outbox'], keys: ['cr-forwarded'] });
});

test('a held command is idempotent: the same command id executes once', async () => {
  const context = { timer: manualTimer(), lock: createLock(), channel: null };
  context.channel = createBus();
  const A = makeTab(context, 'A');
  await A.coordinator.start();
  const intruder = context.channel.channel();

  const command = {
    type: 'command',
    tab_id: 'B',
    command_id: 'dup-1',
    leader_epoch: 1,
    command: { kind: 'prompt', payload: { text: 'x' } },
  };
  intruder.post(command);
  intruder.post(command);
  for (let i = 0; i < 20; i += 1) await Promise.resolve();

  assert.equal(A.executed.length, 1, 'the leader dedupes a retried command id');
});

/* ------------------------------------------------------------- 2s election */

test('leader silence for 2s → electing: new commands are refused, not queued', async () => {
  const context = { timer: manualTimer(), lock: createLock(), channel: null };
  context.channel = createBus();
  // A "stuck" leader holds the lock but never heartbeats.
  context.lock.port.request('nini-db-writer', () => undefined);
  const B = makeTab(context, 'B');
  const ghost = context.channel.channel();

  await B.coordinator.start();
  ghost.post({ type: 'leader', tab_id: 'ghost', epoch: 1 });
  assert.equal(B.coordinator.role, 'follower');

  await context.timer.advance(1999);
  assert.equal(B.coordinator.role, 'follower', '499ms short of the 2s loss window');

  await context.timer.advance(1);
  assert.equal(B.coordinator.role, 'electing', 'leader lost after 2s');

  const refused = await B.gateway.submit({ kind: 'pin', payload: { pinned: true } });
  assert.equal(refused.status, 'refused');
  assert.equal(refused.reason, 'handover');
  assert.equal(refused.message, '正在切换写者：命令未发送，请稍后重试');
  assert.equal(refused.requeued, true);
  assert.equal(B.requeued.length, 1, 'the refused command went back to the outbox');
  assert.equal(B.executed.length, 0);
});

test('the lock is granted → leader, epoch bumps, commands flow again', async () => {
  const context = { timer: manualTimer(), lock: createLock(), channel: null };
  context.channel = createBus();
  const A = makeTab(context, 'A');
  const B = makeTab(context, 'B');
  await A.coordinator.start();
  await B.coordinator.start();
  await context.timer.advance(500);
  assert.equal(B.coordinator.role, 'follower');

  const epochBefore = A.coordinator.epoch;
  context.lock.crash(); // A dies without releasing
  for (let i = 0; i < 10; i += 1) await Promise.resolve();

  assert.equal(B.coordinator.role, 'leader');
  assert.equal(B.coordinator.epoch, epochBefore + 1);
  assert.equal(B.coordinator.degraded, false);

  const receipt = await B.gateway.submit({
    kind: 'rename',
    payload: { title: 'x' },
    client_request_id: 'cr2',
  });
  assert.equal(receipt.status, 'sent');
  assert.equal(B.executed.length, 1);
});

/* ------------------------------------------------------- un-acked = not sent */

test('a forwarded command with no ack resolves 「未发送」 and is requeued', async () => {
  const context = { timer: manualTimer(), lock: createLock(), channel: null };
  context.channel = createBus();
  context.lock.port.request('nini-db-writer', () => undefined); // ghost leader: never acks
  const B = makeTab(context, 'B', {
    coordinator: { leaderLostMs: 60_000 }, // isolate the ack timeout from re-election
    gateway: { ackTimeoutMs: 2000 },
  });
  const ghost = context.channel.channel();
  await B.coordinator.start();
  ghost.post({ type: 'leader', tab_id: 'ghost', epoch: 1 });
  assert.equal(B.coordinator.role, 'follower');

  let settled = null;
  const pending = B.gateway.submit({
    kind: 'prompt',
    payload: { text: 'lost' },
    client_request_id: 'cr3',
  });
  pending.then((receipt) => {
    settled = receipt;
  });

  await context.timer.advance(1999);
  assert.equal(settled, null, 'no premature "sent"');
  assert.equal(B.gateway.inflight, 1);

  await context.timer.advance(1);
  const receipt = await pending;
  assert.equal(receipt.status, 'not-sent');
  assert.equal(receipt.reason, 'ack-timeout');
  assert.match(receipt.message, /未发送/);
  assert.equal(receipt.requeued, true);
  assert.equal(B.gateway.inflight, 0);
  assert.deepEqual(
    B.requeued.map((row) => row.reason),
    ['ack-timeout'],
  );
  assert.equal(B.executed.length, 0);
});

test('a leader that disappears mid-flight fails the command explicitly', async () => {
  const context = { timer: manualTimer(), lock: createLock(), channel: null };
  context.channel = createBus();
  context.lock.port.request('nini-db-writer', () => undefined);
  const B = makeTab(context, 'B', { gateway: { ackTimeoutMs: 60_000 } });
  const ghost = context.channel.channel();
  await B.coordinator.start();
  ghost.post({ type: 'leader', tab_id: 'ghost', epoch: 1 });

  const pending = B.gateway.submit({
    kind: 'queue',
    payload: { text: 'q' },
    client_request_id: 'cr4',
  });
  assert.equal(B.gateway.inflight, 1);

  await context.timer.advance(2000); // heartbeat gap → electing
  const receipt = await pending;
  assert.equal(B.coordinator.role, 'electing');
  assert.equal(receipt.status, 'not-sent');
  assert.equal(receipt.reason, 'leader-lost');
  assert.equal(receipt.requeued, true);
  assert.equal(B.requeued.length, 1);
});

test('stop() while queued never becomes a ghost leader: the lease passes straight on', async () => {
  const context = { timer: manualTimer(), lock: createLock(), channel: null };
  context.channel = createBus();
  const A = makeTab(context, 'A');
  const B = makeTab(context, 'B');
  const C = makeTab(context, 'C');
  assert.equal(await A.coordinator.start(), 'leader');
  assert.equal(await B.coordinator.start(), 'electing');
  assert.equal(await C.coordinator.start(), 'electing');
  assert.equal(context.lock.waiting, 2);

  B.coordinator.stop();
  assert.equal(B.coordinator.role, 'idle');
  A.coordinator.stop();
  // B's queued request is granted and immediately handed on, never held.
  assert.equal(B.coordinator.role, 'idle', 'a stopped coordinator must not become leader');
  assert.equal(C.coordinator.role, 'leader', 'the lease reaches the next live waiter');
  assert.equal(context.lock.held, true);

  C.coordinator.stop();
  assert.equal(context.lock.held, false, 'stopping the last writer releases the lease');
});
