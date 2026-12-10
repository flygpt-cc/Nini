#!/usr/bin/env node
/**
 * ops-gate (§11.2 metrics exit, §11.3 kill switch, §6.6 purge freeze):
 *
 *   node packages/nini-client-data/scripts/ops-gate.test.mjs
 *
 * Covered, one test per rule:
 *   kill switch     `dataLayer=off` is persisted in `meta` and broadcast; the
 *                   rollback does **not** freeze writes (old store keeps working)
 *   purge freeze    `meta.purging=1` + `rebuild_epoch++` + broadcast; a straddling
 *                   gate adopts the freeze; writes are refused until it ends
 *   metrics exit    shadow_compared/mismatch/uncomparable/window_index/verdict
 *                   accumulate across windows and carry the promotion verdict
 *   gateway wiring  a frozen ops gate makes write-gateway refuse every command
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';

import { hostFacade } from './_host.mjs';
import { buildPackage, loadPackage } from './_build.mjs';
import { NOW, scope } from './contract.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

const outDir = buildPackage();
const { HOST0, MemoryStorage, OpsGate, TabCoordinator, WriteGateway } = await loadPackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

/* ------------------------------------------------------------------ helpers */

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

async function openStorage() {
  const base = new MemoryStorage({ now: () => NOW });
  await base.open(scope);
  return hostFacade(base, HOST0);
}

const metric = (index, overrides = {}) => ({
  window_index: index,
  sample_point: `w${index}`,
  quiet_ms: 500,
  flushed: true,
  skipped: null,
  compared: 1200,
  mismatch: 0,
  uncomparable: 0,
  mismatch_ratio: 0,
  passed: true,
  ...overrides,
});

/* -------------------------------------------------------------- kill switch */

test('kill switch persists dataLayer=off, broadcasts it, and does not freeze writes', async () => {
  const storage = await openStorage();
  const bus = createBus();
  const seen = [];
  const other = bus.channel();
  other.subscribe((message) => seen.push(message));

  const gate = new OpsGate({ storage, channel: bus.channel(), accountKey: 'abc123' });
  const status = await gate.start();
  assert.equal(status.mode, 'shadow');
  assert.equal(status.shadow_enabled, true);

  await gate.setMode('off');
  assert.equal(gate.shadowEnabled, false);
  assert.equal(gate.isWritable(), true, 'rolling back to the old store is not a write freeze');
  assert.deepEqual(seen, [{ type: 'kill-switch', tab_id: 'tab_0', enabled: false }]);

  const persisted = await storage.get('meta', 'nini.dataLayer');
  assert.equal(persisted.value, 'off');

  // A fresh tab (or a reload) sees the persisted flag before starting anything.
  const reloaded = new OpsGate({ storage, accountKey: 'abc123' });
  assert.equal((await reloaded.start()).mode, 'off');
  assert.equal(reloaded.shadowEnabled, false);

  await gate.resumeShadow();
  assert.equal(gate.shadowEnabled, true);
});

/* ------------------------------------------------------------- purge freeze */

test('beginPurge freezes writes, bumps rebuild_epoch and broadcasts the purge', async () => {
  const storage = await openStorage();
  const bus = createBus();
  const tabA = new OpsGate({ storage, channel: bus.channel(), accountKey: 'abc123', tabId: 'A' });
  const tabB = new OpsGate({ channel: bus.channel(), accountKey: 'abc123', tabId: 'B' });
  await tabA.start();
  await tabB.start();

  const purging = await tabA.beginPurge();
  assert.deepEqual(purging, { purging: true, account_key: 'abc123', rebuild_epoch: 1 });
  assert.equal(tabA.purging, true);
  assert.equal(tabA.isWritable(), false);

  const meta = await storage.get('meta', 'purging');
  assert.equal(Number(meta.value), 1);
  const cursor = await storage.getCursor();
  assert.equal(cursor.rebuild_epoch, 1);
  assert.equal(cursor.mode, 'rebuilding');

  // The other tab adopted the freeze from the broadcast (§6.6 step 6).
  assert.equal(tabB.purging, true);
  assert.equal(tabB.rebuildEpoch, 1);
  assert.equal(tabB.isWritable(), false);

  const again = await tabA.beginPurge();
  assert.equal(again.rebuild_epoch, 2, 'rebuild_epoch is monotonic');

  await tabA.endPurge();
  assert.equal(tabA.isWritable(), true);
  assert.equal(Number((await storage.get('meta', 'purging')).value), 0);
});

