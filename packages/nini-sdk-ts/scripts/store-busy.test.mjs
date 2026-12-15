#!/usr/bin/env node
/**
 * T1147 — shared `store_busy` retry policy (web + mobile, written once in SDK).
 *
 *   node packages/nini-sdk-ts/scripts/store-busy.test.mjs
 *
 * Pins the contract §52 behaviour the two clients rely on:
 *   1. two consecutive `503 store_busy` → retried twice, then succeeds;
 *   2. the wait before each retry comes from that response's `retry_after_ms`
 *      (two different values → two different waits; never a constant sleep);
 *   3. three consecutive `503 store_busy` → gives up, fires `onExhausted` with
 *      a `retry` closure, and that closure can succeed on the next press;
 *   4. other 5xx are never auto-retried (one attempt, no wait);
 *   5. the real `HttpTransport` (the path both apps use) applies the same
 *      policy and parses `retry_after_ms` from body / `Retry-After` header;
 *   6. the shared notice state machine goes retrying → failed → retry/clear.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const sdkRoot = path.resolve(here, '..');
const repoRoot = path.resolve(sdkRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-sdk-store-busy-'));

symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const srcDir = path.join(sdkRoot, 'src');
const sourceFiles = readdirSync(srcDir)
  .filter((name) => name.endsWith('.ts'))
  .map((name) => path.join(srcDir, name));
execFileSync(
  tscBin,
  [
    '--outDir',
    outDir,
    '--rootDir',
    srcDir,
    '--module',
    'commonjs',
    '--moduleResolution',
    'node',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
    '--target',
    'es2022',
    '--lib',
    'es2022,dom',
    '--strict',
    '--skipLibCheck',
    '--esModuleInterop',
    '--noEmit',
    'false',
    ...sourceFiles,
  ],
  { stdio: 'inherit' },
);

const require = createRequire(import.meta.url);
const {
  NiniApiError,
  NiniClient,
  STORE_BUSY_MAX_RETRIES,
  createStoreBusyHooks,
  isStoreBusyError,
  retryAfterSeconds,
  retryOnStoreBusy,
  storeBusyRetryAfterMs,
} = require(path.join(outDir, 'index.js'));
const { rpcResultError } = require(path.join(outDir, 'errors.js'));

const busyError = (retryAfterMs, code = 'store_busy') =>
  new NiniApiError(503, code, 'the session store is busy; nothing was written', {
    code,
    message: 'the session store is busy; nothing was written',
    waited_ms: 5013,
    retry_after_ms: retryAfterMs,
    budget: 'request',
  });

/* ------------------------------------------------ 1. two 503 → two retries */

test('two consecutive 503 store_busy are retried twice and then succeed', async () => {
  const waits = [];
  const retries = [];
  let settled = 0;
  let calls = 0;
  const value = await retryOnStoreBusy(
    async () => {
      calls += 1;
      if (calls <= 2) throw busyError(calls === 1 ? 40 : 90);
      return 'created';
    },
    {
      sleep: async (ms) => {
        waits.push(ms);
      },
      onRetry: (event) => retries.push(event),
      onSettled: () => {
        settled += 1;
      },
    },
  );
  assert.equal(value, 'created');
  assert.equal(calls, 3, 'initial attempt + 2 retries');
  assert.deepEqual(
    retries.map((event) => event.attempt),
    [1, 2],
    'UI is told about retry 1 and retry 2 (never silent)',
  );
  assert.deepEqual(waits, [40, 90], 'each wait is that response’s retry_after_ms');
  assert.equal(settled, 1, 'the retry cycle ends');
});

test('the wait comes from retry_after_ms, not from a constant', async () => {
  assert.equal(STORE_BUSY_MAX_RETRIES, 2);
  for (const pair of [
    [25, 125],
    [70, 310],
  ]) {
    const waits = [];
    let calls = 0;
    await assert.rejects(
      retryOnStoreBusy(
        async () => {
          calls += 1;
          throw busyError(pair[Math.min(calls - 1, 1)]);
        },
        {
          sleep: async (ms) => waits.push(ms),
        },
      ),
      (error) => error.code === 'store_busy' && error.status === 503,
    );
    assert.deepEqual(waits, pair, `waits follow retry_after_ms (${pair.join(' / ')})`);
    assert.notDeepEqual(waits[0], waits[1], 'not one fixed sleep');
  }
});

