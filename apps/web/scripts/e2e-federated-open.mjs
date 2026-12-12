#!/usr/bin/env node
/**
 * T686 — 侧栏多机入口 + 「按 host 打开一条合并搜索结果」端到端验收。
 *
 *   node apps/web/scripts/e2e-federated-open.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-federated-open.mjs   # 复用 dist/
 *
 * 端口拓扑（与 `e2e-federated-registry.mjs` 同构，但只关心「打开」）：
 *
 *   C = console（`dist`，`?mock=1` 的当前连接：mock 的 user_id ⇒ h_5527eb65）
 *   A = stub daemon 1（跨源；`user_id: u_sut_alpha`，快照正文 `alpha-only body`）
 *   B = stub daemon 2（跨源；`user_id: u_sut_beta`， 快照正文 `beta-only body`）
 *
 * **两个 stub 用同一个 session id（`ses_same`）、不同的 message id**：这正是
 * 「同一 session id 在不同 host 上」的那种行 —— 两条结果必须各开各的主机，
 * 断言落在**哪个 stub 收到了 `/snapshot`**，而不是「页面上出现了文字」。
 *
 * 断言：
 *   T686 ① hosts=0 / hosts=1 ⇒ 侧栏入口 0 个节点；hosts=2 ⇒ 1 个且跳 `/search`。
 *   T686 ② 结果行带 `data-host-id`；点 B 的行 ⇒ preview `data-host` 是 B，
 *           且只有 B 收到 `/snapshot`（A 一次都没有）。
 *   T686 ③ 同一 session id 两条行：先点 B 再点 A，各自只打到自己的主机。
 *   窄屏：同一个 `SessionList` 在「列表那一屏」也渲染入口（截图）。
 *
 * 退出码 0 当且仅当全部断言通过。
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWeb,
  clickExpression,
  connectCdp,
  createRunner,
  freePort,
  log,
  openPage,
  setterExpression,
  startChrome,
  startStaticServer,
  stopChrome,
} from './lib/e2e-harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
/** 截图目录：本次改动横跨宽屏侧栏与窄屏列表一屏，所以用「宽度」而不是单一断点命名。 */
const OUT = path.join(WEB_DIR, 'screenshots', 't686-20261212');

/** `hosts.test.mjs` 里的冻结向量（userId → hostId）；改算法这里就红。 */
const HOST_A = 'h_348b37a4'; // u_sut_alpha
const HOST_B = 'h_61a453ef'; // u_sut_beta
const USER_A = 'u_sut_alpha';
const USER_B = 'u_sut_beta';
/** mock 的当前连接（`lib/mock.ts` 的 MOCK_USER_ID ⇒ h_5527eb65）。 */
const HOST_MOCK = 'h_5527eb65';

const SESSION_ID = 'ses_same';
const BASE = Date.UTC(2026, 11, 12, 0, 0, 0);
const micro = (ms) => new Date(ms).toISOString().replace('Z', '000+00:00');

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-max-age': '600',
};

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json', ...CORS });
  res.end(JSON.stringify(body));
}

/**
 * 一个跨源 stub。**同一个 session id**、不同 message id 与正文，用来证明
 * 「打开的是这一行那台机器的会话」而不是「随便找一台读到什么算什么」。
 */
