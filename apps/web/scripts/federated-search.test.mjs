#!/usr/bin/env node
/**
 * T681 阶段 C — Web 联邦搜索展示层（`lib/federatedSearch.ts`）的真跑测试。
 *
 *   node apps/web/scripts/federated-search.test.mjs
 *
 * 与卡片的验收一一对应：
 *
 *   1. **单台零变化**：`isFederated()` 对 0/1 台为假 —— 调用方据此走今天的单机路径，
 *      本模块不渲染任何东西（组件只在 `isFederated` 为真时出现）；
 *   2. **多台合并**：注入两个**假 host client**，走**真的** `federatedSearch`
 *      （不是重实现合并），断言合并顺序、同一消息只一行且 `hostCount: 2`；
 *   3. **逐台状态 + 空窗**：第 2 页 mac-b 超时 → 状态 `timeout`、`skipped` 指向
 *      mac-b 与时间段，`partial` 为真；降级的 mac-a 标 `short_query`；
 *   4. **文案成对**：zh / en 两套状态与空窗文案都存在，不是只写数字。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-federated-web-'));
const buildDir = path.join(outDir, 'build');
const tsconfig = path.join(outDir, 'tsconfig.test.json');
writeFileSync(
  tsconfig,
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
        path.join(webDir, 'src/lib/federatedSearch.ts'),
        path.join(webDir, 'src/lib/federatedOpen.ts'),
        path.join(webDir, 'src/lib/hostsStorage.ts'),
        path.join(webDir, 'src/lib/i18n.ts'),
      ],
    },
    null,
    2,
  ),
);
execFileSync(tscBin, ['-p', tsconfig], { stdio: ['ignore', 'ignore', 'inherit'] });
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(buildDir, 'node_modules'), 'dir');

// The compiled sibling SDK keeps `@nini/sdk-ts` as a bare specifier; rewrite it to
// the compiled index so plain node can resolve it (same trick as the store suites).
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

const federated = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/federatedSearch.js')).href
);
const openLayer = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/federatedOpen.js')).href
);
const storageLayer = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/hostsStorage.js')).href
);
const i18n = await import(pathToFileURL(path.join(buildDir, 'apps/web/src/lib/i18n.js')).href);
const sdk = await import(pathToFileURL(sdkOut).href);

const {
  isFederated,
  buildFederatedHosts,
  runFederatedPage,
  emptyFederatedView,
  accumulateFederatedPage,
  hostStatusText,
  skipWindowText,
  duplicateNotice,
  hostBadge,
} = federated;
const { setLang } = i18n;
const {
  FEDERATED_ENTRY_MIN_HOSTS,
  showsFederatedSidebarEntry,
  hitHostIds,
  hitHostId,
  previewFromSnapshot,
  openFederatedHit,
} = openLayer;
const { countStoredHosts, hostsStorageKey, HOSTS_STORAGE_KEY, HOSTS_CLIENT_STORAGE_KEY } = storageLayer;
const { NiniApiError } = sdk;

process.on('exit', () => {
  try {
    rmSync(outDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

/* ------------------------------------------------------------------ fixtures */

const T = (seconds) => Date.UTC(2026, 11, 1, 0, 0, 0) + seconds * 1000;
const micro = (ms) => new Date(ms).toISOString().replace('Z', '000+00:00');
const hit = (sessionId, messageId, at, snippet = 'deploy gateway') => ({
  sessionId,
  messageId,
  snippet,
  score: 1,
  createdAt: at,
});

/** A host that pages its own rows by keyset, like the real daemon. */
class FakeHost {
  constructor(hostId, rows, opts = {}) {
    this.hostId = hostId;
    this.rows = rows.map((row) => ({ ...row }));
    this.opts = { degraded: false, degradedReason: undefined, timeoutOnPage2: false, ...opts };
    this.calls = [];
  }

