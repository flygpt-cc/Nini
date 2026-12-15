#!/usr/bin/env node
/**
 * `T638` — apply the `T637` rule to the remaining background timers.
 *
 *   node packages/nini-client-data/scripts/timer-lifetime.test.mjs
 *
 * The rule (see `src/kernel/timer-lifetime.ts`): **a timer that waits for "the
 * next time nobody is waiting on me" is background → `unref`; a timer that is a
 * step inside what the caller is `await`ing right now is foreground → must stay
 * referenced.**
 *
 * Six sites were classified, each by reading who (if anyone) awaits what the
 * timer produces:
 *
 *   | module                     | timer                     | class      |
 *   | -------------------------- | ------------------------- | ---------- |
 *   | application/tab-coordinator| heartbeat + leader watch  | background |
 *   | application/write-behind   | 200 ms batching window    | background |
 *   | infrastructure/transport-websocket | reconnect backoff | background |
 *   | infrastructure/transport-controllable | delayed frame | background |
 *   | application/shadow-compare | quiet window              | background |
 *   | application/write-gateway  | ack timeout (receipt)     | FOREGROUND |
 *
 * The card, in order:
 *
 *   1. **Each of the six exits on its own.** A child that arms the *default*
 *      clock and then goes idle exits 0 in well under a second for the five
 *      background sites, and — for the foreground gateway — exits only after
 *      the ack timeout has delivered the receipt. Before the change every one of
 *      the five background children sat on a referenced handle (the kill budget
 *      proves it: `NINI_KEEP_TIMERS_REF=1`).
 *   2. **An injected clock is not polluted.** For all six, a caller-supplied
 *      clock sees exactly the calls / periods it saw before, and none of its
 *      handles is ever `unref`'d — the unref lives in the default clock only.
 *   3. **Negative, background.** `NINI_KEEP_TIMERS_REF=1` puts the coordinator's
 *      heartbeat back on a referenced handle: the "exits by itself" child then
 *      outlives a 1.5 s budget (SIGKILL), and under the shared test watchdog it
 *      is killed as a leaked handle — **exit 2**, the guard's shape.
 *   4. **Negative, foreground.** `NINI_UNREF_FOREGROUND=1` unrefs the gateway's
 *      ack timeout: the child that awaits a receipt exits 0 with **no receipt
 *      printed** — the await never settles, which is exactly why the real code
 *      must keep it referenced.
 *   5. **Scheduling semantics unchanged.** The injected-clock cases pin the
 *      periods themselves: heartbeat 500 ms, flush 200 ms, backoff 500 → 1000 ms,
 *      quiet 500 ms, ack timeout 2000 ms.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';

import { installWatchdog } from './_watchdog.mjs';
import { buildPackage, loadPackage } from './_build.mjs';

installWatchdog();

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = buildPackage();
const corePath = path.join(outDir, 'index.js');
const {
  ControllableTransport,
  ShadowCompareGate,
  TabCoordinator,
  WebSocketTransport,
  WriteBehind,
  WriteGateway,
} = await loadPackage(outDir);

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nini-timer-lifetime-'));

test.after(() => {
  rmSync(outDir, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ helpers */

/**
 * Spawn `node <script>` and resolve when it exits **or** after `killAfterMs`.
 * `killed: true` means it was still alive when the budget expired — in the
 * negative cases that is the assertion, not a harness failure.
 */
function runChild(script, { env = {}, killAfterMs } = {}) {
  const started = performance.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => (stdout += chunk));
    child.stderr?.on('data', (chunk) => (stderr += chunk));
    let killed = false;
    const timer = killAfterMs
      ? setTimeout(() => {
          killed = true;
          child.kill('SIGKILL');
        }, killAfterMs)
      : undefined;
    child.on('exit', (code, signal) => {
      if (timer !== undefined) clearTimeout(timer);
      resolve({ code, signal, killed, elapsedMs: performance.now() - started, stdout, stderr });
    });
  });
}

let childCounter = 0;
function writeChild(name, body) {
  const file = path.join(tmp, `${(childCounter += 1)}-${name}.mjs`);
  writeFileSync(
    file,
    `import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const CORE = ${JSON.stringify(corePath)};
${body}`,
    'utf8',
  );
  return file;
}

