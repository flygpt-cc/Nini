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
  switchTo,
  composerDraft,
} = openLayer;
const { countStoredHosts, hostsStorageKey, HOSTS_STORAGE_KEY, HOSTS_CLIENT_STORAGE_KEY } =
  storageLayer;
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
  assert.deepEqual(
    hosts.map((h) => h.hostId),
    ['mac-a', 'mac-b'],
  );
  assert.equal(typeof hosts[0].client.searchRecent, 'function');
});

/* ---------------------------- 2. real fan-out: merge order + "2 台" + status */

test('two real hosts: merged order, shared row once with hostCount 2, per-host status', async () => {
  const sharedAt = micro(T(9));
  const a = new FakeHost(
    'mac-a',
    [
      hit('ses_1', 'msg_shared', sharedAt),
      hit('ses_a', 'msg_a2', micro(T(7))),
      hit('ses_a', 'msg_a3', micro(T(5))),
    ],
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
  const page2 = await runFederatedPage(specs, 'deploy', {
    limit: 2,
    budgetMs: 5000,
    cursor: page1.cursor,
  });
  view = accumulateFederatedPage(view, page2, order);

  assert.equal(view.partial, true, 'a host that did not answer makes the answer partial');
  assert.equal(view.statuses['mac-b'].status, 'timeout', 'latest status per host');
  assert.deepEqual(
    view.items.map((item) => item.messageId),
    ['msg_shared', 'msg_a2', 'msg_a3'],
  );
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
  const specsB = [
    specOf(new FakeHost('mac-a', [hit('ses_1', 'msg_1', micro(T(9)))])),
    { hostId: 'mac-c', client: oldDaemon },
  ];
  const orderB = specsB.map((spec) => spec.hostId);
  const pageB = await runFederatedPage(specsB, 'deploy', { limit: 5, budgetMs: 5000 });
  const viewB = accumulateFederatedPage(emptyFederatedView('deploy', orderB), pageB, orderB);
  const ranged = viewB.skipped.find((window) => window.host === 'mac-c');
  assert.ok(ranged);
  assert.equal(ranged.fromT, null, 'the host never answered, so the newer end is unknown');
  assert.equal(ranged.toT, micro(T(9)), 'the page cut is the older end');

  setLang('zh');
  const zhRanged = skipWindowText(ranged);
  assert.match(
    zhRanged,
    /在 最新 到 2026-12-01T00:00:09\.000000\+00:00 之间/,
    'one unknown end still reads as a range',
  );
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
  assert.equal(
    duplicateNotice(emptyFederatedView('q', order)),
    null,
    'nothing suppressed → no line',
  );
});

/* ------------------------------------------------ 4. zh / en copy are paired */

test('status and skipped copy exist in both languages', () => {
  setLang('zh');
  assert.equal(hostStatusText({ hostId: 'h', status: 'timeout' }), '超时');
  assert.match(skipWindowText({ host: 'h', fromT: 'A', toT: 'B' }), /h/);

  setLang('en');
  assert.equal(hostStatusText({ hostId: 'h', status: 'timeout' }), 'Timed out');
  assert.match(skipWindowText({ host: 'h', fromT: 'A', toT: 'B' }), /not "no results"/);
  assert.match(
    hostStatusText({ hostId: 'h', status: 'ok', degraded: true, degradedReason: 'short_query' }),
    /short query/,
  );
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
  const toNewest = skipWindowText({
    host: 'mac-a',
    fromT: null,
    toT: '2026-12-01T00:00:00.000000+00:00',
  });
  assert.match(
    toNewest,
    /在 最新 到 2026-12-01T00:00:00\.000000\+00:00 之间/,
    'from unknown → 「最新 → anchor」',
  );
  const fromNewest = skipWindowText({
    host: 'mac-a',
    fromT: '2026-12-01T00:00:09.000000+00:00',
    toT: null,
  });
  assert.match(
    fromNewest,
    /在 2026-12-01T00:00:09\.000000\+00:00 到 最新 之间/,
    'to unknown → 「anchor → 最新」',
  );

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
 * T686 / T731 — 侧栏入口（≥2 台）+ 按 host 打开
 *   T731 起非当前主机的行 = 「显式切连接 + 续聊」，不再给只读预览。
 * ====================================================================== */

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
  assert.equal(
    countStoredHosts(JSON.stringify({ v: 2, hosts: [entry('a'), entry('b')] })),
    0,
    'unknown version → 0',
  );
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
  assert.equal(countStoredHosts(envelope([{ ...entry('a'), persist: 'session' }, entry('b')])), 2);
});

test('T686 ②: a row picks its own host — current connection first, then display order', () => {
  // 当前连接在这一行里 ⇒ 就地（R3-3）。
  assert.equal(
    hitHostId(
      { hostIds: ['mac-a', 'mac-b'] },
      { currentHostId: 'mac-a', hostOrder: ['mac-a', 'mac-b'] },
    ),
    'mac-a',
  );
  // 只有别的机器 ⇒ 按展示顺序取这一行里最靠前的那台。
  assert.equal(
    hitHostId(
      { hostIds: ['mac-b', 'mac-c'] },
      { currentHostId: 'mac-a', hostOrder: ['mac-a', 'mac-c', 'mac-b'] },
    ),
    'mac-c',
  );
  // 没有 hostOrder 时按 hostIds 自己的顺序（仍然只来自这一行）。
  assert.equal(hitHostId({ hostIds: ['mac-b', 'mac-c'] }, { currentHostId: 'mac-a' }), 'mac-b');
  // 当前连接不可表达（老 daemon）：不能假装命中当前连接。
  assert.equal(hitHostId({ hostIds: ['mac-b'] }, { currentHostId: null }), 'mac-b');
  // 坏行 / 老数据：null，调用方必须报错而不是猜一台。
  assert.equal(hitHostId({}), null);
  assert.equal(hitHostId({ hostIds: [] }), null);
  assert.equal(hitHostId({ hostIds: ['', null, 3] }), null, 'non-string ids are dropped');
  assert.deepEqual(
    hitHostIds({ hostIds: ['a', 'a', 'b'] }),
    ['a', 'b'],
    'ids are de-duped, order kept',
  );
});

/** 一条假连接：记录每次换到了哪台、当下打开的是哪条会话。 */
class FakeConnection {
  constructor(initialHostId = 'mac-current', initialSessionId = 'ses_current') {
    this.hostId = initialHostId;
    this.activeSessionId = initialSessionId;
    this.pendingSessionId = null;
    this.status = 'connected';
    this.error = undefined;
    this.connects = [];
    /** 目标 config → 假装的落点（默认「就是那台」）。 */
    this.landOn = new Map();
    /** 目标 config → 抛错（模拟网络失败）。 */
    this.failOn = new Map();
  }

  /** `connect` 注入项。 */
  async connect(config) {
    this.connects.push(config);
    const fail = this.failOn.get(config);
    if (fail) {
      this.status = 'error';
      this.error = fail;
      throw fail;
    }
    const landing = this.landOn.get(config);
    if (landing === 'error') {
      // `connectLive` 不抛：失败只落在 store 的 status/error 上。
      this.status = 'error';
      this.error = 'connect refused';
      return;
    }
    this.hostId = landing ?? config.hostId ?? this.hostId;
    this.status = 'connected';
    this.error = undefined;
    this.activeSessionId = `${this.hostId}-first`;
  }

  async openSession(sessionId) {
    this.activeSessionId = sessionId;
  }

  read() {
    return {
      status: this.status,
      hostId: this.hostId,
      activeSessionId: this.activeSessionId,
      pendingSessionId: this.pendingSessionId,
      error: this.error,
    };
  }
}

const direct = (port) => ({
  mode: 'direct',
  baseUrl: `http://127.0.0.1:${port}`,
  token: `t${port}`,
});

test('T731 ①: switching is a real connect to that row’s host, then that session is open', async () => {
  const conn = new FakeConnection('mac-current', 'ses_on_current');
  const config = { ...direct(7002), hostId: 'mac-b' };
  const switched = [];
  const outcome = await switchTo({
    hostId: 'mac-b',
    hostLabel: 'stub-b',
    sessionId: 'ses_same',
    config,
    connect: (next) => conn.connect(next),
    openSession: (id) => conn.openSession(id),
    readConnection: () => conn.read(),
    markSwitching: (label) => switched.push(label),
  });

  assert.equal(outcome.kind, 'switched');
  assert.deepEqual(conn.connects, [config], 'one connect, with **that row’s** config');
  assert.equal(conn.hostId, 'mac-b');
  assert.equal(conn.activeSessionId, 'ses_same', 'the row the user clicked is the open session');
  assert.deepEqual(switched, ['stub-b', null], '「正在切换到 stub-b」被摆上，又一定被清掉');
});

test('T731 ②: a running turn / an unsent draft asks first — no answer means no switch', async () => {
  const conn = new FakeConnection();
  const base = {
    hostId: 'mac-b',
    sessionId: 'ses_same',
    config: { ...direct(7003), hostId: 'mac-b' },
    connect: (next) => conn.connect(next),
    openSession: (id) => conn.openSession(id),
    readConnection: () => conn.read(),
  };

  // 回合在跑：没有确认通道 ⇒ 一个连接都不许建（宁可不动）。
  const running = await switchTo({ ...base, pending: { running: true } });
  assert.equal(running.kind, 'cancelled');
  assert.equal(running.risk, 'running');
  assert.deepEqual(conn.connects, []);

  // 草稿：同样先问；用户说「不」⇒ 不切。
  const asked = [];
  const draft = await switchTo({
    ...base,
    pending: { draft: '还没发出去的话' },
    confirm: (risk, context) => {
      asked.push({ risk, host: context.hostLabel ?? context.hostId });
      return false;
    },
  });
  assert.equal(draft.kind, 'cancelled');
  assert.equal(draft.risk, 'draft');
  assert.deepEqual(asked, [{ risk: 'draft', host: 'mac-b' }]);
  assert.deepEqual(conn.connects, []);

  // 用户说「是」⇒ 照常切；空白草稿不算草稿（不会白问一遍）。
  const confirmed = await switchTo({
    ...base,
    pending: { draft: '   ' },
    confirm: () => assert.fail('blank draft must not ask'),
  });
  assert.equal(confirmed.kind, 'switched');

  // 回合优先于草稿：两者都有时讲回合（断事件流比丢一行字更危险）。
  const both = await switchTo({
    ...base,
    pending: { running: true, draft: 'x' },
    confirm: () => false,
  });
  assert.equal(both.risk, 'running');
});

test('T731 ③: a failed switch returns to the previous connection — never half-switched', async () => {
  const conn = new FakeConnection('mac-a', 'ses_on_a');
  const target = { ...direct(7004), hostId: 'mac-b' };
  const previous = { ...direct(7001), hostId: 'mac-a' };
  conn.landOn.set(target, 'error');

  const outcome = await switchTo({
    hostId: 'mac-b',
    hostLabel: 'stub-b',
    sessionId: 'ses_same',
    config: target,
    previousHostId: 'mac-a',
    connect: (next) => conn.connect(next),
    openSession: (id) => conn.openSession(id),
    readConnection: () => conn.read(),
    rollback: () => conn.connect(previous),
  });

  assert.equal(outcome.kind, 'not-connected');
  assert.equal(outcome.rolledBack, true);
  assert.match(outcome.reason, /connect refused/);
  assert.deepEqual(conn.connects, [target, previous], 'target first, original connection second');
  assert.equal(conn.status, 'connected', 'not left in status:error with no transport');
  assert.equal(conn.hostId, 'mac-a');

  // 连「落到了别的主机」也算失败：identity 对不上就不是那台，必须回退。
  const conn2 = new FakeConnection('mac-a', 'ses_on_a');
  conn2.landOn.set(target, 'mac-other');
  const wrongHost = await switchTo({
    hostId: 'mac-b',
    sessionId: 'ses_same',
    config: target,
    previousHostId: 'mac-a',
    connect: (next) => conn2.connect(next),
    openSession: (id) => conn2.openSession(id),
    readConnection: () => conn2.read(),
    rollback: () => conn2.connect(previous),
  });
  assert.equal(wrongHost.kind, 'not-connected');
  assert.match(wrongHost.reason, /^host:mac-other$/);
  assert.equal(wrongHost.rolledBack, true);

  // 没有回退通道 ⇒ 照实说「没能回到原来的连接」，不谎报 rolledBack。
  const conn3 = new FakeConnection();
  conn3.landOn.set(target, 'error');
  const detached = await switchTo({
    hostId: 'mac-b',
    sessionId: 'ses_same',
    config: target,
    connect: (next) => conn3.connect(next),
    openSession: (id) => conn3.openSession(id),
    readConnection: () => conn3.read(),
  });
  assert.equal(detached.kind, 'not-connected');
  assert.equal(detached.rolledBack, false);
});

test('T731 ④: switched but the session is not in that host’s list — reported, not faked', async () => {
  const conn = new FakeConnection('mac-a', 'ses_on_a');
  const outcome = await switchTo({
    hostId: 'mac-b',
    sessionId: 'ses_gone',
    config: { ...direct(7005), hostId: 'mac-b' },
    connect: (next) => conn.connect(next),
    // 目标主机的首屏里没有这条：`selectSession` 会早退（P0 的 `!sessions[id]`）。
    openSession: () => undefined,
    readConnection: () => conn.read(),
  });
  assert.equal(outcome.kind, 'session-missing');
  assert.equal(conn.hostId, 'mac-b', 'the connection itself did switch');
});

test('T731: 延迟切换（pendingSessionId）也算「打开了」，不误报 session-missing', async () => {
  const conn = new FakeConnection('mac-a', 'ses_on_a');
  const outcome = await switchTo({
    hostId: 'mac-b',
    sessionId: 'ses_same',
    config: { ...direct(7006), hostId: 'mac-b' },
    connect: (next) => conn.connect(next),
    openSession: () => {
      // store 的 B3 分支：先点高亮，正文稍后由本地读补上。
      conn.pendingSessionId = 'ses_same';
    },
    readConnection: () => conn.read(),
  });
  assert.equal(outcome.kind, 'switched');
});

test('T731: 本地层先拆、再连新主机（顺序不可换）', async () => {
  const order = [];
  const conn = new FakeConnection('mac-a', 'ses_on_a');
  const outcome = await switchTo({
    hostId: 'mac-b',
    sessionId: 'ses_same',
    config: { ...direct(7007), hostId: 'mac-b' },
    prepare: () => {
      order.push('prepare');
      // 拆分失败也不能把切换当失败：本地层只是缓存，网络读才是真相。
      if (order.length === 99) throw new Error('never');
    },
    connect: async (next) => {
      order.push('connect');
      return conn.connect(next);
    },
    openSession: (id) => conn.openSession(id),
    readConnection: () => conn.read(),
  });
  assert.equal(outcome.kind, 'switched');
  assert.deepEqual(order, ['prepare', 'connect'], '本地层必须先拆，再连新主机');

  // 拆的时候抛了也不拦切换（这里用一个会抛的 prepare 再跑一遍）。
  const conn2 = new FakeConnection('mac-a', 'ses_on_a');
  const outcome2 = await switchTo({
    hostId: 'mac-b',
    sessionId: 'ses_same',
    config: { ...direct(7008), hostId: 'mac-b' },
    prepare: () => {
      throw new Error('local layer busy');
    },
    connect: (next) => conn2.connect(next),
    openSession: (id) => conn2.openSession(id),
    readConnection: () => conn2.read(),
  });
  assert.equal(outcome2.kind, 'switched');
});

test('T731: the draft probe reads the composer, and an absent composer means no draft', () => {
  // `/search` 上 composer 未挂载 ⇒ 空串（「没有草稿」的实话）。
  assert.equal(composerDraft(null), '');
  assert.equal(composerDraft({ querySelector: () => null }), '');
  assert.equal(
    composerDraft({
      querySelector: (selector) =>
        selector === '.composer textarea' ? { value: ' 半个句子' } : null,
    }),
    ' 半个句子',
  );
  assert.equal(
    composerDraft({ querySelector: () => ({ value: 42 }) }),
    '',
    'non-string value is no draft',
  );
});

test('T731: same session id, two hosts — each row points at its own machine (no cross-talk)', () => {
  const hostOrder = ['mac-current', 'mac-a', 'mac-b'];
  assert.equal(
    hitHostId({ hostIds: ['mac-a'] }, { currentHostId: 'mac-current', hostOrder }),
    'mac-a',
  );
  assert.equal(
    hitHostId({ hostIds: ['mac-b'] }, { currentHostId: 'mac-current', hostOrder }),
    'mac-b',
  );
  // 一行同时命中两台且当前连接不在里面：按展示顺序取第一台，绝不取「最后一台」。
  assert.equal(
    hitHostId({ hostIds: ['mac-b', 'mac-a'] }, { currentHostId: 'mac-current', hostOrder }),
    'mac-a',
  );
});

test('T731 copy: switch confirmation and the switching boot label exist in both languages', () => {
  setLang('zh');
  assert.match(i18n.t('search.federated.switch.title', { host: 'stub-b' }), /切换到 stub-b/);
  assert.match(i18n.t('search.federated.switch.running'), /回合在运行/);
  assert.match(i18n.t('search.federated.switch.draft'), /草稿/);
  assert.match(i18n.t('search.federated.switch.proceed'), /仍然切换/);
  assert.match(
    i18n.t('search.federated.switch.failed', { host: 'stub-b', reason: 'boom' }),
    /stub-b.*boom.*回到原来的连接/,
  );
  assert.match(
    i18n.t('search.federated.switch.failedDetached', { host: 'stub-b', reason: 'boom' }),
    /重新连接/,
  );
  assert.match(i18n.t('app.switching', { host: 'stub-b' }), /正在切换到 stub-b/);

  setLang('en');
  assert.match(i18n.t('search.federated.switch.title', { host: 'stub-b' }), /Switch to stub-b/);
  assert.match(i18n.t('search.federated.switch.running'), /turn is still running/);
  assert.match(i18n.t('search.federated.switch.draft'), /unsent draft/);
  assert.match(i18n.t('search.federated.switch.proceed'), /Switch anyway/);
  assert.match(i18n.t('app.switching', { host: 'stub-b' }), /Switching to stub-b/);
  setLang('zh');
});
