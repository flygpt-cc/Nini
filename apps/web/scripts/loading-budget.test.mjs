#!/usr/bin/env node
/**
 * T656 — Web 的「加载态预算」与四态门禁（no browser）。
 *
 *   node apps/web/scripts/loading-budget.test.mjs
 *
 * 用户拍板的口径：阻塞式加载态（整屏 spinner / 整屏空屏）全部去掉，轻量骨架
 * 只在「本地确实没有」时出现。这个脚本把这句话变成可复现的数字与断言：
 *
 *   1. **缓存会话切换 = 0 请求** —— 本地命中（`readSession` 有消息）时
 *      `selectSession` 不再发 `/snapshot`、`/messages`，首帧直接是内容。
 *   2. **DB 热开 p95 ≤ 30ms** —— 已 open 过的 MemoryStorage 上新开一层
 *      `open()` + `readSessions()`。口径说明：MemoryStorage 是**包层内存口径**
 *      （无真实磁盘 I/O）；真实文件/SQLite 的首屏由 `first-paint.test.mjs` 覆盖
 *      （T1203 起是**中位数**判据：p50 < 基线 × 4 = 18ms，尾部 p95 < 300ms），
 *      两个数不可互相替代。
 *   3. **列表首帧 p95 ≤ 50ms** —— 本地读 `readSessions()` + `localSessionRowsToList`
 *      （解析 + 排序）+ 三态判定。这一段是 React 挂载前必须完成的 I/O 与计算；
 *      渲染本身不在本测试内（CI 没有浏览器）。
 *   4. **骨架只在无快照时出现** —— `sessionListPlaceholder` 有行 ⇒ `null`；
 *      且 `SessionList.tsx` 的骨架分支只由 `placeholder === 'loading'` 打开。
 *   5. **四态**：有快照 / 无快照 / 空库 / 离线未同步 —— 断言无阻塞 spinner、
 *      无整屏空屏、文案正确；有快照时 store 的 `sessionOrder` 在**任何 await 之前**
 *      就非空（首帧渲染读到的就是它）。
 *
 * 阈值给足容差，只判 p95（p50/p99 只打印）：这是 CI 稳定性优先的性能门禁，
 * 不是 benchmark。红证明见每节注释。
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
const webSrc = path.join(webDir, 'src');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

/* ------------------------------------------------------------------ limits */

/** DB 热开（MemoryStorage 口径）。 */
const WARM_OPEN_BUDGET_MS = 30;
/** 列表首帧（本地读 + 解析 + 三态判定）。 */
const FIRST_FRAME_BUDGET_MS = 50;
const SAMPLES = Number(process.env.NINI_LOADING_SAMPLES ?? 60);
const SESSION_COUNT = 40;

/* ------------------------------------------------- compile the web store */

const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-web-loading-budget-'));
const buildDir = path.join(outDir, 'build');
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');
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
        path.join(webSrc, 'store/useStore.ts'),
        path.join(webSrc, 'store/events.ts'),
        // Helpers the four-state assertions import directly (not reachable from
        // the store, so `tsc` would not emit them otherwise).
        path.join(webSrc, 'lib/sessionListPlaceholder.ts'),
        path.join(webSrc, 'lib/transcriptPlaceholder.ts'),
        path.join(webSrc, 'lib/localSync.ts'),
        // Ambient shim for the untyped `diff` package (same file the app uses).
        path.join(webSrc, 'lib/diff.d.ts'),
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

const load = (rel) => import(pathToFileURL(path.join(buildDir, 'apps/web/src', rel)).href);
const { useStore } = await load('store/useStore.js');
const {
  setSessionSnapshotStoreForTest,
  saveSessionSnapshot,
  loadSessionSnapshot,
  clearSessionSnapshot,
  sessionSnapshotScope,
} = await load('lib/sessionSnapshot.js');
const { setLocalReadProvider } = await load('lib/localTap.js');
const { sessionListPlaceholder } = await load('lib/sessionListPlaceholder.js');
const { transcriptPlaceholder } = await load('lib/transcriptPlaceholder.js');
const { localSyncNotice } = await load('lib/localSync.js');

/* -------------------------------------------------------- test env stubs */

