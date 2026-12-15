#!/usr/bin/env node
/**
 * T711 截图：390 宽窄屏的收藏入口 + 守护进程列表（契约 §38）。
 *
 *   node apps/web/scripts/capture-favorites-shots.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/capture-favorites-shots.mjs
 *
 * 这里跑的是**真浏览器 + 真 HTTP + 真 WebSocket**：`startStaticServer` 的
 * `handleRequest` 挂了一个同源的假 daemon（`/api/info` / `/api/sessions` /
 * `/api/sessions/{id}/snapshot` / `/api/favorites` + `/ws`），所以
 *   · `curl -X POST http://127.0.0.1:<port>/api/favorites` 是一条真的网络请求，
 *   · 它触发的 `favorites.changed` 走真的 WS 帧到达页面，
 * 截图里“另一端写入、本端实时变化”不是摆拍。
 *
 * 输出 `apps/web/screenshots/narrow-20261212-t711/`：
 *   01-narrow-topbar-favorites.png  390 宽顶栏上直接可见的 ★ + 数量
 *   02-favorites-window.png         收藏浮窗（两条服务端行）
 *   03-after-delete.png             删掉一条后：浮窗 1 条、计数 1
 *   04-remote-add.png               curl POST 之后：WS 增量到达，2 条
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile } from 'node:fs/promises';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ws from 'ws';

const WebSocketServer = ws.WebSocketServer ?? ws.Server;

import {
  buildWeb,
  connectCdp,
  createRunner,
  freePort,
  log,
  ON_NARROW_CHAT_SCREEN,
  openPage,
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
const OUT = screenshots(WEB_DIR, 'narrow-20261212-t711');

const WORKSPACE = '/work/nini';
const SESSION_A = 'ses_t711_a';
const SESSION_B = 'ses_t711_b';

/* --------------------------------------------------------------- fake daemon */

const state = {
  seq: 10,
  rows: new Map(),
  sockets: new Set(),
};

const ts = () => new Date().toISOString();

const favoriteRow = (id, title, text, savedAt) => ({
  id,
  sessionId: SESSION_A,
  sessionTitle: title,
  role: 'assistant',
  text,
  model: 'deepseek-flash',
  at: '2026-12-12T08:00:00.000Z',
  savedAt,
});

const sortedRows = () =>
  [...state.rows.values()].sort((a, b) =>
    a.savedAt < b.savedAt ? 1 : a.savedAt > b.savedAt ? -1 : a.id < b.id ? 1 : -1,
  );

function envelope(type, data) {
  state.seq += 1;
  return { type, seq: state.seq, ts: ts(), data };
}

function push(type, data) {
  const frame = JSON.stringify(envelope(type, data));
  for (const socket of state.sockets) {
    if (socket.readyState === 1) socket.send(frame);
  }
}

const sessions = [
  {
    id: SESSION_A,
    title: '整理周报的三个结论',
    cwd: WORKSPACE,
    model: 'deepseek-flash',
    status: 'idle',
    created_at: '2026-12-11T09:00:00.000Z',
    updated_at: '2026-12-12T09:30:00.000Z',
  },
  {
    id: SESSION_B,
    title: '升级 auth 依赖',
    cwd: WORKSPACE,
    model: 'deepseek-flash',
    status: 'idle',
    created_at: '2026-12-10T09:00:00.000Z',
    updated_at: '2026-12-11T18:00:00.000Z',
  },
];

const messages = [
  {
    id: 'msg_t711_a1',
    session: SESSION_A,
    role: 'user',
    created_at: '2026-12-12T09:00:00.000Z',
    status: 'completed',
  },
  {
    id: 'msg_t711_a2',
    session: SESSION_A,
    role: 'assistant',
    created_at: '2026-12-12T09:01:00.000Z',
    status: 'completed',
  },
];

