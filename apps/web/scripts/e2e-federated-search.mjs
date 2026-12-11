#!/usr/bin/env node
/**
 * T681 阶段 C — Web 联邦搜索页（多 host）端到端验收。
 *
 *   node apps/web/scripts/e2e-federated-search.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-federated-search.mjs   # 复用 dist/
 *
 * 壳说明：Web 目前没有多 host 数据源，所以用**注入**的主机清单驱动（`window.__nini`
 * 暴露的 store → `setFederatedHosts`）。两台「主机」是**同源**的两个 stub 端点
 * （`/api/search/recent` 与 `/b/api/search/recent`），因此不涉及 CORS，也不用真起
 * 两个端口——但走的仍是**真的** `federatedSearch` 与真的 `NiniClient`。
 *
 * 场景：
 *   A. 多台首页：合并顺序正确；同一条消息两台都命中 → 只一行且标「2 台」；
 *      mac-a 标降级（short_query），mac-b 正常；截图。
 *   B. 点「加载更多」→ 第 2 页 mac-b 超时：状态 `timeout`、空窗文案指向 mac-b 与时间段、
 *      `partial` 提示出现。
 *   C. 单台零变化：默认（无注入主机）的 `/` 上，新增 `federated-*` 节点一个都不存在
 *      —— DOM 结构对照；截图。
 *   D. 390 窄屏：`/search` 是详情视图，顶栏/底栏都不渲染（T661 的壳）；截图。
 *
 * 退出码 0 当且仅当全部断言通过。
 */

import { mkdir, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWeb,
  captureFailure,
  clickExpression,
  connectCdp,
  createRunner,
  freePort,
  log,
  openPage,
  setterExpression,
  sleep,
  startChrome,
  startStaticServer,
  stopChrome,
} from './lib/e2e-harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const OUT = path.join(WEB_DIR, 'screenshots');

/* ----------------------------------------------------------------- stub data */

const BASE = Date.UTC(2026, 11, 1, 0, 0, 0);
/** `+00:00` with microseconds — what the daemon writes. */
const micro = (ms) => new Date(ms).toISOString().replace('Z', '000+00:00');

const SHARED_AT = micro(BASE + 1000 * 1000);
const SHARED = { sessionId: 'ses_1', messageId: 'msg_shared', snippet: 'deploy gateway on both hosts', score: 1, createdAt: SHARED_AT };

function rowsFor(prefix) {
  // 25 rows ⇒ limit 20 leaves hasMore true (so page 2 exists and mac-b can time out).
  const rows = [SHARED];
  for (let i = 1; i <= 24; i += 1) {
    const offset = prefix === 'b' ? 500 : 0; // interleave the two clocks, no exact ties
    rows.push({
      sessionId: `ses_${prefix}`,
      messageId: `msg_${prefix}_${String(i).padStart(2, '0')}`,
      snippet: `${prefix} result ${i}`,
      score: 1,
      createdAt: micro(BASE + (1000 - i) * 1000 + offset),
    });
  }
  return rows;
}

const ROWS_A = rowsFor('a');
const ROWS_B = rowsFor('b');

/** The daemon's keyset: newest first, `created_at < t OR (= t AND id > m)`. */
function pageFor(rows, url) {
  const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || '20'), 50));
  const beforeT = url.searchParams.get('beforeT');
  const beforeId = url.searchParams.get('beforeMessageId');
  const eligible = rows.filter(
    (row) =>
      beforeT === null ||
      row.createdAt < beforeT ||
      (row.createdAt === beforeT && row.messageId > (beforeId ?? '')),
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
    degraded: false,
    partial: false,
  };
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/**
 * Two stub daemons on the console's origin. `/api/search/recent` is mac-a (degraded
 * short_query, answers every page); `/b/api/search/recent` is mac-b, which answers
 * page 1 and then stalls on page 2 long enough for the client budget to lapse.
 */
