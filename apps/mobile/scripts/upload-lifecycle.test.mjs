#!/usr/bin/env node
/**
 * Upload lifecycle — timeout, cancel and the retry state machine, no device.
 *
 *   node apps/mobile/scripts/upload-lifecycle.test.mjs
 *
 * T423 取证风险②：弱网下上传没有 deadline、关掉 chip 也不会 abort，`busy` 把
 * 整条发送卡死。This test drives the fix at two levels:
 *
 *   1. the pure state machine (`src/uploads/lifecycle.ts`): idle → uploading →
 *      success / failed(retryable) / aborted, with retry as a new attempt and
 *      `start` while uploading ignored (no duplicate request for one image);
 *   2. the real `createUploadGuard` against node's own timers / AbortController:
 *      a deadline aborts the request and remembers it was a *timeout*, a parent
 *      signal aborts it and remembers it was a *cancel* — the distinction that
 *      keeps a cancel from being painted as an upload error.
 *
 * The fetch itself cannot run here (React Native + expo-file-system), so the
 * wiring is checked at the source level: `http.ts` must hand the guard's signal
 * to fetch, `prepare.ts` must forward it, and the hook must abort the per-image
 * controller on remove / clear.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-lifecycle-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

function readSource(relative) {
  try {
    return readFileSync(path.join(appRoot, relative), 'utf8');
  } catch {
    return '';
  }
}

const lifecycleSource = readSource('src/uploads/lifecycle.ts');
const httpSource = readSource('src/uploads/http.ts');
const prepareSource = readSource('src/uploads/prepare.ts');
const hookSource = readSource('src/uploads/useImageAttachments.ts');
const screenSource = readSource('src/screens/ChatScreen.tsx');

/*
 * Compile the pure module. On the pre-fix tree `lifecycle.ts` does not exist —
 * `compileError` is then set and the semantic assertions below fail one by one,
 * which is exactly the red state this test is meant to show.
 */
let compileError = null;
let compiledPath = null;
if (lifecycleSource) {
  try {
    execFileSync(
      tscBin,
      [
        path.join(appRoot, 'src/uploads/lifecycle.ts'),
        '--ignoreConfig',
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
        '--lib',
        'es2022,dom',
        '--strict',
        '--skipLibCheck',
        '--ignoreDeprecations',
        '6.0',
      ],
      { stdio: 'inherit' },
    );
    compiledPath = path.join(outDir, 'uploads/lifecycle.js');
  } catch (error) {
    compileError = error;
  }
}

const require = createRequire(import.meta.url);
const lifecycle = compiledPath ? require(compiledPath) : null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The compiled module, or a clear failure on the pre-fix tree. */
function machine() {
  assert.ok(lifecycle, 'src/uploads/lifecycle.ts (the timeout/cancel fix) must exist');
  return lifecycle;
}

test('the lifecycle module exists and the default deadline is 30 s', () => {
  assert.ok(lifecycleSource, 'src/uploads/lifecycle.ts must exist');
  assert.equal(compileError, null, 'lifecycle.ts must compile on its own');
  assert.equal(lifecycle.DEFAULT_UPLOAD_TIMEOUT_MS, 30_000);
  assert.match(lifecycleSource, /AbortController/);
  assert.match(lifecycleSource, /AbortSignal/);
});

/* ---------------------------------------------------------- state machine ---- */

test('idle → uploading → success, and success clears the failed state', () => {
  const m = machine();
  const idle = m.initialUploadLifecycle;
  assert.equal(idle.phase, 'idle');

  const uploading = m.uploadReducer(idle, { type: 'start' });
  assert.equal(uploading.phase, 'uploading');
  assert.equal(uploading.attempt, 1);
  assert.equal(m.chipStatusFor(uploading.phase), 'preparing');

  const done = m.uploadReducer(uploading, { type: 'success' });
  assert.equal(done.phase, 'success');
  assert.equal(done.retryable, false);
  assert.equal(done.reason, undefined);
  assert.equal(m.chipStatusFor(done.phase), 'ready');

  // A late event cannot reopen a finished upload.
  assert.equal(m.uploadReducer(done, { type: 'fail', reason: 'error' }), done);
  assert.equal(m.uploadReducer(done, { type: 'reset' }).phase, 'idle');
});

