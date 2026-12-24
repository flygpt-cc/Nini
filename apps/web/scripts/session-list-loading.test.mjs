#!/usr/bin/env node
/**
 * Session list first paint — 首屏加载态 vs. 空态（no browser）。
 *
 *   node apps/web/scripts/session-list-loading.test.mjs
 *
 * 用户原话（2026-12-11）：
 *   1. 「首次进入要有加载状态，不要直接显示空列表状态」
 *   2. 「桌面的会话列表触发加载更多，画面闪动」
 *
 * 这里钉住三件事：
 *
 *   1. **首屏标志的真实语义** —— `sessionsHydrated` 在首屏请求在飞时是
 *      `false`（此时 `sessions` 天然为空），首屏落地后是 `true`，断线复位成
 *      `false`。它**不是** `loadingMoreSessions` 的别名（那个只描述「更旧的
 *      一页在拉」，首屏在飞时它一直是 `false` —— 这正是旧代码闪空态的根因）；
 *   2. **占位判定** —— 0 行 + 未 hydrate ⇒ `loading`，绝不 `empty`；hydrate 后
 *      0 行才是 `empty`；搜索 / 过滤筛空各走各的分支；
 *   3. **首屏骨架 + 非阻塞同步点**（T656）—— 首屏不再有 spinner 行，改为
 *      3 行骨架（`session-skeleton`，只由 `placeholder === 'loading'` 打开）；
 *      「加载更多 / 同步中」是 footer 里**固定宽度**的小圆点，仍在滚动容器外，
 *      所以 `scrollHeight` 不随 `loadingMore` 变化（桌面 webview 不跳），也不会
 *      像旧 overlay 那样盖住最后一行。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rewriteWorkspaceSpecifiers, WORKSPACE_PATHS } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-web-session-loading-'));
const buildDir = path.join(outDir, 'build');
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const tsconfigPath = path.join(outDir, 'tsconfig.test.json');
writeFileSync(
  tsconfigPath,
  JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        jsx: 'react-jsx',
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
        path.join(webDir, 'src/lib/sessionListPlaceholder.ts'),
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

/* ------------------------------------------------------------------ fixtures */

const storage = new Map();
const fakeStorage = {
  getItem: (key) => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key),
  clear: () => storage.clear(),
  key: (index) => [...storage.keys()][index] ?? null,
  get length() {
    return storage.size;
  },
};

class FakeWebSocket {
  static instances = [];
  readyState = 0;
  constructor(url) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }
  send() {}
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * The first `/api/sessions` answer is held until the test releases it, so the
 * assertions can look at the state *while the first page is in flight* — the
 * exact instant the old code drew 「还没有会话」.
 */
let gate = null;
let sessionsBody = { items: [], has_more: false, next_before: null, pinned: [] };
let listCalls = 0;

async function fakeFetch(url, init) {
  const parsed = new URL(String(url), 'http://local');
  const { pathname, searchParams } = parsed;
  const method = init?.method ?? 'GET';

  if (pathname === '/api/info') {
    return jsonResponse({
      server_id: 'srv',
      name: 'nini-test',
      version: '0',
      protocol: 1,
      workspace: '/work/nini',
      capabilities: ['files'],
    });
  }
  if (pathname === '/api/sessions' && method === 'GET') {
    listCalls += 1;
    if (!searchParams.get('before') && gate) {
      const wait = gate;
      gate = null;
      await wait;
    }
    return jsonResponse(sessionsBody);
  }
  const snapshot = /^\/api\/sessions\/([^/]+)\/snapshot$/.exec(pathname);
  if (snapshot) {
    return jsonResponse({
      session: {
        id: snapshot[1],
        title: 'demo',
        cwd: '/work/nini',
        model: null,
        status: 'idle',
        created_at: '2026-12-02T00:00:00.000Z',
        updated_at: '2026-12-02T00:00:02.000Z',
      },
      messages: [],
      parts: [],
      last_seq: 0,
      has_more: false,
      oldest_seq: null,
    });
  }
  if (/^\/api\/sessions\/[^/]+\/(messages|queue|children|loop)$/.test(pathname)) {
    return jsonResponse({ items: [], has_more: false, oldest_seq: null });
  }
  return jsonResponse({ code: 'not_found', message: pathname }, 404);
}

