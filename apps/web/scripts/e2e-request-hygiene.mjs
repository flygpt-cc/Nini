#!/usr/bin/env node
/**
 * Request-hygiene E2E for the web console — "one conversation, one request".
 *
 *   node apps/web/scripts/e2e-request-hygiene.mjs           # fake service, 665 sessions
 *   node apps/web/scripts/e2e-request-hygiene.mjs --real    # real nini-service, 665 sessions
 *
 * Everything is counted from the **browser side** with the CDP `Network` domain
 * (not from the service's own log), because the requirement is about what the
 * client puts on the wire:
 *
 *   A. cold open (665 sessions seeded, one with 665 messages)
 *      → exactly the allow-listed reads (info + sessions?limit=30 + one snapshot
 *        page + one git probe + one file tree), 1 × WebSocket. Nothing scales
 *        with the session/message count.
 *
 * KNOWN RED (T1099) — product bug, card
 * `task-resumefromforeground-onhello-hellos-1-4-2-6e9e66`. Section F counts what
 * a foreground resume puts on the wire. It gets **four** reads
 * (snapshot, sessions, snapshot, sessions) where the store's own comment promises
 * "exactly 2 reads": `resumeFromForeground` refreshes the list + the open tail,
 * and the stream it re-attaches then fires `server.hello` → `onHello` (hellos>1)
 * → the same two refreshes again. Script stays red on purpose; do not change
 * `=== 2` to `<= 4`.
 *   B. opening another conversation → 1 snapshot, 0 info, 0 sessions.
 *   C. re-opening an already loaded conversation → 0 requests.
 *   D. scroll to the bottom of the session list → exactly 1 more page request.
 *   E. page hidden → the WS closes and *no* request is sent while hidden.
 *   F. page visible → WS re-opens with `since=<lastSeq>`, exactly 2 refreshes
 *      (session list + conversation tail), events emitted while hidden are
 *      replayed and applied once.
 *
 * `--real` replaces the fake with the real `nini_service` (same 665 sessions),
 * which is where the `before` cursor for sessions is known to be a no-op until
 * the service grows one; the script asserts the client-side degradation (one
 * page request, then stop) instead of looping.
 *
 * Exit code 0 only when every check passes.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import WS from 'ws';

import {
  buildWeb,
  captureFailure,
  connectCdp,
  createRunner,
  freePort,
  httpJson,
  log,
  makeMust,
  openPage,
  sleep,
  startChrome,
  startStaticServer,
  stopChrome,
} from './lib/e2e-harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const PYTHON = path.join(REPO_ROOT, '.venv', 'bin', 'python');

const TOKEN = 'e2e-hygiene-token';
const SESSION_COUNT = 665;
const MESSAGE_COUNT = 665;
const FIRST_PAGE = 30;
const CONTEXT = {};

// ---------------------------------------------------------------------------
// fake service: 665 sessions, 665 messages on the first one, real paging
// ---------------------------------------------------------------------------

function sessionAt(index) {
  return {
    id: `ses_${String(index).padStart(4, '0')}`,
    title: `会话 #${index + 1}`,
    cwd: '/tmp/nini-hygiene',
    model: 'nini-hygiene',
    status: 'idle',
    created_at: new Date(Date.UTC(2026, 0, 2) - index * 60_000).toISOString(),
    updated_at: new Date(Date.UTC(2026, 0, 2) - index * 60_000).toISOString(),
  };
}

class FakeService {
  constructor() {
    this.sessions = Array.from({ length: SESSION_COUNT }, (_, index) => sessionAt(index));
    this.seq = 100;
    this.history = [];
    this.sockets = new Set();
    this.wss = null;
    /** Every REST hit, for ordering assertions (CDP is the primary counter). */
    this.requests = [];
    /** Every WS handshake's `since`, in order. */
    this.wsSince = [];
  }

  messagesFor(sessionId) {
    const index = Number(sessionId.slice(4)) || 0;
    const count =
      sessionId === this.sessions[0].id ? MESSAGE_COUNT : sessionId.endsWith('0001') ? 5 : 3;
    const base = Date.parse(sessionAt(index).created_at);
    return Array.from({ length: count }, (_, i) => {
      const id = `msg_${sessionId}_${String(i).padStart(4, '0')}`;
      return {
        id,
        session: sessionId,
        role: i % 2 === 0 ? 'user' : 'assistant',
        created_at: new Date(base + i * 1000).toISOString(),
        parts: [{ id: `${id}_p`, message_id: id, type: 'text', text: `消息 ${i + 1}` }],
      };
    });
  }

  /** Newest page; `before` is the oldest loaded window seq (string). */
  page(items, rawLimit, rawBefore, withSeq) {
    let end = items.length;
    if (rawBefore) {
      const token = String(rawBefore);
      if (/^\d+$/.test(token)) end = Math.max(0, Math.min(Number(token) - 1, items.length));
    }
    const limit = rawLimit ? Math.max(1, Math.min(Number(rawLimit), 1000)) : 200;
    const start = Math.max(0, end - limit);
    const slice = items.slice(start, end);
    return {
      items: withSeq ? slice.map((item, i) => ({ ...item, seq: start + i + 1 })) : slice,
      hasMore: start > 0,
      oldestSeq: slice.length ? start + 1 : null,
    };
  }

  async handle(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== '/health' && !pathname.startsWith('/api/')) return false;
    this.requests.push({ method: req.method, path: pathname, query: url.search });
    if (pathname === '/health') {
      this.json(res, 200, { ok: true, name: 'nini-hygiene-e2e', version: '0.1.0' });
      return true;
    }
    if ((req.headers.authorization || '') !== `Bearer ${TOKEN}`) {
      this.json(res, 401, { code: 'unauthorized', message: 'bad token' });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/info') {
      this.json(res, 200, {
        server_id: 'srv_hygiene_e2e',
        name: 'nini-hygiene-e2e',
        version: '0.1.0',
        protocol: 1,
        workspace: '/tmp/nini-hygiene',
        capabilities: ['messages.page', 'snapshot'],
        model: 'nini-hygiene',
        model_source: 'file',
        provider_id: 'nini',
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/providers') {
      this.json(res, 200, { default: 'nini/nini-hygiene', providers: [] });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/sessions') {
      const limit = Number(url.searchParams.get('limit') || '50');
      const before = url.searchParams.get('before');
      const filtered = before
        ? this.sessions.filter((session) => session.updated_at < before)
        : this.sessions;
      this.json(res, 200, { items: filtered.slice(0, limit) });
      return true;
    }
    const sessionMatch = /^\/api\/sessions\/([^/]+)\/(snapshot|messages)$/.exec(pathname);
    if (req.method === 'GET' && sessionMatch) {
      const sessionId = decodeURIComponent(sessionMatch[1]);
      const session = this.sessions.find((item) => item.id === sessionId);
      if (!session) {
        this.json(res, 404, { code: 'not_found', message: 'no session' });
        return true;
      }
      const items = this.messagesFor(sessionId);
      const page = this.page(
        items,
        url.searchParams.get('limit'),
        url.searchParams.get('before'),
        true,
      );
      if (sessionMatch[2] === 'snapshot') {
        this.json(res, 200, {
          session,
          messages: page.items,
          last_seq: this.seq,
          has_more: page.hasMore,
          oldest_seq: page.oldestSeq,
        });
      } else {
        this.json(res, 200, {
          items: page.items,
          has_more: page.hasMore,
          oldest_seq: page.oldestSeq,
        });
      }
      return true;
    }
    // `/api/git/probe` — one cheap `rev-parse` per conversation per connection
    // (`useStore.probeGit`). It must answer with a **real** result here: the
    // store only caches real answers (404 / 503 are "we learned nothing"), so a
    // fake that 404s makes every re-open probe again and the "0 requests"
    // checks below measure the fake's behaviour instead of the client's.
    if (req.method === 'GET' && pathname === '/api/git/probe') {
      const sessionId = url.searchParams.get('session') || '';
      const session = this.sessions.find((item) => item.id === sessionId);
      this.json(res, 200, {
        is_git: true,
        is_root: true,
        root: session?.cwd ?? '/tmp/nini-hygiene',
        branch: 'main',
        sha: 'a1b2c3d',
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/tree') {
      const treePath = url.searchParams.get('path') || '.';
      const children =
        treePath === '.'
          ? [{ name: 'sub', path: 'sub', type: 'dir' }]
          : treePath === 'sub'
            ? [{ name: 'a.ts', path: 'sub/a.ts', type: 'file', size: 3 }]
            : [];
      this.json(res, 200, { path: treePath, children });
      return true;
    }
    this.json(res, 404, { code: 'not_found', message: `${req.method} ${pathname}` });
    return true;
  }

  attachWebSocket(server) {
    this.wss = new WS.Server({ server, path: '/ws' });
    this.wss.on('connection', (socket, req) => {
      const url = new URL(req.url || '/ws', 'http://local');
      const since = Number(url.searchParams.get('since') || '0');
      this.wsSince.push(since);
      if (url.searchParams.get('token') !== TOKEN) {
        socket.close(4401, 'unauthorized');
        return;
      }
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      socket.on('message', (data) => {
        try {
          if (JSON.parse(data.toString()).type === 'ping')
            this.send(socket, { type: 'pong', seq: this.seq });
        } catch {
          /* ignore */
        }
      });
      this.send(socket, {
        v: 1,
        seq: this.seq,
        ts: new Date().toISOString(),
        type: 'server.hello',
        session: null,
        data: {
          server_id: 'srv_hygiene_e2e',
          name: 'nini-hygiene-e2e',
          version: '0.1.0',
          protocol: 1,
          workspace: '/tmp/nini-hygiene',
        },
      });
      // Contract §4: replay only what the client missed.
      for (const event of this.history) if (event.seq > since) this.send(socket, event);
    });
  }

  emit(type, data) {
    this.seq += 1;
    const event = {
      v: 1,
      seq: this.seq,
      ts: new Date().toISOString(),
      type,
      session: this.sessions[0].id,
      data,
    };
    this.history.push(event);
    for (const socket of this.sockets) this.send(socket, event);
  }

  send(socket, message) {
    if (socket.readyState !== WS.OPEN) return;
    try {
      socket.send(JSON.stringify(message));
    } catch {
      /* ignore */
    }
  }

  json(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
    });
    res.end(body);
  }
}