test('timeout → failed(retryable) → retry is a fresh attempt', () => {
  const m = machine();
  let state = m.uploadReducer(m.initialUploadLifecycle, { type: 'start' });
  state = m.uploadReducer(state, { type: 'timeout' });
  assert.equal(state.phase, 'failed');
  assert.equal(state.reason, 'timeout');
  assert.equal(state.retryable, true);
  // The chip turns into the error state the retry affordance hangs off.
  assert.equal(m.chipStatusFor(state.phase), 'error');

  const retry = m.uploadReducer(state, { type: 'start' });
  assert.equal(retry.phase, 'uploading');
  assert.equal(retry.attempt, 2, 'retry increments the attempt');
  assert.equal(retry.retryable, false);
  assert.equal(retry.reason, undefined);

  // A real (non-timeout) failure is retryable too, with its own reason.
  const failed = m.uploadReducer(
    m.uploadReducer(m.initialUploadLifecycle, { type: 'start' }),
    { type: 'fail', reason: 'error' },
  );
  assert.equal(failed.phase, 'failed');
  assert.equal(failed.reason, 'error');
  assert.equal(failed.retryable, true);
});

test('abort → aborted, never retryable, never an error chip', () => {
  const m = machine();
  const uploading = m.uploadReducer(m.initialUploadLifecycle, { type: 'start' });
  const aborted = m.uploadReducer(uploading, { type: 'abort' });
  assert.equal(aborted.phase, 'aborted');
  assert.equal(aborted.retryable, false);
  assert.equal(aborted.reason, undefined);
  assert.notEqual(m.chipStatusFor(aborted.phase), 'error');

  // A success arriving after the abort must not resurrect the chip.
  assert.equal(m.uploadReducer(aborted, { type: 'success' }), aborted);
  // Cancelling something that is not uploading is a no-op.
  assert.equal(m.uploadReducer(m.initialUploadLifecycle, { type: 'abort' }),
    m.initialUploadLifecycle);
});

test('start while uploading is ignored — one image never uploads twice', () => {
  const m = machine();
  const uploading = m.uploadReducer(m.initialUploadLifecycle, { type: 'start' });
  const again = m.uploadReducer(uploading, { type: 'start' });
  assert.equal(again, uploading, 'the second start is a no-op');
  assert.equal(again.attempt, 1);
});

test('classifyUploadFailure: abort, timeout and a real failure stay apart', () => {
  const m = machine();
  assert.equal(m.classifyUploadFailure(new m.UploadAbortError()), 'aborted');
  assert.equal(m.classifyUploadFailure(new m.UploadTimeoutError()), 'timeout');
  // A platform fetch may reject with its own DOMException before http.ts wraps it.
  assert.equal(m.classifyUploadFailure({ name: 'AbortError' }), 'aborted');
  assert.equal(m.classifyUploadFailure({ code: 'timeout' }), 'timeout');
  assert.equal(m.classifyUploadFailure(new Error('socket closed')), 'error');
  assert.equal(m.classifyUploadFailure(null), 'error');
  assert.equal(m.classifyUploadFailure('nope'), 'error');
});

/* ---------------------------------------------------------------- guard ---- */

test('guard: the deadline aborts the request and is remembered as a timeout', async () => {
  const m = machine();
  const guard = m.createUploadGuard({ timeoutMs: 20 });
  try {
    assert.equal(guard.signal.aborted, false);
    await sleep(60);
    assert.equal(guard.signal.aborted, true, 'fetch would have been aborted');
    assert.equal(guard.timedOut, true);
    assert.equal(guard.cancelled, false, 'a timeout is not a cancellation');
  } finally {
    guard.dispose();
  }
});

test('guard: a parent abort cancels without claiming a timeout', async () => {
  const m = machine();
  const parent = new AbortController();
  const guard = m.createUploadGuard({ timeoutMs: 10_000, signal: parent.signal });
  try {
    parent.abort();
    assert.equal(guard.cancelled, true);
    assert.equal(guard.timedOut, false, 'a cancel must not surface as 超时');
    assert.equal(guard.signal.aborted, true);
    // The timer would fire much later; the cancel already won and stays won.
    await sleep(20);
    assert.equal(guard.timedOut, false);
  } finally {
    guard.dispose();
  }
});

