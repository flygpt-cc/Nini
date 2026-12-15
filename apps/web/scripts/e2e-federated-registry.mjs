#!/usr/bin/env node
/**
 * T688 / R-2 — 多主机注册表端到端验收（ADR v3 §10.2 R2-8 + §6.2 G-ZERO）。
 *
 *   node apps/web/scripts/e2e-federated-registry.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-federated-registry.mjs   # 复用 dist/
 *
 * 端口拓扑（**R2-8 是三端口跨源**）：
 *
 *   C = console（`dist` + 同源「当前 daemon」：`/api/info`、`/api/sessions`、`/ws`）
 *   A = stub daemon 1（另一个端口；CORS，`user_id: u_sut_alpha`）
 *   B = stub daemon 2（另一个端口；CORS，`user_id: u_sut_beta`）
 *   G = 第 4 个端口，只给 G-ADD 门禁用：与 A **同一个 `user_id`**（R2-4c 的
 *       「不同 target」必须换端口才成立）与一个**没有 `user_id`** 的老 daemon 路径。
 *
 * 两个 stub 对 `OPTIONS` 回 204 + `ACAO:*` + `ACAH:authorization`，**并且对
 * `GET` 响应本身也带 `ACAO:*`**（复审 P2-2：只给预检带，浏览器读不到 body，
 * `mapHostError` 会把一切翻成 `network_error`）。
 *
 * 断言：
 *   G-ZERO 七条（同构建差分、键集合 (a)/(b)、`/api/info` 服务端计数、冷/热启动、
 *   零 `federated-*`/`host-*` 节点、`?e2e=1` 反向断言）。
 *   R2-8  两台 stub 真走 `addHost` 入册；hostId 等于冻结向量；合并顺序、两台
 *         `status: ok`、共享消息 `hostCount=2`、cursor 续出第二页。
 *   G-ADD #3（缺 user_id 拒）/ #4b（不同 target 不静默覆盖）。
 *
 * 退出码 0 当且仅当全部断言通过。
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import WS from 'ws';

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
import { screenshots } from './screenshot-out.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const OUT = screenshots(WEB_DIR);

const TOKEN = 'e2e-registry-token';
/** R2-1 冻结向量（python hashlib 独立算得，算法一改就红）。 */
const HOST_A = 'h_348b37a4'; // u_sut_alpha
const HOST_B = 'h_61a453ef'; // u_sut_beta
const USER_A = 'u_sut_alpha';
const USER_B = 'u_sut_beta';

const SESSION = {
  id: 'ses_registry_e2e',
  title: 'Registry demo session',
  cwd: '/tmp/nini-registry',
  model: null,
  status: 'idle',
  created_at: '2026-12-12T00:00:00.000Z',
  updated_at: '2026-12-12T00:00:00.000Z',
};

/* ------------------------------------------------------------- stub data */

const BASE = Date.UTC(2026, 11, 1, 0, 0, 0);
const micro = (ms) => new Date(ms).toISOString().replace('Z', '000+00:00');
const SHARED_AT = micro(BASE + 1000 * 1000);
const SHARED = {
  sessionId: 'ses_shared',
  messageId: 'msg_shared',
  snippet: 'deploy gateway on both hosts',
  score: 1,
  createdAt: SHARED_AT,
};

function rowsFor(prefix) {
  const rows = [SHARED];
  for (let index = 1; index <= 24; index += 1) {
    const offset = prefix === 'b' ? 500 : 0;
    rows.push({
      sessionId: `ses_${prefix}`,
      messageId: `msg_${prefix}_${String(index).padStart(2, '0')}`,
      snippet: `${prefix} result ${index}`,
      score: 1,
      createdAt: micro(BASE + (1000 - index) * 1000 + offset),
    });
  }
  return rows;
}

/** 守护进程的 keyset：新的在前，`created_at < t OR (= t AND id > m)`。 */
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

/** 跨源响应头：预检与实体响应都必须带（P2-2）。 */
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
 * 一个跨源 stub daemon。`modes` 决定这个端口上能冒充哪台机：
 * - `user`：`/api/info` 带 `user_id`（合并场景用）；
 * - `noUserAt`：该路径的 `/api/info` **不带** `user_id`（G-ADD #3 用）。
 */