/* --------------------------------------------------------------- 1. bodies */

/**
 * A leader with a granted lock and a channel: after `start()` the only handle
 * left is the 500 ms heartbeat (the watchdog was cleared when the lock was
 * granted). Deliberately no `stop()` — whether that pins the process is exactly
 * what is measured.
 */
const coordinatorBody = `
const { TabCoordinator } = require(CORE);
const coordinator = new TabCoordinator({
  tabId: 'tab-lifetime',
  lock: { request: (_name, granted) => granted(() => {}) },
  channel: { post() {}, subscribe: () => () => {}, close() {} },
});
(async () => {
  console.log('role=' + (await coordinator.start()));
  // No stop(): the heartbeat timer is the only handle left.
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
`;

/**
 * One queued write and a started writer: the 200 ms window is the only handle.
 * `intervalMs` is stretched to half an hour so a referenced timer is visibly a
 * hang rather than a 200 ms delay; the cadence itself is pinned by the
 * injected-clock case below.
 */
const writeBehindBody = `
const { WriteBehind } = require(CORE);
const writeBehind = new WriteBehind({
  storage: { host: 'host0', commitEvents: async () => undefined },
  intervalMs: 1_800_000,
});
writeBehind.start();
writeBehind.enqueueLocal([{ op: 'put', store: 'sessions', key: 'ses_1', doc: { id: 'ses_1' } }]);
console.log('queued=' + writeBehind.stats.pending);
// No stop(), no flushNow(): the batching window is the only handle left.
`;

/** A socket factory that always fails → the backoff ladder is the only handle. */
const websocketBody = `
const { WebSocketTransport } = require(CORE);
const transport = new WebSocketTransport({
  socketFactory: () => {
    throw new Error('no network in this child');
  },
  backoff: { baseMs: 1_800_000, maxMs: 1_800_000 },
});
void transport.connect();
console.log('attempts=' + transport.stats.attempts);
// No disconnect(): the first backoff timer is the only handle left.
`;

/** One delayed frame that will not be delivered for half an hour. */
const controllableBody = `
const { ControllableTransport } = require(CORE);
const transport = new ControllableTransport();
(async () => {
  await transport.connect();
  transport.delayNext(1_800_000, 1);
  transport.emit({ v: 1, seq: 1, type: 'server.hello', session: null, data: {} });
  console.log('pending=' + transport.stats.pending_delays);
  // No further await: the delayed-delivery timer is the only handle left.
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
`;

/** A running gate with one armed quiet window. */
const shadowBody = `
const { ShadowCompareGate } = require(CORE);
const gate = new ShadowCompareGate({
  readNew: () => ({}),
  readOld: () => ({}),
  quietMs: 1_800_000,
});
gate.start();
gate.noteEvent();
console.log('running=' + gate.running);
// No stop(): the quiet timer is the only handle left.
`;

/**
 * The **foreground** case. A follower forwards a command and awaits the receipt;
 * the leader never answers, so the 300 ms ack timeout is what settles the
 * promise. The child must stay alive for it and print the 「未发送」 receipt.
 */
const gatewayBody = `
const { writeFileSync } = require('node:fs');
const { WriteGateway } = require(CORE);
const gateway = new WriteGateway({
  coordinator: {
    tabId: 'tab-follower',
    role: 'follower',
    epoch: 0,
    leaderEpoch: 7,
    post() {},
    onMessage: () => () => {},
    onRoleChange: () => () => {},
  },
  execute: async () => {
    throw new Error('a follower never executes');
  },
  ackTimeoutMs: 300,
});
(async () => {
  const receipt = await gateway.request({ kind: 'prompt', payload: { text: 'await the write result' } });
  console.log('receipt=' + receipt.status + '/' + receipt.reason);
  // Structural probe (T992): the await settling is a fact a file can witness,
  // independent of how long this child took to start or exit.
  const settled = process.env.NINI_GATEWAY_SETTLED_FILE;
  if (settled) writeFileSync(settled, 'receipt=' + receipt.status + '/' + receipt.reason);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
`;

