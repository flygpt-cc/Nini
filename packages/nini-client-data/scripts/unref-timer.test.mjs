#!/usr/bin/env node
/**
 * `T637` — a **background** timer must not keep the process alive, and a
 * **foreground** one must.
 *
 *   node packages/nini-client-data/scripts/unref-timer.test.mjs
 *
 * Two roles, two lifetimes. A timer waiting for "the next time nobody is
 * waiting on me" (debounce: 3 s, reconcile: 10 min, purge: 15 min) is `unref`'d.
 * A timer that is a step inside a call the caller is `await`ing (`#sleep`
 * between index segments) stays referenced — unref'ing it lets Node exit
 * mid-build and leave that await unresolved, silently.
 *
 * The card, in order:
 *
 *   1. **An unclosed storage still lets the process exit.** `new SqliteStorage
 *      → open → nothing → no close()` must exit 0 in well under a second. The
 *      old default clock held the 15-minute purge timer (and the 10-minute
 *      reconcile timer) as referenced handles, so the same script sat at 0 % CPU
 *      for 15 minutes with no error.
 *   2. **An awaited drain finishes.** A child writes parts and awaits
 *      `indexer.drain()` (`yieldMs = 1` + `segmentRows = 1` → several segment
 *      sleeps). It must print the completed index and exit 0; with
 *      `NINI_UNREF_SLEEP=1` (sleeps forced back to unref'd) it prints nothing
 *      and dies — the defect this split fixes.
 *   3. **An injected clock is not touched.** The default clock is the only place
 *      that unrefs; a caller-supplied clock sees exactly the calls it did
 *      before, its handles are never unref'd by us, and a clock without the new
 *      `sleepTimeout` falls back to its own `setTimeout`.
 *   4. **`close()` clears all three timers.** Purge, reconcile and the indexer
 *      debounce are cleared through the injected clock (counted, not just
 *      observed as `null`), and firing their callbacks afterwards neither
 *      re-arms them nor starts work.
 *   5. **The proof has teeth.** With `NINI_KEEP_TIMERS_REF=1` the default clock
 *      behaves like the old code and case 1 hangs until it is killed; the same
 *      switch reproduces the original 45 s watchdog failure
 *      (`scripts/_watchdog.mjs`, exit 2) when run by hand — see the card report.
 *
 * Scheduling semantics are unchanged: purge is still re-armed at its interval,
 * the indexer still keeps the earliest deadline, and the reconcile period is
 * the same. `unref` only removes a timer from the loop's *exit* decision; a
 * timer still fires on schedule while any other work keeps the loop alive.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';

import { buildPackageWithSqlite, loadSqlitePackage } from './_build-sqlite.mjs';

installWatchdog();

const outDir = buildPackageWithSqlite();
const { NodeSqlExecutor, SearchIndexer, SqliteStorage } = await loadSqlitePackage(outDir);

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nini-unref-timer-'));
let fileCounter = 0;
const freshPath = () => path.join(tmp, `db-${(fileCounter += 1)}.db`);
const scope = { server_id: 'srv_unref', user_id: 'usr_unref', account_key: 'unref001' };
const HOST = 'host0';
const NOW = '2026-12-11T12:00:00.000Z';

const live = new Set();
const track = (storage) => {
  live.add(storage);
  return storage;
};

test.after(async () => {
  for (const storage of live) await storage.close().catch(() => undefined);
  live.clear();
  rmSync(outDir, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/**
 * A child that opens a storage and deliberately never closes it. Written to
 * disk (not `-e`) so `process.argv[1]` names the file and a stack trace points
 * at the exact line instead of at `[eval]`.
 */
const noCloseSource = () => `
'use strict';
const { NodeSqlExecutor, SqliteStorage } = require(${JSON.stringify(
  path.join(outDir, 'entries/sqlite-node.js'),
)});
(async () => {
  const executor = new NodeSqlExecutor({ path: ${JSON.stringify(freshPath())} });
  const storage = new SqliteStorage({
    executor,
    now: () => ${JSON.stringify(NOW)},
    onClose: () => executor.close(),
  });
  await storage.open(${JSON.stringify(scope)});
  // Deliberate: no close(). The purge / reconcile / indexer timers are the only
  // handles left; whether the process exits is exactly what this file measures.
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
`;

/**
 * A child that opens a storage, writes parts, and then **awaits the index
 * drain** the way a caller would (`enumerateAll()` + `drain()`; the storage has
 * no public drain, so the indexer — an exported production class — is used
 * directly on the same executor). `yieldMs = 1` + `segmentRows = 1` guarantee
 * several segment-to-segment sleeps, which is exactly the foreground timer.
 *
 * The printed line is the assertion: if the process can die during a sleep the
 * line never appears (Node exits 0 with empty stdout — silent, not red).
 */
