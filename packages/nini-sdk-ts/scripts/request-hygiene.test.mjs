#!/usr/bin/env node
/**
 * SDK request-hygiene tests (node:test, no extra dependencies).
 *
 *   node packages/nini-sdk-ts/scripts/request-hygiene.test.mjs
 *
 * Covers the "one conversation, one request" contract:
 *
 *   - identical in-flight GETs share one promise (`deduped`);
 *   - the short-TTL cache answers a remount (snapshot/messages/sessions/files
 *     3 s, /api/info 5 s), `cache:false` opts out;
 *   - AbortSignal cancels one caller without killing the other waiters, and the
 *     last waiter aborts the underlying request (no unhandled rejection);
 *   - writes are never merged, cached or retried; a timed-out GET is retried
 *     exactly once with the same params;
 *   - one WS at a time, `suspend()` closes it, and the next `events(since)`
 *     reconnects from the cursor.
 *
 * The transport is compiled to a temp dir with the workspace `tsc` (the same
 * way `scripts/test.mjs` does it) so the test exercises the shipped code.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const sdkRoot = path.resolve(here, '..');
const repoRoot = path.resolve(sdkRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

const outDir = mkdtempSync(path.join(tmpdir(), 'nini-hygiene-test-'));
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const srcDir = path.join(sdkRoot, 'src');
const sourceFiles = readdirSync(srcDir)
  .filter((name) => name.endsWith('.ts'))
  .map((name) => path.join(srcDir, name));

console.log(`[build] tsc -> ${outDir}`);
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
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const sdk = await import(pathToFileURL(path.join(outDir, 'index.js')).href);
const { HttpTransport, RequestAbortedError, isAbortError, cacheTtlFor, requestStats } = sdk;
const { resetRequestStats } = await import(pathToFileURL(path.join(outDir, 'stats.js')).href);

/* -------------------------------------------------------------------------- */
/* fakes                                                                      */
/* -------------------------------------------------------------------------- */

const jsonResponse = (value, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });

/** A fetch that counts calls, can hang, and honours the abort signal. */
function makeFetch(handler) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method, body: init?.body, init });
    return await handler({ url: String(url), init, index: calls.length - 1 });
  };
  return { fetch, calls };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Fake WebSocket recording every instance + constructor args. */
class FakeWebSocket {
  static OPEN = 1;
  static instances = [];
  readyState = 0;
  sent = [];
  onopen = null;
  onmessage = null;
  onclose = null;
  onerror = null;
  closed = false;

  constructor(url) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data) {
    this.sent.push(data);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ code: 1000, reason: '' });
  }

  /** Test helper: complete the handshake and deliver a frame. */
  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  deliver(frame) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

function resetWs() {
  FakeWebSocket.instances = [];
}

const envelope = (seq, type, data) => ({
  v: 1,
  seq,
  ts: '2026-12-02T00:00:00.000Z',
  type,
  data,
});

test.beforeEach(() => {
  resetRequestStats();
  resetWs();
});

/* -------------------------------------------------------------------------- */
/* in-flight merge + cache                                                    */
/* -------------------------------------------------------------------------- */

test('two identical in-flight GETs share one request (StrictMode double mount)', async () => {
  const gate = deferred();
  const { fetch, calls } = makeFetch(async () => {
    await gate.promise;
    return jsonResponse({ ok: true, at: calls.length });
  });
  const transport = new HttpTransport({ baseUrl: 'http://local', fetch });

  const first = transport.request('GET', '/api/sessions/ses_1/snapshot');
  const second = transport.request('GET', '/api/sessions/ses_1/snapshot');
  gate.resolve();
  const [a, b] = await Promise.all([first, second]);

  assert.equal(calls.length, 1, 'the second caller must not hit the network');
  assert.deepEqual(a, b, 'both callers see the same response');
  assert.equal(requestStats().requests, 1);
  assert.equal(requestStats().deduped, 1);
  transport.close();
});

test('different query strings are different requests', async () => {
  const { fetch, calls } = makeFetch(async () => jsonResponse({ items: [] }));
  const transport = new HttpTransport({ baseUrl: 'http://local', fetch });

  await Promise.all([
    transport.request('GET', '/api/sessions?limit=30'),
    transport.request('GET', '/api/sessions?limit=30&before=2026-12-02'),
  ]);

  assert.equal(calls.length, 2);
  assert.equal(requestStats().deduped, 0);
  transport.close();
});

