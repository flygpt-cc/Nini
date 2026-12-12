#!/usr/bin/env node
/**
 * Cross-tab wiring in the composition root (§11.3, P1-4, R8):
 *
 *   node packages/nini-client-data/scripts/cross-tab.test.mjs
 *
 * The coordinator + gateway already had unit tests with hand-built ports. This
 * file proves the *adapters* and the *composition root* use them:
 *
 *   weblocks     `navigator.locks` → `LeaderLockPort`; absent API → `null`
 *   broadcast    `BroadcastChannel` → `ChannelPort`; absent API → `null`
 *   composition  `createWebDataLayer` elects a leader, a follower's command is
 *                forwarded and executed once by the leader's real outbox
 *   degraded     no Web Locks → `degraded: true`, single writer, still writes
 *   freeze       `OpsGate.beginPurge()` freezes the gateway before any write
 *   no ack       an un-acked command resolves 「未发送」 and is requeued to its
 *                own outbox (the failure path that must stay visible)
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';

import { buildPackage, loadPackage } from './_build.mjs';
import { scope } from './contract.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

const outDir = buildPackage();
const { HOST0, MemoryStorage, createBroadcastChannelPort, createWebDataLayer, createWebLocksLeaderLock } =
  await loadPackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

/** Slice 0: the layer exposes the base port; data reads go through a host view. */
const viewOf = (layer) => layer.storage.for(HOST0);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tick = async (times = 12) => {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
};

/* ------------------------------------------------------------------ doubles */

/** `LockManager` with the Web Locks semantics the adapter relies on: the lock
 * is held for as long as the callback's promise is pending. */
function fakeLocks() {
  const waiters = [];
  let holder = null;

  function grant(callback, resolve) {
    const token = { name: 'fake-lock', mode: 'exclusive' };
    holder = token;
    const handOver = () => {
      if (holder !== token) return;
      holder = null;
      const next = waiters.shift();
      if (next) grant(next.callback, next.resolve);
    };
    void Promise.resolve(callback(token)).then(
      () => {
        handOver();
        resolve();
      },
      () => {
        handOver();
        resolve();
      },
    );
  }

  return {
    request(_name, callback) {
      return new Promise((resolve) => {
        if (holder) waiters.push({ callback, resolve });
        else grant(callback, resolve);
      });
    },
    get held() {
      return holder !== null;
    },
    get waiting() {
      return waiters.length;
    },
  };
}

/** `BroadcastChannel` bus: structured clone, no self-echo, `close()` detaches. */
function fakeBroadcastBus() {
  const channels = new Set();
  const state = { opened: 0, closed: 0 };
  return {
    get opened() {
      return state.opened;
    },
    get closed() {
      return state.closed;
    },
    create(name) {
      const listeners = new Set();
      const api = {
        name,
        onmessage: null,
        postMessage(message) {
          const copy = structuredClone(message);
          for (const other of channels) {
            if (other === api) continue;
            for (const listener of [...other.listeners]) listener({ data: copy });
          }
        },
        addEventListener(type, listener) {
          if (type === 'message') listeners.add(listener);
        },
        removeEventListener(type, listener) {
          if (type === 'message') listeners.delete(listener);
        },
        close() {
          channels.delete(api);
          listeners.clear();
          state.closed += 1;
        },
        get listeners() {
          return listeners;
        },
      };
      channels.add(api);
      state.opened += 1;
      return api;
    },
  };
}

/** `ChannelPort` bus for two composition roots in one process. */
function channelBus() {
  const channels = new Set();
  return {
    channel() {
      const handlers = new Set();
      const port = {
        handlers,
        post(message) {
          const copy = structuredClone(message);
          for (const other of channels) {
            if (other === port) continue;
            for (const handler of [...other.handlers]) handler(structuredClone(copy));
          }
        },
        subscribe(handler) {
          handlers.add(handler);
          return () => handlers.delete(handler);
        },
        close() {
          channels.delete(port);
          handlers.clear();
        },
      };
      channels.add(port);
      return port;
    },
  };
}

function makeLayer(overrides = {}) {
  return createWebDataLayer({
    scope,
    dataLayer: 'shadow',
    storage: () => new MemoryStorage(),
    ...overrides,
  });
}

/* ------------------------------------------------------------- lock adapter */

