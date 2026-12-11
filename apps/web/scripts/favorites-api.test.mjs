#!/usr/bin/env node
/**
 * Favorites on the daemon (contract §38, T711) — the client half, end to end.
 *
 *   node apps/web/scripts/favorites-api.test.mjs
 *
 * 用户要求（2026-12-12）：「收藏从 localStorage 切到服务端 `/api/favorites`，
 * 迁移旧数据……没有能力位的老 daemon 一行都不能丢」。
 *
 * 这个文件把**真实 store** 编译出来（同一套 fake fetch / WebSocket harness 见
 * `projects.test.mjs`），对它说话的是一个实现了 §38 四个路由的假 daemon：
 *
 *   1. 能力位有/无两条路径 —— 有 ⇒ 只走 API；无 ⇒ 不产出一个 `/api/favorites`
 *      请求，localStorage 仍是数据源；
 *   2. 迁移：首次连上按 id 幂等 POST；成功后置标记，第二次一条都不发；失败不置
 *      标记、不阻塞界面（显示并集）、下一次连接重试；
 *   3. 事件增量：added（未知 id ⇒ 一次全量）/ removed / cleared / 未知 action
 *      忽略 / count 不一致补拉；
 *   4. 写失败可读错误（422 too large、500、401）并回滚乐观行；断线写给出可读
 *      错误而不是静默失败；
 *   5. 满 200 时先提示「再收藏会移除最早一条」。
 *
 * 纯函数的边界条件（解析、合并、计划）在同目录的断言里一起钉住，避免只靠 store
 * 行为间接覆盖。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-web-favorites-api-'));
const buildDir = path.join(outDir, 'build');
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');

// Compile the store against the workspace SDK source (Vite's alias), exactly
// like the running console — not against a stale dist build.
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
        paths: { '@nini/sdk-ts': ['packages/nini-sdk-ts/src/index.ts'] },
        skipLibCheck: true,
        esModuleInterop: true,
        strict: true,
        ignoreDeprecations: '6.0',
        types: [],
      },
      include: [
        path.join(webDir, 'src/store/useStore.ts'),
        path.join(webDir, 'src/store/events.ts'),
        path.join(webDir, 'src/lib/diff.d.ts'),
      ],
    },
    null,
    2,
  ),
);
execFileSync(tscBin, ['-p', tsconfigPath], { stdio: ['ignore', 'ignore', 'inherit'] });
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(buildDir, 'node_modules'), 'dir');

// `tsc` keeps the `@nini/sdk-ts` specifier verbatim; point the emitted requires
// at the SDK source this same program compiled.
const sdkOut = path.join(buildDir, 'packages/nini-sdk-ts/src/index.js');
const rewrite = (dir) => {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      rewrite(full);
      continue;
    }
    if (!entry.endsWith('.js')) continue;
    const source = readFileSync(full, 'utf8');
    if (!source.includes('@nini/sdk-ts')) continue;
    writeFileSync(full, source.split('"@nini/sdk-ts"').join(JSON.stringify(sdkOut)));
  }
};
rewrite(path.join(buildDir, 'apps'));

/* -------------------------------------------------------------------------- */
/* fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const CAPS_OLD = ['files', 'pty', 'projects.list'];
const CAPS_NEW = [...CAPS_OLD, 'favorites'];

/** `savedAt` descending, newest first — the daemon's own order. */
let rows = new Map();
/** Per-test POST behaviour: `'ok'` | `'fail'` | `'too-large'` | `'unauthorized'`. */
let createMode = 'ok';
let listMode = 'ok';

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
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Every request that left the client, as `{method, path}`. */
const calls = [];

const sortedRows = () =>
  [...rows.values()].sort((a, b) =>
    a.savedAt < b.savedAt ? 1 : a.savedAt > b.savedAt ? -1 : a.id < b.id ? 1 : -1,
  );

const total = () => rows.size;