const drainSource = () => `
'use strict';
const { NodeSqlExecutor, SearchIndexer, SqliteStorage } = require(${JSON.stringify(
  path.join(outDir, 'entries/sqlite-node.js'),
)});
const HOST = ${JSON.stringify(HOST)};
const NOW = ${JSON.stringify(NOW)};
(async () => {
  const executor = new NodeSqlExecutor({ path: ${JSON.stringify(freshPath())} });
  // The storage gets its own indexer with an hour-long debounce (it must never
  // fire during this run): the child owns the indexer whose drain it awaits.
  // No injected now(): a commit stamps search_dirty.marked_at, and a fixed
  // value would look like a future mark to the indexer's real clock (its own
  // debounce would then defer the session by hours). The schedule is driven by
  // the real default clock, which is what this child is measuring.
  const storage = new SqliteStorage({ executor, searchIndex: { debounceMs: 3600000 } });
  await storage.open(${JSON.stringify(scope)});
  const mutations = [];
  for (let i = 0; i < 5; i += 1) {
    const id = HOST + ':ses_drain:' + i;
    mutations.push({
      op: 'put',
      store: 'parts',
      key: id,
      doc: {
        id,
        message_id: 'msg_drain_' + i,
        session_id: 'ses_drain',
        type: 'text',
        text: '前台让出正文 ' + i,
        created_at: NOW,
        updated_at: NOW,
        last_delta_seq: 0,
        account_id: 'acc_unref',
        rev: i + 1,
        server_seq: i + 1,
        deleted: 0,
      },
    });
  }
  await storage.for(HOST).commitEvents(mutations, 1);
  const indexer = new SearchIndexer({
    executor,
    runExclusive: (run) => run(),
    debounceMs: 0,
    yieldMs: 1,
    segmentRows: 1,
  });
  await indexer.enumerateAll();
  await indexer.drain();
  const fts = Number((await executor.get('SELECT count(*) AS n FROM parts_fts')).n);
  console.log('fts rows=' + fts + ' parts=5');
  await indexer.stop();
  await storage.close();
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
`;

function writeChild(name, body) {
  const file = path.join(tmp, name);
  writeFileSync(file, body, 'utf8');
  return file;
}

/**
 * Spawn `node <script>` and resolve when it exits **or** after `killAfterMs`.
 * `killed: true` means the process was still running when the budget expired —
 * which is the negative proof, not a failure of the harness.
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

/* ============================================ 4. the negative proof */

/**
 * The two lines **node itself** writes to stderr the moment this package's
 * SQLite entry is imported on node 22: `node:sqlite` is still flagged
 * experimental there, so the runtime prints a notice before any of our code
 * runs. They are not the app talking, and they are not silence either — which
 * is exactly what the negative cases below assert ("the process hangs with no
 * output"). The whitelist is deliberately the **full line, anchored at both
 * ends**, and covers these two notices only: `SQLite is an experimental feature`
 * and its `--trace-warnings` companion. Anything else — another warning, a
 * DeprecationWarning, a stack, one stray character — still fails the assertion.
 * It is not a version branch and not a warnings-off switch: node 24 prints no
 * such notice, and node 22 keeps every other line.
 */
const RUNTIME_NOTICE_LINES = [
  /^\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature and might change at any time\r?$/,
  /^\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\r?$/,
];

/** Strip node's own runtime notice lines; everything else is the app talking. */
function appStderr(stderr) {
  return stderr
    .split('\n')
    .filter((line) => !RUNTIME_NOTICE_LINES.some((re) => re.test(line)))
    .join('\n');
}

test('negative: with NINI_KEEP_TIMERS_REF=1 an unclosed storage outlives a 1.5 s budget', async () => {
  const script = writeChild('no-close-ref.cjs', noCloseSource());
  const result = await runChild(script, { env: { NINI_KEEP_TIMERS_REF: '1' }, killAfterMs: 1500 });
  assert.equal(result.killed, true, 'referenced timers must keep the process alive');
  assert.equal(result.signal, 'SIGKILL', 'the harness had to kill it');
  assert.ok(
    result.elapsedMs >= 1400,
    `the hold must survive the whole budget (held ${Math.round(result.elapsedMs)} ms)`,
  );
  assert.equal(
    appStderr(result.stderr),
    '',
    `it hangs silently — that is the incident shape (${result.stderr})`,
  );
});

/* ============================================ 1. no close, still exits */

