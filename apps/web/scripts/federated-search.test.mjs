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