function makeStub({ user, rows, noUserAt = null }) {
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
        server_id: 'srv_stub',
        name: 'nini-stub',
        version: '0.6.1',
        protocol: 1,
        workspace: '/tmp/nini-stub',
        capabilities: ['search.recent', 'search.cursor'],
        user_id: user,
      });
      return true;
    }
    if (noUserAt && pathname === `${noUserAt}/api/info`) {
      // 老 daemon：没有 user_id（G-ADD #3 必须拒绝，且不写任何键）。
      json(res, 200, {
        server_id: 'srv_stub_old',
        name: 'nini-stub',
        version: '0.5.9',
        protocol: 1,
        workspace: '/tmp/nini-stub',
        capabilities: [],
      });
      return true;
    }
    if (
      req.method === 'GET' &&
      (pathname === '/api/search/recent' || pathname === '/api/search/recent/')
    ) {
      json(res, 200, pageFor(rows ?? [], url));
      return true;
    }
    return false;
  };
  return { handle, hits };
}

/* --------------------------------------------------- 同源「当前 daemon」 */

class CurrentDaemon {
  constructor() {
    this.infoCount = 0;
    this.requests = [];
    this.sockets = new Set();
    this.seq = 0;
  }

  async handle(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== '/health' && !pathname.startsWith('/api/')) return false;
    this.requests.push(`${req.method} ${pathname}`);
    if (pathname === '/health') {
      json(res, 200, { ok: true, name: 'nini-current', version: '0.6.1' });
      return true;
    }
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${TOKEN}`) {
      json(res, 401, { code: 'unauthorized', message: 'bad token' });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/info') {
      this.infoCount += 1;
      json(res, 200, {
        server_id: 'srv_current',
        name: 'nini-current',
        version: '0.6.1',
        protocol: 1,
        workspace: '/tmp/nini-registry',
        // 当前 daemon 不声明 search.recent：它只负责证明「当前连接」存在，
        // 合并不把它算进去（否则 hostCount 会变 3，掩盖两台的断言）。
        capabilities: [],
        user_id: 'u_direct_current',
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/sessions') {
      json(res, 200, { items: [SESSION], has_more: false, next_before: null, pinned: [] });
      return true;
    }
    if (req.method === 'GET' && pathname === `/api/sessions/${SESSION.id}/snapshot`) {
      json(res, 200, { session: SESSION, messages: [], parts: [], last_seq: this.seq });
      return true;
    }
    if (req.method === 'GET' && pathname === `/api/sessions/${SESSION.id}/messages`) {
      json(res, 200, { items: [] });
      return true;
    }
    json(res, 404, { code: 'not_found', message: `no route for ${req.method} ${pathname}` });
    return true;
  }

  attachWebSocket(server) {
    this.wss = new WS.Server({ server, path: '/ws' });
    this.wss.on('connection', (socket, req) => {
      const url = new URL(req.url || '/ws', 'http://local');
      if ((url.searchParams.get('token') || '') !== TOKEN) {
        socket.close(4401, 'unauthorized');
        return;
      }
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      socket.send(
        JSON.stringify({
          v: 1,
          seq: 0,
          ts: new Date().toISOString(),
          type: 'server.hello',
          session: null,
          data: {
            server_id: 'srv_current',
            name: 'nini-current',
            version: '0.6.1',
            protocol: 1,
            workspace: '/tmp/nini-registry',
          },
        }),
      );
    });
  }
}

/* --------------------------------------------------------------- utils */

async function screenshot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const buffer = Buffer.from(data, 'base64');
  await writeFile(path.join(OUT, name), buffer);
  log(`· 截图：screenshots/${name} (${buffer.length} bytes)`);
  return buffer.length;
}

/**
 * 归一化结构指纹（§6.2 #3）：tag + 稳定属性白名单 + `data-testid`，**排除文本
 * 节点**。`class` 先排序，避免无关的书写顺序造成假红。
 *
 * 唯一被排除的属性是 `data-rendered-at`：`ChatView.tsx:1076` 把
 * `performance.now()` 写进这个 `dataset`（首帧耗时埋点），它是遥测不是结构 ——
 * 不排除就会每次运行都假红。除此之外仍是「data-* 全比」。
 */
const VOLATILE_ATTRS = ['data-rendered-at'];
const FINGERPRINT = `(() => {
  const volatile = new Set(${JSON.stringify(VOLATILE_ATTRS)});
  const stable = (name) =>
    name === 'class' || name === 'id' || name === 'role' ||
    name.startsWith('aria-') || name.startsWith('data-');
  const normalize = (attribute) => {
    if (attribute.name !== 'class') return attribute.value;
    return attribute.value.split(/\\s+/).filter(Boolean).sort().join(' ');
  };
  const walk = (el) => ({
    tag: el.tagName.toLowerCase(),
    attrs: [...el.attributes]
      .filter((attribute) => stable(attribute.name) && !volatile.has(attribute.name))
      .map((attribute) => attribute.name + '=' + normalize(attribute))
      .sort(),
    children: [...el.children].map(walk),
  });
  return walk(document.body);
})()`;

/** 确定性文案白名单（§6.2 #3 / 复审 P2-6）：不在表里的 testid 不参与文本比对。 */
const TEXT_WHITELIST = [
  'session-search',
  'session-search-hint',
  'session-search-clear',
  'session-new',
  'favorites-open',
  'settings-open',
  'chat-back',
];

const STABLE_TEXT = `(() => {
  const ids = ${JSON.stringify(TEXT_WHITELIST)};
  const out = {};
  for (const id of ids) {
    const el = document.querySelector('[data-testid="' + id + '"]');
    if (el) out[id] = el.textContent;
  }
  return out;
})()`;

const COUNTS = `(() => ({
  federated: document.querySelectorAll('[data-testid^="federated"]').length,
  host: document.querySelectorAll('[data-testid^="host-"]').length,
  sessionSearch: !!document.querySelector('[data-testid="session-search"]'),
}))()`;

/** 找第一处结构差异（只用于失败时给证据；判据仍是整棵树相等）。 */
function fingerprintDiff(left, right, at = 'body') {
  if (left.tag !== right.tag) return { at, left: left.tag, right: right.tag };
  if (JSON.stringify(left.attrs) !== JSON.stringify(right.attrs)) {
    return { at: `${at}>${left.tag}`, left: left.attrs, right: right.attrs };
  }
  const length = Math.max(left.children.length, right.children.length);
  for (let index = 0; index < length; index += 1) {
    const a = left.children[index];
    const b = right.children[index];
    if (!a || !b)
      return {
        at: `${at}>${left.tag}[${index}]`,
        left: a ? a.tag : 'missing',
        right: b ? b.tag : 'missing',
      };
    const found = fingerprintDiff(a, b, `${at}>${left.tag}[${index}]`);
    if (found) return found;
  }
  return null;
}

/**
 * 结构骨架的**规范化多重集**：每个节点一条 `tag[attrs]`（属性已排序），排序后
 * 逐条比对。比的是「有哪些节点、各自带什么属性、各多少条」，**不比兄弟顺序**——
 * 异步渲染快慢只改顺序，不改骨架；而**增删一个节点 / 改一个属性**都会让多重集
 * 不等（这是这条断言真正要抓的东西，T952/T984 口径：比结构，不比某一瞬的字符串）。
 */
function skeleton(node, out = []) {
  out.push(`${node.tag}[${node.attrs.join(' ')}]`);
  for (const child of node.children) skeleton(child, out);
  return out;
}

/** 稳定后的 DOM 才算：没有骨架/加载中标记，连续三帧都是如此。 */
const SETTLED = `(async () => {
  const busy = () =>
    Boolean(
      document.querySelector(
        '[aria-busy="true"], .chat-skeleton, .file-skeleton, .session-skeleton, .is-loading',
      ),
    );
  let quiet = 0;
  for (let frame = 0; frame < 180 && quiet < 3; frame += 1) {
    await new Promise((resolve) => requestAnimationFrame(resolve));
    quiet = busy() ? 0 : quiet + 1;
  }
  return quiet >= 3;
})()`;

const KEYS = `(() => ({
  local: Object.keys(localStorage).sort(),
  session: Object.keys(sessionStorage).sort(),
}))()`;

/* ---------------------------------------------------------------------- main */

let chrome = null;
const servers = [];
const current = new CurrentDaemon();
/** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
const EXPECTED_CHECKS = 40;
const runner = createRunner().expect(EXPECTED_CHECKS);

try {
  await mkdir(OUT, { recursive: true });
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  // ---- C：console + 同源当前 daemon -------------------------------------
  const portC = await freePort();
  const consoleServer = await startStaticServer({
    port: portC,
    distDir: DIST,
    handleRequest: (req, res, url) => current.handle(req, res, url),
  });
  current.attachWebSocket(consoleServer);
  servers.push(consoleServer);
  const base = `http://127.0.0.1:${portC}`;