test('an unclosed storage exits 0 in under a second (default clock unrefs)', async () => {
  const script = writeChild('no-close.cjs', noCloseSource());
  const result = await runChild(script, { killAfterMs: 5000 });
  assert.equal(result.killed, false, `the process hung instead of exiting (${result.stdout}${result.stderr})`);
  assert.equal(result.code, 0, `expected exit 0, got ${result.code} (${result.stdout}${result.stderr})`);
  assert.ok(
    result.elapsedMs < 1000,
    `expected < 1000 ms, took ${Math.round(result.elapsedMs)} ms`,
  );
});

/* ======================= foreground: an awaited drain keeps the process */

test('foreground: awaiting an index drain survives every yield sleep and finishes', async () => {
  const script = writeChild('drain.cjs', drainSource());
  const result = await runChild(script, { killAfterMs: 5000 });
  assert.equal(result.killed, false, `the process exited mid-drain (${result.stdout}${result.stderr})`);
  assert.equal(result.code, 0, `expected exit 0, got ${result.code} (${result.stdout}${result.stderr})`);
  assert.match(
    result.stdout,
    /^fts rows=5 parts=5$/m,
    'the awaited drain must finish with the index complete, not die during a sleep',
  );
});

test('negative: with NINI_UNREF_SLEEP=1 the awaited drain dies mid-build and prints nothing', async () => {
  const script = writeChild('drain-unref.cjs', drainSource());
  const result = await runChild(script, {
    env: { NINI_UNREF_SLEEP: '1' },
    killAfterMs: 3000,
  });
  // The whole point: silently gone. The top-level await never settles, so the
  // printed line never appears and nothing is thrown from our own code.
  assert.ok(
    !result.stdout.includes('fts rows'),
    `the build finished even though its sleeps were unref'd (${result.stdout})`,
  );
  assert.ok(
    !/Error:/.test(result.stderr),
    `the failure mode is silence, not an exception (${result.stderr})`,
  );
});

/* ============ injected clocks: sleep is the optional foreground method */

/** A fake clock whose timers fire on the microtask queue, so `drain()` settles. */
function immediateClock({ withSleep }) {
  const calls = { background: 0, sleep: 0, unref: 0 };
  const handle = () => ({
    unref: () => {
      calls.unref += 1;
    },
  });
  const clock = {
    now: () => Date.now(),
    setTimeout: (run) => {
      calls.background += 1;
      queueMicrotask(run);
      return handle();
    },
    clearTimeout: () => {},
  };
  if (withSleep) {
    clock.sleepTimeout = (run) => {
      calls.sleep += 1;
      queueMicrotask(run);
      return handle();
    };
  }
  return { clock, calls };
}

async function drainWithClock(clock) {
  const driver = new NodeSqlExecutor({ path: freshPath() });
  const storage = new SqliteStorage({
    executor: driver,
    // The storage's own indexer must not fire: this test drives one indexer.
    searchIndex: { debounceMs: 3600000 },
    onClose: () => driver.close(),
  });
  await storage.open(scope);
  track(storage);
  await storage.for(HOST).commitEvents(
    Array.from({ length: 5 }, (_, i) => putPart({ session: 'ses_clock', index: i, text: `注入时钟正文 ${i}` })),
    1,
  );
  const indexer = new SearchIndexer({
    executor: driver,
    runExclusive: (run) => run(),
    debounceMs: 0,
    yieldMs: 0,
    segmentRows: 1,
    clock,
  });
  await indexer.enumerateAll();
  await indexer.drain();
  const fts = Number((await driver.get('SELECT count(*) AS n FROM search_docs')).n);
  await indexer.stop();
  await storage.close();
  live.delete(storage);
  return fts;
}

test('injected clock with sleepTimeout: the foreground method is used and its handles are untouched', async () => {
  const { clock, calls } = immediateClock({ withSleep: true });
  assert.equal(await drainWithClock(clock), 5, 'the index is complete');
  assert.ok(calls.sleep > 0, 'segment yields went through sleepTimeout');
  assert.equal(calls.unref, 0, 'no injected handle was unref’d');
});

test('injected clock without sleepTimeout falls back to its own setTimeout', async () => {
  const { clock, calls } = immediateClock({ withSleep: false });
  assert.equal(await drainWithClock(clock), 5, 'the index is complete via the fallback');
  assert.equal(calls.sleep, 0, 'there is no sleepTimeout to call');
  assert.ok(calls.background >= 2, 'debounce/backoff and yields both used setTimeout');
  assert.equal(calls.unref, 0, 'no injected handle was unref’d');
});