test('a finished GET is served from the 3s cache, then refetched after it expires', async () => {
  const { fetch, calls } = makeFetch(async () => jsonResponse({ items: [{ id: 'm1' }] }));
  const transport = new HttpTransport({ baseUrl: 'http://local', fetch });

  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    await transport.request('GET', '/api/sessions/ses_1/messages?limit=50');
    await transport.request('GET', '/api/sessions/ses_1/messages?limit=50');
    assert.equal(calls.length, 1, 'second read inside the TTL is a cache hit');
    assert.equal(requestStats().cached, 1);

    now += 3_001;
    await transport.request('GET', '/api/sessions/ses_1/messages?limit=50');
    assert.equal(calls.length, 2, 'past the TTL the read goes out again');
  } finally {
    Date.now = realNow;
    transport.close();
  }
});

test('cache:false bypasses both the cache and the merge', async () => {
  const { fetch, calls } = makeFetch(async () => jsonResponse({ ok: true }));
  const transport = new HttpTransport({ baseUrl: 'http://local', fetch });

  await transport.request('GET', '/api/info');
  await transport.request('GET', '/api/info', undefined, { cache: false });
  await Promise.all([
    transport.request('GET', '/api/info', undefined, { cache: false }),
    transport.request('GET', '/api/info', undefined, { cache: false }),
  ]);

  assert.equal(calls.length, 4);
  assert.equal(requestStats().cached, 0);
  assert.equal(requestStats().deduped, 0);
  transport.close();
});

test('TTL map: snapshot/messages/sessions/files 3s, info 5s, everything else 0', () => {
  assert.equal(cacheTtlFor('/api/sessions/ses_1/snapshot?limit=50'), 3_000);
  assert.equal(cacheTtlFor('/api/sessions/ses_1/messages?limit=50&before=3'), 3_000);
  assert.equal(cacheTtlFor('/api/sessions?limit=30'), 3_000);
  assert.equal(cacheTtlFor('/api/files/tree?path=.&depth=1'), 3_000);
  assert.equal(cacheTtlFor('/api/files/content?path=a.ts'), 3_000);
  assert.equal(cacheTtlFor('/api/info'), 5_000);
  assert.equal(cacheTtlFor('/api/sessions/ses_1'), 0, 'one session is cheap but never stale');
  assert.equal(cacheTtlFor('/api/providers'), 0, 'catalogue refreshes on demand');
});

/* -------------------------------------------------------------------------- */
/* abort                                                                      */
/* -------------------------------------------------------------------------- */

test('an already-aborted signal never reaches the network', async () => {
  const { fetch, calls } = makeFetch(async () => jsonResponse({}));
  const transport = new HttpTransport({ baseUrl: 'http://local', fetch });
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    transport.request('GET', '/api/info', undefined, { signal: controller.signal }),
    (error) => error instanceof RequestAbortedError && isAbortError(error),
  );
  assert.equal(calls.length, 0);
  assert.equal(requestStats().aborted, 1);
  transport.close();
});

test('one waiter aborting does not cancel the shared request for the others', async () => {
  const gate = deferred();
  const { fetch, calls } = makeFetch(async () => {
    await gate.promise;
    return jsonResponse({ ok: true });
  });
  const transport = new HttpTransport({ baseUrl: 'http://local', fetch });
  const controller = new AbortController();

  const aborted = transport.request('GET', '/api/sessions/ses_1/snapshot', undefined, {
    signal: controller.signal,
  });
  const survivor = transport.request('GET', '/api/sessions/ses_1/snapshot');

  controller.abort();
  await assert.rejects(aborted, (error) => isAbortError(error));
  gate.resolve();
  const value = await survivor;

  assert.deepEqual(value, { ok: true });
  assert.equal(calls.length, 1, 'the survivor still gets its one request');
  assert.equal(calls[0].init.signal.aborted, false, 'the underlying fetch was not cancelled');
  assert.equal(requestStats().aborted, 1);
  transport.close();
});

test('aborting the last waiter cancels the underlying fetch without an unhandled rejection', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);

  const { fetch, calls } = makeFetch(
    ({ init }) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError')),
        );
      }),
  );
  const transport = new HttpTransport({ baseUrl: 'http://local', fetch });
  const controller = new AbortController();

  const pending = transport.request('GET', '/api/sessions/ses_1/snapshot', undefined, {
    signal: controller.signal,
  });
  await settle();
  controller.abort();
  await assert.rejects(pending, (error) => isAbortError(error));
  await settle();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.signal.aborted, true, 'the last waiter cancels the work');
  assert.equal(requestStats().aborted, 1);
  assert.deepEqual(unhandled, [], 'aborting must not leak an unhandled rejection');
  process.off('unhandledRejection', onUnhandled);
  transport.close();
});