globalThis.localStorage = fakeStorage;
globalThis.window = { localStorage: fakeStorage };
globalThis.fetch = fakeFetch;
globalThis.WebSocket = FakeWebSocket;

const { useStore } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/store/useStore.js')).href
);
const { sessionListPlaceholder } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/sessionListPlaceholder.js')).href
);

const flush = () => new Promise((resolve) => setTimeout(resolve, 40));
const connect = () =>
  useStore.getState().connectLive({ mode: 'direct', baseUrl: 'http://local', token: 't' });

function reset({ items = [], hasMore = false, hold = false } = {}) {
  useStore.getState().disconnect();
  storage.clear();
  listCalls = 0;
  sessionsBody = {
    items,
    has_more: hasMore,
    next_before: hasMore ? 'cur:1' : null,
    pinned: [],
  };
  if (hold) {
    gate = new Promise((resolve) => {
      releaseGate = resolve;
    });
  } else {
    gate = null;
  }
}
let releaseGate = () => {};

/* ------------------------------------------------- 1. the store's real flag */

test('sessionsHydrated is false while the first page is in flight (list empty)', async () => {
  reset({ hold: true });
  assert.equal(useStore.getState().sessionsHydrated, false, 'fresh store starts un-hydrated');

  const pending = connect();
  await flush();

  // The exact window the user reported: a request is out, nothing has landed.
  assert.equal(listCalls, 1, 'the first page was asked for');
  assert.equal(useStore.getState().sessionsHydrated, false, 'in flight ⇒ still not hydrated');
  assert.deepEqual(useStore.getState().sessionOrder, [], 'no rows yet');
  // The old bug: this state drew 「还没有会话」 because it keyed off `loadingMore`.
  assert.equal(
    useStore.getState().loadingMoreSessions,
    false,
    'loadingMore is NOT the first paint',
  );

  releaseGate();
  await pending;
  await flush();
});

test('sessionsHydrated flips to true when the first page lands with zero rows', async () => {
  reset({ items: [] });
  await connect();
  await flush();
  const state = useStore.getState();
  assert.equal(state.sessionsHydrated, true, '「请求完成但确实 0 条」⇒ 空态是合法的');
  assert.deepEqual(state.sessionOrder, []);
  assert.equal(state.status, 'connected');
});

test('sessionsHydrated flips to true when the first page brings rows', async () => {
  reset({
    items: [
      {
        id: 'ses_1',
        title: '会话 1',
        cwd: '/work/nini',
        model: null,
        status: 'idle',
        created_at: '2026-12-02T00:00:00.000Z',
        updated_at: '2026-12-02T00:00:02.000Z',
      },
    ],
  });
  await connect();
  await flush();
  const state = useStore.getState();
  assert.equal(state.sessionsHydrated, true);
  assert.deepEqual(state.sessionOrder, ['ses_1']);
});

test('a disconnect puts the list back to un-hydrated (a reconnect is a new first paint)', async () => {
  reset({ items: [] });
  await connect();
  await flush();
  assert.equal(useStore.getState().sessionsHydrated, true);
  useStore.getState().disconnect();
  assert.equal(useStore.getState().sessionsHydrated, false);
});

/* ------------------------------------------------- 2. placeholder decisions */

test('0 rows + first page still in flight ⇒ loading, never empty', () => {
  const base = { rowCount: 0, firstPageInFlight: true, searching: false, filtersActive: false };
  assert.equal(sessionListPlaceholder(base), 'loading');
  // Search / filter copies must not pre-empt the loading state either: nothing
  // has been read yet, so 「没有匹配」 would be a lie.
  assert.equal(sessionListPlaceholder({ ...base, searching: true }), 'loading');
  assert.equal(sessionListPlaceholder({ ...base, filtersActive: true }), 'loading');
});

test('after the first page: 0 rows ⇒ empty, and search / filter keep their branches', () => {
  const base = { rowCount: 0, firstPageInFlight: false, searching: false, filtersActive: false };
  assert.equal(sessionListPlaceholder(base), 'empty');
  // 断线 / 首屏从未开始：不是加载中，走原来的空态（「等待连接」由 copy 决定）。
  assert.notEqual(sessionListPlaceholder(base), 'loading');
  assert.equal(sessionListPlaceholder({ ...base, searching: true }), 'search-empty');
  assert.equal(sessionListPlaceholder({ ...base, filtersActive: true }), 'filter-empty');
  // Nothing to draw a placeholder for once there are rows.
  assert.equal(sessionListPlaceholder({ ...base, rowCount: 3 }), null);
});

