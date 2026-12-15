#!/usr/bin/env node
/**
 * T1147 — web side of the shared `store_busy` retry policy (contract §52).
 *
 *   node apps/web/scripts/store-busy.test.mjs
 *
 * The retry *policy* lives once in `@nini/sdk-ts` (`store-busy.ts`); this test
 * drives the real web wiring (`lib/connection.ts` → SDK `NiniClient` →
 * `HttpTransport` → shared hooks) against a fake fetch:
 *   · two `503 store_busy` → auto-retried twice, then succeeds, UI sees the
 *     「正在重试（第 N 次）」 states and they clear;
 *   · three `503 store_busy` → gives up with a readable failure + 「稍等 1 秒」
 *     + a working 「重试」 closure;
 *   · other 5xx are not retried;
 *   · the notice component renders both states and the retry button.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { build } from 'vite';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-web-store-busy-'));
const read = (relative) => readFileSync(path.join(webDir, relative), 'utf8');

await build({
  configFile: false,
  logLevel: 'error',
  resolve: {
    alias: {
      '@nini/sdk-ts': path.join(repoRoot, 'packages/nini-sdk-ts/src/index.ts'),
      '@nini/client-data': path.join(repoRoot, 'packages/nini-client-data/src/index.ts'),
    },
  },
  build: {
    lib: {
      entry: {
        connection: path.join(webDir, 'src/lib/connection.ts'),
        storeBusy: path.join(webDir, 'src/lib/storeBusy.ts'),
        sdk: path.join(repoRoot, 'packages/nini-sdk-ts/src/index.ts'),
      },
      formats: ['es'],
    },
    outDir,
    emptyOutDir: true,
    minify: false,
    target: 'es2022',
    rollupOptions: {
      output: { entryFileNames: '[name].mjs', chunkFileNames: '[name]-[hash].mjs' },
    },
  },
});

const { createClient } = await import(pathToFileURL(path.join(outDir, 'connection.mjs')).href);
const { storeBusyFailureText, storeBusyRetryingText } = await import(
  pathToFileURL(path.join(outDir, 'storeBusy.mjs')).href
);
const { createStoreBusyHooks: createStoreBusyHooksFromSdk } = await import(
  pathToFileURL(path.join(outDir, 'sdk.mjs')).href
);

test.after(() => rmSync(outDir, { recursive: true, force: true }));

function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const storeBusyBody = (retryAfterMs) => ({
  code: 'store_busy',
  message: 'the session store is busy; nothing was written — retry the request',
  waited_ms: 5013,
  retry_after_ms: retryAfterMs,
  budget: 'request',
});

/* --------------------------------------------------------- copy contract */

test('retrying / failed copy: 「正在重试（第 N 次）」 and 「稍等 1 秒」 + 重试', () => {
  assert.equal(storeBusyRetryingText({ attempt: 1 }), '正在重试（第 1 次）');
  assert.equal(storeBusyRetryingText({ attempt: 2 }), '正在重试（第 2 次）');
  const failed = storeBusyFailureText({ retryAfterMs: 1_000 });
  assert.match(failed, /存储正忙/);
  assert.match(failed, /没有写入/);
  assert.match(failed, /稍等 1 秒/);
  const rounded = storeBusyFailureText({ retryAfterMs: 1_500 });
  assert.match(rounded, /稍等 2 秒/);
});

/* ------------------------------------- real web wiring: 2 retries → success */