const storage = new Map();
const fakeLocalStorage = {
  getItem: (key) => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key),
  clear: () => storage.clear(),
  key: (index) => [...storage.keys()][index] ?? null,
  get length() {
    return storage.size;
  },
};
const sessionStorageMap = new Map();
const fakeSessionStorage = {
  getItem: (key) => (sessionStorageMap.has(key) ? sessionStorageMap.get(key) : null),
  setItem: (key, value) => sessionStorageMap.set(key, String(value)),
  removeItem: (key) => sessionStorageMap.delete(key),
};
setSessionSnapshotStoreForTest(fakeSessionStorage);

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

globalThis.localStorage = fakeLocalStorage;
globalThis.window = { localStorage: fakeLocalStorage, sessionStorage: fakeSessionStorage };
globalThis.WebSocket = FakeWebSocket;

const jsonResponse = (value, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const flush = () => new Promise((resolve) => setTimeout(resolve, 40));

test.after(() => rmSync(outDir, { recursive: true, force: true }));

/* -------------------------------------------------------------- fixtures */

const NOW = '2026-12-11T00:00:00.000Z';
const scope = 'direct:http://local';

function sessionRow(index, at = NOW) {
  return {
    id: `ses_${index}`,
    title: `会话 ${index}`,
    cwd: '/work/nini',
    model: null,
    status: 'idle',
    created_at: at,
    updated_at: at,
  };
}

/** A transport-shaped object that records every path it is asked for. */
function loggingTransport(log, { sessions = [] } = {}) {
  return {
    transport: {
      request: async (method, pathname) => {
        log.push(`${method} ${pathname}`);
        if (/\/snapshot/.test(pathname)) {
          return {
            session: sessions[0] ?? sessionRow(0),
            messages: [],
            parts: [],
            last_seq: 1,
            has_more: false,
            oldest_seq: null,
          };
        }
        if (/\/messages/.test(pathname)) return { messages: [], parts: [], has_more: false };
        return { items: [] };
      },
    },
    listSessions: async () => ({ items: [] }),
    listMessages: async () => ({ messages: [], parts: [] }),
    close: () => {},
    suspend: () => {},
  };
}

/** Summarize like the bench (`ceil(p*n)-1`), so numbers mean the same thing. */
function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (p) =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
  const sum = sorted.reduce((total, value) => total + value, 0);
  return {
    n: sorted.length,
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    max: sorted[sorted.length - 1],
    mean: sum / sorted.length,
  };
}

const line = (label, stats) =>
  `${label}: n=${stats.n} p50 ${stats.p50.toFixed(2)}ms · p95 **${stats.p95.toFixed(2)}ms** · ` +
  `p99 ${stats.p99.toFixed(2)}ms · max ${stats.max.toFixed(2)}ms`;

/* ----------------------------------------------- 1. cached switch = 0 req */

test('缓存会话切换：本地命中 ⇒ 0 网络请求，首帧直接是消息', async () => {
  const log = [];
  const A = 'ses_cached';
  const B = 'ses_other';
  const bundle = {
    session: { ...sessionRow(0), id: A, title: '本地缓存' },
    messages: [
      { id: 'msg_1', session: A, session_id: A, role: 'user', created_at: NOW },
      { id: 'msg_2', session: A, session_id: A, role: 'assistant', created_at: NOW },
    ],
    parts: [
      { id: 'prt_1', message_id: 'msg_1', session_id: A, type: 'text', text: '本地里的问题' },
      { id: 'prt_2', message_id: 'msg_2', session_id: A, type: 'text', text: '本地里的回答' },
    ],
  };
  // The local read seam: exactly what a warm local database answers with.
  setLocalReadProvider({
    readSessions: async () => [sessionRow(0), sessionRow(1)],
    readSession: async (id) => (id === A ? bundle : undefined),
    writeSession: async () => ({}),
  });

  const transport = loggingTransport(log, { sessions: [bundle.session] });
  useStore.setState({
    scope,
    server: { server_id: 'srv', version: '0', protocol: 1, capabilities: [] },
    status: 'connected',
    booted: true,
    visible: true,
    transport,
    sessions: {
      [A]: { ...sessionRow(0), id: A, title: '本地缓存' },
      [B]: { ...sessionRow(1), id: B, title: '另一个会话' },
    },
    sessionOrder: [A, B],
    activeSessionId: B,
    // Nothing is cached *in memory*: the hit must come from the local layer.
    messages: {},
    messageById: {},
    parts: {},
    partById: {},
    historyLoaded: {},
    history: {},
    toasts: [],
    jobs: {},
    jobsLoaded: {},
    queues: {},
    gitProbe: null,
    gitStatus: null,
  });

  // The git probe is a **once-per-directory cached** read (not history): warm it
  // first so this assertion measures the switch itself. A cold directory costs
  // one `git/probe`; every switch after that costs zero.
  await useStore.getState().probeGit(A);
  log.length = 0;

  const pending = useStore.getState().selectSession(A);
  // The synchronous frame React would render before any await:
  const before = useStore.getState();
  assert.equal((before.messages[A] ?? []).length, 0, 'local read is async; nothing yet');

  await pending;
  await flush();

  assert.deepEqual(log, [], `a local hit must not send a request (got ${JSON.stringify(log)})`);
  assert.deepEqual(useStore.getState().messages[A], ['msg_1', 'msg_2']);
  assert.equal(useStore.getState().historyLoaded[A], true);
  console.log(`[切换] 本地命中 · 请求 ${log.length} 次`);
  setLocalReadProvider(null);
});