const parts = [
  {
    id: 'prt_t711_a1',
    message_id: 'msg_t711_a1',
    type: 'text',
    text: '把这周的周报整理成三条结论。',
  },
  {
    id: 'prt_t711_a2',
    message_id: 'msg_t711_a2',
    type: 'text',
    text: '三条结论：1) 收藏改由守护进程持有；2) 旧数据幂等迁移；3) 另一端写入实时可见。',
  },
];

const json = (res, value, status = 200) => {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
};

async function handleRequest(req, res, url) {
  const { pathname } = url;
  const method = req.method ?? 'GET';

  if (pathname === '/api/info') {
    return (
      json(res, {
        server_id: 'srv_t711',
        name: 'nini-t711',
        version: '0.0.0-t711',
        protocol: 1,
        workspace: WORKSPACE,
        capabilities: ['favorites'],
      }),
      true
    );
  }

  if (pathname === '/api/sessions' && method === 'GET') {
    return (json(res, { items: sessions, pinned: [], has_more: false, next_before: null }), true);
  }

  const snapshot = /^\/api\/sessions\/([^/]+)\/snapshot$/.exec(pathname);
  if (snapshot && method === 'GET') {
    const session = sessions.find((item) => item.id === snapshot[1]) ?? sessions[0];
    return (
      json(res, {
        session,
        messages: messages.filter((message) => message.session === session.id),
        parts: parts.filter((part) => messages.some((message) => message.id === part.message_id)),
        last_seq: state.seq,
        has_more: false,
        oldest_seq: null,
      }),
      true
    );
  }

  if (pathname === '/api/favorites' && method === 'GET') {
    return (json(res, { items: sortedRows(), total: state.rows.size }), true);
  }

  if (pathname === '/api/favorites' && method === 'POST') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return (json(res, { code: 'validation_error', message: 'bad json' }, 422), true);
    }
    const existing = state.rows.get(body.id);
    if (existing)
      return (
        json(res, { ok: true, created: false, favorite: existing, total: state.rows.size }),
        true
      );
    const row = {
      id: body.id,
      sessionId: body.sessionId ?? null,
      sessionTitle: body.sessionTitle ?? null,
      role: body.role ?? 'assistant',
      text: body.text,
      model: body.model ?? null,
      at: body.at ?? null,
      savedAt: ts(),
    };
    state.rows.set(row.id, row);
    if (state.rows.size > 200) {
      for (const old of sortedRows().slice(200)) state.rows.delete(old.id);
    }
    push('favorites.changed', { action: 'added', id: row.id, count: state.rows.size });
    return (json(res, { ok: true, created: true, favorite: row, total: state.rows.size }), true);
  }

  if (pathname === '/api/favorites' && method === 'DELETE') {
    const removed = state.rows.size;
    state.rows.clear();
    if (removed > 0) push('favorites.changed', { action: 'cleared', id: null, count: 0 });
    return (json(res, { ok: true, removed }), true);
  }

  const single = /^\/api\/favorites\/([^/]+)$/.exec(pathname);
  if (single && method === 'DELETE') {
    const id = decodeURIComponent(single[1]);
    const removed = state.rows.delete(id);
    if (removed) push('favorites.changed', { action: 'removed', id, count: state.rows.size });
    return (json(res, { ok: true, removed, total: state.rows.size }), true);
  }

  return false;
}

/* ------------------------------------------------------------------ helpers */

const runner = createRunner();
// `execFileSync` would block this process — which also serves the fake daemon —
// so curl must stay async or the request deadlocks against its own server.
const runCurl = promisify(execFile);

async function shot(page, name, clip) {
  const { data } = await page.send('Page.captureScreenshot', {
    format: 'png',
    // The page already runs at deviceScaleFactor 2 — a clip scale would double
    // it again and produce a 4× (pointless) PNG.
    ...(clip ? { clip: { ...clip, scale: 1 } } : {}),
    captureBeyondViewport: true,
  });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  const { size } = await stat(file);
  log(`· 截图：${file} (${size} bytes)`);
  return file;
}