/* --------------------------------------------- 1. background: exits by itself */

const backgroundCases = [
  { name: 'tab-coordinator heartbeat', body: coordinatorBody, expect: /^role=leader$/m },
  { name: 'write-behind flush window', body: writeBehindBody, expect: /^queued=1$/m },
  { name: 'transport-websocket retry', body: websocketBody, expect: /^attempts=1$/m },
  { name: 'transport-controllable delay', body: controllableBody, expect: /^pending=1$/m },
  { name: 'shadow-compare quiet window', body: shadowBody, expect: /^running=true$/m },
];

for (const entry of backgroundCases) {
  test(`background: ${entry.name} lets the process exit on its own`, async () => {
    const script = writeChild(entry.name.replace(/\W+/g, '-'), entry.body);
    const result = await runChild(script, { killAfterMs: 5000 });
    assert.equal(
      result.killed,
      false,
      `${entry.name} hung instead of exiting (${result.stdout}${result.stderr})`,
    );
    assert.equal(result.code, 0, `expected exit 0, got ${result.code} (${result.stderr})`);
    assert.match(result.stdout, entry.expect, `the child must have reached its idle point`);
    // T992: the 5 s kill budget is the bound that matters — a referenced handle
    // would still be alive at that budget (the negative cases below prove it).
    // An absolute `< 1000 ms` here timed Node's startup under load: at 8x CPU
    // contention the same child took 1174 / 1185 ms and exited correctly.
  });
}

/* ------------------------------------------------------- 2. foreground: settles */

test('foreground: write-gateway waits out the ack timeout and prints the receipt', async () => {
  const script = writeChild('gateway', gatewayBody);
  const result = await runChild(script, { killAfterMs: 5000 });
  assert.equal(result.killed, false, `the gateway child hung (${result.stderr})`);
  assert.equal(result.code, 0, `expected exit 0, got ${result.code} (${result.stderr})`);
  assert.match(
    result.stdout,
    /^receipt=not-sent\/ack-timeout$/m,
    'an un-acked command must resolve 「未发送」 instead of hanging',
  );
  assert.ok(
    result.elapsedMs >= 250,
    `the process must stay alive until the timeout fires (exited after ${Math.round(result.elapsedMs)} ms)`,
  );
});

/* --------------------------------------- 3. negative: a referenced background */

test('negative (background): NINI_KEEP_TIMERS_REF=1 makes the heartbeat outlive a 1.5 s budget', async () => {
  const script = writeChild('coordinator-ref', coordinatorBody);
  const result = await runChild(script, {
    env: { NINI_KEEP_TIMERS_REF: '1' },
    killAfterMs: 1500,
  });
  assert.equal(result.killed, true, 'a referenced heartbeat must keep the process alive');
  assert.equal(result.signal, 'SIGKILL', 'the harness had to kill it');
  assert.ok(
    result.elapsedMs >= 1400,
    `the hold must survive the whole budget (held ${Math.round(result.elapsedMs)} ms)`,
  );
  assert.equal(result.stderr, '', 'it hangs silently — that is the incident shape');
});

test('negative (background): each of the five sites was really switched to unref', async () => {
  // The same children under the old behaviour: every one of them now has to be
  // killed. This is what makes case 1 above evidence — not "the module exits",
  // but "it only exits because the default clock unref'd".
  for (const entry of backgroundCases) {
    const script = writeChild(`${entry.name}-ref`, entry.body);
    const result = await runChild(script, {
      env: { NINI_KEEP_TIMERS_REF: '1' },
      killAfterMs: 800,
    });
    assert.equal(result.killed, true, `${entry.name} still exited with referenced timers`);
    assert.equal(result.signal, 'SIGKILL');
  }
});