/* ------------------------------------------------------------- metrics exit */

test('recordWindow emits the shadow metrics exit and the promotion verdict', async () => {
  const exits = [];
  const gate = new OpsGate({
    accountKey: 'abc123',
    requiredWindows: 3,
    minCompared: 1000,
    onMetrics: (exit) => exits.push(exit),
  });
  await gate.start();

  const first = gate.recordWindow(metric(1));
  assert.deepEqual(first, {
    shadow_compared: 1200,
    shadow_mismatch: 0,
    shadow_uncomparable: 0,
    mismatch: 0,
    uncomparable: 0,
    window_index: 1,
    verdict: 'continue',
  });

  gate.recordWindow(metric(2, { compared: 1100 }));
  gate.recordWindow(metric(3, { compared: 1300 }));
  assert.equal(exits.length, 3);
  assert.equal(exits[2].shadow_compared, 3600);
  assert.equal(exits[2].window_index, 3);
  assert.equal(exits[2].verdict, 'continue', 'restart readback + migration drill still missing');

  gate.noteRestartReadback(true);
  gate.noteMigrationDrill(true);
  const promotable = gate.recordWindow(metric(4));
  assert.equal(promotable.verdict, 'promotable');
  assert.equal(gate.verdict().streak, 4);
});

test('a mismatch at any window turns the ops verdict into rollback', async () => {
  const gate = new OpsGate({ accountKey: 'abc123', requiredWindows: 2, minCompared: 1000 });
  await gate.start();
  gate.noteRestartReadback(true);
  gate.noteMigrationDrill(true);
  gate.recordWindow(metric(1));
  gate.recordWindow(metric(2));
  assert.equal(gate.verdict().verdict, 'promotable');

  const exit = gate.recordWindow(
    metric(3, { mismatch: 2, mismatch_ratio: 2 / 1200, passed: false }),
  );
  assert.equal(exit.shadow_mismatch, 2);
  assert.equal(exit.verdict, 'rollback');
});

test('uncomparable never becomes a pass in the ops exit', async () => {
  const gate = new OpsGate({ accountKey: 'abc123', requiredWindows: 1, minCompared: 1000 });
  await gate.start();
  gate.noteRestartReadback(true);
  gate.noteMigrationDrill(true);
  const exit = gate.recordWindow(metric(1, { mismatch: 0, uncomparable: 3, passed: false }));
  assert.equal(exit.shadow_uncomparable, 3);
  assert.equal(exit.verdict, 'continue', 'not promotable until uncomparable=0');
});

/* ------------------------------------------------------------ gateway wiring */

test('a frozen ops gate makes write-gateway refuse commands (and later accept them)', async () => {
  const storage = await openStorage();
  const ops = new OpsGate({ storage, accountKey: 'abc123' });
  await ops.start();

  const coordinator = new TabCoordinator({ tabId: 'A', lock: null, channel: null });
  await coordinator.start();
  const executed = [];
  const requeued = [];
  const gateway = new WriteGateway({
    coordinator,
    execute: async (command) => {
      executed.push(command);
      return { client_request_id: command.client_request_id };
    },
    requeue: (command, reason) => {
      requeued.push({ command, reason });
    },
    isFrozen: () => !ops.isWritable(),
  });

  const before = await gateway.submit({
    kind: 'prompt',
    payload: { text: 'x' },
    client_request_id: 'cr1',
  });
  assert.equal(before.status, 'sent');

  await ops.beginPurge();
  const frozen = await gateway.submit({
    kind: 'prompt',
    payload: { text: 'y' },
    client_request_id: 'cr2',
  });
  assert.equal(frozen.status, 'refused');
  assert.equal(frozen.reason, 'purging');
  assert.match(frozen.message, /冻结/);
  assert.equal(frozen.requeued, false, 'a purge must not put a doomed command back in the outbox');
  assert.equal(executed.length, 1);
  assert.equal(requeued.length, 0);

  await ops.endPurge();
  const after = await gateway.submit({
    kind: 'prompt',
    payload: { text: 'z' },
    client_request_id: 'cr3',
  });
  assert.equal(after.status, 'sent');
  assert.equal(executed.length, 2);
});