async function handleRequest(req, res, url) {
  const pathname = url.pathname;
  // A query with no hit anywhere (`zzz…`): every answering host returns an empty
  // page, so the merge has no cut. Combined with mac-c (terminal, 404) this is the
  // `{from: null, to: null}` shape — "that host is missing entirely".
  if (url.searchParams.get('q')?.startsWith('zzz')) {
    if (pathname === '/api/search/recent' || pathname === '/b/api/search/recent') {
      json(res, 200, { order: 'recent', items: [], hasMore: false, next: null, degraded: false, partial: false });
      return true;
    }
  }
  if (req.method === 'GET' && pathname === '/api/search/recent') {
    const body = pageFor(ROWS_A, url);
    body.degraded = true;
    body.degradedReason = 'short_query';
    json(res, 200, body);
    return true;
  }
  if (req.method === 'GET' && pathname === '/b/api/search/recent') {
    const beforeT = url.searchParams.get('beforeT');
    if (beforeT) {
      // Page 2: outlast the component's 2500ms budget so the merge reports `timeout`.
      await sleep(3200);
    }
    json(res, 200, pageFor(ROWS_B, url));
    return true;
  }
  if (req.method === 'GET' && pathname === '/c/api/search/recent') {
    // T689 §25.9.1 — a *terminal* host that never contributes an anchor: this old
    // daemon has no `search.recent`, so it answers 404 → `unsupported`, and its
    // skipped window is `{from: null, to: null}` (the whole range is missing).
    json(res, 404, { error: { code: 'unsupported', message: 'no search.recent here' } });
    return true;
  }
  return false;
}

/* --------------------------------------------------------------------- utils */

async function screenshot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  await writeFile(path.join(OUT, name), Buffer.from(data, 'base64'));
  const bytes = Buffer.from(data, 'base64').length;
  log(`· 截图：screenshots/${name} (${bytes} bytes)`);
  return bytes;
}

async function setViewport(page, width, height, mobile) {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: mobile ? 2 : 1,
    mobile,
  });
  await page.send(
    'Emulation.setTouchEmulationEnabled',
    mobile ? { enabled: true, maxTouchPoints: 1 } : { enabled: false },
  );
}

const nodesOf = (page, selector, map) =>
  page.evaluate(
    `Array.from(document.querySelectorAll(${JSON.stringify(selector)})).map((el) => (${map})(el))`,
  );

/* ---------------------------------------------------------------------- main */

let chrome = null;
let server = null;
let cdp = null;
const runner = createRunner();