test('negative (background): the shared watchdog turns that hold into exit 2', async () => {
  // The heartbeat child, with the same guard every test file installs, but a
  // 1.2 s budget so the assertion does not cost 45 s.
  const guarded = path.join(tmp, 'guarded-coordinator.mjs');
  writeFileSync(
    guarded,
    `import { createRequire } from 'node:module';
import { installWatchdog } from ${JSON.stringify(path.join(here, '_watchdog.mjs'))};
installWatchdog(1200);
const require = createRequire(import.meta.url);
const CORE = ${JSON.stringify(corePath)};
${coordinatorBody}
`,
    'utf8',
  );
  const result = await runChild(guarded, {
    env: { NINI_KEEP_TIMERS_REF: '1' },
    killAfterMs: 5000,
  });
  assert.equal(result.killed, false, 'the guard must fire before the harness budget');
  assert.equal(result.code, 2, `the guard exits 2, got ${result.code} (${result.stderr})`);
  assert.match(result.stderr, /still running after 1200 ms — leaked handle\?/);
});

/* ---------------------------------------- 4. negative: unref'd foreground */

test('negative (foreground): NINI_UNREF_FOREGROUND=1 drops the await with no receipt', async () => {
  const script = writeChild('gateway-unref', gatewayBody);
  // T992: the old guard was `elapsedMs < 250` — a wall-clock proxy that goes red
  // on a loaded machine (it exited after 324 / 880 ms under 8x CPU contention
  // with the unref'd timer working correctly). What the case actually guards is
  // structural: the awaited receipt never settles and the timeout callback never
  // runs, so the promise body never reaches its write. A process that took 2 s
  // to start still exits with no receipt; a timeout that fired always writes one.
  const settledFile = path.join(tmp, 'gateway-unref-settled.txt');
  const result = await runChild(script, {
    env: { NINI_UNREF_FOREGROUND: '1', NINI_GATEWAY_SETTLED_FILE: settledFile },
    killAfterMs: 5000,
  });
  assert.equal(result.killed, false, 'the process must die on its own, not be killed');
  assert.equal(result.code, 0, 'an empty loop with a pending promise exits 0');
  assert.equal(
    result.stdout,
    '',
    `the await never settled, so no receipt may be printed (${result.stdout})`,
  );
  assert.ok(
    !/Error:/.test(result.stderr),
    `the failure mode is silence, not an exception (${result.stderr})`,
  );
  assert.equal(
    existsSync(settledFile),
    false,
    'the awaited receipt must never settle: a timeout callback that fired would have written it',
  );
});

/* ---------------------------------- 5. injected clock: untouched and exact */

/** A caller-supplied clock; its handles record everything we might do to them. */
function recordingClock() {
  const handles = [];
  let ms = 0;
  return {
    handles,
    now: () => ms,
    setTimeout(run, delay) {
      const handle = { delay, run, fired: false, cleared: false, unrefCalls: 0 };
      handle.unref = () => {
        handle.unrefCalls += 1;
      };
      handles.push(handle);
      return handle;
    },
    clearTimeout(handle) {
      if (!handle) return;
      handle.cleared = true;
    },
    advance(delta) {
      ms += delta;
    },
  };
}

const delaysOf = (clock) => clock.handles.map((handle) => handle.delay);
const unrefTotal = (clock) => clock.handles.reduce((sum, handle) => sum + handle.unrefCalls, 0);

/** Fire one recorded timer and let its (async) callback settle. */
async function fire(clock, index) {
  const handle = clock.handles[index];
  assert.ok(handle, `no timer #${index} was armed`);
  assert.equal(handle.fired, false, `timer #${index} fired twice`);
  handle.fired = true;
  handle.run();
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  return handle;
}

test('injected clock: tab-coordinator heartbeats at 500 ms and its handles are never unref’d', async () => {
  const clock = recordingClock();
  const coordinator = new TabCoordinator({
    tabId: 'tab-clock',
    lock: { request: (_name, granted) => granted(() => {}) },
    channel: { post() {}, subscribe: () => () => {}, close() {} },
    timer: clock,
    now: clock.now,
  });
  assert.equal(await coordinator.start(), 'leader');
  // Two timers, both at the configured period: the heartbeat (`#becomeLeader`)
  // and the leader-loss watchdog (`start()` arms it just after the grant). Both
  // are background; the cadence is unchanged.
  assert.deepEqual(delaysOf(clock), [500, 500], 'heartbeat + watchdog, at the configured period');
  await fire(clock, 0);
  assert.deepEqual(delaysOf(clock), [500, 500, 500], 'each heartbeat re-arms at the same period');
  assert.equal(coordinator.stats.heartbeats_sent, 1);
  assert.equal(unrefTotal(clock), 0, 'the injected handles are the caller’s: never unref’d');
  coordinator.stop();
  assert.equal(clock.handles.at(-1).cleared, true, 'stop() clears through the injected clock');
});

