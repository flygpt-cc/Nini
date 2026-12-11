#!/usr/bin/env node
/**
 * T654 — 「按需同步」策略：只同步当前页摘要、打开会话才同步正文、翻页只拉相邻一页、
 * 按保留期/体积淘汰正文、离线时说得清「本地已同步 N 个会话」。
 *
 *   node apps/web/scripts/sync-policy.test.mjs
 *
 * 证据分两层，都是真跑代码（不是读源码断言）：
 *
 *   A. **包层**（`@nini/client-data` 的 `createLocalWebLayer`）挂在真实的
 *      `MemoryStorage` 上 —— 淘汰是按会话粒度物理删除 messages/parts，重开回填
 *      只有一份。策略默认值与「永久保留」在包层断言。
 *   B. **store**（真实 `useStore` action + 真实本地层）—— 列表刷新 0 次正文请求、
 *      打开 A 只请求 A、再开 B 不重拉 A、翻页只到相邻一页、淘汰后重开走 hydrate
 *      并回填、离线计数与文案。
 *
 * 前端本地层之外的 IndexedDB / SQLite 行为由包自己的测试覆盖；这里不需要浏览器。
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

import { installWatchdog } from '../../../packages/nini-client-data/scripts/_watchdog.mjs';
import { buildPackage } from '../../../packages/nini-client-data/scripts/_build.mjs';

installWatchdog();

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

/* ============================================================ build: store */

const storeOut = mkdtempSync(path.join(os.tmpdir(), 'nini-sync-policy-'));
const storeBuild = path.join(storeOut, 'build');
const storeTsconfig = path.join(storeOut, 'tsconfig.test.json');
writeFileSync(
  storeTsconfig,
  JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        module: 'commonjs',
        moduleResolution: 'node10',
        outDir: storeBuild,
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
        path.join(webDir, 'src/lib/steer.ts'),
        path.join(webDir, 'src/lib/diff.d.ts'),
        // T654 copy helper (the sidebar's 「本地已同步 N」 line).
        path.join(webDir, 'src/lib/localSync.ts'),
        path.join(webDir, 'src/lib/i18n.ts'),
      ],
    },
    null,
    2,
  ),
);
execFileSync(tscBin, ['-p', storeTsconfig], { stdio: ['ignore', 'ignore', 'inherit'] });
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(storeBuild, 'node_modules'), 'dir');

const sdkOut = path.join(storeBuild, 'packages/nini-sdk-ts/src/index.js');
const rewriteSdkSpecifier = (dir) => {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      rewriteSdkSpecifier(full);
      continue;
    }
    if (!entry.endsWith('.js')) continue;
    const source = readFileSync(full, 'utf8');
    if (!source.includes('@nini/sdk-ts')) continue;
    writeFileSync(full, source.split('"@nini/sdk-ts"').join(JSON.stringify(sdkOut)));
  }
};
rewriteSdkSpecifier(path.join(storeBuild, 'apps'));

const { useStore } = await import(
  pathToFileURL(path.join(storeBuild, 'apps/web/src/store/useStore.js')).href
);
const tap = await import(pathToFileURL(path.join(storeBuild, 'apps/web/src/lib/localTap.js')).href);
const i18n = await import(pathToFileURL(path.join(storeBuild, 'apps/web/src/lib/i18n.js')).href);
const localSync = await import(
  pathToFileURL(path.join(storeBuild, 'apps/web/src/lib/localSync.js')).href
);

/* ============================================================ build: package */

const packageDir = buildPackage();
const pkg = await import(pathToFileURL(path.join(packageDir, 'index.js')).href);
const { MemoryStorage, createLocalWebLayer, planBodyEviction, resolveSyncPolicy } = pkg;