test('two 503 store_busy → web client auto-retries 2 times (at retry_after_ms) and succeeds', async () => {
  const calls = [];
  const states = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method });
    if (calls.length <= 2) {
      return jsonResponse(503, storeBusyBody(calls.length === 1 ? 4 : 7), { 'retry-after': '1' });
    }
    return jsonResponse(201, { id: 'ses_web_ok' });
  };
  try {
    const client = createClient(
      { mode: 'direct', baseUrl: 'http://svc.test', token: 't' },
      { storeBusy: createStoreBusyHooksFromSdk((state) => states.push(state)) },
    );
    const created = await client.transport.request('POST', '/api/sessions', { title: 'x' });
    assert.deepEqual(created, { id: 'ses_web_ok' });
    assert.equal(calls.length, 3, 'initial + 2 automatic retries');
    assert.equal(states[0]?.phase, 'retrying');
    assert.equal(states[0]?.attempt, 1);
    assert.equal(states[0]?.retryAfterMs, 4, 'wait taken from retry_after_ms (first response)');
    assert.equal(states[1]?.phase, 'retrying');
    assert.equal(states[1]?.attempt, 2);
    assert.equal(states[1]?.retryAfterMs, 7, 'wait taken from retry_after_ms (second response)');
    assert.equal(states.at(-1), null, 'recovered ⇒ notice clears');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/* -------------------------- three 503 → readable error + working 重试 button */

test('three 503 store_busy → failure notice with retryAfterMs and a retry closure', async () => {
  let calls = 0;
  const states = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls <= 3) return jsonResponse(503, storeBusyBody(1_000), { 'retry-after': '1' });
    return jsonResponse(201, { id: 'ses_web_retry' });
  };
  try {
    const client = createClient(
      { mode: 'direct', baseUrl: 'http://svc.test', token: 't' },
      { storeBusy: createStoreBusyHooksFromSdk((state) => states.push(state)) },
    );
    await assert.rejects(
      client.transport.request('POST', '/api/sessions', { title: 'x' }),
      (error) => error.code === 'store_busy' && error.retryAfterMs === 1_000,
    );
    assert.equal(calls, 3, 'stops after 1 + 2 attempts');
    const failed = states.find((state) => state?.phase === 'failed');
    assert.ok(failed, 'the notice state is failed (UI shows error + 重试)');
    assert.equal(typeof failed.retry, 'function');
    const text = storeBusyFailureText(failed);
    assert.match(text, /存储正忙/);
    assert.match(text, /稍等 1 秒/);
    const retried = await failed.retry();
    assert.deepEqual(retried, { id: 'ses_web_retry' });
    assert.equal(calls, 4, 'pressing 重试 re-sends the same POST');
    assert.equal(states.at(-1), null, 'clicking 重试 clears the notice');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('other 5xx are not retried (only code === store_busy)', async () => {
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    return jsonResponse(500, { code: 'internal_error', message: 'boom' });
  };
  try {
    const client = createClient({ mode: 'direct', baseUrl: 'http://svc.test', token: 't' });
    await assert.rejects(
      client.transport.request('POST', '/api/sessions', { title: 'x' }),
      (error) => error.code === 'internal_error',
    );
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/* ------------------------------------------------------- UI wiring contract */

test('StoreBusyNotice shows retrying text and renders the 重试 button on failure', () => {
  const layout = read('src/components/AppLayout.tsx');
  const notice = read('src/components/StoreBusyNotice.tsx');
  const store = read('src/store/useStore.ts');
  const connection = read('src/lib/connection.ts');
  assert.match(layout, /import \{ StoreBusyNotice \} from '\.\/StoreBusyNotice'/);
  assert.match(layout, /<StoreBusyNotice \/>/);
  assert.match(notice, /data-testid="store-busy-retrying"/);
  assert.match(notice, /storeBusyRetryingText\(busy\)/);
  assert.match(notice, /data-testid="store-busy-failed"/);
  assert.match(notice, /storeBusyFailureText\(busy\)/);
  assert.match(notice, /data-testid="store-busy-retry"/);
  assert.match(notice, /t\('action\.retry'\)/);
  assert.match(notice, /void retry\(\)/);
  // Shared hooks: the policy is only in the SDK; web supplies the state setter.
  assert.match(store, /storeBusy: createStoreBusyHooks\(\(storeBusy\) => set\(\{ storeBusy \}\)\)/);
  assert.match(store, /storeBusy: StoreBusyNoticeState \| null;/);
  assert.match(connection, /storeBusy: hooks\.storeBusy/);
  assert.match(connection, /storeBusy\?: StoreBusyHooks/);
  const i18n = read('src/lib/i18n.ts');
  assert.match(i18n, /'storeBusy\.retrying': \{\s*zh: '正在重试（第 \{n\} 次）'/);
  assert.match(i18n, /'storeBusy\.wait': \{\s*zh: '稍等 \{seconds\} 秒'/);
});

test('i18n keys exist in English too; no Chinese leaks in the English copy', async () => {
  // Load the emitted i18n module through the storeBusy bundle's import graph is
  // not exported; check the source table instead (MESSAGES is the single table).
  const i18n = read('src/lib/i18n.ts');
  assert.match(i18n, /en: 'Retrying \(attempt \{n\}\)'/);
  assert.match(i18n, /en: 'Try again in \{seconds\}s'/);
  assert.ok(!/'storeBusy\.retrying': \{\s*zh: '[^']*',\s*en: '[^']*[\u4e00-\u9fff]/.test(i18n));
});