test('injected clock: write-behind opens one 200 ms window and its handle is never unref’d', async () => {
  const clock = recordingClock();
  const writeBehind = new WriteBehind({
    storage: { host: 'host0', commitEvents: async () => undefined },
    timer: clock,
  });
  writeBehind.start();
  writeBehind.enqueueLocal([{ op: 'put', store: 'sessions', key: 'ses_1', doc: { id: 'ses_1' } }]);
  writeBehind.enqueueLocal([{ op: 'put', store: 'sessions', key: 'ses_2', doc: { id: 'ses_2' } }]);
  assert.deepEqual(delaysOf(clock), [200], 'one window, not one timer per write');
  await fire(clock, 0);
  assert.equal(writeBehind.stats.pending, 0, 'the window flushed the queue');
  assert.equal(writeBehind.stats.batches, 1);
  assert.equal(unrefTotal(clock), 0, 'never unref a handle we did not create');
  writeBehind.stop();
});

test('injected clock: websocket backoff is still 500 → 1000 ms and is never unref’d', async () => {
  const clock = recordingClock();
  const transport = new WebSocketTransport({
    socketFactory: () => {
      throw new Error('no socket');
    },
    timer: clock,
  });
  await transport.connect();
  assert.deepEqual(delaysOf(clock), [500], 'first retry waits the base interval');
  await fire(clock, 0);
  assert.deepEqual(delaysOf(clock), [500, 1000], 'exponential: 500 → 1000');
  assert.equal(transport.stats.attempts, 2);
  assert.equal(unrefTotal(clock), 0);
});

test('injected clock: controllable delay uses the injected delay only', async () => {
  const clock = recordingClock();
  const transport = new ControllableTransport({ timer: clock });
  const frames = [];
  transport.subscribe({ onFrame: (frame) => frames.push(frame) });
  await transport.connect();
  transport.delayNext(500, 1);
  transport.emit({ v: 1, seq: 1, type: 'server.hello', session: null, data: {} });
  assert.deepEqual(delaysOf(clock), [500]);
  assert.equal(frames.length, 0, 'nothing is delivered before the clock fires');
  await fire(clock, 0);
  assert.equal(frames.length, 1, 'the delayed frame arrives exactly once');
  assert.equal(unrefTotal(clock), 0);
});

test('injected clock: the quiet window is 500 ms and is never unref’d', async () => {
  const clock = recordingClock();
  const gate = new ShadowCompareGate({
    readNew: () => ({}),
    readOld: () => ({}),
    timer: clock,
    now: clock.now,
  });
  gate.start();
  gate.noteEvent();
  assert.deepEqual(delaysOf(clock), [500]);
  await fire(clock, 0);
  assert.equal(gate.windows.length, 1, 'the quiet window sampled once');
  assert.equal(unrefTotal(clock), 0);
  gate.stop();
});

test('injected clock: the ack timeout is 2000 ms and its handle stays referenced', async () => {
  const clock = recordingClock();
  const posted = [];
  const gateway = new WriteGateway({
    coordinator: {
      tabId: 'tab-clock',
      role: 'follower',
      epoch: 0,
      leaderEpoch: 1,
      post(message) {
        posted.push(message);
      },
      onMessage: () => () => {},
      onRoleChange: () => () => {},
    },
    execute: async () => undefined,
    timer: clock,
  });
  const pending = gateway.request({ kind: 'prompt', payload: {} });
  assert.deepEqual(delaysOf(clock), [2000], 'one ack timeout, at the configured period');
  assert.equal(posted.length, 1, 'the command was forwarded to the leader');
  assert.equal(unrefTotal(clock), 0, 'the foreground timer must never be unref’d');
  await fire(clock, 0);
  const receipt = await pending;
  assert.equal(receipt.status, 'not-sent');
  assert.equal(receipt.reason, 'ack-timeout');
});