/* --------------------------------------- 2. three 503 → error + retry button */

test('three consecutive 503 store_busy give up and expose a retry closure', async () => {
  let calls = 0;
  let exhausted = null;
  const retries = [];
  await assert.rejects(
    retryOnStoreBusy(
      async () => {
        calls += 1;
        if (calls <= 3) throw busyError(120);
        return 'eventual';
      },
      {
        sleep: async () => {},
        onRetry: (event) => retries.push(event),
        onExhausted: (event) => {
          exhausted = event;
        },
      },
    ),
    (error) => error.code === 'store_busy',
  );
  assert.equal(calls, 3, 'one attempt + 2 retries, then fail');
  assert.deepEqual(
    retries.map((event) => event.attempt),
    [1, 2],
  );
  assert.ok(exhausted, 'onExhausted fires so the UI can show the error + button');
  assert.equal(exhausted.retryAfterMs, 120);
  assert.equal(exhausted.maxRetries, 2);
  assert.equal(typeof exhausted.retry, 'function');
  assert.equal(await exhausted.retry(), 'eventual', 'pressing 重试 replays the request');
  assert.equal(calls, 4);
});

/* --------------------------------------------- 3. other 5xx are NOT retried */

test('other 5xx (not code store_busy) are never auto-retried', async () => {
  let calls = 0;
  let waits = 0;
  let retries = 0;
  await assert.rejects(
    retryOnStoreBusy(
      async () => {
        calls += 1;
        if (calls === 1) throw new NiniApiError(500, 'internal_error', 'boom', { code: 'internal_error' });
        throw new NiniApiError(503, 'relay_offline', 'offline');
      },
      {
        sleep: async () => {
          waits += 1;
        },
        onRetry: () => {
          retries += 1;
        },
      },
    ),
    (error) => error.code === 'internal_error' && error.status === 500,
  );
  assert.equal(calls, 1);
  assert.equal(waits, 0, 'no sleep on a non-store_busy 5xx');
  assert.equal(retries, 0);
  assert.equal(isStoreBusyError({ code: 'internal_error' }), false);
  assert.equal(isStoreBusyError({ body: { code: 'store_busy' } }), true);
  // The retry_after parser falls back to 1s only when the body has no field.
  assert.equal(storeBusyRetryAfterMs({ code: 'store_busy', body: {} }), 1_000);
  assert.equal(storeBusyRetryAfterMs(busyError(0)), 0, 'a 0 ms server hint is honoured');
  assert.equal(retryAfterSeconds(1_000), 1);
  assert.equal(retryAfterSeconds(1_001), 2);
  assert.equal(retryAfterSeconds(0), 1);
});

/* ------------------------------------- 4. real HttpTransport (both apps) */

function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

test('HttpTransport retries two 503 store_busy then returns the created row', async () => {
  const calls = [];
  const events = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), method: init?.method, body: init?.body });
    if (calls.length <= 2) {
      return jsonResponse(
        503,
        {
          code: 'store_busy',
          message: 'the session store is busy; nothing was written — retry the request',
          waited_ms: 5013,
          retry_after_ms: calls.length === 1 ? 5 : 8,
          budget: 'request',
        },
        { 'retry-after': '1' },
      );
    }
    return jsonResponse(201, { id: 'ses_created' });
  };
  const client = NiniClient.direct({
    baseUrl: 'http://svc.test',
    fetch: fetchImpl,
    storeBusy: {
      onRetry: (event) => events.push(['retry', event.attempt, event.retryAfterMs]),
      onSettled: () => events.push(['settled']),
    },
  });
  const created = await client.transport.request('POST', '/api/sessions', { title: 'x' });
  assert.deepEqual(created, { id: 'ses_created' });
  assert.equal(calls.length, 3, 'POST was sent 3 times (initial + 2 retries)');
  assert.ok(calls.every((call) => call.method === 'POST' && call.body === '{"title":"x"}'));
  assert.deepEqual(events, [
    ['retry', 1, 5],
    ['retry', 2, 8],
    ['settled'],
  ]);
});