/* ==================================== injected clock: untouched, exact */

/** A caller-supplied clock. Its handles record everything we might do to them. */
function fakeClock() {
  const handles = [];
  const cleared = [];
  let ms = Date.parse(NOW);
  return {
    handles,
    cleared,
    now: () => ms,
    setTimeout(run, delay) {
      const handle = { id: handles.length + 1, run, delay, unrefCalls: 0, cleared: false };
      handle.unref = () => {
        handle.unrefCalls += 1;
      };
      handles.push(handle);
      return handle;
    },
    clearTimeout(handle) {
      if (handle === null || handle === undefined) return;
      handle.cleared = true;
      cleared.push(handle);
    },
    advance(delta) {
      ms += delta;
    },
  };
}

async function openWithClock(clock, { purge = {}, searchReconcile = {}, searchIndex = {} } = {}) {
  const driver = new NodeSqlExecutor({ path: freshPath() });
  const storage = new SqliteStorage({
    executor: driver,
    now: () => NOW,
    searchIndex: { debounceMs: 3000, yieldMs: 0, clock, ...searchIndex },
    searchReconcile: { intervalMs: 600_000, clock, ...searchReconcile },
    purge: { intervalMs: 900_000, ...purge },
    onClose: () => driver.close(),
  });
  await storage.open(scope);
  return track(storage);
}

const delaysOf = (clock) => clock.handles.map((handle) => handle.delay).sort((a, b) => a - b);

/** One text part as a `commitEvents` mutation. */
function putPart({ session, index, text }) {
  const doc = {
    id: `${session}:${index}`,
    message_id: `msg_${session}_${index}`,
    session_id: session,
    type: 'text',
    text,
    created_at: NOW,
    updated_at: NOW,
    last_delta_seq: 0,
    account_id: 'acc_unref',
    rev: index + 1,
    server_seq: index + 1,
    deleted: 0,
  };
  return { op: 'put', store: 'parts', key: doc.id, doc };
}

test('an injected clock is left alone: same calls, same periods, its handles are never unref’d', async () => {
  const clock = fakeClock();
  const storage = await openWithClock(clock);

  // Reconcile (10 min) + purge (15 min): one timer each, at the configured
  // periods. No statement, no indexer timer until something is written.
  assert.deepEqual(delaysOf(clock), [600_000, 900_000], 'one timer per loop, at the configured period');
  assert.equal(clock.handles.length, 2);

  // A write arms the indexer debounce at 3 s — still the injected clock.
  await storage.for(HOST).commitEvents([putPart({ session: 'ses_unref', index: 0, text: '注入时钟正文' })], 1);
  assert.deepEqual(delaysOf(clock), [3000, 600_000, 900_000], 'the indexer debounce is unchanged');

  // Nothing was force-unref'd: unref lives inside the *default* clock only.
  assert.deepEqual(
    clock.handles.map((handle) => handle.unrefCalls),
    [0, 0, 0],
    'an injected handle belongs to its clock',
  );

  // Purge re-arms at its own interval (scheduling semantics unchanged).
  clock.handles.find((handle) => handle.delay === 900_000).run();
  for (let i = 0; i < 50 && clock.handles.filter((h) => h.delay === 900_000).length < 2; i += 1) {
    await settle();
  }
  assert.equal(
    clock.handles.filter((handle) => handle.delay === 900_000).length,
    2,
    'the purge tick re-armed itself at 900 000 ms',
  );

  await storage.close();
  live.delete(storage);
});

/* ============================================ 3. close() clears all three */

test('close() clears purge, reconcile and the indexer debounce through the injected clock', async () => {
  const clock = fakeClock();
  const storage = await openWithClock(clock);
  await storage.for(HOST).commitEvents([putPart({ session: 'ses_close', index: 0, text: '关闭前写入正文' })], 1);
  assert.equal(clock.handles.length, 3, 'purge + reconcile + debounce are armed');

  await storage.close();
  live.delete(storage);

  assert.equal(clock.cleared.length, 3, 'every timer was cleared, not merely forgotten');
  assert.ok(
    clock.handles.every((handle) => handle.cleared),
    'purge / reconcile / indexer timers all went through clearTimeout',
  );

  // Firing a cleared callback by hand must not re-arm anything: `#stopPurger` /
  // `#stopReconciler` / `stop()` set the stop flag before the timer is cleared.
  const before = clock.handles.length;
  for (const handle of [...clock.handles]) handle.run();
  await settle();
  assert.equal(clock.handles.length, before, 'no timer was re-armed after close');
  assert.equal(storage.scope, null, 'the storage really is closed');
});
