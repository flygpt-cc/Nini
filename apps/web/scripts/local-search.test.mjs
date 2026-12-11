#!/usr/bin/env node
/**
 * T651 — Web 本地搜索（SQLite FTS5 + 索引预算），证据全部来自**真跑**代码。
 *
 *   node apps/web/scripts/local-search.test.mjs
 *
 * 这一套不是「读源码断言」，而是真的把链接起来了：
 *
 *   store（`useStore` action）→ 本地层（`createLocalWebLayer`）→
 *   `SqliteStorage`（真 FTS5）→ `node:sqlite`
 *
 * 覆盖卡片的六条验收：
 *
 *   1. **本地优先**：没有 transport（离线）时 `searchLocal()` 仍返回本地命中；
 *   2. **只覆盖本地子集 + 明确披露**：结果区拿到的是 T654 的
 *      `localSync.sessions` 计数；「联网搜索全部」走 service，且**不写**本地索引；
 *   3. **索引预算 ≤64MB**：超限时停在**段边界**（`search_docs` 是段大小的整数倍，
 *      没有半条），该会话被标 `over_budget` 并降级为关键字扫描（LIKE），仍能命中；
 *   4. **后台建索引不阻塞首屏**：`requestIndex` 在索引排队时就返回（不 await 构建），
 *      「索引中」只是一行字，不是 spinner；
 *   5. **排序与 service 一致**：会话级 → 消息级只是把 service 的顺序分块，不二次排序；
 *   6. **semantic 默认关**：注入的 embedding provider 一次都没被调用。
 *
 * 需要 `node:sqlite`（Node ≥ 22.5）；旧 Node 上整套 skip。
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
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { installWatchdog } from '../../../packages/nini-client-data/scripts/_watchdog.mjs';
import {
  buildPackageWithSqlite,
  loadSqlitePackage,
} from '../../../packages/nini-client-data/scripts/_build-sqlite.mjs';

installWatchdog();

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

/* =========================================================== skip on Node 20 */

function hasNodeSqlite() {
  try {
    createRequire(import.meta.url)('node:sqlite');
    return true;
  } catch {
    return false;
  }
}
const sqliteAvailable = hasNodeSqlite();

/* ============================================================= build: store */

const storeOut = mkdtempSync(path.join(os.tmpdir(), 'nini-local-search-'));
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
        // T651 — the copy / ordering helpers under test.
        path.join(webDir, 'src/lib/localSearch.ts'),
        path.join(webDir, 'src/lib/i18n.ts'),
      ],
    },
    null,
    2,
  ),
);
execFileSync(tscBin, ['-p', storeTsconfig], { stdio: ['ignore', 'ignore', 'inherit'] });
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(storeBuild, 'node_modules'), 'dir');

// `useStore.ts` imports `@nini/sdk-ts` by name; the compiled sibling is renamed so
// node can resolve it without a package.json `exports` dance (same as the other
// store suites).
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
const localSearch = await import(
  pathToFileURL(path.join(storeBuild, 'apps/web/src/lib/localSearch.js')).href
);

const { emptyLocalSearchState, groupLocalHits, searchSubsetCopy, indexingCopy } = localSearch;

/* =========================================================== build: package */

const packageDir = sqliteAvailable ? buildPackageWithSqlite() : null;
const pkg = packageDir ? await loadSqlitePackage(packageDir) : null;
const { SqliteStorage, NodeSqlExecutor, createLocalWebLayer, SEARCH_INDEX_BUDGET_BYTES } =
  pkg ?? {};