test('HttpTransport stops after 3 store_busy failures, keeps retry_after_ms and the manual retry', async () => {
  let calls = 0;
  let exhausted = null;
  const fetchImpl = async () => {
    calls += 1;
    if (calls <= 3) {
      return jsonResponse(
        503,
        {
          code: 'store_busy',
          message: 'the session store is busy; nothing was written',
          waited_ms: 5001,
          retry_after_ms: 3,
          budget: 'request',
        },
        { 'retry-after': '1' },
      );
    }
    return jsonResponse(200, { id: 'ses_ok' });
  };
  const client = NiniClient.direct({
    baseUrl: 'http://svc.test',
    fetch: fetchImpl,
    storeBusy: {
      onExhausted: (event) => {
        exhausted = event;
      },
    },
  });
  await assert.rejects(
    client.transport.request('POST', '/api/sessions', { title: 'x' }),
    (error) => {
      assert.equal(error.code, 'store_busy');
      assert.equal(error.status, 503);
      assert.equal(error.retryAfterMs, 3, 'the error carries retry_after_ms for the UI');
      return true;
    },
  );
  assert.equal(calls, 3);
  assert.equal(exhausted.retryAfterMs, 3);
  assert.deepEqual(await exhausted.retry(), { id: 'ses_ok' }, 'manual retry works');
  assert.equal(calls, 4);
});

test('HttpTransport does not retry a non-store_busy 503 and parses Retry-After header', async () => {
  let calls = 0;
  const client = NiniClient.direct({
    baseUrl: 'http://svc.test',
    fetch: async () => {
      calls += 1;
      return jsonResponse(503, { code: 'relay_offline', message: 'offline' }, { 'retry-after': '2' });
    },
  });
  await assert.rejects(
    client.transport.request('POST', '/api/sessions', { title: 'x' }),
    (error) => {
      assert.equal(error.code, 'relay_offline');
      assert.equal(error.retryAfterMs, 2_000, 'Retry-After header parsed to ms');
      return true;
    },
  );
  assert.equal(calls, 1, 'other 5xx is not retried');
});

test('relay RPC errors carry retry_after_ms from the body (same policy path)', () => {
  const error = rpcResultError('POST', '/api/sessions', 503, {
    code: 'store_busy',
    message: 'busy',
    retry_after_ms: 1500,
  });
  assert.equal(error.code, 'store_busy');
  assert.equal(error.retryAfterMs, 1_500);
  assert.equal(isStoreBusyError(error), true);
});

/* ------------------------------------------- 5. shared notice state machine */

test('createStoreBusyHooks drives retrying → failed → retry (both apps share it)', async () => {
  const states = [];
  const hooks = createStoreBusyHooks((state) => states.push(state));
  let calls = 0;
  const run = async () => {
    calls += 1;
    if (calls <= 2) throw busyError(10);
    return 'ok';
  };
  assert.equal(await retryOnStoreBusy(run, { ...hooks, sleep: async () => {} }), 'ok');
  assert.equal(states[0]?.phase, 'retrying');
  assert.equal(states[0]?.attempt, 1);
  assert.equal(states[1]?.phase, 'retrying');
  assert.equal(states[1]?.attempt, 2);
  assert.equal(states.at(-1), null, 'recovered ⇒ the notice clears');

  const failedStates = [];
  const failedHooks = createStoreBusyHooks((state) => failedStates.push(state));
  let failCalls = 0;
  await assert.rejects(
    retryOnStoreBusy(
      async () => {
        failCalls += 1;
        if (failCalls <= 3) throw busyError(1_000);
        return 'recovered';
      },
      {
        ...failedHooks,
        sleep: async () => {},
      },
    ),
    (error) => error.code === 'store_busy',
  );
  const failed = failedStates.find((state) => state?.phase === 'failed');
  assert.ok(failed, 'exhausted ⇒ failed notice with the retry action');
  assert.equal(failed.retryAfterMs, 1_000);
  assert.equal(retryAfterSeconds(failed.retryAfterMs), 1, '1 s in plain words');
  assert.ok(failed.retry, 'the failed notice exposes the retry button action');
  assert.equal(await failed.retry(), 'recovered', 'the retry closure clears the notice and re-runs');
  assert.equal(failedStates.at(-1), null, 'clicking 重试 clears the failed notice first');
});