async function fakeFetch(url, init) {
  const parsed = new URL(String(url), 'http://local');
  const { pathname } = parsed;
  const method = init?.method ?? 'GET';
  calls.push({ method, path: pathname });

  if (pathname === '/api/info') {
    return jsonResponse({
      server_id: 'srv',
      name: 'nini-test',
      version: '0',
      protocol: 1,
      workspace: '/work/nini',
      capabilities: capabilities,
    });
  }
  if (pathname === '/api/sessions' && method === 'GET') {
    return jsonResponse({ items: [], has_more: false, next_before: null, pinned: [] });
  }
  if (pathname === '/api/favorites' && method === 'GET') {
    if (listMode === 'fail') return jsonResponse({ code: 'internal', message: 'boom' }, 500);
    return jsonResponse({ items: sortedRows(), total: total() });
  }
  if (pathname === '/api/favorites' && method === 'POST') {
    if (createMode === 'fail') return jsonResponse({ code: 'internal', message: 'boom' }, 500);
    if (createMode === 'too-large') {
      return jsonResponse({ code: 'favorite_too_large', message: 'too large' }, 422);
    }
    if (createMode === 'unauthorized') {
      return jsonResponse({ code: 'unauthorized', message: 'no' }, 401);
    }
    const body = JSON.parse(String(init?.body ?? '{}'));
    const existing = rows.get(body.id);
    if (existing) return jsonResponse({ ok: true, created: false, favorite: existing, total: total() });
    // `saved_at` is server-written; the client-sent value is ignored.
    const savedAt = `2026-12-12T09:${String(rows.size % 60).padStart(2, '0')}:00.000Z`;
    const row = {
      id: body.id,
      sessionId: body.sessionId ?? null,
      sessionTitle: body.sessionTitle ?? null,
      role: body.role ?? 'assistant',
      text: body.text,
      model: body.model ?? null,
      at: body.at ?? null,
      savedAt,
    };
    rows.set(row.id, row);
    // §38.2: a real insert past the cap evicts the oldest, never the new row.
    if (rows.size > 200) {
      const oldest = sortedRows().slice(200);
      for (const item of oldest) rows.delete(item.id);
    }
    return jsonResponse({ ok: true, created: true, favorite: row, total: total() });
  }
  if (pathname === '/api/favorites' && method === 'DELETE') {
    const removed = rows.size;
    rows = new Map();
    return jsonResponse({ ok: true, removed });
  }
  const single = /^\/api\/favorites\/([^/]+)$/.exec(pathname);
  if (single && method === 'DELETE') {
    const id = decodeURIComponent(single[1]);
    const removed = rows.delete(id);
    return jsonResponse({ ok: true, removed, total: total() });
  }
  return jsonResponse({ code: 'not_found', message: pathname }, 404);
}

/** Minimal `Storage` the modules read through `globalThis.localStorage`. */
const storage = new Map();
const fakeStorage = {
  getItem: (key) => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => void storage.set(key, String(value)),
  removeItem: (key) => void storage.delete(key),
  clear: () => storage.clear(),
  key: (index) => [...storage.keys()][index] ?? null,
  get length() {
    return storage.size;
  },
};

let capabilities = CAPS_NEW;

globalThis.localStorage = fakeStorage;
globalThis.window = { localStorage: fakeStorage };
globalThis.fetch = fakeFetch;
globalThis.WebSocket = FakeWebSocket;

const { useStore } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/store/useStore.js')).href
);
const localFavorites = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/favorites.js')).href
);
const api = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/favoritesApi.js')).href
);

const { FAVORITES_KEY, FAVORITES_LIMIT } = localFavorites;
const { FAVORITES_MIGRATED_KEY, FAVORITES_REMOTE_KEY } = api;

const flush = () => new Promise((resolve) => setTimeout(resolve, 40));