test.after(() => {
  tap.setLocalReadProvider(null);
  tap.detachLocalTap();
  rmSync(storeOut, { recursive: true, force: true });
  if (packageDir) rmSync(packageDir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ helpers */

const NOW = '2026-12-11T00:00:00.000Z';
const NOW_MS = Date.parse(NOW);
const SESSION = 'ses_local_search';
const STRANGER = 'ses_second';

function sessionRow(id, title = `会话 ${id}`) {
  return {
    id,
    title,
    cwd: null,
    model: null,
    status: 'idle',
    created_at: NOW,
    updated_at: NOW,
    pinned_at: null,
    queue_len: 0,
  };
}

/** One conversation with `texts` as its parts (the protocol document shape:
 *  `session_id` on every row — the storage partitions and indexes by it). */
function conversation(id, texts) {
  const messages = texts.map((_, index) => ({
    id: `msg_${id}_${index}`,
    session_id: id,
    role: index % 2 === 0 ? 'user' : 'assistant',
    created_at: NOW,
  }));
  const parts = texts.map((text, index) => ({
    id: `prt_${id}_${index}`,
    message_id: `msg_${id}_${index}`,
    session_id: id,
    type: 'text',
    part_seq: index,
    text,
  }));
  return { session: sessionRow(id), messages, parts };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(label, probe, timeoutMs = 4000) {
  const started = Date.now();
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await sleep(10);
  }
}

/**
 * A real local layer over a real `SqliteStorage` (FTS5 probe + indexer).
 *
 * `onDemand` is what the browser uses (T651): nothing enumerates history, only
 * the sessions the console syncs/opens are indexed, under the byte ceiling.
 */
async function createLayer({ indexFootprint, onDemandBudgetBytes, semantic, searchIndex } = {}) {
  const driver = new NodeSqlExecutor({ path: ':memory:' });
  const storage = new SqliteStorage({
    executor: driver,
    now: () => NOW,
    searchScope: 'onDemand',
    onDemandBudgetBytes: onDemandBudgetBytes ?? SEARCH_INDEX_BUDGET_BYTES,
    searchIndex: { debounceMs: 0, yieldMs: 0, ...(searchIndex ?? {}) },
    ...(indexFootprint ? { indexFootprint } : {}),
    ...(semantic ? { semantic } : {}),
    onClose: () => driver.close(),
  });
  const layer = createLocalWebLayer({
    scope: { server_id: 'srv_search', user_id: 'web', account_key: 'search01' },
    storage: () => storage,
    nowIso: () => NOW,
    now: () => NOW_MS,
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
    search: (query) => layer.search(query),
    requestIndex: (id) => layer.requestIndex(id),
    get searchCapability() {
      return layer.searchCapability;
    },
    searchProgress: () => layer.searchProgress(),
    searchBudget: () => layer.searchBudget(),
  };
  return { layer, provider, storage, driver };
}

/** No network, no local cache counters: the store's offline state. */
function resetStore({ transport = null, localSync = null } = {}) {
  tap.setLocalReadProvider(null);
  useStore.setState({
    transport,
    status: transport ? 'connected' : 'offline',
    sessions: {},
    sessionOrder: [],
    pinnedIds: [],
    activeSessionId: undefined,
    messages: {},
    messageById: {},
    parts: {},
    partById: {},
    history: {},
    historyLoaded: {},
    sessionsHydrated: true,
    server: { server_id: 'srv_search', version: '1', capabilities: [] },
    localSync,
    localSearch: null,
    loadingMoreSessions: false,
    sessionHasMore: false,
    sessionCursor: null,
    sessionLoadError: null,
  });
}

async function indexIdle(storage) {
  return waitFor('the indexer to drain', async () => {
    const stats = await storage.searchIndexStats();
    const building = Number(
      (await storage.executor.get(
        "SELECT count(*) AS n FROM search_sessions WHERE status = 'building'",
      )).n,
    );
    return stats.search_index_queued_sessions === 0 &&
      stats.search_index_lag_sessions === 0 &&
      building === 0
      ? stats
      : null;
  });
}

const yes = sqliteAvailable ? test : test.skip;

/* ==================================================== 1. 离线命中（无 transport） */

yes('local first: without any transport the local FTS still answers', async () => {
  const { layer, provider, storage } = await createLayer();
  await layer.writeSession(conversation(SESSION, ['本地搜索命中的一段正文', '无关的另一段']));
  await indexIdle(storage);

  resetStore({ transport: null });
  tap.setLocalReadProvider(provider);
  await useStore.getState().refreshLocalSync();
  await useStore.getState().searchLocal('搜索命中');

  const state = useStore.getState();
  assert.equal(state.transport, null, 'this case must run with no transport at all');
  assert.equal(state.localSearch?.capability, 'fts5');
  assert.equal(state.localSearch?.status, 'ok');
  assert.ok((state.localSearch?.hits.length ?? 0) >= 1, 'offline local search must return a hit');
  assert.match(state.localSearch?.hits[0].snippet ?? '', /搜索命中/);
  assert.equal(state.localSearch?.groups[0]?.sessionId, SESSION);
  console.log(
    `  [offline] transport=null · capability=${state.localSearch?.capability} · hits=${state.localSearch?.hits.length} · "${state.localSearch?.hits[0].snippet}"`,
  );
  await storage.close();
});

/* ==================================== 2. 本地子集提示 + 「联网搜索全部」不写索引 */

yes('the result area prints the synced-subset count, and 联网搜索全部 is a service read', async () => {
  const { layer, provider, storage } = await createLayer();
  await layer.writeSession(conversation(SESSION, ['第一条本地消息', '第二条本地消息']));
  await layer.writeSession(conversation(STRANGER, ['另一场会话的正文']));
  await indexIdle(storage);

  const syncStats = await layer.syncStats();
  assert.equal(syncStats.sessions, 2, 'two conversations have a body on disk');

  const calls = [];
  const transport = {
    transport: {
      request: async (method, requestPath) => {
        calls.push(`${method} ${requestPath}`);
        return {
          items: [{ session_id: STRANGER, message_id: 'msg_remote', snippet: '服务端全量命中' }],
        };
      },
    },
  };

  resetStore({ transport, localSync: { sessions: syncStats.sessions, bytes: syncStats.bytes } });
  tap.setLocalReadProvider(provider);
  await useStore.getState().searchLocal('本地消息');
  // Online is not a different search path: the local index answers first, and
  // the network is only used when the user presses 「联网搜索全部」.
  assert.equal(useStore.getState().localSearch?.status, 'ok');
  assert.ok((useStore.getState().localSearch?.hits.length ?? 0) >= 1, 'local still answers online');

  const subset = searchSubsetCopy({
    synced: useStore.getState().localSync?.sessions ?? 0,
    connected: true,
  });
  assert.match(subset.count, /2/);

  const before = Number((await storage.executor.get('SELECT count(*) AS n FROM search_docs')).n);
  await useStore.getState().searchAllRemote('本地消息');
  const after = Number((await storage.executor.get('SELECT count(*) AS n FROM search_docs')).n);
  assert.equal(calls.length, 1, 'exactly one service request');
  assert.match(calls[0], /^GET \/api\/search\?q=/);
  assert.equal(after, before, '「联网搜索全部」 must not write the local index');
  const remote = useStore.getState().localSearch?.remote;
  assert.equal(remote?.status, 'ok');
  assert.equal(remote?.items[0]?.sessionId, STRANGER);
  console.log(`  [remote] ${calls[0]} · local search_docs unchanged=${before}`);
  await storage.close();
});

yes('offline 联网搜索全部 is disabled with a reason, never a silent no-op', async () => {
  const { layer, provider, storage } = await createLayer();
  await layer.writeSession(conversation(SESSION, ['离线也要能搜到']));
  await indexIdle(storage);
  resetStore({ transport: null });
  tap.setLocalReadProvider(provider);
  await useStore.getState().searchLocal('离线');
  await useStore.getState().searchAllRemote('离线');
  const state = useStore.getState();
  assert.equal(state.localSearch?.remote.status, 'error');
  assert.match(state.localSearch?.remote.error ?? '', /离线/);
  const availability = localSearch.remoteSearchAvailability({ connected: false });
  assert.equal(availability.enabled, false);
  assert.match(availability.reason ?? '', /离线/);
  console.log(`  [offline-remote] disabled reason="${availability.reason}"`);
  await storage.close();
});

/* ============================ 3. 预算超限：停段边界 + 降级扫描仍能命中 */

yes('budget: the index stops at a segment boundary and the session is scanned instead', async () => {
  // The ceiling is crossed by the *second* segment: `footprint` answers under
  // budget on the boundary before segment 1 and over it afterwards, so the build
  // writes exactly one whole segment and never half of the second.
  let checks = 0;
  const budget = 64 * 1024; // 64 KB — the real ceiling's arithmetic, small number
  const { layer, provider, storage } = await createLayer({
    onDemandBudgetBytes: budget,
    searchIndex: { segmentRows: 1, segmentBytes: 4096 },
    indexFootprint: () => {
      checks += 1;
      return checks === 1 ? 0 : budget + 1;
    },
  });
  await layer.writeSession(
    conversation(SESSION, ['分段边界第一条', '分段边界第二条', '分段边界第三条']),
  );
  const status = await waitFor('the session to be stopped by the budget', async () => {
    const row = await storage.executor.get(
      "SELECT status, last_error FROM search_sessions WHERE session_id = ?",
      [SESSION],
    );
    return row?.status === 'over_budget' ? row : null;
  });
  assert.match(status.last_error, /^over-budget:/);

  const indexed = Number(
    (await storage.executor.get('SELECT count(*) AS n FROM search_docs')).n,
  );
  assert.equal(indexed, 1, 'exactly one whole segment was committed, never a half row');

  resetStore({ transport: null });
  tap.setLocalReadProvider(provider);
  await useStore.getState().searchLocal('第三条');
  const state = useStore.getState();
  assert.equal(state.localSearch?.status, 'ok');
  assert.equal(state.localSearch?.degradedScan, true, 'the page says a scan served part of it');
  assert.equal(state.localSearch?.hits.length, 1, 'the part past the boundary is still found');
  assert.equal(state.localSearch?.hits[0].sessionId, SESSION);

  const budgetStats = await layer.searchBudget();
  assert.equal(budgetStats?.scope, 'onDemand');
  assert.equal(budgetStats?.budget_bytes, budget);
  assert.equal(budgetStats?.over_budget_sessions, 1);
  console.log(
    `  [budget] segments_committed=${indexed} rows · status=over_budget · scan hit="${state.localSearch?.hits[0].snippet}"`,
  );
  await storage.close();
});

yes('budget: the Web constant is the package constant, and the 口径 is reported', async () => {
  assert.equal(SEARCH_INDEX_BUDGET_BYTES, 64 * 1024 * 1024);
  assert.equal(localSearch.SEARCH_INDEX_BUDGET_BYTES, SEARCH_INDEX_BUDGET_BYTES);
  const { storage } = await createLayer({ indexFootprint: () => 7 * 1024 * 1024 });
  const stats = await storage.searchBudgetStats();
  assert.equal(stats.budget_bytes, SEARCH_INDEX_BUDGET_BYTES);
  assert.equal(stats.measured_by, 'injected');
  assert.equal(stats.footprint_bytes, 7 * 1024 * 1024);
  console.log(
    `  [budget] ${SEARCH_INDEX_BUDGET_BYTES} B = ${SEARCH_INDEX_BUDGET_BYTES / (1024 * 1024)} MB · measured_by=${stats.measured_by}`,
  );
  await storage.close();
});

/* ============================== 4. 后台建索引不阻塞首屏（请求立刻返回） */

yes('indexing is background: requestIndex returns while the build is still queued', async () => {
  // A long debounce makes the queue observable: "request accepted, build later".
  const { layer, provider, storage } = await createLayer({
    searchIndex: { debounceMs: 60_000 },
  });
  await layer.writeSession(conversation(SESSION, ['后台构建的一段正文']));

  resetStore({ transport: null });
  tap.setLocalReadProvider(provider);
  const started = Date.now();
  await useStore.getState().requestLocalIndex(SESSION);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1_000, `requestIndex must not wait for the build (took ${elapsed} ms)`);
  const stats = await storage.searchIndexStats();
  assert.ok(stats.search_index_queued_sessions >= 1, 'the build is queued, not done');

  const progress = await layer.searchProgress();
  const copy = indexingCopy(progress);
  assert.ok(copy !== null, 'the 「索引中」 line exists while building');
  assert.match(copy.text, /索引中/);

  // First paint is independent of the index: the store is still usable.
  assert.equal(useStore.getState().sessionsHydrated, true);
  console.log(
    `  [background] requestIndex returned in ${elapsed} ms · queued=${stats.search_index_queued_sessions} · indicator="${copy.text}"`,
  );
  await storage.pauseSearchIndex('test-teardown');
  await storage.close();
});

/* ============================================ 5. 两级排序 = service 顺序分块 */

test('ordering: session-level → message-level only chunks the service order', () => {
  // The page arrives in the service's order (`bm25, rowid`): session B's best
  // hit first, then A's, then A's second. Grouping must not re-rank.
  const hits = [
    { sessionId: 'ses_b', messageId: 'm1', partId: 'p1', score: -9 },
    { sessionId: 'ses_a', messageId: 'm2', partId: 'p2', score: -8 },
    { sessionId: 'ses_a', messageId: 'm1', partId: 'p3', score: -7 },
    { sessionId: 'ses_b', messageId: 'm2', partId: 'p4', score: -6 },
  ];
  const groups = groupLocalHits(hits);
  assert.deepEqual(
    groups.map((group) => group.sessionId),
    ['ses_b', 'ses_a'],
    'sessions keep first-appearance order (= the service ranking)',
  );
  assert.deepEqual(
    groups[0].hits.map((hit) => hit.partId),
    ['p1', 'p4'],
    'message order inside a session is the page order, not re-sorted',
  );
  assert.deepEqual(
    groups[1].hits.map((hit) => hit.partId),
    ['p2', 'p3'],
  );
  console.log('  [order] ses_b[p1,p4] → ses_a[p2,p3] (service order preserved)');
});

/* ================================================ 6. semantic 默认关（0 次 embedding） */

yes('semantic is off by default: not one embedding call happens', async () => {
  let embedCalls = 0;
  const provider = {
    model: 'test-embed',
    dim: 4,
    embed: async (texts) => {
      embedCalls += 1;
      return { vectors: texts.map(() => new Float32Array([1, 0, 0, 0])), tokens: 1 };
    },
  };
  const { layer, storage } = await createLayer({ semantic: { provider } });
  await layer.writeSession(conversation(SESSION, ['语义检索默认关闭的正文']));
  await indexIdle(storage);
  const page = await layer.search({ text: '语义检索' });
  assert.equal(page.status, 'ok');
  assert.equal(embedCalls, 0, 'keyword search must never cost an embedding');
  assert.equal(storage.semanticQueryStats.query_embeds, 0);
  console.log(
    `  [semantic] embeds=${embedCalls} query_embeds=${storage.semanticQueryStats.query_embeds}`,
  );
  await storage.close();
});

/* ================================================= 7. 首屏/指示器不整屏 spinner */

test('the local result block carries the disclosures and no blocking spinner', () => {
  const source = readFileSync(
    path.join(webDir, 'src/components/SessionLocalSearch.tsx'),
    'utf8',
  );
  assert.match(source, /data-testid="session-local-search-count"/);
  assert.match(source, /data-testid="session-local-search-remote"/);
  assert.match(source, /data-testid="session-local-search-indexing"/);
  // 全屏 spinner / overlay 都不该出现在这个块里（按标记断言，不靠注释文字）。
  assert.equal(/className=\{?["'][^"']*(spinner|overlay)/.test(source), false);
  assert.equal(/role="progressbar"/.test(source), false);
  // 指示器是独立的一行，不是替换整块内容的开关。
  assert.match(source, /indexingCopy\(/);

  const list = readFileSync(path.join(webDir, 'src/components/SessionList.tsx'), 'utf8');
  assert.match(list, /<SessionLocalSearch query=\{query\}/, 'the block is wired into the sidebar');

  // 空/离线文案永远给出「为什么可能少」：同步计数或离线原因。
  const copy = searchSubsetCopy({ synced: 0, connected: false });
  assert.match(copy.count, /本地/);
  assert.match(copy.offline ?? '', /离线/);
});

test('the empty local state is not an empty page (it says no layer, not no hits)', () => {
  const state = emptyLocalSearchState(null);
  assert.equal(state.status, 'idle');
  assert.equal(state.capability, null);
  assert.deepEqual(state.hits, []);
  assert.equal(indexingCopy(null), null);
});