test('guard: an already-aborted parent never starts, dispose stops the timer', async () => {
  const m = machine();
  const parent = new AbortController();
  parent.abort();
  const pre = m.createUploadGuard({ signal: parent.signal });
  assert.equal(pre.cancelled, true);
  assert.equal(pre.signal.aborted, true);
  pre.dispose();

  const guard = m.createUploadGuard({ timeoutMs: 20 });
  guard.dispose();
  await sleep(60);
  assert.equal(guard.timedOut, false, 'disposed guard leaves no pending timer');
  assert.equal(guard.signal.aborted, false);
});

test('guard: one cancel does not touch another in-flight upload', async () => {
  const m = machine();
  const parentA = new AbortController();
  const parentB = new AbortController();
  const a = m.createUploadGuard({ timeoutMs: 10_000, signal: parentA.signal });
  const b = m.createUploadGuard({ timeoutMs: 10_000, signal: parentB.signal });
  try {
    parentA.abort();
    assert.equal(a.signal.aborted, true);
    assert.equal(a.cancelled, true);
    // Chip B keeps uploading: per-image controllers, not one global switch.
    assert.equal(b.signal.aborted, false);
    assert.equal(b.cancelled, false);
  } finally {
    a.dispose();
    b.dispose();
  }
});

/* --------------------------------------------------------------- wiring ---- */

test('http: fetch gets the guard signal and abort/timeout are rethrown apart', () => {
  assert.match(httpSource, /createUploadGuard\(/);
  assert.match(httpSource, /signal:\s*guard\.signal/);
  assert.match(httpSource, /if \(guard\.timedOut\) throw new UploadTimeoutError\(\)/);
  assert.match(httpSource, /if \(guard\.cancelled\) throw new UploadAbortError\(\)/);
  // Both branches must come before the generic network error, or a timed-out
  // request would be reported as a network failure.
  assert.ok(
    httpSource.indexOf('guard.timedOut') < httpSource.indexOf("'network_error'"),
    'timeout is classified before the generic network failure',
  );
  assert.match(httpSource, /finally \{[\s\S]*?guard\.dispose\(\);/);
});

test('prepare + hook: signal and timeout are forwarded, remove/clear abort', () => {
  assert.match(prepareSource, /signal,\s*\n\s*timeoutMs: options\.timeoutMs/);
  assert.match(hookSource, /prepareImage\(image, transport, connection, \{/);
  assert.match(hookSource, /signal: controller\.signal/);
  assert.match(hookSource, /timeoutMs: uploadTimeoutMs/);
  // remove() aborts only this chip's controller; clear() aborts all of them.
  assert.match(hookSource, /cancelled\.current\.add\(key\);[\s\S]*?controllers\.current\.get\(key\)\?\.abort\(\)/);
  assert.match(hookSource, /for \(const controller of controllers\.current\.values\(\)\) controller\.abort\(\)/);
  // Abort is not an error: the aborted branch returns before any notice.
  const abortedBranch = hookSource.slice(hookSource.indexOf("failure === 'aborted'"));
  assert.match(abortedBranch, /type: 'abort'/);
  assert.equal(/notice\(/.test(abortedBranch.slice(0, abortedBranch.indexOf('failure === \'timeout\''))), false);
});

test('send: failed chips are never silently dropped', () => {
  assert.match(screenSource, /mobile\.upload\.partialSend/);
  assert.match(screenSource, /mobile\.upload\.failedRemain/);
  assert.match(screenSource, /uploads\.failedCount > 0/);
});

test('chips: a timeout paints the retry affordance, a cancel never does', () => {
  const chips = readSource('src/components/AttachmentChips.tsx');
  // The chip's failure affordance is keyed on `status === 'error'`, which is
  // exactly what `chipStatusFor('failed')` returns (and what 'aborted' is not).
  assert.match(chips, /const failed = item\.status === 'error'/);
  assert.match(chips, /testID="attachment-chip-retry"/);
  assert.match(chips, /item\.errorText/);
  assert.equal(lifecycle ? lifecycle.chipStatusFor('failed') : 'error', 'error');
  assert.notEqual(lifecycle ? lifecycle.chipStatusFor('aborted') : 'aborted', 'error');
  // The timeout branch in the hook writes the timeout copy the chip prints.
  const timeoutBranch = hookSource.slice(hookSource.indexOf("failure === 'timeout'"));
  assert.match(timeoutBranch, /problem: 'timeout'/);
  assert.match(timeoutBranch, /mobile\.upload\.timeout/);
});