const turn = (id, savedAt = '2026-12-01T00:00:00.000Z', extra = {}) => ({
  id,
  sessionId: 'ses_a',
  sessionTitle: '会话 A',
  role: 'assistant',
  text: `原文 ${id}`,
  model: 'gpt-5',
  at: '2026-11-30T08:00:00.000Z',
  savedAt,
  ...extra,
});

function reset({ caps = CAPS_NEW, stored = {}, serverRows = [] } = {}) {
  useStore.getState().disconnect();
  capabilities = caps;
  createMode = 'ok';
  listMode = 'ok';
  rows = new Map(serverRows.map((row) => [row.id, row]));
  storage.clear();
  for (const [key, value] of Object.entries(stored)) storage.set(key, value);
  calls.length = 0;
  FakeWebSocket.instances = [];
  useStore.setState({
    favorites: localFavorites.loadFavorites(fakeStorage),
    favoritesOpen: false,
    favoritesRemote: false,
  });
}

const connect = () =>
  useStore.getState().connectLive({ mode: 'direct', baseUrl: 'http://local', token: 't' });

const favoriteCalls = () => calls.filter((call) => call.path.startsWith('/api/favorites'));
const counted = (method, pathname = '/api/favorites') =>
  calls.filter((call) => call.method === method && call.path === pathname).length;

const toasts = () => useStore.getState().toasts.map((toast) => toast.text);
const lastToast = () => toasts().at(-1) ?? '';

let seq = 100;
/** Push one `favorites.changed` frame through the store's event path. */
async function emitFavorites(data, { advance = true } = {}) {
  if (advance) seq += 1;
  else seq += 0;
  useStore.getState().handleEvent({ type: 'favorites.changed', seq, data });
  await flush();
}