  async searchRecent(params) {
    this.calls.push({ ...params });
    if (this.opts.timeoutOnPage2 && params.beforeT) {
      throw new NiniApiError(0, 'timeout', 'deadline');
    }
    const limit = Math.max(1, Math.min(params.limit ?? 20, 50));
    const beforeT = params.beforeT ?? null;
    const beforeId = params.beforeMessageId ?? null;
    const eligible = this.rows.filter(
      (row) =>
        beforeT === null ||
        row.createdAt < beforeT ||
        (row.createdAt === beforeT && row.messageId > beforeId),
    );
    const window = eligible.slice(0, limit + 1);
    const page = window.slice(0, limit);
    const hasMore = window.length > limit;
    const last = page[page.length - 1];
    return {
      order: 'recent',
      items: page,
      hasMore,
      next: hasMore && last ? { t: last.createdAt, messageId: last.messageId } : null,
      degraded: this.opts.degraded,
      ...(this.opts.degradedReason ? { degradedReason: this.opts.degradedReason } : {}),
      partial: false,
    };
  }
}

const specOf = (host) => ({ hostId: host.hostId, client: host });

/* ------------------------------------------------ 1. single-host gate (hard) */

test('single host (or none) never federates — the today path is kept', () => {
  // R2-15 / ADR §4.4：判据从「≥2 台」改成「≥1 台不是当前连接」。
  assert.equal(isFederated([]), false);
  assert.equal(isFederated(null), false);
  assert.equal(isFederated([{ hostId: 'only' }], 'only'), false, 'only itself → single path');
  assert.equal(isFederated([{ hostId: 'a' }, { hostId: 'b' }], 'a'), true);
  assert.equal(isFederated([{ hostId: 'b' }], 'a'), true, 'one extra host is federated');
  // 当前连接不可表达（老 daemon）⇒ 传 null，配了一台其它主机就是联邦（复审 P2-9）。
  assert.equal(isFederated([{ hostId: 'only' }], null), true);
});

test('buildFederatedHosts keeps the ids in order', () => {
  const hosts = buildFederatedHosts([
    { hostId: 'mac-a', config: { mode: 'direct', baseUrl: 'http://127.0.0.1:1', token: 't' } },
    { hostId: 'mac-b', config: { mode: 'direct', baseUrl: 'http://127.0.0.1:2', token: 't' } },
  ]);
  assert.deepEqual(hosts.map((h) => h.hostId), ['mac-a', 'mac-b']);
  assert.equal(typeof hosts[0].client.searchRecent, 'function');
});

/* ---------------------------- 2. real fan-out: merge order + "2 台" + status */

test('two real hosts: merged order, shared row once with hostCount 2, per-host status', async () => {
  const sharedAt = micro(T(9));
  const a = new FakeHost(
    'mac-a',
    [hit('ses_1', 'msg_shared', sharedAt), hit('ses_a', 'msg_a2', micro(T(7))), hit('ses_a', 'msg_a3', micro(T(5)))],
    { degraded: true, degradedReason: 'short_query' },
  );
  const b = new FakeHost(
    'mac-b',
    [hit('ses_1', 'msg_shared', sharedAt), hit('ses_b', 'msg_b2', micro(T(6)))],
    { timeoutOnPage2: true },
  );
  const specs = [specOf(a), specOf(b)];
  const order = specs.map((s) => s.hostId);

  const page1 = await runFederatedPage(specs, 'deploy', { limit: 2, budgetMs: 5000 });
  let view = accumulateFederatedPage(emptyFederatedView('deploy', order), page1, order);

  // Page 1: shared row merged (2 hosts), then a2 — newest first.
  assert.deepEqual(
    view.items.map((item) => `${item.messageId}:${item.hostCount}`),
    ['msg_shared:2', 'msg_a2:1'],
    'merge order, same message one row with 2 hosts',
  );
  assert.equal(hostBadge(view.items[0].hostCount), '2 台');
  assert.equal(view.statuses['mac-a'].status, 'ok');
  assert.equal(view.statuses['mac-a'].degraded, true, 'short_query is reported per host');
  assert.equal(view.statuses['mac-b'].status, 'ok');
  assert.equal(view.hasMore, true);
  assert.equal(view.partial, false);

  // Page 2: mac-b times out → status timeout, skipped window points at mac-b.
  const page2 = await runFederatedPage(specs, 'deploy', { limit: 2, budgetMs: 5000, cursor: page1.cursor });
  view = accumulateFederatedPage(view, page2, order);

  assert.equal(view.partial, true, 'a host that did not answer makes the answer partial');
  assert.equal(view.statuses['mac-b'].status, 'timeout', 'latest status per host');
  assert.deepEqual(view.items.map((item) => item.messageId), ['msg_shared', 'msg_a2', 'msg_a3']);
  assert.equal(view.skipped.length >= 1, true, 'the gap is disclosed, not hidden');
  const skip = view.skipped.find((window) => window.host === 'mac-b');
  assert.ok(skip, 'skipped window names mac-b');
  assert.equal(skip.fromT, sharedAt, 'from = where mac-b had got to');
  assert.equal(skip.toT, micro(T(5)), 'to = the page cut');

  const text = skipWindowText(skip);
  assert.match(text, /mac-b/);
  assert.match(text, /不是「没有结果」|not "no results"/, 'missing ≠ empty is spelled out');
});

