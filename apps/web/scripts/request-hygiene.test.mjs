#!/usr/bin/env node
/**
 * Web-side request-hygiene unit tests (no browser).
 *
 *   node apps/web/scripts/request-hygiene.test.mjs
 *
 * NOT the browser E2E of the same name (T1092): `e2e-request-hygiene.mjs` drives
 * headless Chrome against a fake/real service and counts the requests on the
 * wire; this file only exercises the store's `connectLive` / hydrate bookkeeping
 * in node. Green here does **not** mean the E2E is green, and vice versa.
 *
 * What this pins, at the store level:
 *
 *   1. `connectLive` is idempotent under the StrictMode double effect: two
 *      concurrent calls produce exactly one `info`, one `sessions`, one
 *      `snapshot` and one WebSocket.
 *   2. A conversation is hydrated once; asking for it twice does not fetch twice.
 *   3. Hidden (`visibilitychange` → hidden) closes the WS, sends nothing, and a
 *      session switch while hidden is deferred to the foreground.
 *   4. Foreground reconnects with `since=<lastSeq>` and refreshes exactly the two
 *      visible panels (session list + conversation tail).
 *   5. A `server.hello` whose `seq` is the live max must not advance the cursor
 *      past the events the reconnect asked to replay (regression for the
 *      "replayed events silently dropped" bug).
 *
 * The store + reducer are compiled to a temp dir with the workspace `tsc`
 * (same approach as `store-reducer.test.mjs`); `fetch` and `WebSocket` are fakes.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rewriteWorkspaceSpecifiers, WORKSPACE_PATHS } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-web-hygiene-'));
const buildDir = path.join(outDir, 'build');
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');

// The console resolves `@nini/sdk-ts` through Vite's alias (workspace source);
// mirror that with `paths` so the test exercises the same SDK code, not a stale
// dist build. `rootDir` is the repo root, so output keeps the relative layout.
const tsconfigPath = path.join(outDir, 'tsconfig.test.json');
writeFileSync(
  tsconfigPath,
  JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        module: 'commonjs',
        moduleResolution: 'node10',
        outDir: buildDir,
        rootDir: repoRoot,
        baseUrl: repoRoot,
        paths: WORKSPACE_PATHS,
        skipLibCheck: true,
        esModuleInterop: true,
        strict: true,
        ignoreDeprecations: '6.0',
        types: [],
      },
      include: [
        path.join(webDir, 'src/store/useStore.ts'),
        path.join(webDir, 'src/store/events.ts'),
        // Ambient shim for the untyped `diff` package (same file the app uses).
        path.join(webDir, 'src/lib/diff.d.ts'),
      ],
    },
    null,
    2,
  ),
);
execFileSync(tscBin, ['-p', tsconfigPath], { stdio: ['ignore', 'ignore', 'inherit'] });
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(buildDir, 'node_modules'), 'dir');

// `tsc` keeps the bare workspace specifiers verbatim; point the emit at the
// compiled sources of the same program (`@nini/sdk-ts`, `@nini/client-data`).
rewriteWorkspaceSpecifiers(path.join(buildDir, 'apps'), buildDir);

/* -------------------------------------------------------------------------- */
/* fakes                                                                      */
/* -------------------------------------------------------------------------- */

const SESSION_A = {
  id: 'ses_a',
  title: 'A',
  cwd: '/tmp/a',
  status: 'idle',
  created_at: '2026-12-02T00:00:00.000Z',
  updated_at: '2026-12-02T00:00:02.000Z',
};
const SESSION_B = {
  id: 'ses_b',
  title: 'B',
  cwd: '/tmp/b',
  status: 'idle',
  created_at: '2026-12-02T00:00:00.000Z',
  updated_at: '2026-12-02T00:00:01.000Z',
};

class FakeWebSocket {
  static instances = [];
  readyState = 0;
  closed = false;
  sent = [];

  constructor(url) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data) {
    this.sent.push(data);
  }

  close() {
    this.closed = true;
    this.readyState = 3;
  }

  open() {
    this.readyState = 1;
    this.onopen?.();
  }

  deliver(frame) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const calls = [];