/* -------------------------------------- 2/3. package-level warm-open budget */

const { buildPackage, loadPackage } = await import(
  pathToFileURL(path.join(repoRoot, 'packages/nini-client-data/scripts/_build.mjs')).href
);
const pkgDir = buildPackage();
const pkg = await loadPackage(pkgDir);
const { createLocalWebLayer, MemoryStorage } = pkg;

const account = { server_id: 'srv_loading', user_id: 'web', account_key: 'loadingbudget' };
const rows = Array.from({ length: SESSION_COUNT }, (_, index) => sessionRow(index));
const seedDocs = rows.map((row) => ({ ...row }));

/**
 * One warm sample: the storage **already holds** the rows (so the measurement is
 * open + read, not seeding), a fresh layer handle over it, then `readSessions()`.
 * Handles are kept open (MemoryStorage refuses a second `open()` after `close()`)
 * and released in `test.after`.
 */
async function warmOpenSample() {
  const layer = createLocalWebLayer({
    scope: account,
    anchorSeq: 0,
    storage: () => warmPort,
  });
  await layer.open();
  const list = await layer.readSessions();
  extraLayers.push(layer);
  return list;
}

const warmPort = new MemoryStorage();
await warmPort.open(account);
const seedLayer = createLocalWebLayer({ scope: account, anchorSeq: 0, storage: () => warmPort });
await seedLayer.open();
const written = await seedLayer.writeSummaries(seedDocs);
assert.equal(written, SESSION_COUNT, 'every summary row must land');
const extraLayers = [];
test.after(async () => {
  for (const layer of extraLayers) await layer.close().catch(() => undefined);
  await seedLayer.close().catch(() => undefined);
  rmSync(pkgDir, { recursive: true, force: true });
});

test(`DB 热开 p95 < ${WARM_OPEN_BUDGET_MS}ms（MemoryStorage 包层口径）`, async () => {
  const timings = [];
  for (let index = 0; index < SAMPLES; index += 1) {
    const started = performance.now();
    const list = await warmOpenSample();
    timings.push(performance.now() - started);
    assert.equal(list.length, SESSION_COUNT, 'the measured open returned no rows');
  }
  const stats = summarize(timings);
  console.log(`\n[热开] ${line('MemoryStorage（包层内存口径，无真实 I/O）', stats)}`);
  assert.ok(
    stats.p95 < WARM_OPEN_BUDGET_MS,
    `DB 热开 p95 ${stats.p95.toFixed(2)}ms 未达 <${WARM_OPEN_BUDGET_MS}ms（n=${stats.n}）`,
  );
});

/** One long-lived warm layer for the first-frame loop (closed by `test.after`). */
const frameLayer = createLocalWebLayer({ scope: account, anchorSeq: 0, storage: () => warmPort });
await frameLayer.open();
extraLayers.push(frameLayer);