test('a terminal host that never answered: null/null is whole-range, null/cut is a real range', async () => {
  // T689 §25.9.1 — the SDK's `{from: null, to: null}` means "this host is missing
  // entirely" and only appears when the page has **no cut** (nobody returned a
  // row). When another host consumed a row there *is* a cut, and the same host is
  // `{from: null, to: cut}` — "newest → cut". Both are asserted here through the
  // real `federatedSearch`, so the helper is never tested against invented shapes.
  const oldDaemon = {
    hostId: 'mac-c',
    async searchRecent() {
      throw new NiniApiError(404, 'unsupported', 'this daemon does not serve /api/search/recent');
    },
  };

  // A) nothing on this page at all + one host that cannot be asked → {null, null}
  const specsA = [specOf(new FakeHost('mac-a', [])), { hostId: 'mac-c', client: oldDaemon }];
  const orderA = specsA.map((spec) => spec.hostId);
  const pageA = await runFederatedPage(specsA, 'deploy', { limit: 5, budgetMs: 5000 });
  const viewA = accumulateFederatedPage(emptyFederatedView('deploy', orderA), pageA, orderA);

  assert.equal(viewA.statuses['mac-c'].status, 'unsupported', '404 → unsupported, not offline');
  const whole = viewA.skipped.find((window) => window.host === 'mac-c');
  assert.ok(whole, 'the terminal host is disclosed as a gap');
  assert.equal(whole.fromT, null);
  assert.equal(whole.toT, null, 'no cut on the page → the whole range is the gap');

  setLang('zh');
  const zhAll = skipWindowText(whole);
  assert.match(zhAll, /mac-c 的整段结果都缺失/);
  assert.doesNotMatch(zhAll, /最新/, '「最新 到 最新」 would read as a zero-width gap');
  assert.doesNotMatch(zhAll, /到.*之间/);
  assert.match(zhAll, /不是「没有结果」/);
  setLang('en');
  assert.match(skipWindowText(whole), /all results from mac-c are missing/);
  assert.match(skipWindowText(whole), /not "no results"/);

  // B) another host consumed a row → the gap has a real end: {null, cut}
  const specsB = [specOf(new FakeHost('mac-a', [hit('ses_1', 'msg_1', micro(T(9)))])), { hostId: 'mac-c', client: oldDaemon }];
  const orderB = specsB.map((spec) => spec.hostId);
  const pageB = await runFederatedPage(specsB, 'deploy', { limit: 5, budgetMs: 5000 });
  const viewB = accumulateFederatedPage(emptyFederatedView('deploy', orderB), pageB, orderB);
  const ranged = viewB.skipped.find((window) => window.host === 'mac-c');
  assert.ok(ranged);
  assert.equal(ranged.fromT, null, 'the host never answered, so the newer end is unknown');
  assert.equal(ranged.toT, micro(T(9)), 'the page cut is the older end');

  setLang('zh');
  const zhRanged = skipWindowText(ranged);
  assert.match(zhRanged, /在 最新 到 2026-12-01T00:00:09\.000000\+00:00 之间/, 'one unknown end still reads as a range');
  assert.doesNotMatch(zhRanged, /整段结果都缺失/, 'only both-null claims the whole range');
  setLang('en');
  assert.match(skipWindowText(ranged), /between the newest and 2026-12-01T00:00:09/);
  setLang('zh');

  // Opt-in evidence dump: `PRINT_SKIP_COPY=1 node scripts/federated-search.test.mjs`
  // prints the three shapes exactly as the page renders them (for the fix report).
  if (process.env.PRINT_SKIP_COPY === '1') {
    const anchor = '2026-12-01T00:00:09.000000+00:00';
    for (const window of [
      { host: 'mac-a', fromT: null, toT: null },
      { host: 'mac-a', fromT: null, toT: anchor },
      { host: 'mac-a', fromT: anchor, toT: null },
    ]) {
      console.log(`COPY ${JSON.stringify(window)} => ${skipWindowText(window)}`);
    }
  }
});