try {
  await mkdir(OUT, { recursive: true });
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  const port = await freePort();
  server = await startStaticServer({ port, distDir: DIST, handleRequest });
  const base = `http://127.0.0.1:${port}`;

  chrome = await startChrome();
  cdp = await connectCdp(chrome.wsUrl);
  const page = await openPage(cdp, 'about:blank');
  await setViewport(page, 1360, 900, false);

  // The multi-host list is injected (Web has no host registry yet). Stage D's real
  // source feeds the same `setFederatedHosts`; here we publish the seam global on
  // every new document, so each `/search` load picks it up.
  const injectedHosts = [
    { hostId: 'mac-a', baseUrl: base, token: 'e2e' },
    { hostId: 'mac-b', baseUrl: `${base}/b`, token: 'e2e' },
    // mac-c is an old daemon (404) — terminal, never contributes an anchor, so its
    // skipped window is `{from: null, to: null}`: "this host is missing entirely".
    { hostId: 'mac-c', baseUrl: `${base}/c`, token: 'e2e' },
  ];
  await page.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.__niniFederatedHosts = ${JSON.stringify(injectedHosts)};`,
  });
  await page.send('Page.navigate', { url: `${base}/search?mock=1&lang=zh` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);

  const must = async (name, expression, timeout = 12000, detail) => {
    const value = await page.waitFor(expression, timeout);
    runner.check(name, Boolean(value), detail ?? (value ? undefined : `超时未满足：${expression}`));
    if (!value) throw new Error(`step failed: ${name}`);
    return value;
  };

  await must(
    '打开 /search 合并搜索页且已注入两台主机',
    `!!document.querySelector('[data-testid="federated-search-page"]') && document.querySelectorAll('[data-testid="federated-status-item"]').length === 0 && !!window.__niniFederatedHosts`,
  );
  await must(
    '主机清单已进入页面（提交按钮可用）',
    `!document.querySelector('[data-testid="federated-search-submit"]').disabled`,
  );

  // ---- A. multi-host page 1 -------------------------------------------------
  await page.evaluate(setterExpression('[data-testid="federated-search-input"]', 'deploy'));
  await page.evaluate(clickExpression('[data-testid="federated-search-submit"]'));
  await must('合并结果出现', `document.querySelectorAll('[data-testid="federated-item"]').length > 0`);

  const firstItem = await page.evaluate(`(() => {
    const el = document.querySelector('[data-testid="federated-item"]');
    const badge = el && el.querySelector('[data-testid="federated-badge"]');
    return { text: el ? el.textContent : null, hostCount: el ? el.getAttribute('data-host-count') : null, badge: badge ? badge.textContent : null };
  })()`);
  runner.check(
    '同一条消息只一行且标「2 台」',
    firstItem && firstItem.hostCount === '2' && firstItem.badge === '2 台' && /deploy gateway on both hosts/.test(firstItem.text || ''),
    JSON.stringify(firstItem),
  );

  // merged order: instants are strictly non-increasing across the rendered rows.
  const ordered = await page.evaluate(`(() => {
    const rows = Array.from(document.querySelectorAll('[data-testid="federated-item"]'));
    const stamps = rows.map((el) => el.getAttribute('data-created-at'));
    let ok = true;
    for (let i = 1; i < stamps.length; i += 1) {
      // All rows share one spelling (micro +00:00), so lexical >= is the same as temporal >=.
      if (stamps[i - 1] < stamps[i]) ok = false;
    }
    return { ok, count: stamps.length, first: stamps[0], last: stamps[stamps.length - 1] };
  })()`);
  runner.check('合并顺序按时间倒序（不回头）', ordered && ordered.ok && ordered.count > 1, JSON.stringify(ordered));

  const statuses1 = await nodesOf(
    page,
    '[data-testid="federated-status-item"]',
    `(el) => el.getAttribute('data-host') + '=' + el.getAttribute('data-status') + ':' + el.textContent`,
  );
  log(`· 状态条（第 1 页）：${JSON.stringify(statuses1)}`);
  runner.check(
    'mac-a 标降级（short_query），两台都先显示正常',
    statuses1.some((s) => s.startsWith('mac-a=ok') && /降级|degraded/.test(s)) &&
      statuses1.some((s) => s.startsWith('mac-b=ok')),
    JSON.stringify(statuses1),
  );

  await screenshot(page, 't681-federated-multi-1360.png');

  // ---- B. page 2: mac-b times out ------------------------------------------
  await page.evaluate(clickExpression('[data-testid="federated-more"]'));
  const timedOut = await page.waitFor(
    `(() => { const el = document.querySelector('[data-testid="federated-status-item"][data-host="mac-b"]'); return el && el.getAttribute('data-status') === 'timeout'; })()`,
    12000,
  );
  runner.check('第 2 页 mac-b 超时 → 状态条 timeout', Boolean(timedOut));

  const skipped = await nodesOf(
    page,
    '[data-testid="federated-skipped-item"]',
    `(el) => ({ host: el.getAttribute('data-host'), text: el.textContent })`,
  );
  log(`· 空窗：${JSON.stringify(skipped)}`);
  runner.check(
    '空窗文案指向 mac-b 且是「缺数据」不是「没有结果」',
    skipped.some((s) => s.host === 'mac-b' && /mac-b/.test(s.text) && /不是「没有结果」|not "no results"/.test(s.text)),
    JSON.stringify(skipped),
  );

  // mac-c is terminal (unsupported) and never contributed an anchor, but this page
  // *does* have a cut (mac-a returned rows), so its gap is `{from: null, to: cut}`:
  // "newest → cut". It must read as a real range, not as the whole history.
  const rangedGap = skipped.find((s) => s.host === 'mac-c');
  runner.check(
    'mac-c 有 cut 时读「最新 → cut」，不说整段缺失',
    rangedGap !== undefined &&
      /最新/.test(rangedGap.text) &&
      /到.*之间/.test(rangedGap.text) &&
      !/整段结果都缺失/.test(rangedGap.text) &&
      /不是「没有结果」/.test(rangedGap.text),
    JSON.stringify(rangedGap),
  );

  const partial = await page.evaluate(`!!document.querySelector('[data-testid="federated-partial"]')`);
  runner.check('出现「部分结果」提示', Boolean(partial));
  await screenshot(page, 't681-federated-timeout-1360.png');

  // ---- B2. T689 §25.9.1 — no cut anywhere → `{from: null, to: null}` ---------
  // A query with no hit on any answering host leaves the page cutless, so mac-c's
  // gap has *both* ends unknown: "the whole history is missing". This is the case
  // that used to render 「最新 到 最新」.
  await page.evaluate(setterExpression('[data-testid="federated-search-input"]', 'zzz-no-hits'));
  await page.evaluate(clickExpression('[data-testid="federated-search-submit"]'));
  const wholeGap = await page.waitFor(
    `(() => {
      const el = document.querySelector('[data-testid="federated-skipped-item"][data-host="mac-c"]');
      return el ? el.textContent : null;
    })()`,
    12000,
  );
  log(`· 全程缺失文案：${JSON.stringify(wholeGap)}`);
  runner.check(
    '无 cut 时 mac-c 读「整段结果都缺失」，不出现「最新 到 最新」',
    typeof wholeGap === 'string' &&
      /整段结果都缺失/.test(wholeGap) &&
      !/最新/.test(wholeGap) &&
      !/到.*之间/.test(wholeGap) &&
      /不是「没有结果」/.test(wholeGap),
    JSON.stringify(wholeGap),
  );

  // ---- C. single-host: new UI never mounts (DOM structure comparison) -------
  await page.send('Page.navigate', { url: `${base}/?mock=1&lang=zh` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await page.waitFor(`!!document.querySelector('[data-testid="session-search"]')`, 12000);
  const single = await page.evaluate(`(() => {
    const federated = document.querySelectorAll('[data-testid^="federated"]').length;
    const oldSearch = !!document.querySelector('[data-testid="session-search"]');
    return { federated, oldSearch, host: document.querySelectorAll('[data-testid="federated-status-item"]').length };
  })()`);
  runner.check(
    '单台路径：新增 federated-* 节点为 0、既有搜索框仍在（DOM 结构对照）',
    single && single.federated === 0 && single.host === 0 && single.oldSearch,
    JSON.stringify(single),
  );
  await screenshot(page, 't681-single-1360.png');

  // ---- D. 390 narrow: /search is a detail view (no top/bottom bars) ---------
  await setViewport(page, 390, 844, true);
  await page.send('Page.navigate', { url: `${base}/search?mock=1&lang=zh` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await must('390 打开合并搜索页', `!!document.querySelector('[data-testid="federated-search-page"]')`);
  const narrow = await page.evaluate(`(() => ({
    top: !!document.querySelector('[data-testid="narrow-topbar"]'),
    bottom: !!document.querySelector('.bottom-tabs'),
    page: !!document.querySelector('[data-testid="federated-search-page"]'),
    width: window.innerWidth,
  }))()`);
  log(`· 390 外壳：${JSON.stringify(narrow)}`);
  runner.check(
    '390 窄屏搜索页无顶栏/底栏（T661 的壳）',
    narrow && narrow.page && !narrow.top && !narrow.bottom && narrow.width <= 390,
    JSON.stringify(narrow),
  );
  await screenshot(page, 't681-narrow-390.png');

  const failed = runner.summary('federated search e2e');
  process.exitCode = failed > 0 ? 1 : 0;
} catch (error) {
  runner.check('未抛异常', false, error instanceof Error ? error.message : String(error));
  if (cdp && cdp.sessionId) await captureFailure(cdp, cdp.sessionId).catch(() => {});
  runner.summary('federated search e2e');
  process.exitCode = 1;
} finally {
  try {
    cdp?.close();
  } catch {}
  await stopChrome(chrome);
  await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
}