/* ------------------------------------- 3. no blocking paint, no scroll jump */

test('first paint is a skeleton row (no spinner) and 「加载更多」 is a footer dot', () => {
  const list = readFileSync(path.join(webDir, 'src/components/SessionList.tsx'), 'utf8');

  // The empty state is decided by the shared helper, not by `!loadingMore`.
  assert.match(
    list,
    /sessionListPlaceholder\(\{/,
    'the placeholder must come from lib/sessionListPlaceholder.ts',
  );
  assert.equal(
    /groups\.length === 0 &&\s*!loadingMore/.test(list),
    false,
    'the empty state must not be gated on loadingMore any more',
  );

  // T656: the first-paint state is a skeleton, never a spinner row. The testid
  // is kept (E2E + this file read it) but the markup changed.
  const firstLoad = list.indexOf('data-testid="session-list-loading"');
  const firstPaintBlock = list.slice(firstLoad - 400, firstLoad + 900);
  assert.ok(firstLoad > 0, 'the first-paint block must exist');
  assert.match(firstPaintBlock, /session-skeleton/, 'the first paint is a skeleton');
  assert.match(firstPaintBlock, /data-testid="session-skeleton-row"/, 'skeleton rows exist');
  assert.doesNotMatch(
    firstPaintBlock,
    /className="spinner|session-spinner/,
    'no spinner in the first-paint block',
  );

  // T656: 「加载更多 / 同步中」 is a fixed-slot dot in the footer, **outside**
  // the scroller: it cannot change `scrollHeight` (the 2026-12-11 jump) and it
  // cannot cover the last row (the old overlay did both).
  const wrap = list.indexOf('className="session-scroll-wrap"');
  const scroll = list.indexOf('className="session-scroll"');
  const tail = list.indexOf('session-scroll-tail');
  const indicator = list.indexOf('data-testid="session-loading"');
  const footer = list.indexOf('className="session-footer"');
  assert.ok(wrap > 0 && scroll > wrap, 'the scroller must live inside .session-scroll-wrap');
  assert.ok(tail > scroll, 'the scroller keeps its tail child');
  assert.ok(
    indicator > tail,
    'the sync indicator comes after the scroller (no scrollHeight change)',
  );
  assert.ok(indicator > footer, 'the sync indicator sits in the footer');
  assert.match(list, /session-sync-indicator/, 'it is the fixed-slot footer dot');
  assert.match(
    list,
    /data-busy=\{loadingMore \? 'true' : 'false'\}/,
    'the slot exists in both states (no layout shift)',
  );
  assert.equal(/session-loading-overlay/.test(list), false, 'the blocking overlay is gone');

  const css = readFileSync(path.join(webDir, 'src/index.css'), 'utf8');
  assert.equal(/\.session-loading-overlay \{/.test(css), false, 'the overlay rule is gone too');
  const slot = /\.session-sync-indicator \{[\s\S]*?\}/.exec(css)?.[0] ?? '';
  assert.match(slot, /width:\s*10px/, 'a fixed width — true→false cannot shift the footer');
  assert.match(slot, /height:\s*10px/, 'a fixed height — same reason');
  assert.doesNotMatch(slot, /position:\s*absolute/, 'not an overlay');
  const skeleton = /\.session-skeleton-row \{[\s\S]*?\}/.exec(css)?.[0] ?? '';
  assert.match(skeleton, /height:\s*\d+px/, 'skeleton rows have a stable height');
});

test('2026-12-24: 首屏骨架条是静态占位，不再跑 background-position 动画', () => {
  const css = readFileSync(path.join(webDir, 'src/index.css'), 'utf8');
  const skeleton = /\.session-skeleton-row \{[\s\S]*?\}/.exec(css)?.[0] ?? '';
  assert.match(skeleton, /height:\s*34px/);
  assert.doesNotMatch(skeleton, /animation:/, 'no infinite shimmer on the session skeleton');
  assert.doesNotMatch(skeleton, /background-position/, 'no per-frame background repaint');
  assert.doesNotMatch(css, /session-skeleton-shimmer/, 'the old shimmer keyframes are gone');
  assert.doesNotMatch(css, /\.file-skeleton-row \{[^}]*animation:/, 'file skeleton is static too');
});