/* --------------------------------------------- 3. accumulate de-dupes by id */

test('accumulate folds a repeated identity and unions hostIds', () => {
  const order = ['mac-a', 'mac-b'];
  const at = micro(T(3));
  const p1 = {
    order: 'recent',
    items: [{ ...hit('ses_1', 'msg_x', at), hostIds: ['mac-a'] }],
    hasMore: true,
    cursor: 'c1',
    partial: false,
    unanswered: [],
    duplicatesSuppressed: 0,
    seenDropped: 0,
    hosts: [
      { hostId: 'mac-a', status: 'ok', count: 1, pageable: true },
      { hostId: 'mac-b', status: 'ok', count: 1, pageable: true },
    ],
  };
  const p2 = {
    order: 'recent',
    items: [{ ...hit('ses_1', 'msg_x', at), hostIds: ['mac-b'] }],
    hasMore: false,
    cursor: null,
    partial: false,
    unanswered: [],
    duplicatesSuppressed: 2,
    seenDropped: 0,
    hosts: [
      { hostId: 'mac-a', status: 'ok', count: 0, pageable: true },
      { hostId: 'mac-b', status: 'ok', count: 1, pageable: true },
    ],
  };
  let view = accumulateFederatedPage(emptyFederatedView('deploy', order), p1, order);
  view = accumulateFederatedPage(view, p2, order);
  assert.equal(view.items.length, 1, 'same (sessionId, messageId) stays one row');
  assert.deepEqual(view.items[0].hostIds.sort(), ['mac-a', 'mac-b'], 'hostIds unioned');
  assert.equal(view.items[0].hostCount, 2);
  assert.equal(view.pages, 2);

  // duplicates notice only when there is something to say, and it is words, not a bare number.
  const notice = duplicateNotice(view);
  assert.ok(notice && /2|重复|repeat/.test(notice));
  assert.equal(duplicateNotice(emptyFederatedView('q', order)), null, 'nothing suppressed → no line');
});

/* ------------------------------------------------ 4. zh / en copy are paired */

test('status and skipped copy exist in both languages', () => {
  setLang('zh');
  assert.equal(hostStatusText({ hostId: 'h', status: 'timeout' }), '超时');
  assert.match(skipWindowText({ host: 'h', fromT: 'A', toT: 'B' }), /h/);

  setLang('en');
  assert.equal(hostStatusText({ hostId: 'h', status: 'timeout' }), 'Timed out');
  assert.match(skipWindowText({ host: 'h', fromT: 'A', toT: 'B' }), /not "no results"/);
  assert.match(hostStatusText({ hostId: 'h', status: 'ok', degraded: true, degradedReason: 'short_query' }), /short query/);
  setLang('zh');
});

/* ------------------- 5. a both-ends-null window is "whole range", never a no-op */