test('weblocks adapter: absent API → null; lease is held, queued, then handed over', async () => {
  assert.equal(createWebLocksLeaderLock(null), null, 'no Web Locks is an explicit null');
  assert.equal(
    createWebLocksLeaderLock({}),
    null,
    'an object without request() is not a lock manager',
  );

  const manager = fakeLocks();
  const port = createWebLocksLeaderLock(manager);
  assert.ok(port);

  const events = [];
  const releases = [];
  port.request('nini-db-writer', (release) => {
    events.push('A');
    releases.push(release);
  });
  await tick();
  assert.deepEqual(events, ['A'], 'a free lock is granted');
  assert.equal(manager.held, true);

  port.request('nini-db-writer', (release) => {
    events.push('B');
    releases.push(release);
  });
  await tick();
  assert.deepEqual(events, ['A'], 'B waits while A holds the lease');
  assert.equal(manager.waiting, 1);

  releases[0]();
  await tick();
  assert.deepEqual(events, ['A', 'B'], 'release hands the lease to the next waiter');
  assert.equal(manager.held, true);
  releases[1]();
  await tick();
  assert.equal(manager.held, false);
});

/* ---------------------------------------------------------- channel adapter */

test('broadcast adapter: absent API → null; fan-out without self-echo; close detaches', () => {
  assert.equal(createBroadcastChannelPort('nini-db', null), null);

  const bus = fakeBroadcastBus();
  const a = createBroadcastChannelPort('nini-db', (name) => bus.create(name));
  const b = createBroadcastChannelPort('nini-db', (name) => bus.create(name));
  assert.ok(a && b);

  const seenA = [];
  const seenB = [];
  a.subscribe((message) => seenA.push(message));
  b.subscribe((message) => seenB.push(message));

  a.post({ type: 'leader', tab_id: 'A', epoch: 1 });
  assert.deepEqual(seenB, [{ type: 'leader', tab_id: 'A', epoch: 1 }], 'a peer receives it');
  assert.deepEqual(seenA, [], 'BroadcastChannel never echoes to the sender');

  b.close();
  assert.equal(bus.closed, 1, 'close() closes the underlying channel');
  a.post({ type: 'heartbeat', tab_id: 'A', epoch: 1, at: 1 });
  assert.deepEqual(seenB, [{ type: 'leader', tab_id: 'A', epoch: 1 }], 'a closed port is detached');
  a.close();
});

/* ----------------------------------------------------- composition wiring */

test('composition root: leader elects, follower forwards, the leader writes the outbox once', async () => {
  const locks = fakeLocks();
  const port = createWebLocksLeaderLock(locks);
  const bus = channelBus();
  const A = makeLayer({
    crossTab: {
      tabId: 'A',
      lock: port,
      channel: bus.channel(),
      heartbeatMs: 10,
      leaderLostMs: 1000,
    },
  });
  const B = makeLayer({
    crossTab: {
      tabId: 'B',
      lock: port,
      channel: bus.channel(),
      heartbeatMs: 10,
      leaderLostMs: 1000,
    },
  });

  try {
    await A.start();
    assert.equal(A.coordinator.role, 'leader', 'A holds the lease');
    assert.equal(A.coordinator.degraded, false);
    assert.ok(A.gateway, 'the gateway is created behind the coordinator');
    assert.equal(typeof A.gateway.request, 'function', 'gateway.request() is the upper-layer entry');
    assert.ok(A.opsGate, 'the ops gate exists first: the freeze predicate can read it');
    assert.equal(locks.held, true);

    await B.start();
    assert.equal(B.coordinator.role, 'electing', 'B waits for the lease');
    assert.equal(locks.waiting, 1, 'B is queued in Web Locks, not granted');
    // A heartbeats every 10ms; once B hears one it is a follower.
    await sleep(60);
    assert.equal(B.coordinator.role, 'follower');
    assert.equal(B.coordinator.leaderEpoch, A.coordinator.epoch);

    const local = await A.request({
      id: 'cr_a',
      kind: 'prompt',
      payload: { text: 'from the leader' },
      client_request_id: 'cr_a',
    });
    assert.equal(local.status, 'sent');
    assert.deepEqual(local.value, { client_request_id: 'cr_a', kind: 'prompt', status: 'pending' });
    const rowA = await viewOf(A).get('outbox', 'cr_a');
    assert.ok(rowA, 'the real outbox row is durable');
    assert.equal(rowA.kind, 'prompt');
    assert.equal(A.query.get('outbox', 'cr_a').client_request_id, 'cr_a', 'read model mirrored');

    const forwarded = await B.request({
      id: 'cr_b',
      kind: 'prompt',
      payload: { text: 'from the follower' },
      client_request_id: 'cr_b',
    });
    assert.equal(forwarded.status, 'sent');
    assert.equal(forwarded.value.client_request_id, 'cr_b');
    assert.equal(
      await viewOf(B).get('outbox', 'cr_b'),
      undefined,
      'a follower never writes the DB',
    );
    assert.ok(await viewOf(A).get('outbox', 'cr_b'), 'the leader executed the forwarded command');

    // §6.6 step 1: the freeze is the ops gate's, read through `isFrozen`.
    await A.opsGate.beginPurge();
    const frozen = await A.request({
      id: 'cr_frozen',
      kind: 'pin',
      payload: { pinned: true },
    });
    assert.equal(frozen.status, 'refused');
    assert.equal(frozen.reason, 'purging');
    assert.equal(frozen.requeued, false);
    assert.equal(
      await viewOf(A).get('outbox', 'cr_frozen'),
      undefined,
      'nothing was written while frozen',
    );
    await A.opsGate.endPurge();
  } finally {
    await A.stop();
    await B.stop();
  }
});