  // ---- A / B：两个跨源 stub（R2-8） ------------------------------------
  const portA = await freePort();
  const stubA = makeStub({ user: USER_A, rows: rowsFor('a') });
  servers.push(
    await startStaticServer({ port: portA, distDir: DIST, handleRequest: stubA.handle }),
  );

  const portB = await freePort();
  const stubB = makeStub({ user: USER_B, rows: rowsFor('b') });
  servers.push(
    await startStaticServer({ port: portB, distDir: DIST, handleRequest: stubB.handle }),
  );

  // ---- G：门禁专用（同一个 user_id 的另一台 + 没有 user_id 的老机） ----
  const portG = await freePort();
  const stubG = makeStub({ user: USER_A, rows: [], noUserAt: '/legacy' });
  servers.push(
    await startStaticServer({ port: portG, distDir: DIST, handleRequest: stubG.handle }),
  );

  log(`· 端口：console=${portC} stubA=${portA} stubB=${portB} gates=${portG}`);

  chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);
  const page = await openPage(cdp, 'about:blank');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 1360,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });

  const must = async (name, expression, timeout = 15000) => {
    const value = await page.waitFor(expression, timeout);
    runner.check(name, Boolean(value), value ? undefined : `超时未满足：${expression}`);
    if (!value) throw new Error(`step failed: ${name}`);
    return value;
  };
  const evaluate = page.evaluate;

  /* ================= G-ZERO（单台零变化，七条） ========================
   * 真实直连（同源当前 daemon），所以 `/api/info` 次数是**服务端**计数。
   */

  // 冷启动前：清 storage 并只种「当前连接」（旧键，一字不动）。
  await page.send('Page.navigate', { url: `${base}/connect?lang=zh` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await evaluate(`(() => {
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem('nini.web.connection', JSON.stringify({ mode: 'direct', baseUrl: '', token: ${JSON.stringify(TOKEN)} }));
    return true;
  })()`);

  // (a) 无键冷启动
  current.infoCount = 0;
  current.requests = [];
  stubA.hits.length = 0;
  stubB.hits.length = 0;
  stubG.hits.length = 0;
  await page.send('Page.navigate', { url: `${base}/?lang=zh` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await must(
    'G-ZERO 冷启动：控制台挂载',
    `!!document.querySelector('[data-testid="session-search"]')`,
    25000,
  );

  const settledCold = await page.evaluate(SETTLED);
  runner.check('G-ZERO 冷启动在取指纹前已稳定（无骨架/加载中）', settledCold === true);
  const fingerprintCold = await evaluate(FINGERPRINT);
  const keysCold = await evaluate(KEYS);
  const textCold = await evaluate(STABLE_TEXT);
  const countsCold = await evaluate(COUNTS);
  const infoCold = current.infoCount;
  const crossOriginCold = stubA.hits.length + stubB.hits.length + stubG.hits.length;
  const seamCold = await evaluate(`typeof window.__niniHosts`);
  const crossOriginDuringCold = current.requests.filter((line) =>
    line.includes('/api/search'),
  ).length;
  log(`· 冷启动：/api/info=${infoCold} 跨源=${crossOriginCold} keys=${JSON.stringify(keysCold)}`);

  runner.check(
    'G-ZERO #1 无 federated-* 节点',
    countsCold.federated === 0,
    JSON.stringify(countsCold),
  );
  runner.check('G-ZERO #2 无 host-* 节点', countsCold.host === 0, JSON.stringify(countsCold));
  runner.check('G-ZERO #1b 既有搜索框仍在（单台路径没被拆）', countsCold.sessionSearch === true);
  runner.check(
    'G-ZERO #4(a) 无键冷启动：没有任何 nini.web.hosts 前缀键，也没有 hostSecrets',
    !keysCold.local.some((key) => key.startsWith('nini.web.hosts')) &&
      !keysCold.local.includes('nini.web.hostSecrets'),
    JSON.stringify({ baseline: keysCold.local, session: keysCold.session }),
  );
  runner.check(
    'G-ZERO #5 服务端计数：/api/info === 1，跨源请求 0，/api/search 0',
    infoCold === 1 && crossOriginCold === 0 && crossOriginDuringCold === 0,
    JSON.stringify({ infoCold, crossOriginCold, crossOriginDuringCold }),
  );
  runner.check(
    'G-ZERO 反向：不带 ?e2e=1 时 window.__niniHosts === undefined',
    seamCold === 'undefined',
    String(seamCold),
  );
  // §6.2 #7 的运行时互补证据：boot 的 `/` 连 hosts 的 chunk 都不该请求。
  const bootHostsResources = await evaluate(
    `performance.getEntriesByType('resource').map((entry) => entry.name).filter((name) => /\\/hosts[-.]/.test(name))`,
  );
  runner.check(
    'G-ZERO #7c 冷启动没有请求 hosts chunk（模块不入 boot 的运行时证据）',
    Array.isArray(bootHostsResources) && bootHostsResources.length === 0,
    JSON.stringify(bootHostsResources),
  );
  await screenshot(page, 't688-gzero-single-no-key.png');

  // 热启动 (b)：预置空信封（同一 profile、同一构建，just reload）
  await evaluate(`(() => {
    localStorage.setItem('nini.web.hosts', '{"v":1,"hosts":[]}');
    return true;
  })()`);
  current.infoCount = 0;
  current.requests = [];
  stubA.hits.length = 0;
  stubB.hits.length = 0;
  stubG.hits.length = 0;
  await page.send('Page.reload');
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await must(
    'G-ZERO 热启动：控制台挂载',
    `!!document.querySelector('[data-testid="session-search"]')`,
    25000,
  );

  const settledWarm = await page.evaluate(SETTLED);
  runner.check('G-ZERO 热启动在取指纹前已稳定（无骨架/加载中）', settledWarm === true);
  const fingerprintWarm = await evaluate(FINGERPRINT);
  const keysWarm = await evaluate(KEYS);
  const textWarm = await evaluate(STABLE_TEXT);
  const countsWarm = await evaluate(COUNTS);
  const infoWarm = current.infoCount;
  const crossOriginWarm = stubA.hits.length + stubB.hits.length + stubG.hits.length;
  const hostsBytes = await evaluate(`localStorage.getItem('nini.web.hosts')`);

  const skeletonCold = skeleton(fingerprintCold).sort();
  const skeletonWarm = skeleton(fingerprintWarm).sort();
  const fingerprintEqual = JSON.stringify(skeletonCold) === JSON.stringify(skeletonWarm);
  if (!fingerprintEqual) {
    const onlyCold = skeletonCold.filter((line) => !skeletonWarm.includes(line));
    const onlyWarm = skeletonWarm.filter((line) => !skeletonCold.includes(line));
    log(`· 结构差异（多重集）：onlyCold=${JSON.stringify(onlyCold.slice(0, 5))}`);
    log(`· 结构差异（多重集）：onlyWarm=${JSON.stringify(onlyWarm.slice(0, 5))}`);
    log(
      `· 结构差异（树的第一个不同点）：${JSON.stringify(fingerprintDiff(fingerprintCold, fingerprintWarm))}`,
    );
  }
  runner.check(
    'G-ZERO #3 同构建差分：结构骨架的多重集相等（排除文本节点与兄弟顺序）',
    fingerprintEqual,
    fingerprintEqual
      ? undefined
      : `cold=${skeletonCold.length} 条 / warm=${skeletonWarm.length} 条`,
  );
  const whitelisted = Object.keys(textCold);
  runner.check(
    'G-ZERO #3b 白名单文案逐个相等（白名单非空，证明不是空比对）',
    whitelisted.length >= 2 && JSON.stringify(textCold) === JSON.stringify(textWarm),
    JSON.stringify({ whitelisted, textCold, textWarm }),
  );
  const addedKeys = keysWarm.local.filter((key) => !keysCold.local.includes(key));
  runner.check(
    'G-ZERO #4(b) 预置空信封：相对冷启动增量恰好是 nini.web.hosts',
    JSON.stringify(addedKeys) === JSON.stringify(['nini.web.hosts']),
    JSON.stringify({ addedKeys, cold: keysCold.local, warm: keysWarm.local }),
  );
  runner.check(
    'G-ZERO #4(b) App 没有改写信封（读回逐字节相等），也没有 .bak / hostSecrets / 新增 sessionStorage 键',
    hostsBytes === '{"v":1,"hosts":[]}' &&
      !keysWarm.local.includes('nini.web.hosts.bak') &&
      !keysWarm.local.includes('nini.web.hostSecrets') &&
      !keysWarm.session.includes('nini.web.hostSecrets') &&
      JSON.stringify(keysWarm.session) === JSON.stringify(keysCold.session),
    JSON.stringify({
      hostsBytes,
      local: keysWarm.local,
      session: keysWarm.session,
      coldSession: keysCold.session,
    }),
  );
  runner.check(
    'G-ZERO #6 热启动按 #4(b) 断：请求量仍是 1 次 /api/info、0 跨源',
    infoWarm === 1 && crossOriginWarm === 0,
    JSON.stringify({ infoWarm, crossOriginWarm }),
  );
  runner.check(
    'G-ZERO #1/#2 热启动仍无 federated-* / host-* 节点',
    countsWarm.federated === 0 && countsWarm.host === 0,
    JSON.stringify(countsWarm),
  );
  await screenshot(page, 't688-gzero-single-empty-envelope.png');

  /* ================= R2-8：两台跨源 stub 真入册 + 合并 ================= */

  // 接缝装在 /settings 与 /search（两者都动态 import hosts.ts）。
  await page.send('Page.navigate', { url: `${base}/settings?mock=1&lang=zh&e2e=1` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await must('接缝：/settings?e2e=1 暴露 window.__niniHosts', `!!window.__niniHosts`, 20000);
  const e2eHostsResources = await evaluate(
    `performance.getEntriesByType('resource').map((entry) => entry.name).filter((name) => /\\/hosts[-.]/.test(name))`,
  );
  runner.check(
    '接缝与模块同处按需 chunk：/settings?e2e=1 才请求 hosts chunk',
    Array.isArray(e2eHostsResources) && e2eHostsResources.length > 0,
    JSON.stringify(e2eHostsResources),
  );

  const addA = await evaluate(
    `window.__niniHosts.add({ config: { mode: 'direct', baseUrl: 'http://127.0.0.1:${portA}', token: 'stub-secret-a' }, label: 'stub-a' })`,
  );
  const addB = await evaluate(
    `window.__niniHosts.add({ config: { mode: 'direct', baseUrl: 'http://127.0.0.1:${portB}', token: 'stub-secret-b' }, label: 'stub-b' })`,
  );
  log(
    `· addHost(A)=${JSON.stringify({ ok: addA?.ok, code: addA?.code, hostId: addA?.entry?.hostId })}`,
  );
  log(
    `· addHost(B)=${JSON.stringify({ ok: addB?.ok, code: addB?.code, hostId: addB?.entry?.hostId })}`,
  );
  runner.check(
    'R2-8 stub A 走真 G-ADD 探测入册（同源之前先跨源预检）',
    addA?.ok === true,
    JSON.stringify(addA),
  );
  runner.check('R2-8 stub B 走真 G-ADD 探测入册', addB?.ok === true, JSON.stringify(addB));
  runner.check(
    'R2-8 两个 hostId 等于 R2-1 冻结向量（不是「端口不同所以必然不同」的推理）',
    addA?.entry?.hostId === HOST_A && addB?.entry?.hostId === HOST_B,
    JSON.stringify({ a: addA?.entry?.hostId, b: addB?.entry?.hostId }),
  );
  runner.check(
    'R2-8 两台确实跨源（A/B 各自收到 OPTIONS + GET /api/info）',
    stubA.hits.includes('OPTIONS /api/info') &&
      stubA.hits.includes('GET /api/info') &&
      stubB.hits.includes('OPTIONS /api/info') &&
      stubB.hits.includes('GET /api/info'),
    JSON.stringify({ a: stubA.hits, b: stubB.hits }),
  );

  const listed = await evaluate(`window.__niniHosts.list()`);
  runner.check(
    'R2-8 清单里两条、秘密不进条目（S5）',
    Array.isArray(listed) &&
      listed.length === 2 &&
      listed.every((row) => row.hasSecret === true) &&
      (await evaluate(`localStorage.getItem('nini.web.hosts')`)).indexOf('stub-secret') === -1,
    JSON.stringify(listed),
  );

  // 清单 UI（设置页）：两条 + 当前连接只读行。
  await page.send('Page.navigate', { url: `${base}/settings?mock=1&lang=zh&tab=connectors` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await must(
    '设置页「连接器」里渲染出两条主机',
    `document.querySelectorAll('[data-testid="host-row"]').length === 2`,
    20000,
  );
  const settingsRows = await evaluate(
    `Array.from(document.querySelectorAll('[data-testid="host-row"]')).map((el) => el.getAttribute('data-host') + ':' + el.textContent)`,
  );
  log(`· 设置页主机行：${JSON.stringify(settingsRows)}`);
  runner.check(
    '设置页两条行按 hostId 区分，且文案不出现明文 token',
    settingsRows.some((row) => row.startsWith(HOST_A)) &&
      settingsRows.some((row) => row.startsWith(HOST_B)) &&
      !settingsRows.join(' ').includes('stub-secret'),
    JSON.stringify(settingsRows),
  );
  const currentRow = await evaluate(
    `(() => { const el = document.querySelector('[data-testid="hosts-current-row"]'); return el ? el.getAttribute('data-host') : null; })()`,
  );
  runner.check(
    '当前连接以只读行出现（mock 的 user_id ⇒ hostId h_5527eb65）',
    currentRow === 'h_5527eb65',
    String(currentRow),
  );
  await screenshot(page, 't688-settings-hosts.png');

  // /search：两台都 ok、共享消息 hostCount=2、cursor 续第二页
  await page.send('Page.navigate', { url: `${base}/search?mock=1&lang=zh` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await must(
    'R2-8 /search 打开且提交可用',
    `!!document.querySelector('[data-testid="federated-search-page"]') && !document.querySelector('[data-testid="federated-search-submit"]').disabled`,
    20000,
  );
  await evaluate(setterExpression('[data-testid="federated-search-input"]', 'deploy'));
  await evaluate(clickExpression('[data-testid="federated-search-submit"]'));
  await must(
    'R2-8 合并结果出现',
    `document.querySelectorAll('[data-testid="federated-item"]').length > 0`,
    20000,
  );

  const statuses = await evaluate(
    `Array.from(document.querySelectorAll('[data-testid="federated-status-item"]')).map((el) => ({ host: el.getAttribute('data-host'), status: el.getAttribute('data-status'), label: el.textContent }))`,
  );
  log(`· 状态条：${JSON.stringify(statuses)}`);
  runner.check(
    'R2-8 两台 stub 都是 status: ok',
    statuses.filter((item) => item.host === HOST_A && item.status === 'ok').length === 1 &&
      statuses.filter((item) => item.host === HOST_B && item.status === 'ok').length === 1,
    JSON.stringify(statuses),
  );
  runner.check(
    'R2-8 状态条按 label 渲染（hostId → label 映射）',
    statuses.some((item) => item.host === HOST_A && item.label.includes('stub-a')) &&
      statuses.some((item) => item.host === HOST_B && item.label.includes('stub-b')),
    JSON.stringify(statuses),
  );

  const shared = await evaluate(`(() => {
    const rows = Array.from(document.querySelectorAll('[data-testid="federated-item"]'));
    const first = rows[0];
    return first ? { count: first.getAttribute('data-host-count'), text: first.textContent } : null;
  })()`);
  runner.check(
    'R2-8 共享消息只一行且 hostCount=2',
    shared && shared.count === '2' && /deploy gateway on both hosts/.test(shared.text ?? ''),
    JSON.stringify(shared),
  );

  const order = await evaluate(`(() => {
    const stamps = Array.from(document.querySelectorAll('[data-testid="federated-item"]')).map((el) => el.getAttribute('data-created-at'));
    let ok = true;
    for (let i = 1; i < stamps.length; i += 1) if (stamps[i - 1] < stamps[i]) ok = false;
    return { ok, count: stamps.length, first: stamps[0], last: stamps[stamps.length - 1] };
  })()`);
  runner.check(
    'R2-8 合并顺序按时间倒序（不回头）',
    order.ok && order.count > 1,
    JSON.stringify(order),
  );
  await screenshot(page, 't688-registry-search-2hosts.png');

  await evaluate(clickExpression('[data-testid="federated-more"]'));
  const paged = await page.waitFor(
    `(() => { const rows = document.querySelectorAll('[data-testid="federated-item"]').length; return rows > ${order.count} ? rows : 0; })()`,
    20000,
  );
  runner.check(
    'R2-8 cursor 能续出第二页（行数增加）',
    typeof paged === 'number' && paged > order.count,
    String(paged),
  );

  /* ================= G-ADD 门禁（#3 / #4b） ================= */

  // 回到设置页的接缝（/search 也在 ?e2e 下装了接缝，但重新导航更干净）
  await page.send('Page.navigate', { url: `${base}/settings?mock=1&lang=zh&e2e=1&tab=connectors` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await must('接缝仍在（settings 重新挂载）', `!!window.__niniHosts`, 20000);

  const beforeGates = await evaluate(`localStorage.getItem('nini.web.hosts')`);
  const storageKeysBefore = await evaluate(`Object.keys(localStorage).sort()`);

  const noUser = await evaluate(
    `window.__niniHosts.add({ config: { mode: 'direct', baseUrl: 'http://127.0.0.1:${portG}/legacy', token: 'x' } })`,
  );
  log(`· addHost(老 daemon)=${JSON.stringify(noUser)}`);
  runner.check(
    'G-ADD #3 缺 user_id ⇒ 拒绝入册，文案写明版本过旧',
    noUser?.ok === false &&
      noUser?.code === 'missing_user_id' &&
      /版本过旧|too old/.test(noUser?.message ?? ''),
    JSON.stringify(noUser),
  );

  const differentTarget = await evaluate(
    `window.__niniHosts.add({ config: { mode: 'direct', baseUrl: 'http://127.0.0.1:${portG}', token: 'x' } })`,
  );
  log(`· addHost(同 userId 不同端口)=${JSON.stringify(differentTarget)}`);
  runner.check(
    'G-ADD #4b 同 hostId 同 userId 不同 target ⇒ 不静默覆盖（要确认）',
    differentTarget?.ok === false && differentTarget?.code === 'target_changed',
    JSON.stringify(differentTarget),
  );

  const afterGates = await evaluate(`localStorage.getItem('nini.web.hosts')`);
  const listedAfter = await evaluate(`window.__niniHosts.list()`);
  runner.check(
    'G-ADD 门禁失败不写任何键（条目字节逐字节不变）',
    afterGates === beforeGates &&
      JSON.stringify(await evaluate(`Object.keys(localStorage).sort()`)) ===
        JSON.stringify(storageKeysBefore),
    JSON.stringify({ same: afterGates === beforeGates }),
  );
  const stubAEntry = listedAfter.find((row) => row.hostId === HOST_A);
  runner.check(
    'G-ADD #4b 之后 A 的地址仍是原端口（没有被改成 gate 端口）',
    stubAEntry && stubAEntry.target === `http://127.0.0.1:${portA}`,
    JSON.stringify(stubAEntry),
  );

  // 确认后才替换（换 target 不改 hostId）
  const confirmed = await evaluate(
    `window.__niniHosts.add({ config: { mode: 'direct', baseUrl: 'http://127.0.0.1:${portG}', token: 'x' }, confirmTargetChange: true })`,
  );
  runner.check(
    'G-ADD #4b 用户确认后替换地址，hostId 不变（I2）',
    confirmed?.ok === true && confirmed?.entry?.hostId === HOST_A,
    JSON.stringify({ ok: confirmed?.ok, hostId: confirmed?.entry?.hostId }),
  );

  const failed = runner.summary('federated registry e2e');
  process.exitCode = failed > 0 ? 1 : 0;
} catch (error) {
  runner.check('未抛异常', false, error instanceof Error ? error.message : String(error));
  runner.summary('federated registry e2e');
  process.exitCode = 1;
} finally {
  await stopChrome(chrome);
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
}