test.after(() => {
  useStore.getState().disconnect();
  rmSync(outDir, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/* 1. the capability gate: local list when the daemon has no routes           */
/* -------------------------------------------------------------------------- */

test('without the favorites bit nothing is sent and localStorage stays the source', async () => {
  const old = [turn('msg_old1'), turn('msg_old2', '2026-12-02T00:00:00.000Z')];
  reset({ caps: CAPS_OLD, stored: { [FAVORITES_KEY]: JSON.stringify(old) } });

  await connect();
  await flush();

  assert.equal(favoriteCalls().length, 0, 'not one /api/favorites request');
  assert.deepEqual(
    useStore.getState().favorites.map((item) => item.id),
    ['msg_old2', 'msg_old1'],
    'the local list is on screen',
  );

  // A click keeps the pre-§38 behaviour exactly: store + storage, no wire.
  useStore.getState().toggleFavorite(turn('msg_new', '2026-12-03T00:00:00.000Z'));
  await flush();
  assert.equal(favoriteCalls().length, 0, 'still no request');
  const persisted = JSON.parse(storage.get(FAVORITES_KEY));
  assert.equal(persisted.length, 3, 'written back to localStorage');
  assert.equal(storage.get(FAVORITES_MIGRATED_KEY), undefined, 'no migration marker');
  assert.equal(storage.get(FAVORITES_REMOTE_KEY), undefined, 'not remembered as remote');
});

/* -------------------------------------------------------------------------- */
/* 2. capability present: one GET, then the local rows move up once            */
/* -------------------------------------------------------------------------- */

test('with the bit: GET drives the list and the old rows are posted once', async () => {
  const old = [turn('msg_old1'), turn('msg_old2', '2026-12-02T00:00:00.000Z')];
  reset({
    stored: { [FAVORITES_KEY]: JSON.stringify(old) },
    serverRows: [turn('msg_srv', '2026-12-05T00:00:00.000Z')],
  });

  await connect();
  await flush();
  await flush();

  assert.equal(counted('GET'), 1, 'one full read');
  assert.equal(counted('POST'), 2, 'each local row posted once');
  assert.equal(rows.size, 3, 'the daemon now holds all three');
  assert.deepEqual(
    useStore.getState().favorites.map((item) => item.id),
    ['msg_old1', 'msg_old2', 'msg_srv'],
    'savedAt DESC from the daemon (the migration wrote old1 last)',
  );
  assert.equal(storage.get(FAVORITES_MIGRATED_KEY), '1', 'migration marked');
  assert.equal(storage.get(FAVORITES_REMOTE_KEY), '1', 'remembered as remote');
  assert.equal(useStore.getState().favoritesRemote, true);
  // The cache is the **server** list (readable offline, no second source).
  assert.equal(JSON.parse(storage.get(FAVORITES_KEY)).length, 3);

  // Second connect: the marker stops every POST; only the GET repeats.
  calls.length = 0;
  useStore.getState().disconnect();
  await connect();
  await flush();
  await flush();
  assert.equal(counted('POST'), 0, 'idempotent: nothing is posted again');
  assert.equal(counted('GET'), 1, 'one read per connect');
});

test('a failed migration is retryable and keeps the union on screen', async () => {
  const old = [turn('msg_old1'), turn('msg_old2', '2026-12-02T00:00:00.000Z')];
  reset({ stored: { [FAVORITES_KEY]: JSON.stringify(old) }, serverRows: [] });
  createMode = 'fail';

  await connect();
  await flush();
  await flush();

  assert.equal(counted('POST'), 1, 'stops at the first failure');
  assert.equal(storage.get(FAVORITES_MIGRATED_KEY), undefined, 'marker not set');
  assert.deepEqual(
    useStore.getState().favorites.map((item) => item.id),
    ['msg_old2', 'msg_old1'],
    'server ∪ local — nothing disappears',
  );
  assert.match(lastToast(), /旧收藏/, 'says the old rows are not synced yet');
  assert.equal(rows.size, 0, 'nothing landed, the daemon list is still empty');

  // The daemon is healthy again: the next connect retries and succeeds.
  createMode = 'ok';
  calls.length = 0;
  useStore.getState().disconnect();
  await connect();
  await flush();
  await flush();

  assert.equal(counted('POST'), 2, 'both rows posted again (idempotent by id)');
  assert.equal(rows.size, 2);
  assert.equal(storage.get(FAVORITES_MIGRATED_KEY), '1', 'marker set after the retry');
  assert.deepEqual(
    useStore.getState().favorites.map((item) => item.id),
    ['msg_old1', 'msg_old2'],
  );
});

/* -------------------------------------------------------------------------- */
/* 3. events are deltas                                                        */
/* -------------------------------------------------------------------------- */

test('favorites.changed applies deltas and refetches only when it must', async () => {
  reset({ serverRows: [turn('msg_a', '2026-12-10T00:00:00.000Z')] });
  await connect();
  await flush();
  await flush();
  assert.deepEqual(
    useStore.getState().favorites.map((item) => item.id),
    ['msg_a'],
  );

  // Another client saved a turn: our list lacks the text, so one GET.
  calls.length = 0;
  rows.set('msg_b', turn('msg_b', '2026-12-11T00:00:00.000Z'));
  await emitFavorites({ action: 'added', id: 'msg_b', count: 2 });
  assert.equal(counted('GET'), 1, 'unknown id ⇒ one full read');
  assert.deepEqual(
    useStore.getState().favorites.map((item) => item.id),
    ['msg_b', 'msg_a'],
  );

  // A replayed / already-known add changes nothing and reads nothing.
  calls.length = 0;
  await emitFavorites({ action: 'added', id: 'msg_a', count: 2 });
  assert.equal(counted('GET'), 0, 'known id + matching count ⇒ no read');

  // count disagrees with the local length ⇒ one read (the badge must line up).
  calls.length = 0;
  await emitFavorites({ action: 'added', id: 'msg_a', count: 5 });
  assert.equal(counted('GET'), 1, 'count drift ⇒ one read');

  // Removed: the row is filtered locally, no read while the count matches.
  rows.delete('msg_b');
  calls.length = 0;
  await emitFavorites({ action: 'removed', id: 'msg_b', count: 1 });
  assert.deepEqual(
    useStore.getState().favorites.map((item) => item.id),
    ['msg_a'],
  );
  assert.equal(counted('GET'), 0, 'local filter, no read');

  // An unknown action from a newer daemon is ignored, not guessed.
  calls.length = 0;
  await emitFavorites({ action: 'reordered', id: 'msg_a', count: 1 });
  assert.equal(counted('GET'), 0, 'unknown action ⇒ nothing');
  assert.equal(useStore.getState().favorites.length, 1);

  // cleared empties the list without a read.
  calls.length = 0;
  await emitFavorites({ action: 'cleared', id: null, count: 0 });
  assert.deepEqual(useStore.getState().favorites, []);
  assert.equal(counted('GET'), 0);
});

test('a replayed frame (seq already applied) does not touch the list', async () => {
  reset({ serverRows: [turn('msg_a', '2026-12-10T00:00:00.000Z')] });
  await connect();
  await flush();
  await flush();

  await emitFavorites({ action: 'removed', id: 'msg_a', count: 0 });
  assert.deepEqual(useStore.getState().favorites, []);

  // Same frame again (a reconnect replay): `seq <= lastSeq` ⇒ ignored.
  useStore.getState().handleEvent({ type: 'favorites.changed', seq, data: { action: 'added', id: 'msg_a', count: 1 } });
  useStore.getState().handleEvent({ type: 'favorites.changed', seq: seq - 1, data: { action: 'cleared', id: null, count: 0 } });
  await flush();
  assert.deepEqual(useStore.getState().favorites, [], 'the stale replay is dropped');
});

/* -------------------------------------------------------------------------- */
/* 4. writes: optimistic, rolled back with readable copy on failure           */
/* -------------------------------------------------------------------------- */

test('a rejected write rolls the optimistic row back and explains why', async () => {
  reset({ serverRows: [turn('msg_a', '2026-12-10T00:00:00.000Z')] });
  await connect();
  await flush();
  await flush();

  createMode = 'too-large';
  useStore.getState().toggleFavorite(turn('msg_big'));
  await flush();
  assert.deepEqual(
    useStore.getState().favorites.map((item) => item.id),
    ['msg_a'],
    'rolled back',
  );
  assert.match(lastToast(), /64 KiB/, 'the 422 code has its own line');

  createMode = 'fail';
  useStore.getState().toggleFavorite(turn('msg_boom'));
  await flush();
  assert.deepEqual(
    useStore.getState().favorites.map((item) => item.id),
    ['msg_a'],
  );
  assert.match(lastToast(), /收藏保存失败/);

  createMode = 'unauthorized';
  useStore.getState().toggleFavorite(turn('msg_auth'));
  await flush();
  assert.match(lastToast(), /登录已失效/);

  // A successful write is server-first: the stored row carries the server's
  // `savedAt`, and the cache follows.
  createMode = 'ok';
  useStore.getState().toggleFavorite(turn('msg_ok'));
  await flush();
  assert.deepEqual(
    useStore.getState().favorites.map((item) => item.id),
    ['msg_ok', 'msg_a'],
  );
  assert.match(lastToast(), /已收藏/);
  assert.equal(JSON.parse(storage.get(FAVORITES_KEY))[0].id, 'msg_ok');
});

test('delete is optimistic; `removed:false` from another device is not an error', async () => {
  reset({ serverRows: [turn('msg_a', '2026-12-10T00:00:00.000Z')] });
  await connect();
  await flush();
  await flush();

  rows.delete('msg_a'); // another client already removed it
  useStore.getState().removeFavorite('msg_a');
  await flush();
  assert.deepEqual(useStore.getState().favorites, []);
  assert.equal(useStore.getState().toasts.length, 0, 'no error for an idempotent delete');
});

test('writing while disconnected gives a readable error, never a silent loss', async () => {
  reset({ serverRows: [turn('msg_a', '2026-12-10T00:00:00.000Z')] });
  await connect();
  await flush();
  await flush();
  useStore.getState().disconnect();
  await flush();

  useStore.getState().toggleFavorite(turn('msg_offline'));
  await flush();
  assert.match(lastToast(), /还没有连上守护进程/);
  assert.deepEqual(
    useStore.getState().favorites.map((item) => item.id),
    ['msg_a'],
    'the cache is still readable, no optimistic row is left behind',
  );
});

/* -------------------------------------------------------------------------- */
/* 5. the 200 cap is announced before the silent eviction                     */
/* -------------------------------------------------------------------------- */

test('at the cap, saving one more warns that the oldest row will go', async () => {
  const full = Array.from({ length: FAVORITES_LIMIT }, (_, index) =>
    turn(`msg_${String(index).padStart(3, '0')}`, `2026-11-01T00:${String(index % 60).padStart(2, '0')}:00.000Z`),
  );
  reset({ serverRows: full });
  await connect();
  await flush();
  await flush();
  assert.equal(useStore.getState().favorites.length, FAVORITES_LIMIT);

  useStore.getState().toggleFavorite(turn('msg_201', '2026-12-12T10:00:00.000Z'));
  await flush();
  await flush();

  const messages = toasts();
  assert.ok(
    messages.some((text) => text.includes('再收藏会移除最早的一条')),
    `expected the cap hint, got ${JSON.stringify(messages)}`,
  );
  assert.equal(useStore.getState().favorites.length, FAVORITES_LIMIT, 'still capped');
  assert.equal(rows.size, FAVORITES_LIMIT, 'the daemon evicted the oldest');
  assert.equal(useStore.getState().favorites[0].id, 'msg_201');
});

/* -------------------------------------------------------------------------- */
/* 6. pure half: parsing / merge / plans / copy                               */
/* -------------------------------------------------------------------------- */

test('the list parser accepts the envelope, a bare array and junk rows', () => {
  const envelope = api.parseFavoritesList({
    items: [turn('msg_a'), { id: '', text: 'no id' }, turn('msg_b', '2026-12-02T00:00:00.000Z')],
    total: 7,
  });
  assert.deepEqual(
    envelope.items.map((item) => item.id),
    ['msg_b', 'msg_a'],
  );
  assert.equal(envelope.total, 7);

  const bare = api.parseFavoritesList([turn('msg_c')]);
  assert.equal(bare.items.length, 1);
  assert.equal(bare.total, 1, 'total falls back to the parsed length');

  assert.deepEqual(api.parseFavoritesList(null), { items: [], total: 0 });
  assert.deepEqual(api.parseFavoritesList({ items: 'nope' }), { items: [], total: 0 });
});

test('merge: the server row wins for a shared id, local-only rows survive', () => {
  const merged = api.mergeFavorites(
    [turn('msg_shared', '2026-12-05T00:00:00.000Z', { text: 'server text' })],
    [turn('msg_shared', '2026-12-01T00:00:00.000Z', { text: 'local text' }), turn('msg_only_local')],
  );
  assert.deepEqual(
    merged.map((item) => [item.id, item.text]),
    [
      ['msg_shared', 'server text'],
      ['msg_only_local', '原文 msg_only_local'],
    ],
  );
});

test('the event plan is the contract table, verbatim', () => {
  const items = [turn('msg_a', '2026-12-02T00:00:00.000Z')];
  assert.deepEqual(api.planFavoritesEvent({ action: 'cleared', id: null, count: 0 }, items), {
    kind: 'clear',
    refetch: false,
  });
  assert.deepEqual(api.planFavoritesEvent({ action: 'removed', id: 'msg_a', count: 0 }, items), {
    kind: 'remove',
    id: 'msg_a',
    refetch: false,
  });
  assert.equal(
    api.planFavoritesEvent({ action: 'removed', id: 'msg_a', count: 3 }, items).refetch,
    true,
    'count drift after a remove ⇒ refetch',
  );
  assert.equal(
    api.planFavoritesEvent({ action: 'added', id: 'msg_unknown', count: 2 }, items).refetch,
    true,
    'unknown id ⇒ refetch (we need the text)',
  );
  assert.equal(
    api.planFavoritesEvent({ action: 'added', id: 'msg_a', count: 1 }, items).refetch,
    false,
  );
  assert.deepEqual(api.planFavoritesEvent(null, items), { kind: 'none', refetch: false });

  assert.equal(api.parseFavoritesEvent({ action: 'reordered', id: null, count: 1 }), null);
  assert.equal(api.parseFavoritesEvent({}), null);
  assert.deepEqual(api.parseFavoritesEvent({ action: 'removed', id: 'msg_a', count: 2 }), {
    action: 'removed',
    id: 'msg_a',
    count: 2,
  });
});

test('write failures get copy the user can act on', () => {
  assert.match(api.favoriteWriteFailureCopy({ status: 401 }), /登录已失效/);
  assert.match(api.favoriteWriteFailureCopy({ status: 422, code: 'favorite_too_large' }), /64 KiB/);
  assert.match(api.favoriteWriteFailureCopy({ status: 422, code: 'unprocessable' }), /拒绝/);
  assert.match(api.favoriteWriteFailureCopy(new Error('socket closed')), /socket closed/);
});

test('the cap hint is due exactly at the limit', () => {
  const make = (count) =>
    Array.from({ length: count }, (_, index) => turn(`msg_${index}`));
  assert.equal(api.favoriteLimitHintDue(make(FAVORITES_LIMIT - 1)), false);
  assert.equal(api.favoriteLimitHintDue(make(FAVORITES_LIMIT)), true);
  assert.equal(api.favoriteLimitHintDue(make(FAVORITES_LIMIT + 1)), true);
});

/* -------------------------------------------------------------------------- */
/* 7. wiring pins (the pieces a node test cannot render)                      */
/* -------------------------------------------------------------------------- */

const read = (rel) => readFileSync(path.resolve(webDir, 'src', rel), 'utf8');

test('the source decision lives in one function, not in the components', () => {
  const store = read('store/useStore.ts');
  assert.match(store, /favoritesBackend\(info\.capabilities\) === 'server'/, 'bootstrap gate');
  assert.match(store, /serverFavorites\(get\(\)\)/, 'read gate in loadFavorites');
  assert.match(
    store,
    /if \(!transport \|\| !serverFavorites\(get\(\)\)\) return;/,
    'old daemon ⇒ no request at all',
  );
  for (const component of [
    'components/FavoritesWindow.tsx',
    'components/NarrowTopBar.tsx',
    'components/ChatView.tsx',
    'components/AppLayout.tsx',
  ]) {
    assert.doesNotMatch(
      read(component),
      /favoritesBackend|hasFavoritesCapability/,
      `${component} never inspects the favorites bit itself`,
    );
  }
  // localStorage is still the old daemon's store, and the read cache otherwise.
  const store2 = read('store/useStore.ts');
  assert.match(store2, /saveFavorites\(storage, items\)/);
});

test('the narrow bar has a direct favorites entry and ⋯ no longer repeats it', () => {
  const bar = read('components/NarrowTopBar.tsx');
  assert.match(bar, /data-slot="favorites"/);
  assert.match(bar, /data-testid="narrow-favorites-count"/);
  assert.doesNotMatch(bar, /t\('favorites\.short'\)/, 'the menu row is gone');
  const shells = read('lib/narrow-shell.ts');
  assert.match(shells, /NARROW_BAR_SLOTS = \['status', 'connection', 'favorites', 'more', 'settings'\]/);
});

test('the window shows the cap hint', () => {
  const window_ = read('components/FavoritesWindow.tsx');
  assert.match(window_, /favoriteLimitHintDue\(favorites\)/);
  assert.match(window_, /data-testid="favorites-limit-hint"/);
  assert.match(window_, /t\('favorites\.limitHint'/);
});
