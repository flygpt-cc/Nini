#!/usr/bin/env node
/**
 * T686 / T731 — 侧栏多机入口 + 「按 host 打开一条合并搜索结果」端到端验收。
 *
 *   node apps/web/scripts/e2e-federated-open.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-federated-open.mjs   # 复用 dist/
 *
 * 端口拓扑：
 *
 *   C = console（`dist`；前半段用 `?mock=1` 数侧栏入口，后半段真连 stub A）
 *   A = stub daemon 1（当前连接；`user_id: u_sut_alpha`，正文 `alpha-only body`）
 *   B = stub daemon 2（切换目标； `user_id: u_sut_beta`， 正文 `beta-only body`）
 *   X = stub daemon 3（探测能过、之后 `/api/info` 401：证明切换失败会回退）
 *
 * 两个 stub 用**同一个 session id**（`ses_same`）、不同的 message id：这正是
 * 「同一 session id 在不同 host 上」的那种行 —— 断言落在**哪个 stub 收到了什么**，
 * 而不是「页面上出现了文字」。
 *
 * T731 的语义（T686 的只读预览已按用户拍板改成「点开即切连接并续聊」）：
 *
 *   T686 ① hosts=0 / 1 ⇒ 侧栏入口 0 个节点；hosts=2 ⇒ 1 个且跳 `/search`。
 *   T686 ② 结果行带 `data-host-id`（`data-local` 标当前连接）。
 *   T731 (a) 点 B 的行 ⇒ 连接真的切到 B（`nini.web.connection` + 顶栏身份 chip）。
 *   T731 (b) 切完打开的就是那条 session（标题/正文都是 B 的，A 的正文不出现）。
 *   T731 (c) 随后发一条 prompt：**只有 B 收到**，A 的 prompt 计数为 0。
 *   T731 保护  当前会话有回合在跑时先摆确认条；点「取消」一个字节都不动。
 *   T731 回退  切到 `/api/info` 401 的主机 ⇒ 自动回到原连接 + 可读提示。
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
  sleep,
  startChrome,
  startStaticServer,
  stopChrome,
} from './lib/e2e-harness.mjs';
import { screenshots } from './screenshot-out.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
/** T731 的截图落自己的目录（T686 那一批保持原样）。 */
const OUT = screenshots(WEB_DIR, 't731');

/** `hosts.test.mjs` 里的冻结向量（userId → hostId）；改算法这里就红。 */
const HOST_A = 'h_348b37a4'; // u_sut_alpha
const HOST_B = 'h_61a453ef'; // u_sut_beta
const USER_A = 'u_sut_alpha';
const USER_B = 'u_sut_beta';
const USER_X = 'u_sut_chi';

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
 * 一个跨源 stub daemon。**同一个 session id**、不同 message id 与正文，用来证明
 * 「打开的是这一行那台机器的会话」而不是「随便找一台读到什么算什么」。
 *
 * 它同时是一个**真的**直连目标：`/api/info` + `/api/sessions` + `/api/sessions/{id}/
 * snapshot` + `POST …/prompt` + `/ws`，所以「切换后能续聊」是真的发一条 prompt、
 * 真的在 WS 上收到回包，而不是断言一个假 client 被调用过。
 */
class StubDaemon {
  constructor({ user, tag, snippet, body, running = false }) {
    this.tag = tag;
    this.user = user;
    this.snippet = snippet;
    this.body = body;
    this.title = `Session on ${tag}`;
    this.status = running ? 'running' : 'idle';
    /**
     * 会话的 `updated_at` 版本号。真 daemon 每次状态变化都会把 `updated_at` 往前
     * 推，本地库（T654）按 `updated_at` 合并 —— 固定时间戳会让「上一轮的 running
     * 本地行」赢过「这一轮的 idle 线上行」，e2e 就会读到过期状态。
     */
    this.rev = 0;
    this.seq = 0;
    this.events = [];
    this.sockets = new Set();
    this.calls = [];
    this.prompts = 0;
    this.promptBodies = [];
    this.turns = 0;
    /** 下一次 `/api/info` 的延迟（模拟慢主机：切换中的状态要能被看到）。 */
    this.nextInfoDelayMs = 0;
    /** `/api/info` 直接拒绝（模拟没权限：切换必须回退）。 */
    this.failInfo = null;
  }