function makeStub({ user, tag, snippet, body }) {
  const hits = [];
  const handle = async (req, res, url) => {
    const pathname = url.pathname;
    hits.push(`${req.method} ${pathname}`);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS);
      res.end();
      return true;
    }
    if (pathname === '/api/info') {
      json(res, 200, {
        server_id: `srv_stub_${tag}`,
        name: 'nini-stub',
        version: '0.6.1',
        protocol: 1,
        workspace: `/tmp/nini-stub-${tag}`,
        capabilities: ['search.recent', 'search.cursor'],
        user_id: user,
      });
      return true;
    }
    if (req.method === 'GET' && (pathname === '/api/search/recent' || pathname === '/api/search/recent/')) {
      const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || '20'), 50));
      const row = {
        sessionId: SESSION_ID,
        messageId: `msg_${tag}`,
        snippet,
        score: 1,
        createdAt: micro(BASE + (tag === 'a' ? 2000 : 1000)),
      };
      json(res, 200, {
        order: 'recent',
        items: [row].slice(0, limit),
        hasMore: false,
        next: null,
        degraded: false,
        partial: false,
      });
      return true;
    }
    if (req.method === 'GET' && pathname === `/api/sessions/${SESSION_ID}/snapshot`) {
      json(res, 200, {
        session: {
          id: SESSION_ID,
          title: `Session on ${tag}`,
          cwd: `/tmp/nini-stub-${tag}`,
          model: null,
          status: 'idle',
          created_at: micro(BASE),
          updated_at: micro(BASE),
        },
        messages: [
          {
            id: `msg_${tag}`,
            session: SESSION_ID,
            role: 'user',
            created_at: micro(BASE + (tag === 'a' ? 2000 : 1000)),
            parts: [
              { id: `part_${tag}`, message_id: `msg_${tag}`, type: 'text', text: body },
            ],
          },
        ],
        last_seq: 1,
      });
      return true;
    }
    return false;
  };
  return {
    handle,
    hits,
    snapshots: () => hits.filter((line) => line === `GET /api/sessions/${SESSION_ID}/snapshot`).length,
  };
}

async function screenshot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const buffer = Buffer.from(data, 'base64');
  await writeFile(path.join(OUT, name), buffer);
  log(`· 截图：${path.relative(WEB_DIR, path.join(OUT, name))} (${buffer.length} bytes)`);
}

const ENTRY = '[data-testid="session-federated-search"]';
const ENTRY_COUNT = `document.querySelectorAll('${ENTRY}').length`;

let chrome = null;
const servers = [];
const runner = createRunner();