test('both ends null says the whole range is missing, not 「最新 到 最新」', () => {
  // T689 §25.9.1: a terminal host that never contributed an anchor reports
  // `{from: null, to: null}`. Both ends are *unknown*, so the range template
  // would collapse to 「最新 到 最新」 — a zero-width gap that reads like
  // "nothing is missing". That is the misreading this test forbids.
  setLang('zh');
  const allZh = skipWindowText({ host: 'mac-a', fromT: null, toT: null });
  assert.match(allZh, /mac-a/);
  assert.match(allZh, /整段结果都缺失/, 'says the whole history is missing');
  assert.doesNotMatch(allZh, /最新/, 'never mentions 「最新」 at all');
  assert.doesNotMatch(allZh, /到.*之间/, 'never uses the between-range template');
  assert.match(allZh, /不是「没有结果」/, 'missing ≠ empty stays spelled out');

  // One end known: the existing semantics are untouched.
  const toNewest = skipWindowText({ host: 'mac-a', fromT: null, toT: '2026-12-01T00:00:00.000000+00:00' });
  assert.match(toNewest, /在 最新 到 2026-12-01T00:00:00\.000000\+00:00 之间/, 'from unknown → 「最新 → anchor」');
  const fromNewest = skipWindowText({ host: 'mac-a', fromT: '2026-12-01T00:00:09.000000+00:00', toT: null });
  assert.match(fromNewest, /在 2026-12-01T00:00:09\.000000\+00:00 到 最新 之间/, 'to unknown → 「anchor → 最新」');

  setLang('en');
  const allEn = skipWindowText({ host: 'mac-a', fromT: null, toT: null });
  assert.match(allEn, /all results from mac-a are missing/);
  assert.doesNotMatch(allEn, /the newest and the newest/, 'no zero-width range in English either');
  assert.match(allEn, /not "no results"/, 'missing ≠ empty in English');

  const oneEn = skipWindowText({ host: 'mac-a', fromT: null, toT: 'T1' });
  assert.match(oneEn, /between the newest and T1/, 'one end known still reads as a range');
  setLang('zh');
});

/* ======================================================================
 * T686 — 侧栏入口（≥2 台）+ 按 host 打开（同一 id 不同 host 不串台）
 * ====================================================================== */

/** `NiniClient.snapshot` 的最小假实现：只记录被谁调、返回哪一版正文。 */
class FakeSessionClient {
  constructor(hostId, body) {
    this.hostId = hostId;
    this.body = body;
    this.calls = [];
    this.failWith = null;
  }

  async snapshot(sessionId, options) {
    this.calls.push({ sessionId, options });
    if (this.failWith) throw this.failWith;
    return {
      session: { id: sessionId, title: `${this.hostId} · ${sessionId}`, cwd: null, model: null, status: 'idle', created_at: micro(T(1)), updated_at: micro(T(2)) },
      messages: [
        { id: `${this.hostId}-m1`, session: sessionId, role: 'user', created_at: micro(T(1)), parts: [{ id: 'p1', message_id: `${this.hostId}-m1`, type: 'text', text: this.body }] },
      ],
      last_seq: 3,
    };
  }
}

/** 只声明 `searchRecent` 的假主机：用来证明「没有 snapshot 就不打开」。 */
class SearchOnlyClient {
  constructor(hostId) {
    this.hostId = hostId;
    this.calls = [];
  }

  async searchRecent(params) {
    this.calls.push(params);
    return { order: 'recent', items: [], hasMore: false, next: null, degraded: false, partial: false };
  }
}