  get session() {
    return {
      id: SESSION_ID,
      title: this.title,
      cwd: `/tmp/nini-stub-${this.tag}`,
      model: null,
      status: this.status,
      created_at: micro(BASE),
      updated_at: micro(BASE + this.rev * 1000),
    };
  }

  async handle(req, res, url) {
    const pathname = url.pathname;
    this.calls.push(`${req.method} ${pathname}`);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS);
      res.end();
      return true;
    }
    if (pathname === '/api/info') {
      if (this.nextInfoDelayMs > 0) {
        const delay = this.nextInfoDelayMs;
        this.nextInfoDelayMs = 0;
        await sleep(delay);
      }
      if (this.failInfo) {
        json(res, this.failInfo, { code: 'unauthorized', message: 'token rejected' });
        return true;
      }
      json(res, 200, {
        server_id: `srv_stub_${this.tag}`,
        name: 'nini-stub',
        version: '0.6.1',
        protocol: 1,
        workspace: `/tmp/nini-stub-${this.tag}`,
        capabilities: ['search.recent', 'search.cursor'],
        user_id: this.user,
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/providers') {
      json(res, 200, { default: null, providers: {} });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/sessions') {
      json(res, 200, { items: [this.session] });
      return true;
    }
    if (
      req.method === 'GET' &&
      (pathname === '/api/search/recent' || pathname === '/api/search/recent/')
    ) {
      json(res, 200, {
        order: 'recent',
        items: [
          {
            sessionId: SESSION_ID,
            messageId: `msg_${this.tag}`,
            snippet: this.snippet,
            score: 1,
            createdAt: micro(BASE + (this.tag === 'a' ? 2000 : 1000)),
          },
        ],
        hasMore: false,
        next: null,
        degraded: false,
        partial: false,
      });
      return true;
    }
    if (req.method === 'GET' && pathname === `/api/sessions/${SESSION_ID}/snapshot`) {
      json(res, 200, { session: this.session, messages: this.messages(), last_seq: this.seq });
      return true;
    }
    if (req.method === 'GET' && pathname === `/api/sessions/${SESSION_ID}/messages`) {
      json(res, 200, { items: this.messages() });
      return true;
    }
    if (req.method === 'POST' && pathname === `/api/sessions/${SESSION_ID}/prompt`) {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      let text;
      try {
        const parsed = JSON.parse(raw || '{}');
        text = String(parsed?.text ?? parsed?.parts?.[0]?.text ?? '');
      } catch {
        text = '';
      }
      this.prompts += 1;
      this.promptBodies.push(text);
      json(res, 200, { session: SESSION_ID, message_id: `msg_u${this.prompts}` });
      void this.driveTurn(text);
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/tree') {
      json(res, 200, { path: '.', children: [] });
      return true;
    }
    json(res, 404, { code: 'not_found', message: `no route for ${req.method} ${pathname}` });
    return true;
  }

  messages() {
    return [
      {
        id: `msg_${this.tag}`,
        session: SESSION_ID,
        role: 'user',
        created_at: micro(BASE + (this.tag === 'a' ? 2000 : 1000)),
        parts: [
          { id: `part_${this.tag}`, message_id: `msg_${this.tag}`, type: 'text', text: this.body },
        ],
      },
    ];
  }

  attachWebSocket(server) {
    this.wss = new WS.Server({ server, path: '/ws' });
    this.wss.on('connection', (socket, req) => {
      const url = new URL(req.url || '/ws', 'http://local');
      const since = Number(url.searchParams.get('since') || '0');
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      this.send(
        socket,
        this.envelope(
          'server.hello',
          { server_id: `srv_stub_${this.tag}`, name: 'nini-stub', protocol: 1 },
          0,
        ),
      );
      for (const event of this.events) if (event.seq > since) this.send(socket, event);
    });
  }

  /** 让这台机的会话进入/退出 running（保护分支的 e2e 用）。 */
  setStatus(status) {
    this.status = status;
    this.rev += 1;
    this.emit('session.updated', { session: this.session });
  }

  async driveTurn(text) {
    this.turns += 1;
    const n = this.turns;
    this.rev += 1;
    const now = new Date().toISOString();
    this.status = 'running';
    this.emit('session.updated', {
      session: { ...this.session, status: 'running', updated_at: now },
    });
    this.emit('turn.started', { message_id: `msg_u${n}` });
    this.emit('message.created', {
      message: { id: `msg_u${n}`, session: SESSION_ID, role: 'user', created_at: now },
    });
    this.emit('part.updated', {
      message_id: `msg_u${n}`,
      part: { id: `prt_u${n}`, message_id: `msg_u${n}`, type: 'text', text },
    });
    this.emit('message.created', {
      message: { id: `msg_a${n}`, session: SESSION_ID, role: 'assistant', created_at: now },
    });
    await sleep(40);
    this.emit('part.updated', {
      message_id: `msg_a${n}`,
      part: {
        id: `prt_a${n}`,
        message_id: `msg_a${n}`,
        type: 'text',
        text: `${this.tag.toUpperCase()} replied to turn ${n}.`,
      },
    });
    this.emit('message.completed', {
      message_id: `msg_a${n}`,
      usage: { input_tokens: 6, output_tokens: 4 },
    });
    this.status = 'idle';
    this.emit('session.updated', { session: { ...this.session, status: 'idle', updated_at: now } });
    this.emit('turn.finished', { message_id: `msg_a${n}`, reason: 'completed' });
  }

  envelope(type, data, seq) {
    return { v: 1, seq, ts: new Date().toISOString(), type, session: SESSION_ID, data };
  }

  emit(type, data) {
    this.seq += 1;
    const event = this.envelope(type, data, this.seq);
    this.events.push(event);
    for (const socket of this.sockets) this.send(socket, event);
    return event;
  }

  send(socket, message) {
    if (socket.readyState !== WS.OPEN) return;
    try {
      socket.send(JSON.stringify(message));
    } catch {
      /* ignore */
    }
  }
}