try {
  await mkdir(OUT, { recursive: true });
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  const portC = await freePort();
  servers.push(await startStaticServer({ port: portC, distDir: DIST }));
  const base = `http://127.0.0.1:${portC}`;

  const portA = await freePort();
  const stubA = makeStub({ user: USER_A, tag: 'a', snippet: 'alpha shared row', body: 'alpha-only body' });
  servers.push(await startStaticServer({ port: portA, distDir: DIST, handleRequest: stubA.handle }));

  const portB = await freePort();
  const stubB = makeStub({ user: USER_B, tag: 'b', snippet: 'beta shared row', body: 'beta-only body' });
  servers.push(await startStaticServer({ port: portB, distDir: DIST, handleRequest: stubB.handle }));

  log(`· 端口：console=${portC} stubA=${portA} stubB=${portB}`);

  chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);
  const page = await openPage(cdp, 'about:blank');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 1360,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });

  const must = async (name, expression, timeout = 20000) => {
    const value = await page.waitFor(expression, timeout);
    runner.check(name, Boolean(value), value ? undefined : `超时未满足：${expression}`);
    if (!value) throw new Error(`step failed: ${name}`);
    return value;
  };
  const evaluate = page.evaluate;

  const addHost = async (port, token) => {
    const result = await evaluate(
      `window.__niniHosts.add({ config: { mode: 'direct', baseUrl: 'http://127.0.0.1:${port}', token: ${JSON.stringify(token)} }, label: 'stub-${token.slice(-1)}' })`,
    );
    runner.check(`入册 stub(${token})：ok`, result?.ok === true, JSON.stringify(result));
    return result;
  };

  /* ========== 0. 清场 + 接缝 ========================================= */

  await page.send('Page.navigate', { url: `${base}/settings?mock=1&lang=zh&e2e=1` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await evaluate(`(() => { localStorage.clear(); sessionStorage.clear(); return true; })()`);
  await page.send('Page.reload');
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await must('接缝：/settings?e2e=1 暴露 window.__niniHosts', `!!window.__niniHosts`);

  /* ========== 1. hosts=0 / 1：侧栏入口 0 个节点 ======================= */

  await page.send('Page.navigate', { url: `${base}/?mock=1&lang=zh` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await must('单机侧栏挂载（session-search 在）', `!!document.querySelector('[data-testid="session-search"]')`, 25000);
  await evaluate(`new Promise((resolve) => setTimeout(resolve, 400))`);
  const zero = await evaluate(ENTRY_COUNT);
  const zeroInsights = await evaluate(`document.querySelectorAll('[data-testid="session-insights-link"]').length`);
  runner.check('T686 ① hosts=0：侧栏入口 0 个节点', zero === 0, `entry=${zero}`);
  runner.check(
    'T686 ① hosts=0：侧栏其它入口仍然在（不是整块未渲染）',
    zeroInsights <= 1,
    `insights=${zeroInsights}`,
  );
  await screenshot(page, 't686-sidebar-0hosts.png');

  // 接缝只在 /settings 与 /search 上装（§10.5）；加主机必须先回到设置页。
  await page.send('Page.navigate', { url: `${base}/settings?mock=1&lang=zh&e2e=1` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await must('接缝（加第一台前）', `!!window.__niniHosts`);
  const addA = await addHost(portA, 'stub-a');
  const firstHostId = addA?.entry?.hostId;
  await page.send('Page.navigate', { url: `${base}/?mock=1&lang=zh` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await must('一台上限：侧栏挂载', `!!document.querySelector('[data-testid="session-search"]')`, 25000);
  await evaluate(`new Promise((resolve) => setTimeout(resolve, 400))`);
  const one = await evaluate(ENTRY_COUNT);
  runner.check('T686 ① hosts=1：侧栏入口 0 个节点', one === 0, `entry=${one} (host=${firstHostId})`);
  await screenshot(page, 't686-sidebar-1host.png');

  /* ========== 2. hosts=2：入口 1 个 + 跳 /search ====================== */

  await page.send('Page.navigate', { url: `${base}/settings?mock=1&lang=zh&e2e=1` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await must('接缝仍在（重新挂载）', `!!window.__niniHosts`);
  const addB = await addHost(portB, 'stub-b');
  runner.check(
    'T686 ② 两条清单的 hostId 等于冻结向量（A / B 互不相同）',
    addA?.entry?.hostId === HOST_A && addB?.entry?.hostId === HOST_B,
    JSON.stringify({ a: addA?.entry?.hostId, b: addB?.entry?.hostId }),
  );

  await page.send('Page.navigate', { url: `${base}/?mock=1&lang=zh` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await must('T686 ① hosts=2：侧栏入口出现', `${ENTRY_COUNT} === 1`, 25000);
  const entryText = await evaluate(`document.querySelector('${ENTRY}').textContent`);
  const entryCount = await evaluate(`document.querySelector('${ENTRY}').getAttribute('data-host-count')`);
  runner.check(
    'T686 ① 入口文案写明台数',
    typeof entryText === 'string' && entryText.includes('2') && entryCount === '2',
    JSON.stringify({ entryText, entryCount }),
  );
  await screenshot(page, 't686-sidebar-2hosts.png');

  await evaluate(clickExpression(ENTRY));
  await must('T686 ① 入口跳 /search', `location.pathname === '/search'`, 15000);
  const active = await evaluate(`document.querySelector('${ENTRY}')?.getAttribute('aria-current')`);
  runner.check('T686 ① 在 /search 上入口是当前页（aria-current=page）', active === 'page', String(active));

  /* ========== 3. 搜索结果：行带 hostId，按 host 打开 ================== */

  await must('搜索页可提交', `!!document.querySelector('[data-testid="federated-search-page"]') && !document.querySelector('[data-testid="federated-search-submit"]').disabled`);
  await evaluate(setterExpression('[data-testid="federated-search-input"]', 'shared'));
  await evaluate(clickExpression('[data-testid="federated-search-submit"]'));
  await must('合并结果出现（两台各一行）', `document.querySelectorAll('[data-testid="federated-item"]').length >= 2`, 25000);

  const rows = await evaluate(`Array.from(document.querySelectorAll('[data-testid="federated-item"]')).map((el) => ({
    host: el.getAttribute('data-host-id'),
    hosts: el.getAttribute('data-hosts'),
    local: el.getAttribute('data-local'),
    text: el.textContent,
    badge: el.querySelector('[data-testid="federated-item-host"]')?.textContent ?? null,
  }))`);
  log(`· 结果行：${JSON.stringify(rows)}`);
  runner.check(
    'T686 ② 每条结果都带 data-host-id（两个 stub 各一行）',
    rows.length >= 2 &&
      rows.some((row) => row.host === HOST_A) &&
      rows.some((row) => row.host === HOST_B) &&
      rows.every((row) => typeof row.host === 'string' && row.host.length > 0),
    JSON.stringify(rows),
  );
  runner.check(
    'T686 ② 行内的 host 标识与 data-host-id 一致（不是全局那台）',
    rows.every((row) => row.badge && row.badge.includes(row.host === HOST_A ? 'stub-a' : row.host === HOST_B ? 'stub-b' : '?')),
    JSON.stringify(rows.map((row) => ({ host: row.host, badge: row.badge }))),
  );
  runner.check(
    'T686 ② 两条都标为「非当前连接」（current 是 mock 那台）',
    rows.every((row) => row.local === 'false' && row.host !== HOST_MOCK),
    JSON.stringify(rows.map((row) => ({ host: row.host, local: row.local }))),
  );
  await screenshot(page, 't686-search-host-badges.png');

  // 点 B 的那一行：必须只有 B 收到 /snapshot。
  const before = { a: stubA.snapshots(), b: stubB.snapshots() };
  await evaluate(
    `(() => { const el = Array.from(document.querySelectorAll('[data-testid="federated-item"]')).find((row) => row.getAttribute('data-host-id') === ${JSON.stringify(HOST_B)}); el.click(); return true; })()`,
  );
  await must(
    'T686 ② 点开 B 的行：预览面板来自 B',
    `(() => { const el = document.querySelector('[data-testid="federated-session-preview"]'); return !!el && el.getAttribute('data-host') === ${JSON.stringify(HOST_B)} && el.getAttribute('data-session-id') === ${JSON.stringify(SESSION_ID)}; })()`,
    20000,
  );
  const previewB = await evaluate(`(() => {
    const el = document.querySelector('[data-testid="federated-session-preview"]');
    return {
      host: el.getAttribute('data-host'),
      hostLine: el.querySelector('[data-testid="federated-preview-host"]').textContent,
      text: Array.from(el.querySelectorAll('[data-testid="federated-preview-message"]')).map((row) => row.textContent).join(' '),
      note: el.querySelector('[data-testid="federated-preview-note"]')?.textContent ?? '',
    };
  })()`);
  log(`· B 预览：${JSON.stringify(previewB)}`);
  runner.check(
    'T686 ② 预览正文是 B 的快照（不是 A、不是当前连接）',
    previewB.host === HOST_B && previewB.text.includes('beta-only body') && !previewB.text.includes('alpha-only body'),
    JSON.stringify(previewB),
  );
  runner.check(
    'T686 ② 预览写明「只读」并指出是哪台',
    previewB.hostLine.includes('stub-b') && /只读/.test(previewB.note),
    JSON.stringify(previewB),
  );
  runner.check(
    'T686 ② 只有 B 收到 /snapshot（A 一次都没有）',
    stubB.snapshots() === before.b + 1 && stubA.snapshots() === before.a,
    JSON.stringify({ a: stubA.snapshots(), b: stubB.snapshots(), before }),
  );
  await screenshot(page, 't686-open-preview-host-b.png');

  /* ========== 4. 同一 session id，另一台的行开另一台（不串台） ======== */

  const beforeA = { a: stubA.snapshots(), b: stubB.snapshots() };
  await evaluate(
    `(() => { const el = Array.from(document.querySelectorAll('[data-testid="federated-item"]')).find((row) => row.getAttribute('data-host-id') === ${JSON.stringify(HOST_A)}); el.click(); return true; })()`,
  );
  await must(
    'T686 ③ 同一 session id 的 A 行：预览切到 A',
    `(() => { const el = document.querySelector('[data-testid="federated-session-preview"]'); return !!el && el.getAttribute('data-host') === ${JSON.stringify(HOST_A)} && el.getAttribute('data-session-id') === ${JSON.stringify(SESSION_ID)}; })()`,
    20000,
  );
  const previewA = await evaluate(
    `Array.from(document.querySelectorAll('[data-testid="federated-preview-message"]')).map((row) => row.textContent).join(' ')`,
  );
  runner.check(
    'T686 ③ 同一 session id：A 的预览是 A 的正文（不串台）',
    previewA.includes('alpha-only body') && !previewA.includes('beta-only body'),
    previewA,
  );
  runner.check(
    'T686 ③ 第二次点击只打到 A（B 的计数不变）',
    stubA.snapshots() === beforeA.a + 1 && stubB.snapshots() === beforeA.b,
    JSON.stringify({ a: stubA.snapshots(), b: stubB.snapshots(), beforeA }),
  );

  // 收起预览
  await evaluate(clickExpression('[data-testid="federated-preview-close"]'));
  runner.check(
    'T686 预览可收起（节点消失）',
    (await page.waitFor(`document.querySelector('[data-testid="federated-session-preview"]') === null`, 5000)) === true,
  );

  /* ========== 5. 摘掉一台 ⇒ 入口回到 0 个节点 ========================= */

  await page.send('Page.navigate', { url: `${base}/settings?mock=1&lang=zh&e2e=1` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await must('接缝仍在（摘主机前）', `!!window.__niniHosts`);
  await evaluate(`window.__niniHosts.remove(${JSON.stringify(HOST_B)})`);
  await page.send('Page.navigate', { url: `${base}/?mock=1&lang=zh` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await must('摘掉一台后侧栏挂载', `!!document.querySelector('[data-testid="session-search"]')`, 25000);
  await evaluate(`new Promise((resolve) => setTimeout(resolve, 400))`);
  const backToOne = await evaluate(ENTRY_COUNT);
  runner.check('T686 ① hosts 从 2 回到 1：入口节点再次为 0', backToOne === 0, `entry=${backToOne}`);

  await page.send('Page.navigate', { url: `${base}/settings?mock=1&lang=zh&e2e=1` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await must('接缝仍在（清空清单前）', `!!window.__niniHosts`);
  await evaluate(`window.__niniHosts.clear()`);
  await page.send('Page.navigate', { url: `${base}/?mock=1&lang=zh` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await must('清空后侧栏挂载', `!!document.querySelector('[data-testid="session-search"]')`, 25000);
  await evaluate(`new Promise((resolve) => setTimeout(resolve, 400))`);
  const backToZero = await evaluate(ENTRY_COUNT);
  runner.check('T686 ① hosts=0：入口节点为 0', backToZero === 0, `entry=${backToZero}`);

  /* ========== 6. 窄屏：同一个 SessionList 在列表那一屏也有入口 ======== */

  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true,
  });
  await page.send('Page.navigate', { url: `${base}/settings?mock=1&lang=zh&e2e=1` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await must('窄屏接缝', `!!window.__niniHosts`);
  await addHost(portA, 'stub-a');
  await addHost(portB, 'stub-b');
  await page.send('Page.navigate', { url: `${base}/?mock=1&lang=zh` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await must('窄屏控制台挂载', `!!document.querySelector('[data-testid="session-search"]')`, 25000);
  await evaluate(`window.dispatchEvent(new CustomEvent('nini:open-sessions'))`);
  await must('窄屏切到「列表那一屏」', `document.querySelector('.shell')?.getAttribute('data-narrow') === 'list'`, 10000);
  const narrow = await evaluate(`(() => {
    const el = document.querySelector('${ENTRY}');
    if (!el) return null;
    const box = el.getBoundingClientRect();
    return { count: document.querySelectorAll('${ENTRY}').length, width: Math.round(box.width), height: Math.round(box.height), text: el.textContent };
  })()`);
  runner.check(
    'T686 ① 窄屏列表屏也渲染同一个入口（可见，非 0×0）',
    narrow && narrow.count === 1 && narrow.width > 0 && narrow.height > 0 && narrow.text.includes('2'),
    JSON.stringify(narrow),
  );
  await screenshot(page, 't686-sidebar-narrow-list-2hosts.png');

  const failed = runner.summary('federated open e2e');
  process.exitCode = failed > 0 ? 1 : 0;
} catch (error) {
  runner.check('未抛异常', false, error instanceof Error ? error.message : String(error));
  runner.summary('federated open e2e');
  process.exitCode = 1;
} finally {
  await stopChrome(chrome);
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
}
