#!/usr/bin/env node
/**
 * T1147 — mobile side of the shared `store_busy` retry policy (contract §52).
 *
 *   node apps/mobile/scripts/store-busy.test.mjs
 *
 * The policy and the notice state machine live once in `@nini/sdk-ts`
 * (`store-busy.ts`); this test proves the phone uses that one implementation:
 *   · the shared hooks + real SDK client retry two `503 store_busy` then
 *     succeed, and give up on three with a readable failure + 重试 closure;
 *   · the banner renders 「正在重试（第 N 次）」 while retrying and the retry
 *     button after failure;
 *   · StoreProvider wires the hooks into both direct and relay clients and
 *     exposes the `storeBusy` state;
 *   · copy exists in zh + en (no Chinese leaks in English).
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { build } from 'vite';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-mobile-store-busy-'));
const read = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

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
        storeBusy: path.join(appRoot, 'src/lib/store-busy.ts'),
        i18n: path.join(appRoot, 'src/i18n.ts'),
        sdk: path.join(repoRoot, 'packages/nini-sdk-ts/src/index.ts'),
      },
      formats: ['es'],
    },
    outDir,
    emptyOutDir: true,
    minify: false,
    target: 'es2022',
  },
});

const { storeBusyFailureText, storeBusyRetryingText } = await import(
  pathToFileURL(path.join(outDir, 'storeBusy.mjs')).href
);
const { setLang } = await import(pathToFileURL(path.join(outDir, 'i18n.mjs')).href);
const { NiniClient, createStoreBusyHooks } = await import(
  pathToFileURL(path.join(outDir, 'sdk.mjs')).href
);

test.after(() => rmSync(outDir, { recursive: true, force: true }));

function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const busyBody = (retryAfterMs) => ({
  code: 'store_busy',
  message: 'the session store is busy; nothing was written — retry the request',
  waited_ms: 5013,
  retry_after_ms: retryAfterMs,
  budget: 'request',
});

test('phone copy: 「正在重试（第 N 次）」 and 「稍等 1 秒」 in both languages', () => {
  setLang('zh');
  assert.equal(storeBusyRetryingText({ attempt: 1 }), '正在重试（第 1 次）');
  assert.equal(storeBusyRetryingText({ attempt: 2 }), '正在重试（第 2 次）');
  const zh = storeBusyFailureText({ retryAfterMs: 1_000 });
  assert.match(zh, /存储正忙/);
  assert.match(zh, /没有写入/);
  assert.match(zh, /稍等 1 秒/);
  setLang('en');
  const retrying = storeBusyRetryingText({ attempt: 1 });
  const failed = storeBusyFailureText({ retryAfterMs: 2_000 });
  assert.equal(retrying, 'Retrying (attempt 1)');
  assert.match(failed, /The store is busy/);
  assert.match(failed, /Try again in 2s/);
  assert.doesNotMatch(`${retrying} ${failed}`, /[\u4e00-\u9fff]/);
  setLang('zh');
});

test('two 503 store_busy → mobile SDK client retries twice at retry_after_ms and succeeds', async () => {
  const calls = [];
  const states = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method });
    if (calls.length <= 2) {
      return jsonResponse(503, busyBody(calls.length === 1 ? 3 : 6), { 'retry-after': '1' });
    }
    return jsonResponse(201, { id: 'ses_mobile_ok' });
  };
  try {
    const client = NiniClient.direct({
      baseUrl: 'http://svc.test',
      clientKind: 'mobile',
      fetch: globalThis.fetch,
      storeBusy: createStoreBusyHooks((state) => states.push(state)),
    });
    const created = await client.transport.request('POST', '/api/sessions', { title: 'x' });
    assert.deepEqual(created, { id: 'ses_mobile_ok' });
    assert.equal(calls.length, 3);
    assert.deepEqual(
      states.slice(0, 2).map((state) => [state?.phase, state?.attempt, state?.retryAfterMs]),
      [
        ['retrying', 1, 3],
        ['retrying', 2, 6],
      ],
    );
    assert.equal(states.at(-1), null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('three 503 store_busy → failed notice + working 重试 closure', async () => {
  let calls = 0;
  const states = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls <= 3) return jsonResponse(503, busyBody(1_000), { 'retry-after': '1' });
    return jsonResponse(201, { id: 'ses_mobile_retry' });
  };
  try {
    const client = NiniClient.direct({
      baseUrl: 'http://svc.test',
      clientKind: 'mobile',
      fetch: globalThis.fetch,
      storeBusy: createStoreBusyHooks((state) => states.push(state)),
    });
    await assert.rejects(
      client.transport.request('POST', '/api/sessions', { title: 'x' }),
      (error) => error.code === 'store_busy' && error.retryAfterMs === 1_000,
    );
    assert.equal(calls, 3);
    const failed = states.find((state) => state?.phase === 'failed');
    assert.ok(failed);
    assert.equal(typeof failed.retry, 'function');
    assert.match(storeBusyFailureText(failed), /稍等 1 秒/);
    assert.deepEqual(await failed.retry(), { id: 'ses_mobile_retry' });
    assert.equal(calls, 4);
    assert.equal(states.at(-1), null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('other 5xx are not retried on the phone path', async () => {
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    return jsonResponse(500, { code: 'internal_error', message: 'boom' });
  };
  try {
    const client = NiniClient.direct({
      baseUrl: 'http://svc.test',
      clientKind: 'mobile',
      fetch: globalThis.fetch,
    });
    await assert.rejects(
      client.transport.request('POST', '/api/sessions', { title: 'x' }),
      (error) => error.code === 'internal_error',
    );
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('mobile wiring: StoreProvider passes shared hooks to direct + relay; screens render the banner', () => {
  const provider = read('src/store/StoreProvider.tsx');
  const banner = read('src/components/StoreBusyBanner.tsx');
  assert.match(provider, /createStoreBusyHooks\(\(next\) => setStoreBusy\(next\)\)/);
  assert.match(provider, /storeBusy: storeBusyHooksRef\.current \?\? undefined/);
  assert.equal(
    (provider.match(/storeBusy: storeBusyHooksRef\.current \?\? undefined/g) ?? []).length,
    2,
    'both NiniClient.direct and NiniClient.relay carry the hooks',
  );
  assert.match(provider, /storeBusy: StoreBusyNoticeState \| null;/);
  assert.match(provider, /storeBusy,/);
  for (const file of [
    'src/screens/ChatScreen.tsx',
    'src/screens/SessionsScreen.tsx',
    'src/components/SessionsSidebar.tsx',
  ]) {
    const src = read(file);
    assert.match(src, /import \{ StoreBusyBanner \}/, file);
    assert.match(src, /<StoreBusyBanner busy=\{storeBusy\} \/>/, file);
  }
  assert.match(banner, /testID="store-busy-retrying"/);
  assert.match(banner, /storeBusyRetryingText\(busy\)/);
  assert.match(banner, /testID="store-busy-failed"/);
  assert.match(banner, /storeBusyFailureText\(busy\)/);
  assert.match(banner, /testID="store-busy-retry"/);
  assert.match(banner, /t\('action\.retry'\)/);
  assert.match(banner, /void retry\(\)/);
  const i18n = read('src/i18n.ts');
  assert.match(i18n, /'storeBusy\.retrying': \{[\s\S]*?zh: '正在重试（第 \{n\} 次）'[\s\S]*?en: 'Retrying \(attempt \{n\}\)'/);
  assert.match(i18n, /'storeBusy\.wait': \{[\s\S]*?zh: '稍等 \{seconds\} 秒'[\s\S]*?en: 'Try again in \{seconds\}s'/);
});