async function screenshot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const buffer = Buffer.from(data, 'base64');
  await writeFile(path.join(OUT, name), buffer);
  log(`· 截图：${path.relative(WEB_DIR, path.join(OUT, name))} (${buffer.length} bytes)`);
}

const ENTRY = '[data-testid="session-federated-search"]';
const ENTRY_COUNT = `document.querySelectorAll('${ENTRY}').length`;
/** 顶栏身份 chip：`直连 · 127.0.0.1:<port>`（直连模式的可见连接标识）。 */
const CHIP_LABEL = `document.querySelector('#mode-badge .identity-chip-label')?.textContent ?? ''`;
/** 持久化的当前连接（`connectLive` 成功后写）。 */
const STORED_CONNECTION = `(() => { try { return JSON.parse(localStorage.getItem('nini.web.connection') || 'null'); } catch { return null; } })()`;

let chrome = null;
const servers = [];
/** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
const EXPECTED_CHECKS = 70;
const runner = createRunner().expect(EXPECTED_CHECKS);

try {
  await mkdir(OUT, { recursive: true });
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  const portC = await freePort();
  servers.push(await startStaticServer({ port: portC, distDir: DIST }));
  const base = `http://127.0.0.1:${portC}`;

  const daemonA = new StubDaemon({
    user: USER_A,
    tag: 'a',
    snippet: 'alpha shared row',
    body: 'alpha-only body',
    // 一开始就有一个回合在跑：T731 的保护分支要能真触发（不是靠伪造 store）。
    running: true,
  });
  const portA = await freePort();
  const serverA = await startStaticServer({
    port: portA,
    distDir: DIST,
    handleRequest: (req, res, url) => daemonA.handle(req, res, url),
  });
  servers.push(serverA);
  daemonA.attachWebSocket(serverA);

  const daemonB = new StubDaemon({
    user: USER_B,
    tag: 'b',
    snippet: 'beta shared row',
    body: 'beta-only body',
  });
  const portB = await freePort();
  const serverB = await startStaticServer({
    port: portB,
    distDir: DIST,
    handleRequest: (req, res, url) => daemonB.handle(req, res, url),
  });
  servers.push(serverB);
  daemonB.attachWebSocket(serverB);

  const daemonX = new StubDaemon({
    user: USER_X,
    tag: 'x',
    snippet: 'chi shared row',
    body: 'chi-only body',
  });
  const portX = await freePort();
  const serverX = await startStaticServer({
    port: portX,
    distDir: DIST,
    handleRequest: (req, res, url) => daemonX.handle(req, res, url),
  });
  servers.push(serverX);
  daemonX.attachWebSocket(serverX);

  log(`· 端口：console=${portC} stubA=${portA} stubB=${portB} stubX=${portX}`);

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

  const clickRow = async (hostId) =>
    evaluate(
      `(() => { const el = Array.from(document.querySelectorAll('[data-testid="federated-item"]')).find((row) => row.getAttribute('data-host-id') === ${JSON.stringify(hostId)}); if (!el) return false; el.click(); return true; })()`,
    );

  /** 打开 `/search` 并把三台的行搜出来。 */
  const openSearch = async (label) => {
    await page.send('Page.navigate', { url: `${base}/search?lang=zh` });
    await page.waitFor(`document.readyState === 'complete'`, 20000);
    await must(
      `${label}：搜索页可提交`,
      `!!document.querySelector('[data-testid="federated-search-submit"]') && !document.querySelector('[data-testid="federated-search-submit"]').disabled`,
      25000,
    );
    await evaluate(setterExpression('[data-testid="federated-search-input"]', 'shared'));
    await evaluate(clickExpression('[data-testid="federated-search-submit"]'));
    await must(
      '三台各一行',
      `document.querySelectorAll('[data-testid="federated-item"]').length >= 3`,
      25000,
    );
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
  await must(
    '单机侧栏挂载（session-search 在）',
    `!!document.querySelector('[data-testid="session-search"]')`,
    25000,
  );
  await evaluate(`new Promise((resolve) => setTimeout(resolve, 400))`);
  const zero = await evaluate(ENTRY_COUNT);
  runner.check('T686 ① hosts=0：侧栏入口 0 个节点', zero === 0, `entry=${zero}`);

  // 接缝只在 /settings 与 /search 上装（§10.5）；加主机必须先回到设置页。
  await page.send('Page.navigate', { url: `${base}/settings?mock=1&lang=zh&e2e=1` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await must('接缝（加第一台前）', `!!window.__niniHosts`);
  const addA = await addHost(portA, 'stub-a');
  await page.send('Page.navigate', { url: `${base}/?mock=1&lang=zh` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await must(
    '一台上限：侧栏挂载',
    `!!document.querySelector('[data-testid="session-search"]')`,
    25000,
  );
  await evaluate(`new Promise((resolve) => setTimeout(resolve, 400))`);
  const one = await evaluate(ENTRY_COUNT);
  runner.check(
    'T686 ① hosts=1：侧栏入口 0 个节点',
    one === 0,
    `entry=${one} (host=${addA?.entry?.hostId})`,
  );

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
  const entryCount = await evaluate(
    `document.querySelector('${ENTRY}').getAttribute('data-host-count')`,
  );
  runner.check(
    'T686 ① 入口文案写明台数',
    typeof entryText === 'string' && entryText.includes('2') && entryCount === '2',
    JSON.stringify({ entryText, entryCount }),
  );

  await evaluate(clickExpression(ENTRY));
  await must('T686 ① 入口跳 /search', `location.pathname === '/search'`, 15000);
  const active = await evaluate(`document.querySelector('${ENTRY}')?.getAttribute('aria-current')`);
  runner.check(
    'T686 ① 在 /search 上入口是当前页（aria-current=page）',
    active === 'page',
    String(active),
  );

  /* ========== 3. 搜索结果：行带 hostId（mock 当前连接） =============== */

  await must(
    '搜索页可提交',
    `!!document.querySelector('[data-testid="federated-search-page"]') && !document.querySelector('[data-testid="federated-search-submit"]').disabled`,
  );
  await evaluate(setterExpression('[data-testid="federated-search-input"]', 'shared'));
  await evaluate(clickExpression('[data-testid="federated-search-submit"]'));
  await must(
    '合并结果出现（两台各一行）',
    `document.querySelectorAll('[data-testid="federated-item"]').length >= 2`,
    25000,
  );

  const rows =
    await evaluate(`Array.from(document.querySelectorAll('[data-testid="federated-item"]')).map((el) => ({
    host: el.getAttribute('data-host-id'),
    hosts: el.getAttribute('data-hosts'),
    local: el.getAttribute('data-local'),
    badge: el.querySelector('[data-testid="federated-item-host"]')?.textContent ?? null,
  }))`);
  log(`· 结果行：${JSON.stringify(rows)}`);
  runner.check(
    'T686 ② 每条结果都带 data-host-id（两个 stub 各一行）',
    rows.length >= 2 &&
      rows.some((row) => row.host === HOST_A) &&
      rows.some((row) => row.host === HOST_B),
    JSON.stringify(rows),
  );
  runner.check(
    'T686 ② 行内的 host 标识与 data-host-id 一致（不是全局那台）',
    rows.every(
      (row) =>
        row.badge &&
        row.badge.includes(row.host === HOST_A ? 'stub-a' : row.host === HOST_B ? 'stub-b' : '?'),
    ),
    JSON.stringify(rows.map((row) => ({ host: row.host, badge: row.badge }))),
  );

  /* ========== 4. T731：点 B 的行 = 切连接 + 续聊 ====================== */

  // 换到**真的**直连 A（不再用 mock）：只有真连接才能验收「切过去还能聊」。
  await evaluate(`(() => { localStorage.clear(); sessionStorage.clear(); return true; })()`);
  await page.send('Page.navigate', { url: `${base}/connect?lang=zh&e2e=1` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await must('连接页渲染', `!!document.querySelector('.mode-switch')`, 20000);
  await evaluate(setterExpression('input[name="baseUrl"]', `http://127.0.0.1:${portA}`));
  await evaluate(setterExpression('input[name="token"]', 'stub-a'));
  await evaluate(clickExpression('button[type="submit"]'));
  await must('进入控制台（当前连接 = stub A）', `!!document.querySelector('.topbar')`, 25000);
  await must('A 的会话列表已加载', `document.body.textContent.includes('Session on a')`, 25000);

  await page.send('Page.navigate', { url: `${base}/settings?lang=zh&e2e=1` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await must('接缝（真连接下重新安装）', `!!window.__niniHosts`);
  await addHost(portA, 'stub-a');
  await addHost(portB, 'stub-b');
  // 第三台：先入册（探测能过），再把 `/api/info` 打死 —— 用来验「切失败要回退」。
  const addX = await addHost(portX, 'stub-x');
  const hostX = addX?.entry?.hostId;
  runner.check(
    '第三台入册（失败回退场景）',
    typeof hostX === 'string' && hostX.startsWith('h_'),
    String(hostX),
  );
  daemonX.failInfo = 401;

  await openSearch('真连接');
  const beforeChip = await evaluate(CHIP_LABEL);
  const beforeStored = await evaluate(STORED_CONNECTION);
  runner.check(
    'T731 (a) 切换前：顶栏身份与持久化连接都是 A',
    beforeChip.includes(`127.0.0.1:${portA}`) &&
      beforeStored?.baseUrl === `http://127.0.0.1:${portA}`,
    JSON.stringify({ beforeChip, beforeStored }),
  );
  const rowsReal =
    await evaluate(`Array.from(document.querySelectorAll('[data-testid="federated-item"]')).map((el) => ({
    host: el.getAttribute('data-host-id'),
    local: el.getAttribute('data-local'),
  }))`);
  runner.check(
    'T731 A 自己的行仍标 data-local=true（当前主机的行行为不变）',
    rowsReal.some((row) => row.host === HOST_A && row.local === 'true') &&
      rowsReal.some((row) => row.host === HOST_B && row.local === 'false'),
    JSON.stringify(rowsReal),
  );
  await screenshot(page, 't731-before-switch-connection-a.png');

  /* ---- 4a. 保护：当前会话有回合在跑 ⇒ 先确认，取消则一个字节都不动 ---- */

  await clickRow(HOST_B);
  await must(
    'T731 保护：有运行中的回合时先摆确认条',
    `(() => { const el = document.querySelector('[data-testid="federated-switch-confirm"]'); return !!el && el.getAttribute('data-host') === ${JSON.stringify(HOST_B)} && el.getAttribute('data-risk') === 'running'; })()`,
    15000,
  );
  const riskCopy = await evaluate(`(() => {
    const el = document.querySelector('[data-testid="federated-switch-confirm"]');
    return {
      title: el.querySelector('[data-testid="federated-switch-title"]').textContent,
      reason: el.querySelector('[data-testid="federated-switch-reason"]').textContent,
      risk: el.querySelector('[data-testid="federated-switch-risk"]').textContent,
      buttons: Array.from(el.querySelectorAll('button')).map((b) => b.textContent),
    };
  })()`);
  log(`· 确认条：${JSON.stringify(riskCopy)}`);
  runner.check(
    'T731 保护：确认条写明目标主机与「事件流会断」',
    riskCopy.title.includes('stub-b') &&
      /事件流/.test(riskCopy.risk) &&
      /回合在运行/.test(riskCopy.risk),
    JSON.stringify(riskCopy),
  );
  await screenshot(page, 't731-switch-blocked-running.png');

  await evaluate(clickExpression('[data-testid="federated-switch-cancel"]'));
  await must(
    '取消后确认条消失',
    `document.querySelector('[data-testid="federated-switch-confirm"]') === null`,
    8000,
  );
  const afterCancel = await evaluate(STORED_CONNECTION);
  runner.check(
    'T731 保护：点「取消」⇒ 连接、持久化、页面都没动',
    afterCancel?.baseUrl === `http://127.0.0.1:${portA}` &&
      (await evaluate(`location.pathname === '/search'`)) === true &&
      (await evaluate(`document.querySelectorAll('[data-testid="federated-item"]').length`)) >= 3,
    JSON.stringify({ afterCancel }),
  );

  /* ---- 4b. 回合结束 ⇒ 点 B 的行 = 真的切过去（切换中要有交代） ------- */

  // A 的回合结束：把 daemon 的会话状态改成 idle 再重载页面 —— 列表里的 `status`
  // 就是「服务端说这个会话现在闲不闲」的唯一来源，重载一次是最干净的读法。
  daemonA.setStatus('idle'); // 状态真的变了：`updated_at` 随之前进（本地库才不会赢）
  // T1047 — 两台 host 共用同一个 session id，本地库按 `updated_at` 合并行；
  // B 的行必须比 A 已缓存的那行新，否则 A 的旧标题会赢合并（T1099 的 flaky
  // 根因：B 的 rev 一直是 0，A 刚被 setStatus 推到 1）。切换前把 B 推进。
  daemonB.rev = daemonA.rev + 5;
  await openSearch('回合结束');
  // 让 B 的 `/api/info` 慢 900ms：切换中的「正在切换到 stub-b」要能被看到/截到。
  daemonB.nextInfoDelayMs = 900;
  await clickRow(HOST_B);
  const sawSwitching = await page.waitFor(
    `(() => { const el = document.querySelector('[data-testid="boot-label"]'); return !!el && el.textContent.includes('正在切换到 stub-b'); })()`,
    15000,
  );
  runner.check(
    'T731 切换中：「正在切换到 stub-b」摆出来',
    Boolean(sawSwitching),
    String(sawSwitching),
  );
  if (sawSwitching) await screenshot(page, 't731-switching-to-b.png');

  await must('T731 切换完成：落到会话页', `location.pathname === '/'`, 30000);
  await must(
    'T731 (b) 打开的是 B 的那条会话（正文是 B 的）',
    `document.body.textContent.includes('beta-only body')`,
    25000,
  );

  const after = await evaluate(`(() => ({
    chip: ${CHIP_LABEL},
    stored: ${STORED_CONNECTION},
    text: document.body.textContent,
    hasComposer: !!document.querySelector('.composer textarea'),
  }))()`);
  runner.check(
    'T731 (a) 连接真的切到 B：顶栏身份 + 持久化 `nini.web.connection` 都是 B',
    after.chip.includes(`127.0.0.1:${portB}`) &&
      after.stored?.baseUrl === `http://127.0.0.1:${portB}`,
    JSON.stringify({ chip: after.chip, stored: after.stored }),
  );
  runner.check(
    'T731 (b) 打开的是 B 的标题，A 的正文不在页面上',
    after.text.includes('Session on b') && !after.text.includes('alpha-only body'),
    after.text.slice(0, 200),
  );
  runner.check('T731 (b) 切换后是**可对话**的（composer 在）', after.hasComposer === true);
  await screenshot(page, 't731-switched-b-can-chat.png');

  /* ---- 4c. 续聊：发一条 prompt，只有 B 收到 -------------------------- */

  const promptsBefore = { a: daemonA.prompts, b: daemonB.prompts };
  await evaluate(setterExpression('.composer textarea', 'T731 切过来继续聊'));
  await must(
    '发送按钮可用',
    `!document.querySelector('.composer-actions .btn.primary')?.disabled`,
    15000,
  );
  await evaluate(clickExpression('.composer-actions .btn.primary'));
  await must(
    'B 的回包出现在会话里',
    `document.body.textContent.includes('B replied to turn 1.')`,
    25000,
  );
  await screenshot(page, 't731-switched-b-sent.png');

  runner.check(
    'T731 (c) 只有 B 收到 prompt（A 为 0）',
    daemonB.prompts === promptsBefore.b + 1 && daemonA.prompts === promptsBefore.a,
    JSON.stringify({ a: daemonA.prompts, b: daemonB.prompts, before: promptsBefore }),
  );
  runner.check(
    'T731 (c) prompt 正文就是用户键入的那条',
    daemonB.promptBodies.at(-1) === 'T731 切过来继续聊',
    JSON.stringify(daemonB.promptBodies),
  );

  /* ---- 4d. 同一 session id 的 A 行 ⇒ 切回 A（不串台） ---------------- */

  await openSearch('当前在 B');
  const rowsOnB =
    await evaluate(`Array.from(document.querySelectorAll('[data-testid="federated-item"]')).map((el) => ({
    host: el.getAttribute('data-host-id'),
    local: el.getAttribute('data-local'),
  }))`);
  runner.check(
    'T731 当前连接已换到 B：B 的行 data-local=true，A 的行 false',
    rowsOnB.some((row) => row.host === HOST_B && row.local === 'true') &&
      rowsOnB.some((row) => row.host === HOST_A && row.local === 'false'),
    JSON.stringify(rowsOnB),
  );

  await clickRow(HOST_A);
  await must('T731 切回 A：落到会话页', `location.pathname === '/'`, 30000);
  await must(
    'T731 同一 session id 在 A 上是 A 的正文（不串台）',
    `document.body.textContent.includes('alpha-only body')`,
    25000,
  );
  const backOnA = await evaluate(
    `(() => ({ chip: ${CHIP_LABEL}, stored: ${STORED_CONNECTION} }))()`,
  );
  runner.check(
    'T731 切回 A：连接与持久化都回到 A',
    backOnA.chip.includes(`127.0.0.1:${portA}`) &&
      backOnA.stored?.baseUrl === `http://127.0.0.1:${portA}`,
    JSON.stringify(backOnA),
  );

  /* ---- 4e. 切换失败 ⇒ 回退到原连接 + 可读提示 ------------------------ */

  const promptsBeforeX = { a: daemonA.prompts, x: daemonX.prompts };
  await openSearch('失败场景');
  await clickRow(hostX);
  await must(
    'T731 回退：切换失败给出可读提示',
    `(document.querySelector('.toasts')?.textContent ?? '').includes('切换到 stub-x 失败')`,
    25000,
  );
  const failure = await evaluate(`(() => ({
    toasts: document.querySelector('.toasts')?.textContent ?? '',
    chip: ${CHIP_LABEL},
    stored: ${STORED_CONNECTION},
    onConnectPage: !!document.querySelector('.mode-switch'),
  }))()`);
  log(`· 失败回退：${JSON.stringify(failure)}`);
  runner.check(
    'T731 回退：提示写明「已回到原来的连接」，没有停在半切换（不在连接页）',
    /已回到原来的连接/.test(failure.toasts) && failure.onConnectPage === false,
    JSON.stringify(failure),
  );
  runner.check(
    'T731 回退：连接与持久化仍是 A',
    failure.chip.includes(`127.0.0.1:${portA}`) &&
      failure.stored?.baseUrl === `http://127.0.0.1:${portA}`,
    JSON.stringify(failure),
  );
  runner.check(
    'T731 回退：失败的那台一个 prompt 都没收到',
    daemonX.prompts === promptsBeforeX.x && daemonA.prompts === promptsBeforeX.a,
    JSON.stringify({ a: daemonA.prompts, x: daemonX.prompts, before: promptsBeforeX }),
  );
  await screenshot(page, 't731-switch-failed-rolled-back.png');

  /* ========== 5. 摘掉主机 ⇒ 入口回 1 台 / 0 台（mock 路径仍不变） ===== */

  await page.send('Page.navigate', { url: `${base}/settings?mock=1&lang=zh&e2e=1` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await must('接缝仍在（摘主机前）', `!!window.__niniHosts`);
  await evaluate(`window.__niniHosts.remove(${JSON.stringify(HOST_B)})`);
  await page.send('Page.navigate', { url: `${base}/?mock=1&lang=zh` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await must(
    '摘掉一台后侧栏挂载',
    `!!document.querySelector('[data-testid="session-search"]')`,
    25000,
  );
  await evaluate(`new Promise((resolve) => setTimeout(resolve, 400))`);
  const stillTwo = await evaluate(ENTRY_COUNT);
  runner.check('T686 ① 清单还剩 2 台（A、X）：入口仍在 1 个', stillTwo === 1, `entry=${stillTwo}`);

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
  await must(
    '窄屏切到「列表那一屏」',
    `document.querySelector('.shell')?.getAttribute('data-narrow') === 'list'`,
    10000,
  );
  const narrow = await evaluate(`(() => {
    const el = document.querySelector('${ENTRY}');
    if (!el) return null;
    const box = el.getBoundingClientRect();
    return { count: document.querySelectorAll('${ENTRY}').length, width: Math.round(box.width), height: Math.round(box.height), text: el.textContent };
  })()`);
  runner.check(
    'T686 ① 窄屏列表屏也渲染同一个入口（可见，非 0×0）',
    narrow &&
      narrow.count === 1 &&
      narrow.width > 0 &&
      narrow.height > 0 &&
      narrow.text.includes('2'),
    JSON.stringify(narrow),
  );

  const failed = runner.summary('federated open e2e (T686 + T731)');
  process.exitCode = failed > 0 ? 1 : 0;
} catch (error) {
  runner.check('未抛异常', false, error instanceof Error ? error.message : String(error));
  runner.summary('federated open e2e (T686 + T731)');
  process.exitCode = 1;
} finally {
  await stopChrome(chrome);
  await Promise.all(
    servers.map(
      (server) =>
        new Promise((resolve) => {
          try {
            server.close(resolve);
          } catch {
            resolve();
          }
        }),
    ),
  );
}