test('composition root without Web Locks degrades to one writer and still writes', async () => {
  const layer = makeLayer({
    crossTab: { tabId: 'solo', lock: null, channel: null },
  });
  try {
    const status = await layer.start(); // must not throw
    assert.equal(status.started, true);
    assert.equal(layer.coordinator.role, 'leader');
    assert.equal(layer.coordinator.degraded, true, 'no Web Locks = single writer, said out loud');

    const receipt = await layer.request({ id: 'cr_solo', kind: 'pin', payload: { pinned: true } });
    assert.equal(receipt.status, 'sent');
    assert.ok(await viewOf(layer).get('outbox', 'cr_solo'));
  } finally {
    await layer.stop();
  }
});

test('composition root uses the browser adapters by default (no injection needed)', async () => {
  // `navigator.locks` is a *runtime* capability, not a constant of "Node": 20 has
  // no `navigator` at all, 22 has one without `locks`, 24+ ships a LockManager.
  // The default path is the probe `defaultWebLocks()`, so this test owns the
  // capability instead of inheriting it: install it → the root must use it;
  // remove it → the root must degrade. Same assertions on every Node version.
  const recorded = [];
  const underlying = fakeLocks();
  const ambient = {
    get held() {
      return underlying.held;
    },
    request(name, callback) {
      recorded.push(name);
      return underlying.request(name, callback);
    },
  };

  // Snapshot the platform's `navigator` (absent on Node 20) so the test can put
  // it back exactly as it found it.
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const platformNavigator = globalThis.navigator;
  const setAmbientLocks = (locks) => {
    const target = platformNavigator ?? {};
    Object.defineProperty(target, 'locks', { value: locks, configurable: true, writable: true });
    if (!platformNavigator) {
      Object.defineProperty(globalThis, 'navigator', {
        value: target,
        configurable: true,
        writable: true,
      });
    }
  };
  const restoreAmbient = () => {
    if (platformNavigator) Reflect.deleteProperty(platformNavigator, 'locks');
    if (navigatorDescriptor) Object.defineProperty(globalThis, 'navigator', navigatorDescriptor);
    else Reflect.deleteProperty(globalThis, 'navigator');
  };

  try {
    setAmbientLocks(ambient);
    const layer = makeLayer(); // no `crossTab` option at all: the default wiring
    try {
      await layer.start();
      assert.ok(layer.coordinator, 'a coordinator is created without any option');
      assert.ok(layer.gateway);
      assert.deepEqual(
        recorded,
        ['nini-db-writer'],
        'the default root resolved navigator.locks and used it as the leader lock',
      );
      assert.equal(
        layer.coordinator.degraded,
        false,
        'an ambient LockManager means no degraded single-writer mode',
      );
      // Web Locks grants in a macrotask, not a microtask.
      for (let i = 0; i < 50 && layer.coordinator.role !== 'leader'; i += 1) await sleep(2);
      assert.equal(layer.coordinator.role, 'leader');

      const receipt = await layer.request({ id: 'cr_default', kind: 'pin', payload: {} });
      assert.equal(receipt.status, 'sent');
      assert.ok(await viewOf(layer).get('outbox', 'cr_default'));
    } finally {
      await layer.stop();
    }

    // The other branch of the same default: no ambient Web Locks (Node 20/22,
    // SSR, an old WebView) → degraded single writer, said out loud, still writes.
    setAmbientLocks(undefined);
    const solo = makeLayer();
    try {
      await solo.start();
      assert.equal(solo.coordinator.degraded, true, 'no navigator.locks → degraded, not silent');
      assert.equal(solo.coordinator.role, 'leader', 'the single writer is this tab');
    } finally {
      await solo.stop();
    }
  } finally {
    restoreAmbient();
  }
});

