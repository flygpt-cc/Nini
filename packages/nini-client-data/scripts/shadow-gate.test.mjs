#!/usr/bin/env node
/**
 * shadow-mode sampler (§11.2, minimal gate) on the real `src/*.ts`:
 *
 *   node packages/nini-client-data/scripts/shadow-gate.test.mjs
 *
 * Covered, one test per rule:
 *   500ms quiet      a window is sampled only after the quiet period elapses
 *   flush gate       samples taken while write-behind is unflushed are
 *                    `uncomparable(flush-pending)`, and the window fails
 *   mismatch         a differing field is counted, recorded and fails the window
 *   uncomparable     a missing / type-mismatched field counts as fail, not pass
 *   M                `compared < minCompared` fails even with zero mismatches
 *   stop             no windows are produced after stop()
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';

import { buildPackage, loadPackage } from './_build.mjs';

const outDir = buildPackage();
const { ShadowSampler } = await loadPackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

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
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
      }
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    },
  };
}

const sample = (field, left, right, id = 's1', entity = 'session:s1') => ({ entity, id, field, left, right });

test('a window is sampled only after the 500ms quiet period', async () => {
  const timer = manualTimer();
  let called = 0;
  const sampler = new ShadowSampler({
    sample: () => {
      called += 1;
      return [sample('title', 'hello', 'hello')];
    },
    timer,
  });
  sampler.start();
  sampler.noteEvent();

  await timer.advance(499);
  assert.equal(called, 0);
  await timer.advance(1);
  assert.equal(called, 1);
  assert.equal(sampler.windows.length, 1);
  assert.equal(sampler.windows[0].quiet_ms, 500);
  assert.equal(sampler.windows[0].compared, 1);
  assert.equal(sampler.windows[0].passed, true);
});

test('mismatch and uncomparable are counted separately, and both fail the window', async () => {
  const timer = manualTimer();
  const sampler = new ShadowSampler({
    sample: () => [
      sample('title', 'hello', 'hello'),
      sample('status', 'idle', 'running'),
      sample('model', undefined, 'm1'),
      sample('pinned_at', 1, '1'),
    ],
    timer,
    minCompared: 2,
  });
  sampler.start();
  sampler.noteEvent();
  await timer.advance(500);

  const [window] = sampler.windows;
  assert.equal(window.compared, 2);
  assert.equal(window.mismatch, 1);
  assert.equal(window.uncomparable, 2);
  assert.equal(window.mismatch_ratio, 0.5);
  assert.equal(window.passed, false);
  assert.deepEqual(window.mismatches[0], {
    entity: 'session:s1',
    id: 's1',
    field: 'status',
    left: 'idle',
    right: 'running',
  });
  assert.deepEqual(
    window.uncomparables.map((row) => `${row.field}:${row.reason}`),
    ['model:missing', 'pinned_at:type-mismatch'],
  );
});

test('samples are not evidence while write-behind is unflushed', async () => {
  const timer = manualTimer();
  let flushed = false;
  let flushCalls = 0;
  const sampler = new ShadowSampler({
    sample: () => [sample('title', 'hello', 'hello')],
    timer,
    isFlushed: () => flushed,
    flush: () => {
      flushCalls += 1;
    },
  });
  sampler.start();
  sampler.noteEvent();
  await timer.advance(500);

  assert.equal(flushCalls, 1);
  assert.equal(sampler.windows[0].flushed, false);
  assert.equal(sampler.windows[0].compared, 0);
  assert.deepEqual(sampler.windows[0].uncomparables.map((row) => row.reason), ['flush-pending']);
  assert.equal(sampler.windows[0].passed, false);

  flushed = true;
  sampler.noteEvent();
  await timer.advance(500);
  assert.equal(sampler.windows[1].flushed, true);
  assert.equal(sampler.windows[1].passed, true);
});

test('compared below minCompared fails even with zero mismatches', async () => {
  const timer = manualTimer();
  const sampler = new ShadowSampler({
    sample: () => [sample('title', 'hello', 'hello')],
    timer,
    minCompared: 1000,
  });
  sampler.start();
  sampler.noteEvent();
  await timer.advance(500);
  assert.equal(sampler.windows[0].mismatch, 0);
  assert.equal(sampler.windows[0].uncomparable, 0);
  assert.equal(sampler.windows[0].passed, false);
  assert.equal(sampler.stats.passed, 0);
});

test('new events restart the quiet period instead of sampling mid-stream', async () => {
  const timer = manualTimer();
  let calls = 0;
  const sampler = new ShadowSampler({
    sample: () => {
      calls += 1;
      return [];
    },
    timer,
  });
  sampler.start();
  sampler.noteEvent();
  await timer.advance(400);
  sampler.noteEvent();
  await timer.advance(400);
  assert.equal(calls, 0);
  await timer.advance(100);
  assert.equal(calls, 1);
});

test('stop() cancels the armed window', async () => {
  const timer = manualTimer();
  const sampler = new ShadowSampler({ sample: () => [], timer });
  sampler.start();
  sampler.noteEvent();
  sampler.stop();
  await timer.advance(1000);
  assert.equal(sampler.windows.length, 0);
  assert.equal(sampler.running, false);
});