test.after(() => {
  tap.setLocalReadProvider(null);
  tap.detachLocalTap();
  rmSync(packageDir, { recursive: true, force: true });
  rmSync(storeOut, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ helpers */

const NOW = '2026-12-11T00:00:00.000Z';
const NOW_MS = Date.parse(NOW);
const A = 'ses_a';
const B = 'ses_b';

function sessionRow(id, updated = NOW) {
  return {
    id,
    title: `会话 ${id}`,
    cwd: null,
    model: null,
    status: 'idle',
    created_at: NOW,
    updated_at: updated,
    pinned_at: null,
    queue_len: 0,
  };
}

/** The server's snapshot for one conversation: two messages, two parts. */
function snapshotBody(id, { hasMore = false } = {}) {
  const row = sessionRow(id);
  return {
    session: { ...row, title: `服务端 ${id}` },
    messages: [
      { id: `msg_${id}_1`, session: id, role: 'user', created_at: NOW },
      { id: `msg_${id}_2`, session: id, role: 'assistant', created_at: NOW },
    ],
    parts: [
      { id: `prt_${id}_1`, message_id: `msg_${id}_1`, type: 'text', text: '问题' },
      { id: `prt_${id}_2`, message_id: `msg_${id}_2`, type: 'text', text: '回答' },
    ],
    last_seq: 12,
    has_more: hasMore,
    oldest_seq: 1,
  };
}

/**
 * A transport that counts every request and pages the session list like the
 * real SDK: `listSessions(limit, before)` answers an array carrying the same
 * non-enumerable `items`/`hasMore`/`nextBefore` descriptors.
 */
function countingTransport({ pages = null, snapshotHasMore = false } = {}) {
  const calls = [];
  const pageFor = (before) => {
    if (!pages) return { rows: [sessionRow(A), sessionRow(B, '2026-12-10T00:00:00.000Z')], next: null };
    const index = before ? Number(String(before).replace('cursor-', '')) : 0;
    const rows = pages[index] ?? [];
    const next = index + 1 < pages.length ? `cursor-${index + 1}` : null;
    return { rows, next };
  };
  const listSessions = async (limit, before) => {
    calls.push(`list:${before ?? 'first'}`);
    const { rows, next } = pageFor(before);
    const page = rows.slice(0, limit);
    Object.defineProperties(page, {
      items: { value: page, enumerable: false, configurable: true },
      hasMore: { value: next !== null, enumerable: false, configurable: true },
      nextBefore: { value: next, enumerable: false, configurable: true },
    });
    return page;
  };
  const transport = {
    transport: {
      request: async (method, requestPath) => {
        calls.push(`${method} ${requestPath}`);
        const match = /\/api\/sessions\/([^/]+)\/snapshot/.exec(requestPath);
        if (match) {
          return snapshotBody(decodeURIComponent(match[1]), { hasMore: snapshotHasMore });
        }
        if (requestPath.includes('/messages')) {
          return { messages: [], parts: [], has_more: false, oldest_seq: null };
        }
        return [];
      },
    },
    listSessions,
    listMessages: async () => ({ messages: [], parts: [], has_more: false, oldest_seq: null }),
  };
  const bodyCalls = () =>
    calls.filter((line) => line.includes('/snapshot') || line.includes('/messages'));
  const listCalls = () => calls.filter((line) => line.startsWith('list:'));
  return { calls, transport, bodyCalls, listCalls };
}

/** A real local layer over in-memory storage, exposed through the store seam. */
async function localLayer(policy = {}) {
  const storage = new MemoryStorage();
  let clock = NOW_MS;
  const layer = createLocalWebLayer({
    scope: { server_id: 'srv', user_id: 'web', account_key: 'abc123' },
    storage: () => storage,
    nowIso: () => new Date(clock).toISOString(),
    now: () => clock,
    policy,
  });
  await layer.open();
  const provider = {
    readSessions: () => layer.readSessions(),
    readSession: (id) => layer.readSession(id),
    writeSession: (bundle) => layer.writeSession(bundle),
    writeSummaries: (rows) => layer.writeSummaries(rows),
    touchSession: (id, at) => layer.touchSession(id, at),
    syncStats: () => layer.syncStats(),
    evictBodies: (options) => layer.evictBodies(options),
    get syncPolicy() {
      return layer.syncPolicy;
    },
  };
  return {
    layer,
    provider,
    advance(ms) {
      clock += ms;
    },
    close: () => layer.close(),
  };
}

function resetStore({ transport = null, rows = [] } = {}) {
  const sessions = {};
  for (const row of rows) sessions[row.id] = row;
  useStore.setState({
    server: { server_id: 'srv', version: '0', protocol: 1, capabilities: [] },
    status: transport ? 'connected' : 'offline',
    statusDetail: undefined,
    booted: true,
    visible: true,
    transport,
    sessions,
    sessionOrder: rows.map((row) => row.id),
    pinnedIds: [],
    activeSessionId: rows[0]?.id,
    messages: {},
    messageById: {},
    parts: {},
    partById: {},
    historyLoaded: {},
    history: {},
    sessionsHydrated: false,
    sessionHasMore: false,
    sessionCursor: null,
    localSync: null,
    toasts: [],
    jobs: {},
    jobsLoaded: {},
    queues: {},
    agents: null,
    agentFilter: null,
    selectedProject: null,
    gitProbe: null,
    gitStatus: null,
  });
}

function resetTap() {
  tap.setLocalReadProvider(null);
  tap.detachLocalTap();
}

const MONTH_MS = 30 * 24 * 60 * 60 * 1000;

/** The back-fill is fire-and-forget by design; tests wait one tick for it. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

/* ============================================================ A. 包层策略 */

test('A1. 策略默认值：open-only / 1 页 / 6 个月 / 256MiB', () => {
  const policy = resolveSyncPolicy();
  assert.equal(policy.scope, 'open-only');
  assert.equal(policy.prefetchPages, 1, '翻页只预取相邻一页');
  assert.equal(policy.retentionMonths, 6);
  assert.equal(policy.maxBytes, 256 * 1024 * 1024);
  assert.equal(resolveSyncPolicy({ prefetchPages: 9 }).prefetchPages, 1, '不允许后台连拉');
  assert.equal(resolveSyncPolicy({ retentionMonths: 1 }).retentionMonths, 3, '最小 3 个月');
  assert.equal(resolveSyncPolicy({ retentionMonths: 'permanent' }).retentionMonths, 'permanent');
});

test('A2. 淘汰计划按整会话、先过期再体积（最旧优先）', () => {
  const policy = resolveSyncPolicy({ retentionMonths: 3, maxBytes: 100 });
  const stats = [
    { sessionId: 'old', bytes: 40, messages: 1, parts: 0, touchedAt: NOW_MS - 4 * MONTH_MS },
    { sessionId: 'mid', bytes: 60, messages: 1, parts: 0, touchedAt: NOW_MS - 2 * MONTH_MS },
    { sessionId: 'new', bytes: 60, messages: 1, parts: 0, touchedAt: NOW_MS - MONTH_MS },
  ];
  const plan = planBodyEviction(stats, policy, NOW_MS);
  assert.deepEqual(plan.evict, ['old', 'mid']);
  assert.equal(plan.reasons.old, 'retention');
  assert.equal(plan.reasons.mid, 'bytes');
  assert.equal(plan.retainedBytes, 60);
});

/* ======================================================= B. store：同步范围 */

test('B1. 列表刷新只写摘要：0 次正文请求，本地拿到摘要、0 个正文', async () => {
  resetTap();
  const local = await localLayer();
  tap.setLocalReadProvider(local.provider);
  const net = countingTransport();
  resetStore({ transport: net.transport });

  await useStore.getState().refreshSessions({ cache: false });

  assert.equal(net.listCalls().length, 1, '列表只读一页');
  assert.equal(net.bodyCalls().length, 0, '列表刷新不许拉任何正文（snapshot/messages）');
  const localRows = await local.layer.readSessions();
  assert.deepEqual(
    localRows.map((row) => row.id).sort(),
    [A, B],
    '当前页摘要已写入本地库',
  );
  const stats = await local.layer.syncStats();
  assert.equal(stats.sessions, 0, '摘要不是正文：已同步会话数仍是 0');
  await useStore.getState().refreshLocalSync();
  assert.equal(useStore.getState().localSync?.sessions, 0);
  await local.close();
  resetTap();
});

test('B2. 打开 A 只请求 A；再开 B 不重拉 A（A 命中 0 请求）', async () => {
  resetTap();
  const local = await localLayer();
  tap.setLocalReadProvider(local.provider);
  const net = countingTransport();
  resetStore({ transport: net.transport, rows: [sessionRow(A), sessionRow(B)] });

  await useStore.getState().selectSession(A);
  await flush();
  assert.deepEqual(
    net.calls.filter((line) => line.includes('/snapshot')),
    [`GET /api/sessions/${A}/snapshot?limit=100`],
    '只请求 A 的正文',
  );
  assert.deepEqual(
    [...(useStore.getState().messages[A] ?? [])].sort(),
    [`msg_${A}_1`, `msg_${A}_2`],
  );

  await useStore.getState().selectSession(B);
  await flush();
  assert.equal(
    net.calls.filter((line) => line.includes(`/snapshot`)).length,
    2,
    '打开 B 只多一次 B 的 snapshot',
  );
  assert.equal(
    net.calls.filter((line) => line.includes(`/api/sessions/${A}/snapshot`)).length,
    1,
    'A 的正文只请求过一次（之后本地命中）',
  );

  const before = net.bodyCalls().length;
  await useStore.getState().selectSession(A);
  assert.equal(net.bodyCalls().length, before, '切回 A 是本地命中：0 次正文请求');
  assert.equal((await local.layer.syncStats()).sessions, 2, '两个会话的正文都已同步');
  await local.close();
  resetTap();
});

test('B3. 翻页只取相邻一页：滚到第 2 页不会顺手拉第 3 页', async () => {
  resetTap();
  const local = await localLayer();
  tap.setLocalReadProvider(local.provider);
  // 3 页 × 30 行，用游标串起来。
  const pages = [0, 1, 2].map((page) =>
    Array.from({ length: 30 }, (_, i) => sessionRow(`ses_${page}_${i}`, `2026-12-1${page}T00:00:00.000Z`)),
  );
  const net = countingTransport({ pages });
  resetStore({ transport: net.transport });

  await useStore.getState().refreshSessions({ cache: false });
  assert.equal(net.listCalls().length, 1, '首屏一页');

  await useStore.getState().loadMoreSessions();
  assert.deepEqual(net.listCalls(), ['list:first', 'list:cursor-1'], '滚动只拉相邻的第 2 页');
  assert.equal(net.listCalls().length, 2, '不会因为第 2 页落地就预取第 3 页');
  assert.equal(net.bodyCalls().length, 0, '翻页仍是摘要，不拉正文');
  await local.close();
  resetTap();
});

test('B3b. loadOlder 一次只拉相邻一页：不会连拉更早的历史', async () => {
  resetTap();
  const local = await localLayer();
  tap.setLocalReadProvider(local.provider);
  const net = countingTransport({ snapshotHasMore: true });
  resetStore({ transport: net.transport, rows: [sessionRow(A)] });

  await useStore.getState().selectSession(A);
  const messageCalls = () => net.calls.filter((line) => line.includes('/messages'));
  assert.equal(messageCalls().length, 0, '打开会话只读首屏，不预取更早');

  const older = await useStore.getState().loadOlder(A, { force: true });
  assert.equal(older, 0, '服务端没有更早的页');
  assert.equal(messageCalls().length, 1, '滚到顶部只发一次相邻页请求');
  assert.match(messageCalls()[0], /limit=50/, '一页就是 OLDER_PAGE，不是整个历史');

  await useStore.getState().loadOlder(A, { force: true });
  assert.equal(messageCalls().length, 1, '没有更早页时不连拉（后台不扫全历史）');
  await local.close();
  resetTap();
});

/* ======================================================= B. store：淘汰回填 */

test('B4. 淘汰后重开 A 会回填，且本地只有一份（无重复行）', async () => {
  resetTap();
  const local = await localLayer({ retentionMonths: 3 });
  tap.setLocalReadProvider(local.provider);
  const net = countingTransport();
  resetStore({ transport: net.transport, rows: [sessionRow(A)] });

  await useStore.getState().selectSession(A);
  await flush();
  assert.equal(useStore.getState().historyLoaded[A], true);
  assert.equal((await local.layer.readSession(A)).messages.length, 2, '正文已缓存');
  assert.equal(net.calls.filter((line) => line.includes('/snapshot')).length, 1);

  // 四个月后再打开：正文已过 3 个月保留期。
  local.advance(4 * MONTH_MS);
  const evicted = await useStore.getState().pruneLocalBodies();
  assert.equal(evicted, 1, '整会话被淘汰');
  assert.ok(!useStore.getState().historyLoaded[A], '淘汰后 historyLoaded 必须被重置');
  assert.equal((await local.layer.readSession(A)).messages.length, 0, '本地正文已删');
  assert.equal((await local.layer.syncStats()).sessions, 0);

  // 重开 → hydrate → 回填；消息 id 唯一（put 覆盖写，不产生重复行）。
  await useStore.getState().selectSession(A);
  await flush();
  assert.equal(
    net.calls.filter((line) => line.includes('/snapshot')).length,
    2,
    '淘汰后重开走 hydrate（第二次 snapshot）',
  );
  const refilled = await local.layer.readSession(A);
  const ids = refilled.messages.map((row) => row.id);
  assert.deepEqual(ids.sort(), [`msg_${A}_1`, `msg_${A}_2`]);
  assert.equal(new Set(ids).size, ids.length, '本地只有一份，没有重复行');
  const inMemory = useStore.getState().messages[A] ?? [];
  assert.equal(new Set(inMemory).size, inMemory.length, '屏幕上的消息也不重复');
  assert.equal((await local.layer.syncStats()).sessions, 1);
  await local.close();
  resetTap();
});

test('B5. 永久保留：过了多久都不淘汰', async () => {
  resetTap();
  const local = await localLayer({ retentionMonths: 'permanent' });
  tap.setLocalReadProvider(local.provider);
  const net = countingTransport();
  resetStore({ transport: net.transport, rows: [sessionRow(A)] });

  await useStore.getState().selectSession(A);
  await flush();
  local.advance(120 * MONTH_MS);
  assert.equal(await useStore.getState().pruneLocalBodies(), 0, '永久保留不按时间淘汰');
  assert.equal((await local.layer.readSession(A)).messages.length, 2);
  await local.close();
  resetTap();
});

/* ======================================================= B. store：离线可见 */

test('B6. 离线：列表来自已同步子集，计数正确，文案不把「搜不到」当「不存在」', async () => {
  resetTap();
  const local = await localLayer();
  tap.setLocalReadProvider(local.provider);
  const online = countingTransport();
  resetStore({ transport: online.transport, rows: [sessionRow(A), sessionRow(B)] });
  await useStore.getState().refreshSessions({ cache: false });
  await useStore.getState().selectSession(A);
  await flush();
  await useStore.getState().selectSession(B);
  await flush();
  await useStore.getState().refreshLocalSync();
  assert.equal(useStore.getState().localSync?.sessions, 2, '已同步 2 个会话');

  // 断网：没有任何 transport，列表只能来自本地库。
  resetStore({ transport: null });
  await useStore.getState().refreshSessions({ cache: false });
  const state = useStore.getState();
  assert.deepEqual([...state.sessionOrder].sort(), [A, B], '离线列表 = 已同步子集');
  assert.equal(state.toasts.length, 0, '离线不是错误：不许弹「刷新失败/没有会话」');

  i18n.setLang('zh');
  let notice = localSync.localSyncNotice({ synced: 2, connected: false });
  assert.equal(notice.count, '本地已同步 2 个会话');
  assert.equal(notice.offline, '离线中：联网后可搜索更多');

  i18n.setLang('en');
  notice = localSync.localSyncNotice({ synced: 2, connected: false });
  assert.equal(notice.count, '2 sessions synced locally');
  assert.equal(notice.offline, 'Offline: reconnect to search more');
  assert.equal(
    localSync.localSyncNotice({ synced: 0, connected: false }),
    null,
    '空缓存不编造 0',
  );
  i18n.setLang('zh');
  await local.close();
  resetTap();
});