async function fakeFetch(url, init) {
  const parsed = new URL(String(url), 'http://local');
  const pathname = parsed.pathname;
  calls.push({ path: pathname, search: parsed.search, method: init?.method ?? 'GET' });
  if (pathname === '/api/info') {
    return jsonResponse({ server_id: 'srv', name: 'nini-test', version: '0', protocol: 1 });
  }
  if (pathname === '/api/sessions') {
    return jsonResponse({ items: [SESSION_A, SESSION_B] });
  }
  const match = /^\/api\/sessions\/([^/]+)\/snapshot$/.exec(pathname);
  if (match) {
    const session = match[1] === 'ses_b' ? SESSION_B : SESSION_A;
    return jsonResponse({
      session,
      messages: [],
      parts: [],
      last_seq: 7,
      has_more: false,
      oldest_seq: null,
    });
  }
  if (/^\/api\/sessions\/[^/]+\/messages$/.test(pathname)) {
    return jsonResponse({ items: [], has_more: false, oldest_seq: null });
  }
  if (/^\/api\/sessions\/[^/]+\/queue$/.test(pathname)) {
    return jsonResponse({ items: [] });
  }
  return jsonResponse({ code: 'not_found', message: pathname }, 404);
}

globalThis.window = {
  localStorage: {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  },
};
globalThis.fetch = fakeFetch;
globalThis.WebSocket = FakeWebSocket;

const { useStore } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/store/useStore.js')).href
);
const { applyEvents } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/store/events.js')).href
);
const sdk = await import(
  pathToFileURL(path.join(buildDir, 'packages/nini-sdk-ts/src/index.js')).href
);

const flush = () => new Promise((resolve) => setTimeout(resolve, 30));

function reset() {
  useStore.getState().disconnect();
  calls.length = 0;
  FakeWebSocket.instances = [];
  sdk.resetRequestStats();
}

const connect = () =>
  useStore.getState().connectLive({ mode: 'direct', baseUrl: 'http://local', token: 't' });