test(`列表首帧 p95 < ${FIRST_FRAME_BUDGET_MS}ms（本地读 + 解析 + 三态判定）`, async () => {
  const { localSessionRowsToList } = await load('lib/localRead.js');
  const timings = [];
  for (let index = 0; index < SAMPLES; index += 1) {
    const started = performance.now();
    const raw = await frameLayer.readSessions();
    const list = localSessionRowsToList(raw);
    assert.equal(list.order.length, SESSION_COUNT, 'rows must survive the parse');
    const placeholder = sessionListPlaceholder({
      rowCount: list.order.length,
      firstPageInFlight: true,
      searching: false,
      filtersActive: false,
    });
    // Rows in hand ⇒ no skeleton, even while the network page is in flight.
    assert.equal(placeholder, null, 'a snapshot/list already in hand must not skeleton');
    timings.push(performance.now() - started);
  }
  const stats = summarize(timings);
  console.log(`[首帧] ${line('本地读 + localSessionRowsToList', stats)}`);
  assert.ok(
    stats.p95 < FIRST_FRAME_BUDGET_MS,
    `列表首帧 p95 ${stats.p95.toFixed(2)}ms 未达 <${FIRST_FRAME_BUDGET_MS}ms（n=${stats.n}）`,
  );
});

/* ------------------------------------- 4. skeleton only without a snapshot */

