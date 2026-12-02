#!/usr/bin/env node
/**
 * Mobile lifecycle unit test with a mocked `AppState` (no device, no Jest).
 *
 *   node apps/mobile/scripts/appstate-lifecycle.test.mjs
 *
 * Pins the battery contract from the store's lifecycle bridge:
 *
 *   1. active → background closes the connection (`pause`) and starts nothing;
 *   2. active → inactive is treated as background too (iOS control centre /
 *      permission sheet must not leave a socket + heartbeat running);
 *   3. background → active reconnects with `since = <last applied seq>`, then
 *      refreshes only the visible tail, then fires the foreground hook;
 *   4. active → active (duplicate notification) is a no-op;
 *   5. a dismissed bridge ignores further transitions.
 *
 * The bridge is pure TypeScript; it is compiled with the workspace `tsc` and
 * driven by a tiny fake `AppState` so the assertions see the real code path the
 * provider installs.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-lifecycle-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/store/lifecycle.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    path.join(appRoot, 'src'),
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--strict',
    '--skipLibCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const { createLifecycleBridge } = await import(
  pathToFileURL(path.join(outDir, 'store/lifecycle.js')).href
);

/** Minimal `AppState` stand-in: `emit` drives the listener(s). */
function fakeAppState(initial = 'active') {
  const listeners = new Set();
  return {
    currentState: initial,
    addEventListener(type, listener) {
      assert.equal(type, 'change');
      listeners.add(listener);
      return { remove: () => listeners.delete(listener) };
    },
    emit(next) {
      this.currentState = next;
      for (const listener of [...listeners]) listener(next);
    },
    get listenerCount() {
      return listeners.size;
    },
  };
}

function harness(initial = 'active') {
  const calls = [];
  let cursor = 42;
  const appState = fakeAppState(initial);
  const bridge = createLifecycleBridge(
    {
      cursor: () => cursor,
      pause: () => calls.push(['pause']),
      resume: (since) => calls.push(['resume', since]),
      refreshTail: async () => {
        calls.push(['refreshTail']);
      },
      onForeground: () => calls.push(['onForeground']),
    },
    appState,
  );
  return {
    calls,
    appState,
    bridge,
    setCursor: (value) => {
      cursor = value;
    },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test('active → background closes the connection and starts no request', async () => {
  const { calls, appState } = harness();
  appState.emit('background');
  await flush();
  assert.deepEqual(calls, [['pause']], 'only pause; no resume/refresh');
});

test('active → inactive is treated as background (iOS transition)', async () => {
  const { calls, appState } = harness();
  appState.emit('inactive');
  await flush();
  assert.deepEqual(calls, [['pause']]);
});

test('background → active reconnects with since=lastSeq then refreshes the tail', async () => {
  const { calls, appState, setCursor } = harness();
  appState.emit('background');
  await flush();
  calls.length = 0;

  setCursor(77); // events applied before the app went away
  appState.emit('active');
  await flush();

  assert.deepEqual(calls, [['resume', 77], ['refreshTail'], ['onForeground']]);
});

test('inactive → active resumes too (control centre round-trip)', async () => {
  const { calls, appState } = harness();
  appState.emit('inactive');
  await flush();
  calls.length = 0;

  appState.emit('active');
  await flush();
  assert.deepEqual(calls, [['resume', 42], ['refreshTail'], ['onForeground']]);
});

test('duplicate active notifications are a no-op', async () => {
  const { calls, appState } = harness();
  appState.emit('active');
  appState.emit('active');
  await flush();
  assert.deepEqual(calls, [], 'no resume/pause when nothing changed');
});

test('dispose detaches the listener', async () => {
  const { calls, appState, bridge } = harness();
  bridge.dispose();
  assert.equal(appState.listenerCount, 0);
  appState.emit('background');
  await flush();
  assert.deepEqual(calls, []);
});