test('the lease is handed over: the follower becomes the writer when the leader stops', async () => {
  const locks = fakeLocks();
  const port = createWebLocksLeaderLock(locks);
  const bus = channelBus();
  const A = makeLayer({
    crossTab: {
      tabId: 'A',
      lock: port,
      channel: bus.channel(),
      heartbeatMs: 10,
      leaderLostMs: 1000,
    },
  });
  const B = makeLayer({
    crossTab: {
      tabId: 'B',
      lock: port,
      channel: bus.channel(),
      heartbeatMs: 10,
      leaderLostMs: 1000,
    },
  });

  try {
    await A.start();
    await B.start();
    await sleep(60);
    assert.equal(A.coordinator.role, 'leader');
    assert.equal(B.coordinator.role, 'follower');
    const epochBefore = A.coordinator.epoch;

    // A closes its tab: releasing the lease grants it to the queued waiter.
    await A.stop();
    for (let i = 0; i < 50 && B.coordinator.role !== 'leader'; i += 1) await sleep(2);
    assert.equal(B.coordinator.role, 'leader', 'B took over the writer role');
    assert.equal(B.coordinator.epoch, epochBefore + 1, 'takeover bumps the generation');
    assert.equal(B.coordinator.degraded, false);

    const receipt = await B.request({ id: 'cr_after', kind: 'pin', payload: { pinned: true } });
    assert.equal(receipt.status, 'sent');
    assert.ok(await viewOf(B).get('outbox', 'cr_after'), 'the new writer writes its own DB');
  } finally {
    await B.stop();
  }
});

test('crossTab:false → no coordinator; request reports 未发送 instead of pretending', async () => {
  const layer = makeLayer({ crossTab: false });
  try {
    await layer.start();
    assert.equal(layer.coordinator, null);
    assert.equal(layer.gateway, null);
    const receipt = await layer.request({ id: 'cr_none', kind: 'pin', payload: {} });
    assert.equal(receipt.status, 'not-sent');
    assert.equal(receipt.reason, 'no-leader');
    assert.match(receipt.message, /未发送/);
    assert.equal(await viewOf(layer).get('outbox', 'cr_none'), undefined);
  } finally {
    await layer.stop();
  }
});

test('an un-acked command resolves 「未发送」 and is requeued to the outbox', async () => {
  const bus = channelBus();
  const ghost = bus.channel();
  const layer = makeLayer({
    crossTab: {
      tabId: 'B',
      // A lock nobody ever grants: B stays `electing` until a leader shows up.
      lock: { request() {} },
      channel: bus.channel(),
      heartbeatMs: 10,
      leaderLostMs: 5000, // isolate the ack timeout from re-election
      ackTimeoutMs: 40,
    },
  });
  try {
    await layer.start();
    // A leader exists per the channel, but it never answers this tab.
    ghost.post({ type: 'leader', tab_id: 'ghost', epoch: 1 });
    await tick();
    assert.equal(layer.coordinator.role, 'follower');

    const receipt = await layer.request({
      id: 'cr_lost',
      kind: 'prompt',
      payload: { text: 'lost' },
      client_request_id: 'cr_lost',
    });
    assert.equal(receipt.status, 'not-sent');
    assert.equal(receipt.reason, 'ack-timeout');
    assert.match(receipt.message, /未发送/);
    assert.equal(receipt.requeued, true);
    assert.equal(layer.gateway.inflight, 0);

    const queued = await viewOf(layer).get('outbox', 'cr_lost');
    assert.ok(queued, 'the un-acked command is back in the outbox for a retry');
    assert.equal(queued.status, 'pending');
  } finally {
    await layer.stop();
  }
});