async function clipOf(page, selector, pad = 0) {
  return await page.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.max(0, r.left - ${pad}), y: Math.max(0, r.top - ${pad}),
             width: r.width + ${pad} * 2, height: r.height + ${pad} * 2 };
  })()`);
}

const countText = (page) =>
  page.evaluate(
    `document.querySelector('[data-testid="narrow-favorites-count"]')?.textContent?.trim() ?? ''`,
  );

/* --------------------------------------------------------------------- main */

let server;
let wss;
let chrome;
let cdp;
let page;
let exitCode = 0;

try {
  await mkdir(OUT, { recursive: true });
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  const port = await freePort();
  server = await startStaticServer({ port, distDir: DIST, handleRequest });
  wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (socket) => {
    state.sockets.add(socket);
    socket.send(
      JSON.stringify({
        type: 'server.hello',
        seq: state.seq,
        ts: ts(),
        data: {
          server_id: 'srv_t711',
          name: 'nini-t711',
          version: '0.0.0-t711',
          protocol: 1,
          workspace: WORKSPACE,
          capabilities: ['favorites'],
        },
      }),
    );
    socket.on('close', () => state.sockets.delete(socket));
  });

  const base = `http://127.0.0.1:${port}`;
  // Two rows lived on the daemon before this page opened.
  state.rows.set(
    'msg_t711_a2',
    favoriteRow(
      'msg_t711_a2',
      '整理周报的三个结论',
      '三条结论：1) 收藏改由守护进程持有……',
      '2026-12-12T09:31:02.418Z',
    ),
  );
  state.rows.set(
    'msg_t711_b1',
    favoriteRow(
      'msg_t711_b1',
      '升级 auth 依赖',
      '把 auth 依赖升到最新再跑一遍测试。',
      '2026-12-11T18:00:00.000Z',
    ),
  );

  chrome = await startChrome();
  cdp = await connectCdp(chrome.wsUrl);
  page = await openPage(cdp, 'about:blank');
  await page.send('Network.enable');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true,
  });
  // The console remembers its connection; pre-seed it so the page connects on
  // first paint instead of parking on /connect.
  await page.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `try { localStorage.setItem('nini.web.connection', ${JSON.stringify(
      JSON.stringify({ mode: 'direct', baseUrl: base, token: 't711' }),
    )}); } catch (error) {}`,
  });
  await page.send('Page.navigate', { url: `${base}/` });

  const topbar = await page.waitFor(
    `!!document.querySelector('[data-testid="narrow-topbar"]')`,
    15000,
  );
  if (!topbar) {
    // The narrow shell opens on the chat screen; the bar lives on the list one.
    // Guard on the visible chat screen (T986): existence is true on the list
    // too, and backToList() would close an open panel as a side effect.
    if (await page.evaluate(ON_NARROW_CHAT_SCREEN)) {
      await page.evaluate(`document.querySelector('[data-testid="chat-back"]')?.click() ?? null`);
    }
    await page.waitFor(`!!document.querySelector('[data-testid="narrow-topbar"]')`, 8000);
  }
  const loaded = await page.waitFor(
    `document.querySelector('[data-testid="narrow-favorites-count"]')?.textContent?.trim() === '2'`,
    12000,
  );
  runner.check('顶栏上的收藏徽标显示服务端总数 2', Boolean(loaded), await countText(page));

  // 1. the narrow top bar itself, cropped at 2×.
  const bar = await clipOf(page, '[data-testid="narrow-topbar"]', 4);
  runner.check('顶栏可裁剪', Boolean(bar));
  await shot(page, '01-narrow-topbar-favorites.png', bar);
  runner.check(
    '★ 在顶栏上直接可见（不是 ⋯ 菜单里）',
    await page.evaluate(
      `!!document.querySelector('[data-testid="narrow-topbar"] [data-slot="favorites"]')`,
    ),
  );

  // 2. the favorites window with both server rows.
  await page.evaluate(
    `document.querySelector('[data-testid="narrow-favorites"]')?.click() ?? null`,
  );
  const opened = await page.waitFor(
    `!!document.querySelector('[data-testid="favorites-window"]')`,
    8000,
  );
  runner.check('收藏浮窗打开', Boolean(opened));
  const rowsBefore = await page.evaluate(
    `[...document.querySelectorAll('[data-testid="favorite-item"]')].map((el) => el.querySelector('.favorites-title')?.textContent ?? '')`,
  );
  runner.check('浮窗里有两条服务端行', rowsBefore.length === 2, JSON.stringify(rowsBefore));
  const modal = await clipOf(page, '[data-testid="favorites-window"]', 6);
  await shot(page, '02-favorites-window.png', modal);

  // 3. delete one row → the count drops, the row disappears.
  await page.evaluate(
    `document.querySelectorAll('[data-testid="favorite-remove"]')[0]?.click() ?? null`,
  );
  const afterDelete = await page.waitFor(
    `document.querySelectorAll('[data-testid="favorite-item"]').length === 1`,
    8000,
  );
  runner.check('删除一条后浮窗剩 1 条', Boolean(afterDelete));
  runner.check('服务端总数变成 1', state.rows.size === 1, `rows=${state.rows.size}`);
  await sleep(250);
  const modalAfter = await clipOf(page, '[data-testid="favorites-window"]', 6);
  await shot(page, '03-after-delete.png', modalAfter);
  const countAfterDelete = await page.evaluate(`(() => {
    const el = document.querySelector('[data-testid="favorites-window"] .favorites-head .muted');
    return el?.textContent?.trim() ?? '';
  })()`);
  runner.check('浮窗计数 1 / 200', countAfterDelete.startsWith('1 / 200'), countAfterDelete);

  // 4. another client POSTs over real HTTP (curl) → the WS delta lands live.
  const remote = favoriteRow(
    'msg_t711_remote',
    '另一端收藏的回合',
    '这一条是 curl 从“另一台设备”POST 进守护进程的，本端没有刷新页面。',
    new Date().toISOString(),
  );
  const { stdout: curlOut } = await runCurl('curl', [
    '-sS',
    '-X',
    'POST',
    `${base}/api/favorites`,
    '-H',
    'content-type: application/json',
    '--data-binary',
    JSON.stringify(remote),
  ]);
  log(`· curl POST → ${curlOut.trim()}`);
  const live = await page.waitFor(
    `[...document.querySelectorAll('[data-testid="favorite-item"] .favorites-title')].some((el) => el.textContent === '另一端收藏的回合')`,
    8000,
  );
  runner.check('另一端 POST 后本端实时出现新行（WS 增量，未刷新）', Boolean(live));
  await sleep(250);
  const modalLive = await clipOf(page, '[data-testid="favorites-window"]', 6);
  await shot(page, '04-remote-add.png', modalLive);
  runner.check('服务端总数回到 2', state.rows.size === 2, `rows=${state.rows.size}`);

  // The list is daemon-owned; the local copy is a cache, not a second source.
  const cache = await page.evaluate(`(() => {
    try {
      return {
        remote: localStorage.getItem('nini.web.favorites.remote'),
        migrated: localStorage.getItem('nini.web.favorites.migrated'),
        cached: JSON.parse(localStorage.getItem('nini.web.favorites') || '[]').length,
      };
    } catch (error) {
      return null;
    }
  })()`);
  runner.check(
    '本地只是缓存（remote 标记 + 缓存条数）',
    Boolean(cache?.remote),
    JSON.stringify(cache),
  );
} catch (error) {
  exitCode = 1;
  log(`FAILED: ${error?.stack ?? error}`);
} finally {
  try {
    // An open socket keeps `server.close()` pending forever — terminate first.
    for (const socket of wss?.clients ?? []) socket.terminate();
    wss?.close();
  } catch {
    /* ignore */
  }
  if (server) {
    server.closeAllConnections?.();
    await Promise.race([new Promise((resolve) => server.close(resolve)), sleep(1500)]);
  }
  await stopChrome(chrome);
  await cdp?.close?.();
  const failed = runner.summary('T711 截图');
  if (failed > 0) exitCode = 1;
  process.exit(exitCode);
}