test('T686 ①: the sidebar entry needs ≥2 hosts; 0/1 host adds no DOM node at all', () => {
  assert.equal(FEDERATED_ENTRY_MIN_HOSTS, 2);
  for (const count of [0, 1, -1, 0.9, Number.NaN, Number.POSITIVE_INFINITY * 0]) {
    assert.equal(
      showsFederatedSidebarEntry(count),
      false,
      `hosts=${String(count)} must not render the entry`,
    );
  }
  for (const count of [2, 3, 8]) {
    assert.equal(showsFederatedSidebarEntry(count), true, `hosts=${count} renders the entry`);
  }

  // 源码级钉「0 个新节点」：入口必须是**条件挂载**（`{showFederatedSearch && …}`），
  // 不是 `display:none`（隐藏的节点也算新增 DOM）。整个 SessionList 只此一处。
  const source = readFileSync(path.join(webDir, 'src/components/SessionList.tsx'), 'utf8');
  assert.match(source, /const showFederatedSearch = showsFederatedSidebarEntry\(hostCount\);/);
  assert.match(source, /\{showFederatedSearch && \(/, 'entry is conditionally mounted');
  assert.equal(
    (source.match(/data-testid="session-federated-search"/g) ?? []).length,
    1,
    'exactly one mount point for the entry',
  );
  // 条数从 boot 安全的 `hostsStorage` 来；侧栏里**一个字都不能**碰 `hosts.ts`
  // （静态或动态 import 都会让注册表模块进 boot，ADR §6.1 M-3）。
  assert.match(source, /countStoredHosts\(raw\)/, 'the count is read from the boot-safe helper');
  assert.doesNotMatch(source, /lib\/hosts['"]/, 'SessionList never imports the registry module');
});

test('T686 ①: the boot-safe host count reads the envelope, never the secrets', () => {
  assert.equal(HOSTS_STORAGE_KEY, 'nini.web.hosts');
  assert.equal(HOSTS_CLIENT_STORAGE_KEY, 'nini.web.hosts.client');
  assert.equal(hostsStorageKey(null), HOSTS_STORAGE_KEY);
  assert.equal(hostsStorageKey('client'), HOSTS_CLIENT_STORAGE_KEY);

  const entry = (hostId) => ({
    hostId,
    userId: `u_${hostId}`,
    label: hostId,
    config: { mode: 'direct', baseUrl: 'http://127.0.0.1:4096' },
  });
  const envelope = (hosts) => JSON.stringify({ v: 1, hosts });

  assert.equal(countStoredHosts(null), 0);
  assert.equal(countStoredHosts(''), 0);
  assert.equal(countStoredHosts('not json'), 0);
  assert.equal(countStoredHosts(JSON.stringify({ v: 2, hosts: [entry('a'), entry('b')] })), 0, 'unknown version → 0');
  assert.equal(countStoredHosts(JSON.stringify([entry('a')])), 0, 'array → 0');
  assert.equal(countStoredHosts(envelope([])), 0);
  assert.equal(countStoredHosts(envelope([entry('a')])), 1);
  assert.equal(countStoredHosts(envelope([entry('a'), entry('b')])), 2);
  // 坏条目不计（形状与 `parseStoredEntry` 的必要字段同一套）。
  assert.equal(countStoredHosts(envelope([entry('a'), { hostId: 'b' }, null, 3])), 1);
  assert.equal(
    countStoredHosts(envelope([{ ...entry('a'), config: { mode: 'socket' } }])),
    0,
    'a config without a direct/relay mode is not a host',
  );
  // 数量与条目内容无关：不带秘密也算（入口先出现，/search 页再按缺秘密丢弃并提示）。
  assert.equal(
    countStoredHosts(envelope([{ ...entry('a'), persist: 'session' }, entry('b')])),
    2,
  );
});

test('T686 ②: a row picks its own host — current connection first, then display order', () => {
  // 当前连接在这一行里 ⇒ 就地（R3-3）。
  assert.equal(hitHostId({ hostIds: ['mac-a', 'mac-b'] }, { currentHostId: 'mac-a', hostOrder: ['mac-a', 'mac-b'] }), 'mac-a');
  // 只有别的机器 ⇒ 按展示顺序取这一行里最靠前的那台。
  assert.equal(hitHostId({ hostIds: ['mac-b', 'mac-c'] }, { currentHostId: 'mac-a', hostOrder: ['mac-a', 'mac-c', 'mac-b'] }), 'mac-c');
  // 没有 hostOrder 时按 hostIds 自己的顺序（仍然只来自这一行）。
  assert.equal(hitHostId({ hostIds: ['mac-b', 'mac-c'] }, { currentHostId: 'mac-a' }), 'mac-b');
  // 当前连接不可表达（老 daemon）：不能假装命中当前连接。
  assert.equal(hitHostId({ hostIds: ['mac-b'] }, { currentHostId: null }), 'mac-b');
  // 坏行 / 老数据：null，调用方必须报错而不是猜一台。
  assert.equal(hitHostId({}), null);
  assert.equal(hitHostId({ hostIds: [] }), null);
  assert.equal(hitHostId({ hostIds: ['', null, 3] }), null, 'non-string ids are dropped');
  assert.deepEqual(hitHostIds({ hostIds: ['a', 'a', 'b'] }), ['a', 'b'], 'ids are de-duped, order kept');
});

test('T686 ③: same session id on two hosts opens each on its own client (no cross-talk)', async () => {
  const alpha = new FakeSessionClient('mac-a', 'alpha-only body');
  const beta = new FakeSessionClient('mac-b', 'beta-only body');
  const hosts = [
    { hostId: 'mac-a', client: alpha },
    { hostId: 'mac-b', client: beta },
  ];
  const opened = [];
  const openLocal = (sessionId) => opened.push(sessionId);
  // 当前连接是第三台：两条结果都不是当前连接，都要走「那台主机自己的 client」。
  const base = { currentHostId: 'mac-current', hostOrder: ['mac-current', 'mac-a', 'mac-b'], hosts, openLocal };

  const fromA = await openFederatedHit({ ...base, hit: { sessionId: 'ses_same', hostIds: ['mac-a'] } });
  const fromB = await openFederatedHit({ ...base, hit: { sessionId: 'ses_same', hostIds: ['mac-b'] } });

  assert.equal(fromA.kind, 'preview');
  assert.equal(fromA.hostId, 'mac-a');
  assert.equal(fromB.kind, 'preview');
  assert.equal(fromB.hostId, 'mac-b');
  assert.notEqual(fromA.preview.messages[0].text, fromB.preview.messages[0].text, 'different bodies');
  assert.equal(fromA.preview.messages[0].text, 'alpha-only body');
  assert.equal(fromB.preview.messages[0].text, 'beta-only body');
  assert.deepEqual(alpha.calls.map((call) => call.sessionId), ['ses_same']);
  assert.deepEqual(beta.calls.map((call) => call.sessionId), ['ses_same']);
  assert.deepEqual(opened, [], 'a foreign row never goes through the global selectSession');
});

test('T686 ②: the current host opens locally and touches no registry client', async () => {
  const alpha = new FakeSessionClient('mac-a', 'alpha body');
  const beta = new FakeSessionClient('mac-b', 'beta body');
  const opened = [];
  const outcome = await openFederatedHit({
    hit: { sessionId: 'ses_shared', hostIds: ['mac-a', 'mac-b'] },
    currentHostId: 'mac-a',
    hostOrder: ['mac-a', 'mac-b'],
    hosts: [{ hostId: 'mac-a', client: alpha }, { hostId: 'mac-b', client: beta }],
    openLocal: (sessionId) => opened.push(sessionId),
  });
  assert.equal(outcome.kind, 'local');
  assert.deepEqual(opened, ['ses_shared']);
  assert.equal(alpha.calls.length, 0, 'the current connection is already open — no second read');
  assert.equal(beta.calls.length, 0, 'the other host is not asked for a row the current one also has');
});

test('T686: a row whose host is gone never falls back to the global connection', async () => {
  const opened = [];
  const hosts = [{ hostId: 'mac-a', client: new FakeSessionClient('mac-a', 'body') }];

  const missing = await openFederatedHit({
    hit: { sessionId: 'ses_x', hostIds: ['mac-gone'] },
    currentHostId: 'mac-a',
    hostOrder: ['mac-a', 'mac-gone'],
    hosts,
    openLocal: (sessionId) => opened.push(sessionId),
  });
  assert.equal(missing.kind, 'missing-host');
  assert.equal(missing.hostId, 'mac-gone');
  assert.deepEqual(opened, [], '「找不到那台」不是「用当前这台打开」');

  const noHost = await openFederatedHit({
    hit: { sessionId: 'ses_y' },
    currentHostId: 'mac-a',
    hosts,
    openLocal: (sessionId) => opened.push(sessionId),
  });
  assert.equal(noHost.kind, 'no-host');
  assert.deepEqual(opened, []);

  // client 存在但没有 snapshot（比如只声明了 search.recent 的旧客户端）⇒ 同样是 missing-host。
  const searchOnly = await openFederatedHit({
    hit: { sessionId: 'ses_z', hostIds: ['mac-a2'] },
    currentHostId: 'mac-a',
    hosts: [{ hostId: 'mac-a2', client: new SearchOnlyClient('mac-a2') }],
    openLocal: (sessionId) => opened.push(sessionId),
  });
  assert.equal(searchOnly.kind, 'missing-host');
  assert.deepEqual(opened, []);
});

test('T686: a failing snapshot is reported with its host, never swallowed', async () => {
  const alpha = new FakeSessionClient('mac-a', 'x');
  alpha.failWith = new NiniApiError(404, 'not_found', 'no such session');
  const outcome = await openFederatedHit({
    hit: { sessionId: 'ses_x', hostIds: ['mac-a'] },
    currentHostId: 'mac-current',
    hosts: [{ hostId: 'mac-a', client: alpha }],
    openLocal: () => assert.fail('must not open locally'),
  });
  assert.equal(outcome.kind, 'failed');
  assert.equal(outcome.hostId, 'mac-a');
  assert.match(outcome.reason, /not found|no such session/i);
});

test('T686 preview: only text parts, last N messages, clipped — sort/dedupe untouched', () => {
  const message = (index, parts) => ({
    id: `m${index}`,
    session: 'ses_p',
    role: index % 2 === 0 ? 'user' : 'assistant',
    created_at: micro(T(index)),
    parts,
  });
  const snapshot = {
    session: { id: 'ses_p', title: 'Preview demo', cwd: null, model: null, status: 'idle', created_at: micro(T(0)), updated_at: micro(T(0)) },
    messages: [
      message(1, [{ id: 'p1', type: 'text', text: '  first   message ' }]),
      message(2, [{ id: 'p2', type: 'reasoning', text: 'internal thinking' }]),
      message(3, [{ id: 'p3', type: 'tool', tool: 'bash' }, { id: 'p3b', type: 'text', text: 'second message' }]),
      message(4, [{ id: 'p4', type: 'text', text: 'x'.repeat(400) }]),
    ],
    last_seq: 9,
  };
  const preview = previewFromSnapshot(snapshot, 3);
  assert.equal(preview.sessionId, 'ses_p');
  assert.equal(preview.title, 'Preview demo');
  assert.deepEqual(
    preview.messages.map((m) => m.role),
    ['assistant', 'assistant', 'user'],
    'reasoning-only message dropped, last 3 text messages kept',
  );
  assert.equal(preview.messages[0].text, 'first message', 'whitespace squashed');
  assert.equal(preview.messages[1].text, 'second message', 'tool part skipped, text part kept');
  assert.ok(preview.messages[2].text.length <= 240, 'long text clipped');
  assert.match(preview.messages[2].text, /…$/);

  assert.equal(previewFromSnapshot(null), null);
  assert.equal(previewFromSnapshot({ session: null, messages: [] }), null);
  // 没有 title 时用 id（不给空标题）。
  const untitled = previewFromSnapshot({ session: { id: 'ses_u', title: '' }, messages: [] });
  assert.equal(untitled.title, 'ses_u');
  assert.deepEqual(untitled.messages, []);
});

test('T686 copy: sidebar entry and the open-preview lines exist in both languages', () => {
  setLang('zh');
  assert.match(i18n.t('search.federated.sidebarEntry', { count: 2 }), /2 台/);
  assert.match(i18n.t('search.federated.open.from', { host: 'mac-b' }), /mac-b/);
  assert.match(i18n.t('search.federated.open.readonly'), /只读/);
  assert.match(i18n.t('search.federated.open.failed', { host: 'mac-b', reason: 'boom' }), /mac-b.*boom/);

  setLang('en');
  assert.match(i18n.t('search.federated.sidebarEntry', { count: 2 }), /\(2\)/);
  assert.match(i18n.t('search.federated.open.from', { host: 'mac-b' }), /mac-b/);
  assert.match(i18n.t('search.federated.open.readonly'), /Read-only/);
  setLang('zh');
});