/* -------------------------------------------------------------------------- */
/* writes + retry                                                             */
/* -------------------------------------------------------------------------- */

test('writes are never merged, cached or retried', async () => {
  const { fetch, calls } = makeFetch(async () => jsonResponse({ message_id: 'msg_1' }, 201));
  const transport = new HttpTransport({ baseUrl: 'http://local', fetch });

  await Promise.all([
    transport.request('POST', '/api/sessions/ses_1/prompt', { text: 'hi' }),
    transport.request('POST', '/api/sessions/ses_1/prompt', { text: 'hi' }),
  ]);
  assert.equal(calls.length, 2, 'two prompts are two prompts');
  assert.equal(requestStats().deduped, 0);

  await transport.request('POST', '/api/sessions/ses_1/prompt', { text: 'hi' });
  assert.equal(calls.length, 3, 'a write is never served from the cache');
  transport.close();
});

test('a timed-out GET is retried exactly once with the same params', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), body: init?.body });
    if (calls.length === 1) {
      // Hang until the transport's own deadline aborts it.
      return await new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError')),
        );
      });
    }
    return jsonResponse({ items: [{ id: 'm1' }] });
  };
  const transport = new HttpTransport({
    baseUrl: 'http://local',
    fetch,
    requestTimeoutMs: 30,
  });

  const value = await transport.request('GET', '/api/sessions/ses_1/messages?limit=50');
  assert.deepEqual(value, { items: [{ id: 'm1' }] });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, calls[0].url, 'the retry carries the same path/query');
  assert.equal(requestStats().requests, 2, 'both attempts left the client');
  transport.close();
});

test('a timed-out write is never retried', async () => {
  let attempts = 0;
  const fetch = async (_url, init) => {
    attempts += 1;
    return await new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () =>
        reject(new DOMException('Aborted', 'AbortError')),
      );
    });
  };
  const transport = new HttpTransport({
    baseUrl: 'http://local',
    fetch,
    requestTimeoutMs: 20,
  });

  await assert.rejects(
    transport.request('POST', '/api/sessions/ses_1/prompt', { text: 'hi' }),
    (error) => error.code === 'timeout',
  );
  assert.equal(attempts, 1, 'retrying a write would create a second turn');
  transport.close();
});

/* -------------------------------------------------------------------------- */
/* WebSocket: one at a time, suspend/resume                                    */
/* -------------------------------------------------------------------------- */

test('subscribing twice keeps exactly one open WS (last subscriber wins)', async () => {
  const transport = new HttpTransport({
    baseUrl: 'http://local',
    fetch: async () => jsonResponse({}),
    WebSocket: FakeWebSocket,
  });

  const first = transport.events(0, {});
  const firstIterator = first[Symbol.asyncIterator]();
  await settle();
  const socketA = FakeWebSocket.instances[0];
  socketA.open();
  const consumer = firstIterator.next();

  const second = transport.events(0, {});
  const secondIterator = second[Symbol.asyncIterator]();
  await settle();
  await consumer;

  assert.equal(socketA.closed, true, 'the previous socket is closed, not left duplicated');
  assert.equal(FakeWebSocket.instances.length, 2);
  const open = FakeWebSocket.instances.filter((socket) => !socket.closed);
  assert.equal(open.length, 1, 'exactly one socket may be open at a time');
  assert.equal(requestStats().wsConnects, 2);
  void secondIterator;
  transport.close();
});

test('suspend() closes the WS and a later events(lastSeq) reconnects with since', async () => {
  const transport = new HttpTransport({
    baseUrl: 'http://local',
    fetch: async () => jsonResponse({}),
    WebSocket: FakeWebSocket,
  });

  const iterable = transport.events(0, {});
  const iterator = iterable[Symbol.asyncIterator]();
  await settle();
  const socket = FakeWebSocket.instances[0];
  socket.open();
  socket.deliver(envelope(1, 'server.hello', { protocol: 1 }));
  socket.deliver(envelope(7, 'session.updated', { session: { id: 'ses_1' } }));
  await iterator.next();
  await iterator.next();

  // Page hidden: no socket, no reconnect timer.
  transport.suspend();
  assert.equal(socket.closed, true);
  const socketsAfterSuspend = FakeWebSocket.instances.length;

  // Page visible: re-subscribe from the cursor the stream already reached.
  const resumed = transport.events(7, {});
  await settle();
  assert.equal(FakeWebSocket.instances.length, socketsAfterSuspend + 1);
  const reopened = FakeWebSocket.instances.at(-1);
  assert.match(reopened.url, /since=7/, 'resume asks only for what was missed');
  void resumed;
  transport.close();
});