// ---------------------------------------------------------------------------
// real service (--real): same 665 sessions, seeded through the public REST API
// ---------------------------------------------------------------------------

async function startRealService({ home, workspace, port }) {
  if (!existsSync(PYTHON)) throw new Error(`找不到 ${PYTHON}：先 uv sync`);
  const output = [];
  const proc = spawn(
    PYTHON,
    [
      '-m',
      'nini_service',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--home',
      home,
      '--workspace',
      workspace,
      '--no-watch',
      '--log-level',
      'warning',
    ],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        NINI_RUNTIME: 'core',
        NINI_HOME: home,
        NINI_MODEL: 'nini-hygiene',
        NINI_API_KEY: 'e2e',
        NO_PROXY: '127.0.0.1,localhost',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  proc.stdout.on('data', (part) => output.push(part.toString()));
  proc.stderr.on('data', (part) => output.push(part.toString()));
  const deadline = Date.now() + 60_000;
  const base = `http://127.0.0.1:${port}`;
  for (;;) {
    if (proc.exitCode !== null)
      throw new Error(`nini-service 启动失败：${output.join('').slice(-2000)}`);
    try {
      const { status } = await httpJson(`${base}/health`);
      if (status === 200) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error(`nini-service 60s 内没起来`);
    await sleep(150);
  }
  const token = (await readFile(path.join(home, 'token'), 'utf8')).trim();
  return { proc, base, token };
}

/** Seed N sessions through `POST /api/sessions` (the only public write path). */
async function seedSessions({ base, token, count }) {
  for (let index = 0; index < count; index += 1) {
    const { status } = await httpJson(`${base}/api/sessions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ title: `会话 #${index + 1}` }),
    });
    if (status !== 201 && status !== 200) throw new Error(`seed session ${index} → ${status}`);
  }
}

// ---------------------------------------------------------------------------
// CDP network recorder
// ---------------------------------------------------------------------------

function createNetworkRecorder() {
  const requests = [];
  const wsCreated = [];
  const wsClosed = [];
  const onEvent = (message) => {
    if (message.method === 'Network.requestWillBeSent') {
      const { request, type } = message.params;
      if (type !== 'Fetch' && type !== 'XHR') return;
      requests.push({ url: request.url, method: request.method });
    } else if (message.method === 'Network.webSocketCreated') {
      wsCreated.push(message.params.url);
    } else if (message.method === 'Network.webSocketClosed') {
      wsClosed.push(message.params.requestId);
    }
  };
  return {
    requests,
    wsCreated,
    wsClosed,
    onEvent,
    reset() {
      requests.length = 0;
      wsCreated.length = 0;
      wsClosed.length = 0;
    },
  };
}

/**
 * Every API path a cold open may talk to, and **why** — an allow-list, so a new
 * request cannot slip into the "cold open" count by simply existing.
 *
 *   /api/info       capabilities + protocol for the handshake
 *   /api/sessions   the list's first page (limit=30, never the whole list)
 *   /snapshot       the open conversation's newest page
 *   /api/git/probe  one cheap `rev-parse` per conversation per connection; the
 *                   git chip in the context bar needs it, it is cached per
 *                   (host, session) and a failed probe is not cached
 *   /api/files/tree the right panel's default tab is 文件, root only, depth=1
 */
const COLD_OPEN_PATHS = [
  '/api/info',
  '/api/sessions',
  'snapshot',
  '/api/git/probe',
  '/api/files/tree',
];

/** Paths one *newly opened* conversation may add (snapshot + its git probe). */
const OPEN_CONVERSATION_PATHS = ['snapshot', '/api/git/probe'];

const apiCalls = (requests) =>
  requests.filter((request) => {
    const url = new URL(request.url, 'http://local');
    return url.pathname === '/health' || url.pathname.startsWith('/api/');
  });

const pathsOf = (calls) => calls.map((call) => new URL(call.url, 'http://local').pathname);

const countPath = (calls, pattern) => calls.filter((call) => pattern.test(call.url)).length;

const queryOf = (call) => new URL(call.url, 'http://local').searchParams;

// ---------------------------------------------------------------------------
// scenario
// ---------------------------------------------------------------------------

async function runScenario({ runner, page, service, real, webBase, token }) {
  const { evaluate, waitFor } = page;
  const must = makeMust(runner, waitFor);

  // --- cold open with a pre-saved direct connection (no connect-form traffic)
  await evaluate(`window.location.assign(${JSON.stringify(`${webBase}/connect`)})`);
  await must(
    '连接页可渲染（写入 localStorage 的同一 origin）',
    `!!document.querySelector('.mode-switch')`,
    20000,
  );
  await evaluate(
    `window.localStorage.setItem('nini.web.connection', JSON.stringify({ mode: 'direct', baseUrl: '', token: ${JSON.stringify(token)} }))`,
  );
  service.requests.length = 0;
  service.wsSince.length = 0;
  CONTEXT.net.reset();

  await evaluate(`window.location.assign(${JSON.stringify(`${webBase}/`)})`);
  await must('控制台挂载', `!!document.querySelector('.topbar')`, 20000);
  await must(
    '会话列表出现（首屏 30 条）',
    `document.querySelectorAll('.session-item').length === 30`,
  );
  // Let a stray second mount / duplicate request surface before counting.
  await sleep(600);
  await must('WS 已连接', `document.querySelector('.pill-connected') !== null`, 10000);

  const coldCalls = apiCalls(CONTEXT.net.requests);
  const coldPaths = pathsOf(coldCalls);

  runner.check(
    '冷启动 GET /api/info 只有 1 次',
    countPath(coldCalls, /\/api\/info$/) === 1,
    JSON.stringify(coldPaths),
  );
  runner.check(
    '冷启动会话列表只有 1 次且 limit=30（不全量拉 665 条）',
    countPath(coldCalls, /\/api\/sessions(\?|$)/) === 1 &&
      coldCalls
        .filter((call) => /\/api\/sessions(\?|$)/.test(call.url))
        .every((call) => queryOf(call).get('limit') === String(FIRST_PAGE)),
    JSON.stringify(service.requests),
  );
  const snapshotCalls = coldCalls.filter((call) => /\/snapshot/.test(call.url));
  const snapshotLimit = Number(snapshotCalls[0] ? queryOf(snapshotCalls[0]).get('limit') : NaN);
  runner.check(
    `冷启动 snapshot 只有 1 次且是一页（limit=${snapshotLimit}，1..200，不是 665 条消息）`,
    snapshotCalls.length === 1 &&
      Number.isInteger(snapshotLimit) &&
      snapshotLimit > 0 &&
      snapshotLimit <= 200 &&
      snapshotLimit < MESSAGE_COUNT,
    JSON.stringify(coldPaths),
  );
  runner.check(
    '冷启动只有 1 条 WS',
    CONTEXT.net.wsCreated.length === 1,
    JSON.stringify(CONTEXT.net.wsCreated),
  );
  runner.check(
    '冷启动没有 /health 之类的额外探测',
    countPath(coldCalls, /\/health$/) === 0,
    JSON.stringify(coldPaths),
  );
  runner.check(
    '冷启动没有任何 API 路径被请求两次（不重复、不全量、无预取）',
    ['/api/info', '/api/sessions', 'snapshot', '/api/files/tree'].every(
      (pattern) =>
        countPath(
          coldCalls,
          pattern.startsWith('/api/') ? new RegExp(`${pattern}(\\?|$)`) : new RegExp(pattern),
        ) <= 1,
    ),
    JSON.stringify(coldPaths),
  );
  runner.check(
    `冷启动只碰白名单里的路径（${COLD_OPEN_PATHS.join(' + ')}），一条不多`,
    coldCalls.length === COLD_OPEN_PATHS.length &&
      COLD_OPEN_PATHS.every(
        (pattern) =>
          countPath(
            coldCalls,
            pattern.startsWith('/api/') ? new RegExp(`${pattern}(\\?|$)`) : new RegExp(pattern),
          ) === 1,
      ),
    `${coldCalls.length}: ${JSON.stringify(coldPaths)}`,
  );
  runner.check(
    `RequestStats：没有重复请求、wsConnects=1、requests=${COLD_OPEN_PATHS.length}`,
    (await evaluate(
      `window.__niniStats && window.__niniStats.wsConnects === 1 && window.__niniStats.requests <= ${COLD_OPEN_PATHS.length}`,
    )) === true,
    JSON.stringify(
      await evaluate('window.__niniStats && JSON.parse(JSON.stringify(window.__niniStats))'),
    ),
  );

  // --- A2. file tree is lazy: root at depth 1, children only when expanded
  const treeCalls = () =>
    apiCalls(CONTEXT.net.requests).filter((call) => /\/api\/files\/tree/.test(call.url));
  runner.check(
    '冷启动文件树只请求根目录一次且 depth=1（不预取下一层）',
    treeCalls().length === 1 && queryOf(treeCalls()[0]).get('depth') === '1',
    JSON.stringify(treeCalls().map((call) => call.url)),
  );
  if (!real) {
    const beforeTree = apiCalls(CONTEXT.net.requests).length;
    await evaluate(`(() => {
      const row = [...document.querySelectorAll('.tree-row.is-dir')].find((el) => el.textContent.includes('sub'));
      if (!row) return false;
      row.click();
      return true;
    })()`);
    await must('展开目录后出现子文件', `document.body.textContent.includes('a.ts')`, 8000);
    await sleep(300);
    const expandCalls = apiCalls(CONTEXT.net.requests).slice(beforeTree);
    runner.check(
      '展开目录 = 1 次请求，path 指向该目录且 depth=1',
      expandCalls.length === 1 &&
        /\/api\/files\/tree/.test(expandCalls[0].url) &&
        queryOf(expandCalls[0]).get('path') === 'sub' &&
        queryOf(expandCalls[0]).get('depth') === '1',
      JSON.stringify(expandCalls.map((call) => call.url)),
    );
  }

  // --- B. open another conversation: one snapshot, nothing else
  const beforeB = apiCalls(CONTEXT.net.requests).length;
  const secondTitle = await evaluate(
    `document.querySelectorAll('.session-item .session-title')[1]?.textContent ?? ''`,
  );
  runner.check(
    '第 2 条会话有标题',
    typeof secondTitle === 'string' && secondTitle.length > 0,
    String(secondTitle),
  );
  await evaluate(`document.querySelectorAll('.session-item')[1].click()`);
  await must(
    '切到第 2 个会话',
    `document.querySelector('.topbar-title')?.textContent?.includes(${JSON.stringify(secondTitle)})`,
  );
  await sleep(500);
  const bCalls = apiCalls(CONTEXT.net.requests).slice(beforeB);
  runner.check(
    `打开会话 = 1 次 snapshot + 1 次 git/probe（0 info / 0 sessions）`,
    bCalls.length === OPEN_CONVERSATION_PATHS.length &&
      OPEN_CONVERSATION_PATHS.every((pattern) =>
        bCalls.some((call) => new RegExp(pattern).test(call.url)),
      ),
    JSON.stringify(pathsOf(bCalls)),
  );
  runner.check(
    '打开会话 ≤2 次请求（snapshot + info 上限）',
    bCalls.length <= 2,
    String(bCalls.length),
  );

  // --- C. re-open the already loaded conversation: zero requests
  const beforeC = apiCalls(CONTEXT.net.requests).length;
  const firstTitle = await evaluate(
    `document.querySelectorAll('.session-item .session-title')[0]?.textContent ?? ''`,
  );
  await evaluate(`document.querySelectorAll('.session-item')[0].click()`);
  await must(
    '回到第 1 个会话',
    `document.querySelector('.topbar-title')?.textContent?.includes(${JSON.stringify(firstTitle)})`,
  );
  await sleep(600);
  runner.check(
    '已加载过的会话再点开 = 0 次请求',
    apiCalls(CONTEXT.net.requests).length === beforeC,
    JSON.stringify(pathsOf(apiCalls(CONTEXT.net.requests).slice(beforeC))),
  );

  // --- D. session list pagination (only where the service honours `before`).
  // The list pages on scroll near the bottom (docs/PROJECTS.md), not on a
  // button; one user scroll must pull exactly one page.
  const scrollToBottom = `(() => {
    const scroller = document.querySelector('.session-scroll');
    scroller.scrollTop = scroller.scrollHeight;
    return true;
  })()`;
  if (!real) {
    const beforeD = apiCalls(CONTEXT.net.requests).length;
    await evaluate(scrollToBottom);
    await must(
      '滚到底后 60 条会话',
      `document.querySelectorAll('.session-item').length === 60`,
      10000,
    );
    const dCalls = apiCalls(CONTEXT.net.requests).slice(beforeD);
    runner.check(
      '滚到底 = 1 次请求，带 limit=30 与 before 游标',
      dCalls.length === 1 &&
        /\/api\/sessions(\?|$)/.test(dCalls[0].url) &&
        queryOf(dCalls[0]).get('limit') === '30' &&
        Boolean(queryOf(dCalls[0]).get('before')),
      JSON.stringify(dCalls.map((call) => call.url)),
    );
  } else {
    // The real service has no `before` cursor yet (out of scope: service/core is
    // frozen). The client must degrade to *one* request and then stop, never
    // loop the same first page.
    const beforeD = apiCalls(CONTEXT.net.requests).length;
    await evaluate(scrollToBottom);
    await sleep(900);
    const dCalls = apiCalls(CONTEXT.net.requests).slice(beforeD);
    runner.check(
      '真实 service 不支持 before 时只请求一次并停止（不循环）',
      dCalls.length <= 1 &&
        (await evaluate(
          `!document.querySelector('[data-testid="session-loading"]') && !document.querySelector('[data-testid="session-retry"]')`,
        )),
      JSON.stringify(pathsOf(dCalls)),
    );
  }

  // --- E. hidden: WS closed, nothing on the wire, local state kept
  const liveSeq = Number(
    (await evaluate(`document.querySelector('.pill-seq')?.textContent || '0'`)).replace(/\D+/g, ''),
  );
  let seqBeforeHide = liveSeq;
  if (!real) {
    // One visible event so the cursor is past the snapshot's `last_seq`.
    service.emit('session.updated', {
      session: { ...service.sessions[1], title: '会话 #2 · 在线更新' },
    });
    await must(
      `在线事件推进 seq 到 ${liveSeq + 1}`,
      `document.querySelector('.pill-seq')?.textContent?.includes('${liveSeq + 1}')`,
    );
    seqBeforeHide = liveSeq + 1;
  }

  const closedBefore = CONTEXT.net.wsClosed.length;
  const beforeE = apiCalls(CONTEXT.net.requests).length;
  await evaluate(`(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    return true;
  })()`);
  await must(
    '进入后台后状态标记为 hidden',
    `document.querySelector('.shell')?.dataset.visibility === 'hidden'`,
  );

  if (!real) {
    // Events that arrive while the page is hidden: the client has no socket, so
    // these must be replayed by `since` on foreground, not lost.
    service.emit('session.updated', {
      session: { ...service.sessions[0], id: 'ses_hidden', title: '后台期间新增会话' },
    });
    service.emit('session.updated', {
      session: { ...service.sessions[1], title: '会话 #2 · 后台更新' },
    });
  }

  await sleep(1500);
  runner.check(
    '切后台后 WS 关闭',
    CONTEXT.net.wsClosed.length > closedBefore,
    `closed ${closedBefore} → ${CONTEXT.net.wsClosed.length}`,
  );
  runner.check(
    '切后台期间 0 请求（不轮询、不补偿）',
    apiCalls(CONTEXT.net.requests).length === beforeE,
    JSON.stringify(pathsOf(apiCalls(CONTEXT.net.requests).slice(beforeE))),
  );
  runner.check(
    '切后台保留本地状态（会话列表与会话内容仍在）',
    (await evaluate(`document.querySelectorAll('.session-item').length >= 30`)) === true,
  );

  // --- F. visible: reconnect with since, two refreshes, replay applied once
  const wsBeforeResume = CONTEXT.net.wsCreated.length;
  const statsBeforeResume = Number((await evaluate(`window.__niniStats?.wsConnects ?? 0`)) || 0);
  const beforeF = apiCalls(CONTEXT.net.requests).length;
  await evaluate(`(() => {
    delete document.visibilityState;
    document.dispatchEvent(new Event('visibilitychange'));
    return true;
  })()`);
  await must(
    '回到前台状态标记为 visible',
    `document.querySelector('.shell')?.dataset.visibility === 'visible'`,
  );
  await must(
    '回前台重连 WS',
    `(window.__niniStats?.wsConnects ?? 0) > ${statsBeforeResume}`,
    10000,
  );
  const resumeUrl = CONTEXT.net.wsCreated.at(-1);
  runner.check(
    `回前台 WS 带 since=${seqBeforeHide}`,
    CONTEXT.net.wsCreated.length > wsBeforeResume &&
      new URL(resumeUrl).searchParams.get('since') === String(seqBeforeHide),
    `${resumeUrl}（期望 since=${seqBeforeHide}）`,
  );
  if (!real) {
    await must(
      '后台期间的事件按 seq 补齐（新会话出现）',
      `document.body.textContent.includes('后台期间新增会话')`,
      10000,
    );
    await must(
      '后台期间的事件按 seq 补齐（在线会话标题更新）',
      `document.body.textContent.includes('会话 #2 · 后台更新')`,
    );
  }
  await sleep(500);
  const fCalls = apiCalls(CONTEXT.net.requests).slice(beforeF);
  runner.check(
    '回前台只刷新两个可见区（sessions + snapshot）',
    fCalls.length === 2 &&
      fCalls.some((call) => /\/api\/sessions(\?|$)/.test(call.url)) &&
      fCalls.some((call) => /\/snapshot(\?|$)/.test(call.url)),
    JSON.stringify(pathsOf(fCalls)),
  );
  const stats = await evaluate(
    'window.__niniStats && JSON.parse(JSON.stringify(window.__niniStats))',
  );
  runner.check(
    'RequestStats 有记录（requests / deduped / aborted / wsConnects 均可见）',
    stats && typeof stats.requests === 'number' && typeof stats.wsConnects === 'number',
    JSON.stringify(stats),
  );
  log(`· __niniStats = ${JSON.stringify(stats)}`);
}

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------

async function main() {
  const real = process.argv.includes('--real');
  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 34;
  const runner = createRunner().expect(EXPECTED_CHECKS);
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'nini-hygiene-e2e-'));
  let chrome = null;
  let service = null;
  let staticServer = null;
  let realService = null;

  try {
    buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

    const webPort = await freePort();
    const webBase = `http://127.0.0.1:${webPort}`;

    if (real) {
      const servicePort = await freePort();
      realService = await startRealService({
        home: path.join(tmp, 'home'),
        workspace: path.join(tmp, 'workspace'),
        port: servicePort,
      });
      log(`· 真实 nini-service ${realService.base}，写入 ${SESSION_COUNT} 条会话…`);
      await seedSessions({
        base: realService.base,
        token: realService.token,
        count: SESSION_COUNT,
      });
      // A same-origin proxy keeps the console's fetch/WS URLs relative (empty
      // baseUrl), exactly like the direct-mode deployment behind one origin.
      staticServer = await startStaticServer({
        port: webPort,
        distDir: DIST,
        handleRequest: async (req, res, url) => {
          if (!url.pathname.startsWith('/api/') && url.pathname !== '/health') return false;
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const response = await fetch(`${realService.base}${url.pathname}${url.search}`, {
            method: req.method,
            headers: {
              authorization: req.headers.authorization ?? '',
              'content-type': req.headers['content-type'] ?? 'application/json',
            },
            body: chunks.length ? Buffer.concat(chunks) : undefined,
          });
          const body = Buffer.from(await response.arrayBuffer());
          res.writeHead(response.status, {
            'content-type': response.headers.get('content-type') ?? 'application/json',
            'content-length': body.length,
          });
          res.end(body);
          return true;
        },
      });
      attachProxyWs(staticServer, realService.base);
      service = {
        requests: [],
        wsSince: [],
        sessions: [],
        emit() {},
      };
    } else {
      service = new FakeService();
      staticServer = await startStaticServer({
        port: webPort,
        distDir: DIST,
        handleRequest: (req, res, url) => service.handle(req, res, url),
      });
      service.attachWebSocket(staticServer);
    }

    chrome = await startChrome();
    const network = createNetworkRecorder();
    CONTEXT.net = network;
    const cdp = await connectCdp(chrome.wsUrl, network.onEvent);
    const page = await openPage(cdp, 'about:blank');
    await page.send('Network.enable');

    log(`· web ${webBase} · ${real ? 'real service' : 'fake service'} · 665 sessions`);
    await runScenario({
      runner,
      page,
      service,
      real,
      webBase,
      token: real ? realService.token : TOKEN,
    });

    const failed = runner.summary(`E2E request hygiene (${real ? 'real' : 'fake'})`);
    if (failed > 0) {
      await captureFailure(cdp, page.sessionId);
      process.exitCode = 1;
    }
  } catch (error) {
    runner.check('执行', false, error instanceof Error ? error.message : String(error));
    runner.summary(`E2E request hygiene (${real ? 'real' : 'fake'})`);
    process.exitCode = 1;
  } finally {
    await stopChrome(chrome);
    if (realService?.proc && realService.proc.exitCode === null) realService.proc.kill('SIGTERM');
    if (staticServer) await new Promise((resolve) => staticServer.close(resolve));
  }
}

/** Minimal WS proxy for `--real` (the static server owns the HTTP upgrade). */
function attachProxyWs(server, upstreamBase) {
  const wss = new WS.Server({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/ws', 'http://local');
    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (client) => {
      const upstream = new WS(`${upstreamBase.replace(/^http/, 'ws')}/ws${url.search}`);
      const queued = [];
      client.on('message', (data) => {
        if (upstream.readyState === WS.OPEN) upstream.send(data.toString());
        else queued.push(data.toString());
      });
      upstream.on('open', () => {
        for (const frame of queued.splice(0)) upstream.send(frame);
      });
      upstream.on('message', (data) => {
        if (client.readyState === WS.OPEN) client.send(data.toString());
      });
      upstream.on('error', () => {
        try {
          client.close();
        } catch {
          /* ignore */
        }
      });
      client.on('close', () => {
        try {
          upstream.close();
        } catch {
          /* ignore */
        }
      });
      upstream.on('close', () => {
        try {
          client.close();
        } catch {
          /* ignore */
        }
      });
    });
  });
}

void main();