test('骨架只在没有快照/没有任何行时出现（有行 ⇒ 三态判定为 null）', () => {
  const base = { firstPageInFlight: true, searching: false, filtersActive: false };
  assert.equal(sessionListPlaceholder({ ...base, rowCount: 0 }), 'loading');
  assert.equal(sessionListPlaceholder({ ...base, rowCount: 3 }), null);
  // 有快照 = 有行（首帧 store 就有 rows），所以「有快照时 DOM 不会出现骨架标记」
  // 落在同一条判定上；源码再来一条：骨架分支只由 'loading' 打开。
  const list = readFileSync(path.join(webSrc, 'components/SessionList.tsx'), 'utf8');
  const skeletonGuard = /placeholder === 'loading' && \(/.exec(list);
  assert.ok(skeletonGuard, 'the skeleton branch must be gated on placeholder === "loading"');
  assert.equal(
    /placeholder === 'loading' \|\|/.test(list),
    false,
    'no other condition may open the skeleton',
  );
});

/* --------------------------------------------------------- 5. four states */

/**
 * Boot the console against a stubbed `/api/info` + `/api/sessions`, optionally
 * holding the first page so the assertions can look at the in-flight frame.
 */
let gate = null;
let sessionsItems = [];
let infoFails = false;
async function fakeFetch(url, init) {
  const { pathname } = new URL(String(url), 'http://local');
  const method = init?.method ?? 'GET';
  if (pathname === '/api/info') {
    if (infoFails) return jsonResponse({ code: 'offline', message: 'offline' }, 503);
    return jsonResponse({
      server_id: 'srv_loading',
      name: 'nini-test',
      version: '0',
      protocol: 1,
      workspace: '/work/nini',
      capabilities: [],
    });
  }
  if (pathname === '/api/sessions' && method === 'GET') {
    if (gate) {
      const wait = gate;
      gate = null;
      await wait;
    }
    return jsonResponse({ items: sessionsItems, has_more: false, next_before: null, pinned: [] });
  }
  if (/\/snapshot$/.test(pathname)) {
    return jsonResponse({
      session: sessionsItems[0] ?? sessionRow(0),
      messages: [],
      parts: [],
      last_seq: 0,
      has_more: false,
      oldest_seq: null,
    });
  }
  return jsonResponse({ items: [], has_more: false, oldest_seq: null });
}
globalThis.fetch = fakeFetch;

function resetConsole({ items = [], hold = false, offline = false } = {}) {
  useStore.getState().disconnect();
  storage.clear();
  sessionStorageMap.clear();
  // Both snapshot tiers: the memory map would otherwise leak the previous case's
  // rows into 「无快照 / 空库 / 离线」 (exactly the bug this module fixes).
  clearSessionSnapshot();
  setLocalReadProvider(null);
  gate = null;
  sessionsItems = items;
  infoFails = offline;
  if (hold) {
    gate = new Promise((resolve) => {
      releaseGate = resolve;
    });
  }
}
let releaseGate = () => {};

const connect = () =>
  useStore.getState().connectLive({ mode: 'direct', baseUrl: 'http://local', token: 't' });

const firstFrame = () => {
  const state = useStore.getState();
  const rowCount = state.sessionOrder.length;
  // What SessionList.tsx computes for the first paint.
  const placeholder = sessionListPlaceholder({
    rowCount,
    firstPageInFlight:
      !state.sessionsHydrated &&
      state.status !== 'error' &&
      state.status !== 'disconnected' &&
      state.status !== 'idle',
    searching: false,
    filtersActive: false,
  });
  return { rowCount, hydrated: state.sessionsHydrated, placeholder };
};

test('有快照：首帧就是真行（0 骨架），且第一页落地后不丢行', async () => {
  resetConsole({ items: [sessionRow(0), sessionRow(1)], hold: true });
  // T822 ④ — 快照 key 是「连接 × (project, agent) 过滤对」。没有过滤 = 空对。
  const key = sessionSnapshotScope(scope, null, null);
  saveSessionSnapshot(key, {
    sessions: [sessionRow(0), sessionRow(1)],
    pinnedIds: [],
    order: ['ses_0', 'ses_1'],
  });
  assert.ok(loadSessionSnapshot(key), 'the snapshot must be readable before connecting');

  const pending = connect();
  // **Before any await**: the exact object React's first render reads.
  const frame = firstFrame();
  assert.deepEqual(frame, { rowCount: 2, hydrated: true, placeholder: null });
  assert.equal(useStore.getState().sessionOrder[0], 'ses_0', 'snapshot order is kept');

  releaseGate();
  await pending;
  await flush();
  const after = firstFrame();
  assert.equal(after.rowCount, 2, 'the first page must merge, not reset');
  assert.equal(after.placeholder, null);
  console.log(`[四态] 有快照 → first frame ${JSON.stringify(frame)}`);
});

test('无快照：首帧骨架（loading），不是空态、也不是 spinner', async () => {
  resetConsole({ items: [sessionRow(0)], hold: true });
  assert.equal(
    loadSessionSnapshot(sessionSnapshotScope(scope, null, null)),
    null,
    'a clean session has no snapshot',
  );
  const pending = connect();
  const frame = firstFrame();
  assert.deepEqual(frame, { rowCount: 0, hydrated: false, placeholder: 'loading' });
  releaseGate();
  await pending;
  await flush();
  assert.equal(firstFrame().rowCount, 1);
  assert.equal(firstFrame().placeholder, null);
  console.log(`[四态] 无快照 → first frame ${JSON.stringify(frame)}`);
});

test('空库：首帧骨架，第一页落地 0 条 ⇒ 空态（不是永远骨架）', async () => {
  resetConsole({ items: [] });
  const pending = connect();
  assert.equal(firstFrame().placeholder, 'loading');
  await pending;
  await flush();
  const frame = firstFrame();
  assert.deepEqual(frame, { rowCount: 0, hydrated: true, placeholder: 'empty' });
  assert.equal(localSyncNotice({ synced: 0, connected: true }), null, 'never claim 0 synced');
  console.log(`[四态] 空库 → ${JSON.stringify(frame)}`);
});

test('离线未同步：不给骨架/空屏，给明确文案（列表 + 会话两处）', async () => {
  resetConsole({ items: [], offline: true });
  await connect();
  await flush();
  const state = useStore.getState();
  assert.equal(state.status, 'error', 'a dead /api/info is an error, not a spinner');
  const frame = firstFrame();
  // Disconnected ⇒ no request is in flight, so the list must say 「还没有会话」
  // (plus the offline line), never a skeleton.
  assert.deepEqual(frame, { rowCount: 0, hydrated: false, placeholder: 'empty' });
  // 离线 + 本地 0 条：`localSyncNotice` 不给数字（不伪造 0），由列表的
  // session-offline-unsynced 文案承担；会话正文则走 transcript 的 offline 态。
  assert.equal(localSyncNotice({ synced: 0, connected: false }), null);
  assert.equal(
    transcriptPlaceholder({ messageCount: 0, historyReady: false, offline: true }),
    'offline',
    'a dead connection with no local body must not skeleton forever',
  );
  const list = readFileSync(path.join(webSrc, 'components/SessionList.tsx'), 'utf8');
  assert.match(list, /session\.local\.unsynced/, 'the list renders the offline copy');
  assert.match(list, /data-testid="session-offline-unsynced"/, 'and carries a testid');
  const chat = readFileSync(path.join(webSrc, 'components/ChatView.tsx'), 'utf8');
  assert.match(chat, /t\('chat\.offline\.unsynced'\)/, 'the chat renders the offline copy');
  console.log(`[四态] 离线未同步 → ${JSON.stringify(frame)} · transcript=offline`);
});

/* --------------------------------------- T822 ④ — the snapshot key = scope */

test('T822 ④ 同 (project, agent) 冷启动仍命中快照（T700 不破）', async () => {
  resetConsole({ items: [sessionRow(0), sessionRow(1)], hold: true });
  // 上一次运行就停在这个过滤下：项目 p1 + 主引擎 core。
  storage.set('nini.web.project', 'p1');
  storage.set('nini.web.agentFilter', 'core');
  const key = sessionSnapshotScope(scope, 'p1', 'core');
  saveSessionSnapshot(key, {
    sessions: [sessionRow(0), sessionRow(1)],
    pinnedIds: [],
    order: ['ses_0', 'ses_1'],
  });

  const pending = connect();
  // **任何 await 之前**：仓库里已经是被过滤过的那批行。
  const frame = firstFrame();
  assert.deepEqual(frame, { rowCount: 2, hydrated: true, placeholder: null });
  releaseGate();
  await pending;
  await flush();
  assert.equal(useStore.getState().sessionOrder.length, 2);
  console.log(`[T822④] 同 scope → first frame ${JSON.stringify(frame)}`);
});

test('T822 ④ 换 scope 不得画出旧 scope 的行（宁可首帧空）', async () => {
  resetConsole({ items: [sessionRow(0)], hold: true });
  // 快照是 p1 的；这一次存储里写的是 p2。
  const p1Key = sessionSnapshotScope(scope, 'p1', 'core');
  saveSessionSnapshot(p1Key, {
    sessions: [sessionRow(0), sessionRow(1)],
    pinnedIds: [],
    order: ['ses_0', 'ses_1'],
  });
  storage.set('nini.web.project', 'p2');
  storage.set('nini.web.agentFilter', 'core');

  const pending = connect();
  const frame = firstFrame();
  // 首帧宁可是骨架（0 行），也不能是 p1 的行 —— 画错的行比空一行更糟。
  assert.deepEqual(frame, { rowCount: 0, hydrated: false, placeholder: 'loading' });
  assert.equal(useStore.getState().scope, scope, 'connection scope 不变，只是过滤不同');
  releaseGate();
  await pending;
  await flush();
  const rows = useStore.getState().sessionOrder;
  assert.deepEqual(rows, ['ses_0'], '网络的 p2 页落地后才出现行');
  console.log(`[T822④] 换 scope → first frame ${JSON.stringify(frame)}, rows ${rows.join(',')}`);
});

test('T822 ④ 旧 key（不含过滤）不做兼容迁移：它既不被读、也不会被写', async () => {
  resetConsole({ items: [sessionRow(0)], hold: true });
  // 旧版本留下的裸 key —— 里面有行，但**不是**本次过滤的答案。
  saveSessionSnapshot(scope, {
    sessions: [sessionRow(0), sessionRow(1)],
    pinnedIds: [],
    order: ['ses_0', 'ses_1'],
  });
  const pending = connect();
  const frame = firstFrame();
  assert.deepEqual(frame, { rowCount: 0, hydrated: false, placeholder: 'loading' });
  releaseGate();
  await pending;
  await flush();
  // 新的写入落在带过滤的 key 上；裸 key 原样留着（没人会再读它）。
  assert.ok(
    loadSessionSnapshot(sessionSnapshotScope(scope, null, null)),
    'the new key carries the first page',
  );
  console.log('[T822④] 旧 key 不迁移：首帧空，网络页落地后写新 key');
});