test.after(() => {
  // Drop sockets/timers so the process exits promptly.
  useStore.getState().disconnect();
  rmSync(outDir, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/* tests                                                                      */
/* -------------------------------------------------------------------------- */

test('StrictMode double effect: two concurrent connectLive → one of each request', async () => {
  reset();
  await Promise.allSettled([connect(), connect()]);
  await flush();

  const paths = calls.map((call) => call.path);
  assert.equal(paths.filter((p) => p === '/api/info').length, 1, 'info once');
  // The first page is 100 messages; a longer session then backfills a few pages
  // in the background (bounded), which is why older turns are present without a
  // scroll — 用户反馈「几个回合看起来丢了」正是首屏 50 条之外的那几轮。
  assert.equal(paths.filter((p) => p === '/api/sessions').length, 1, 'sessions once');
  assert.equal(paths.filter((p) => p.endsWith('/snapshot')).length, 1, 'snapshot once');
  assert.equal(FakeWebSocket.instances.length, 1, 'exactly one WS');
  assert.equal(useStore.getState().status, 'connected');
  assert.equal(useStore.getState().sessionOrder.length, 2);
  const stats = sdk.requestStats();
  assert.equal(stats.requests, 3);
  assert.equal(stats.wsConnects, 1);
});

test('a second selectSession for the same conversation does not refetch it', async () => {
  reset();
  await connect();
  await flush();
  const before = calls.length;

  await Promise.all([
    useStore.getState().selectSession('ses_b'),
    useStore.getState().selectSession('ses_b'),
  ]);
  await flush();
  assert.equal(
    calls.filter((call) => call.path === '/api/sessions/ses_b/snapshot').length,
    1,
    'one snapshot for the conversation',
  );
  // The switch also probes git once (the ball/window follow the conversation).
  const probes = calls.filter((call) => call.path.startsWith('/api/git/probe'));
  assert.equal(probes.length, 1, 'one git probe for the switch, not one per call');
  assert.equal(calls.length, before + 2);
});

test('hidden: WS closes, nothing is sent, a session switch waits for the foreground', async () => {
  reset();
  await connect();
  await flush();
  const socket = FakeWebSocket.instances[0];
  const before = calls.length;

  useStore.getState().pauseForBackground();
  await flush();
  assert.equal(useStore.getState().visible, false);
  assert.equal(socket.closed, true, 'the WS is closed, not kept alive');
  assert.equal(useStore.getState().stream, null);

  await useStore.getState().selectSession('ses_b');
  await flush();
  assert.equal(useStore.getState().activeSessionId, 'ses_b');
  assert.equal(calls.length, before, 'a hidden page sends no requests');
});

test('foreground: reconnect with since=lastSeq and refresh exactly two panels', async () => {
  reset();
  await connect();
  await flush();
  useStore.getState().pauseForBackground();
  await flush();
  const before = calls.length;
  const lastSeq = useStore.getState().lastSeq;

  await useStore.getState().resumeFromForeground();
  await flush();

  assert.equal(FakeWebSocket.instances.length, 2, 'one new WS on resume');
  const resumeUrl = new URL(FakeWebSocket.instances[1].url);
  assert.equal(resumeUrl.searchParams.get('since'), String(lastSeq));
  const fresh = calls.slice(before);
  assert.equal(fresh.length, 2, `expected 2 refreshes, got ${JSON.stringify(fresh)}`);
  assert.ok(fresh.some((call) => call.path === '/api/sessions'));
  assert.ok(fresh.some((call) => call.path.endsWith('/snapshot')));
});

test('foreground: the resume handshake does not refresh a second time (T1116)', async () => {
  reset();
  await connect();
  await flush();
  const hello = (seq) => ({
    v: 1,
    seq,
    ts: '2026-12-02T00:00:05.000Z',
    type: 'server.hello',
    session: null,
    data: { protocol: 1, server_id: 'srv', name: 'nini-test', version: '0' },
  });
  // First handshake of the live connection (hellos = 1): not a reconnect.
  const first = FakeWebSocket.instances[0];
  first.open();
  first.deliver(hello(0));
  await flush();

  useStore.getState().pauseForBackground();
  await flush();
  const before = calls.length;

  await useStore.getState().resumeFromForeground();
  const resumed = FakeWebSocket.instances.at(-1);
  resumed.open();
  // The resume stream's own handshake is the reconnect the foreground refresh
  // already covered; it must not trigger a second pair of reads.
  resumed.deliver(hello(8));
  await flush();

  const fresh = calls.slice(before);
  assert.equal(fresh.length, 2, `expected 2 refreshes, got ${JSON.stringify(fresh)}`);
  assert.equal(fresh.filter((call) => call.path === '/api/sessions').length, 1);
  assert.equal(fresh.filter((call) => call.path.endsWith('/snapshot')).length, 1);

  // A later, real reconnect still refreshes both visible panels.
  const afterResume = calls.length;
  resumed.deliver(hello(9));
  await flush();
  const later = calls.slice(afterResume);
  assert.ok(
    later.some((call) => call.path === '/api/sessions'),
    'reconnect re-reads the list',
  );
  assert.ok(
    later.some((call) => call.path.endsWith('/snapshot')),
    'reconnect re-reads the tail',
  );
});

test('a hello frame that carries the live max seq does not swallow the replay', () => {
  const state = {
    lastSeq: 101,
    sessions: {},
    sessionOrder: [],
    messages: {},
    messageById: {},
    parts: {},
    partById: {},
    permissions: [],
    historyLoaded: {},
    history: {},
    sending: {},
    fileVersion: 0,
    toasts: [],
  };
  const event = (seq, type, data) => ({
    v: 1,
    seq,
    ts: '2026-12-02T00:00:00.000Z',
    type,
    session: null,
    data,
  });
  // Reconnect at 101: hello says "max is 103", then the replay carries 102/103.
  const { patch } = applyEvents(state, [
    event(103, 'server.hello', { protocol: 1 }),
    event(102, 'session.updated', { session: { ...SESSION_A, title: 'replayed' } }),
    event(103, 'session.updated', { session: { ...SESSION_B, title: 'replayed too' } }),
  ]);

  assert.ok(patch, 'the batch produced a patch');
  assert.equal(patch.lastSeq, 103);
  assert.equal(patch.sessions?.ses_a?.title, 'replayed', '102 was applied, not dropped');
  assert.equal(patch.sessions?.ses_b?.title, 'replayed too', '103 was applied once');
});
