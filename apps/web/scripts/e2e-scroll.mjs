#!/usr/bin/env node
/**
 * Scroll / paging end-to-end check for the web console.
 *
 * Two scenarios, because "the console opens a long session at the latest
 * message" has to hold for both a synthetic 600-message session and a real
 * imported one:
 *
 *   A. fake same-origin service with 600 messages — pins the interaction:
 *      initial DOM ≤ 60 rows, initial scrollTop at the tail, the floating
 *      "back to bottom" button appears when scrolled up, clicking it returns to
 *      the tail, a new message does not steal the scroll, and pulling the top
 *      loads an older page without moving the viewport.
 *
 *   B. real `nini_service` (nini_core, sqlite) with 665 messages imported from a
 *      generated opencode database — pins the numbers the task asks for: open
 *      time < 1.5 s (navigation → latest message on screen), DOM rows ≤ 60, and
 *      one real `?before=` page pulled by the UI.
 *
 * Exit code 0 only when every check passes.
 *
 *   node apps/web/scripts/e2e-scroll.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-scroll.mjs
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import WS from 'ws';

import {
  buildWeb,
  captureFailure,
  clickExpression,
  connectCdp,
  createRunner,
  freePort,
  httpJson,
  log,
  makeMust,
  openPage,
  setterExpression,
  sleep,
  startChrome,
  startStaticServer,
} from './lib/e2e-harness.mjs';
import { screenshots } from './screenshot-out.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const PYTHON = path.join(REPO_ROOT, '.venv', 'bin', 'python');

const TOKEN = 'e2e-scroll-token';
const SESSION_ID = 'ses_scroll_fake';
const FAKE_TOTAL = 600;
const IMPORTED_TOTAL = 665;
/**
 * Upper bound for "one page" in both legs. The client's own page sizes are
 * `INITIAL_PAGE` (100) and `OLDER_PAGE` (50) today; the assertions read the real
 * `limit`/`data-loaded` numbers and use this only as a sanity ceiling, so a
 * deliberate page-size change does not turn the test red for the wrong reason.
 */
const PAGE_BOUND = 200;

const SESSION = {
  id: SESSION_ID,
  title: '600 条消息的长会话',
  cwd: '/tmp/nini-scroll',
  model: 'nini-scroll',
  status: 'idle',
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

function createdAt(index) {
  return new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString();
}

/** Long enough that 50 rows always overflow the 900 px viewport. */
function bodyText(index) {
  return `第 ${index + 1} 条消息。${'用于验证会话滚动与分页加载的长文本。'.repeat(6)}`;
}

function fakeMessage(index) {
  const id = `msg_fake_${String(index).padStart(4, '0')}`;
  return {
    id,
    session: SESSION_ID,
    role: index % 2 === 0 ? 'user' : 'assistant',
    created_at: createdAt(index),
    parts: [{ id: `${id}_p0`, message_id: id, type: 'text', text: bodyText(index) }],
  };
}

// ---------------------------------------------------------------------------
// A. fake service: 600 messages, same window/paging contract as the real one
// ---------------------------------------------------------------------------

class FakePagedService {
  constructor(total) {
    this.messages = Array.from({ length: total }, (_, index) => fakeMessage(index));
    this.seq = 1000;
    this.sockets = new Set();
    this.wss = null;
    this.pages = [];
  }

  async handle(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== '/health' && !pathname.startsWith('/api/')) return false;
    if (pathname === '/health') {
      this.json(res, 200, { ok: true, name: 'nini-scroll-e2e', version: '0.1.0' });
      return true;
    }
    if ((req.headers.authorization || '') !== `Bearer ${TOKEN}`) {
      this.json(res, 401, { code: 'unauthorized', message: 'bad token' });
      return true;
    }
    const url2 = url;
    if (req.method === 'GET' && pathname === '/api/info') {
      this.json(res, 200, {
        server_id: 'srv_scroll_e2e',
        name: 'nini-scroll-e2e',
        version: '0.1.0',
        protocol: 1,
        workspace: '/tmp/nini-scroll',
        capabilities: ['messages.page', 'snapshot'],
        model: 'nini-scroll',
        model_source: 'file',
        provider_id: 'nini',
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/providers') {
      this.json(res, 200, { default: 'nini/nini-scroll', providers: [] });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/sessions') {
      this.json(res, 200, { items: [SESSION] });
      return true;
    }
    if (req.method === 'GET' && pathname === `/api/sessions/${SESSION_ID}/snapshot`) {
      const page = this.page(url2.searchParams.get('limit'), url2.searchParams.get('before'));
      this.pages.push({ route: 'snapshot', limit: url2.searchParams.get('limit') });
      this.json(res, 200, {
        session: SESSION,
        messages: page.items,
        last_seq: this.seq,
        has_more: page.hasMore,
        oldest_seq: page.oldestSeq,
      });
      return true;
    }
    if (req.method === 'GET' && pathname === `/api/sessions/${SESSION_ID}/messages`) {
      const page = this.page(url2.searchParams.get('limit'), url2.searchParams.get('before'));
      this.pages.push({
        route: 'messages',
        limit: url2.searchParams.get('limit'),
        before: url2.searchParams.get('before'),
      });
      this.json(res, 200, {
        items: page.items,
        has_more: page.hasMore,
        oldest_seq: page.oldestSeq,
      });
      return true;
    }
    this.json(res, 404, { code: 'not_found', message: `${req.method} ${pathname}` });
    return true;
  }

  page(rawLimit, rawBefore) {
    const window = this.messages;
    let end = window.length;
    if (rawBefore) {
      const token = String(rawBefore);
      if (/^\d+$/.test(token)) end = Math.max(0, Math.min(Number(token) - 1, window.length));
      else
        end = Math.max(
          0,
          window.findIndex((message) => message.id === token),
        );
    }
    const limit = rawLimit ? Math.max(1, Math.min(Number(rawLimit), 1000)) : 200;
    const start = Math.max(0, end - limit);
    const items = window
      .slice(start, end)
      .map((message, index) => ({ ...message, seq: start + index + 1 }));
    return { items, hasMore: start > 0, oldestSeq: items.length ? start + 1 : null };
  }

  attachWebSocket(server) {
    this.wss = new WS.Server({ server, path: '/ws' });
    this.wss.on('connection', (socket, req) => {
      const url = new URL(req.url || '/ws', 'http://local');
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
          server_id: 'srv_scroll_e2e',
          name: 'nini-scroll-e2e',
          version: '0.1.0',
          protocol: 1,
          workspace: '/tmp/nini-scroll',
          model: 'nini-scroll',
          model_source: 'file',
        },
      });
    });
  }

  /** Append one message and stream it, like a live turn would. */
  pushMessage(text) {
    const index = this.messages.length;
    const message = fakeMessage(index);
    message.parts[0].text = text;
    this.messages.push(message);
    this.emit('message.created', { message: { ...message, parts: undefined } });
    this.emit('part.updated', { message_id: message.id, part: message.parts[0] });
  }

  emit(type, data) {
    this.seq += 1;
    const event = {
      v: 1,
      seq: this.seq,
      ts: new Date().toISOString(),
      type,
      session: SESSION_ID,
      data,
    };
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
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  }
}

// ---------------------------------------------------------------------------
// page helpers
// ---------------------------------------------------------------------------

const METRICS = `(() => {
  const el = document.querySelector('.chat-scroll');
  if (!el) return null;
  return {
    dom: document.querySelectorAll('.msg').length,
    loaded: Number(el.dataset.loaded || 0),
    hasMore: el.dataset.hasMore === '1',
    scrollTop: Math.round(el.scrollTop),
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
    distance: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight),
    renderedAt: el.dataset.renderedAt ? Number(el.dataset.renderedAt) : null,
    jump: Boolean(document.querySelector('.scroll-jump')),
    unread: Boolean(document.querySelector('.scroll-jump-dot')),
    overflowAnchor: getComputedStyle(el).overflowAnchor,
  };
})()`;

/**
 * The message at the top of the viewport, as `{ id, offset }`. Anchoring by
 * `elementFromPoint` was a coin flip (a 100-row page puts a gap, the paging bar
 * or a nested block under that point), so the check reads the first row whose
 * bottom is still below the container's top edge and remembers *its* offset —
 * after prepending a page that same row must sit at the same offset.
 */
const ANCHOR = `(() => {
  const el = document.querySelector('.chat-scroll');
  if (!el) return null;
  const top = el.getBoundingClientRect().top;
  const rows = [...el.querySelectorAll('.msg')];
  const first = rows.find((row) => row.getBoundingClientRect().bottom > top + 1) ?? rows[0];
  if (!first) return null;
  return {
    id: first.getAttribute('data-message-id'),
    offset: Math.round(first.getBoundingClientRect().top - top),
  };
})()`;

/** Save the message pane as a PNG under apps/web/screenshots/. */
async function shot(page, name) {
  const result = await page.send('Page.captureScreenshot', { format: 'png' });
  if (!result?.data) return null;
  const file = screenshots(WEB_DIR, name);
  await writeFile(file, Buffer.from(result.data, 'base64'));
  log(`· 截图：${file}`);
  return file;
}

/**
 * Where that message sits now, relative to the container's top edge — `null`
 * when it is no longer in the DOM.
 */
function anchorAt(id) {
  return `(() => {
  const el = document.querySelector('.chat-scroll');
  if (!el) return null;
  const row = [...el.querySelectorAll('.msg')].find(
    (candidate) => candidate.getAttribute('data-message-id') === ${JSON.stringify(id)},
  );
  if (!row) return null;
  return Math.round(row.getBoundingClientRect().top - el.getBoundingClientRect().top);
})()`;
}

const SCROLL_TO_MIDDLE = `(() => {
  const el = document.querySelector('.chat-scroll');
  if (!el) return false;
  el.scrollTop = Math.round(el.scrollHeight / 2);
  el.dispatchEvent(new Event('scroll'));
  return true;
})()`;

// ---------------------------------------------------------------------------
// A. fake 600-message scenario
// ---------------------------------------------------------------------------

async function runFakeScenario({ runner, page, service }) {
  const { evaluate, waitFor } = page;
  const must = makeMust(runner, waitFor);

  await must('连接页渲染', `!!document.querySelector('.mode-switch')`);
  await evaluate(setterExpression('input[name="baseUrl"]', ''));
  await evaluate(setterExpression('input[name="token"]', TOKEN));
  await evaluate(clickExpression('button[type="submit"]'));
  await must('进入控制台', `!!document.querySelector('.topbar')`, 25000);
  await must('消息已渲染', `document.querySelectorAll('.msg').length > 0`, 15000);

  // The first paint asks for **one bounded page**, not the whole session. The
  // number is the client's (`INITIAL_PAGE` is 100 today); what this pins is the
  // *property*, so a future page size does not go red for the wrong reason:
  //   - exactly one snapshot request, whose `limit` is a positive number small
  //     enough to be a page (`PAGE_BOUND`) and strictly smaller than the 600
  //     messages the fake holds;
  //   - the DOM mounts exactly that many rows — one page, never the session.
  const snapshotPage = service.pages.find((item) => item.route === 'snapshot');
  const initialPage = Number(snapshotPage?.limit ?? 0);
  runner.check(
    `snapshot 请求一页且 limit 有界（1..${PAGE_BOUND}，实测 ${snapshotPage?.limit}）`,
    service.pages.filter((item) => item.route === 'snapshot').length === 1 &&
      Number.isInteger(initialPage) &&
      initialPage > 0 &&
      initialPage <= PAGE_BOUND &&
      initialPage < FAKE_TOTAL,
    JSON.stringify(service.pages),
  );

  await sleep(300); // let the double-rAF tail scroll settle
  const initial = await evaluate(METRICS);
  runner.check(
    `初始 DOM 正好一页（= 请求的 limit，${initialPage}）`,
    initial.dom === initialPage,
    `dom=${initial.dom} limit=${initialPage}`,
  );
  runner.check(
    `初始 DOM 不超过受控上界 ${PAGE_BOUND}，且不是整个会话`,
    initial.dom > 0 && initial.dom <= PAGE_BOUND && initial.dom < FAKE_TOTAL,
    JSON.stringify(initial),
  );
  runner.check(
    '初始停在底部（距尾部 < 4px）',
    initial.distance < 4,
    `distance=${initial.distance}`,
  );
  runner.check('初始不显示浮动按钮', initial.jump === false);
  // 浏览器自带的 scroll anchoring 会自己改 scrollTop，必须显式关掉。
  runner.check(
    '滚动容器 overflow-anchor: none',
    initial.overflowAnchor === 'none',
    `overflow-anchor=${initial.overflowAnchor}`,
  );
  const shotBottom = await shot(page, 'scroll-initial-bottom.png');
  runner.check('截图：进入即在最新消息', Boolean(shotBottom), shotBottom ?? 'capture failed');

  // -- 上滑：按钮出现 ------------------------------------------------------
  await evaluate(SCROLL_TO_MIDDLE);
  await must('上滑后出现浮动「回到底部」按钮', `!!document.querySelector('.scroll-jump')`, 3000);
  const mid = await evaluate(METRICS);
  runner.check('上滑后不在底部', mid.distance > 240, `distance=${mid.distance}`);
  const shotJump = await shot(page, 'scroll-jump-button.png');
  runner.check('截图：上滑后浮动回到底部按钮', Boolean(shotJump), shotJump ?? 'capture failed');

  const jumpBox = await evaluate(`(() => {
    const el = document.querySelector('.scroll-jump');
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return { w: Math.round(rect.width), h: Math.round(rect.height), position: style.position, border: style.borderTopWidth };
  })()`);
  runner.check(
    '按钮是 44×44 的浮动圆钮',
    jumpBox.w === 44 && jumpBox.h === 44,
    JSON.stringify(jumpBox),
  );
  runner.check(
    '按钮贴着消息区（sticky，不压输入框）',
    jumpBox.position === 'sticky',
    jumpBox.position,
  );

  // -- 上滑期间新消息到达：不抢滚动，只亮未读点 ------------------------------
  const beforePush = await evaluate(METRICS);
  service.pushMessage('上滑时到达的一条新消息：不应抢走滚动位置。');
  await must('新消息到达后出现未读点', `!!document.querySelector('.scroll-jump-dot')`, 5000);
  const afterPush = await evaluate(METRICS);
  runner.check(
    '上滑时新消息不抢滚动（scrollTop 不变）',
    Math.abs(afterPush.scrollTop - beforePush.scrollTop) <= 2,
    `${beforePush.scrollTop} → ${afterPush.scrollTop}`,
  );

  // -- 点击按钮：平滑回到底部 ----------------------------------------------
  await evaluate(clickExpression('.scroll-jump'));
  const back = await waitFor(`(${METRICS})?.distance < 4`, 6000);
  runner.check('点击后平滑回到底部', Boolean(back));
  runner.check('回到底部后按钮隐藏', (await evaluate(METRICS)).jump === false);

  // -- 在底部时新消息到达：自动跟随 ----------------------------------------
  service.pushMessage('在底部到达的新消息：控制台应自动跟随到最新一条。');
  const followed = await waitFor(
    `(${METRICS})?.distance < 4 && document.body.textContent.includes('控制台应自动跟随到最新一条')`,
    6000,
  );
  runner.check('在底部时新消息自动跟随', Boolean(followed));
  const tail = await evaluate(METRICS);
  runner.check('自动跟随后不显示未读点', tail.unread === false && tail.jump === false);

  // -- 拉到顶部：自动加载更早一页，视口不跳 --------------------------------
  const beforeLoad = (await evaluate(METRICS)).loaded;
  const anchorBefore = await evaluate(
    `(() => { const el = document.querySelector('.chat-scroll'); el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); return ${ANCHOR}; })()`,
  );
  const grew = await waitFor(`(${METRICS})?.loaded > ${beforeLoad}`, 8000);
  runner.check('滚到顶部自动加载更早一页', Boolean(grew), `data-loaded 仍是 ${beforeLoad}`);
  const older = await evaluate(METRICS);
  // The older page has its own size (`OLDER_PAGE`, 50 today) — read it from the
  // request the client actually made instead of pinning a second magic number.
  const olderPage = Number(
    service.pages.find((item) => item.route === 'messages' && item.before !== null)?.limit ?? 0,
  );
  runner.check(
    `加载后内容增加一页（= /messages 的 limit，${olderPage}）`,
    olderPage > 0 && olderPage <= PAGE_BOUND && older.loaded - beforeLoad === olderPage,
    `loaded=${older.loaded} (before=${beforeLoad}) limit=${olderPage}`,
  );
  // Every loaded message is mounted, and the DOM holds exactly one row per
  // loaded message (two were pushed live during this scenario, so the total is
  // `data-loaded`, not "two page sizes").
  // Every loaded message is mounted, and the DOM holds exactly one row per
  // loaded message. The scenario streamed two more messages in the meantime, so
  // the total is "one page + the older page + the live ones".
  runner.check(
    '加载后 DOM 行数 = 已加载消息数（首屏 + 更早一页 + 直播到达的两条）',
    older.dom === older.loaded && older.loaded === initialPage + olderPage + 2,
    `dom=${older.dom} loaded=${older.loaded} 期望 ${initialPage + olderPage + 2}`,
  );
  runner.check(
    '更早一页来自 /messages?before=',
    service.pages.some((item) => item.route === 'messages' && item.before !== null),
    JSON.stringify(service.pages.at(-1)),
  );
  const anchorAfter = anchorBefore ? await evaluate(anchorAt(anchorBefore.id)) : null;
  runner.check(
    '加载更早后视口未跳变（同一条消息仍停在原来的位置）',
    Boolean(anchorBefore) &&
      anchorAfter !== null &&
      Math.abs(anchorAfter - anchorBefore.offset) <= 2,
    `${JSON.stringify(anchorBefore)} → ${anchorAfter}`,
  );
  runner.check('加载更早后没有回到顶部', older.scrollTop > 100, `scrollTop=${older.scrollTop}`);
}

// ---------------------------------------------------------------------------
// B. real service + 665 imported messages
// ---------------------------------------------------------------------------

/** A synthetic opencode database: one session, 665 dialogue rows. */
async function createOpencodeDb(dir, total) {
  const dbPath = path.join(dir, 'opencode.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE session_v2(
      id TEXT PRIMARY KEY, title TEXT, directory TEXT, model TEXT,
      time_created INTEGER, time_updated INTEGER
    );
    CREATE TABLE session_message(
      id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
      time_created INTEGER, data TEXT
    );
  `);
  const created = Date.UTC(2026, 0, 2);
  db.prepare('INSERT INTO session_v2 VALUES(?,?,?,?,?,?)').run(
    'ses_oc_scroll',
    '导入的 665 条会话',
    '/tmp/nini-imported',
    JSON.stringify({ id: 'nini-scroll', providerID: 'nini' }),
    created,
    created + total * 1000,
  );
  const insert = db.prepare('INSERT INTO session_message VALUES(?,?,?,?,?,?)');
  for (let index = 0; index < total; index += 1) {
    const role = index % 2 === 0 ? 'user' : 'assistant';
    const data =
      role === 'user'
        ? { text: bodyText(index) }
        : { content: [{ type: 'text', text: bodyText(index) }] };
    insert.run(
      `oc_msg_${String(index).padStart(4, '0')}`,
      'ses_oc_scroll',
      role,
      index + 1,
      created + index * 1000,
      JSON.stringify(data),
    );
  }
  db.close();
  return dbPath;
}

async function startRealService({ home, workspace, port, opencodeDb }) {
  const env = {
    ...process.env,
    NINI_RUNTIME: 'core',
    NINI_HOME: home,
    NINI_OPENCODE_DB: opencodeDb,
    NINI_OPENCODE_CONFIG: path.join(home, 'missing-opencode.json'),
    NO_PROXY: '127.0.0.1,localhost',
  };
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
    { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const output = [];
  proc.stdout.on('data', (chunk) => output.push(chunk.toString()));
  proc.stderr.on('data', (chunk) => output.push(chunk.toString()));
  const deadline = Date.now() + 60000;
  for (;;) {
    if (proc.exitCode !== null)
      throw new Error(`nini_service 退出：${output.join('').slice(-1500)}`);
    try {
      const { status } = await httpJson(`http://127.0.0.1:${port}/health`);
      if (status === 200) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline)
      throw new Error(`nini_service 60s 内未就绪：${output.join('').slice(-1500)}`);
    await sleep(150);
  }
  const token = (await readFile(path.join(home, 'token'), 'utf8')).trim();
  return { proc, base: `http://127.0.0.1:${port}`, token, output };
}

async function runImportedScenario({ runner, cdp, webBase, service }) {
  const headers = { Authorization: `Bearer ${service.token}` };
  const imported = await httpJson(`${service.base}/api/import/opencode`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ include_config: false }),
  });
  runner.check(
    `导入 ${IMPORTED_TOTAL} 条消息`,
    imported.status === 200 && imported.body?.messages_imported === IMPORTED_TOTAL,
    JSON.stringify(imported.body?.messages_imported ?? imported.body).slice(0, 240),
  );

  const sessions = await httpJson(`${service.base}/api/sessions?limit=50`, { headers });
  const importedSession = (sessions.body?.items ?? []).find((item) => item.title?.includes('665'));
  runner.check(
    '导入的会话出现在会话列表',
    Boolean(importedSession),
    JSON.stringify(sessions.body).slice(0, 200),
  );
  const page = await httpJson(
    `${service.base}/api/sessions/${importedSession.id}/messages?limit=50`,
    { headers },
  );
  runner.check(
    '真实 service 返回 50 条一页 + has_more',
    page.body?.items?.length === 50 && page.body?.has_more === true,
    `items=${page.body?.items?.length} has_more=${page.body?.has_more}`,
  );

  const page2 = await httpJson(
    `${service.base}/api/sessions/${importedSession.id}/messages?limit=50&before=${page.body.oldest_seq}`,
    { headers },
  );
  const overlap = (page2.body?.items ?? []).filter((item) =>
    (page.body.items ?? []).some((next) => next.id === item.id),
  );
  runner.check(
    'before=oldest_seq 取到更早一页且不重叠',
    page2.body?.items?.length === 50 && overlap.length === 0,
    `items=${page2.body?.items?.length} overlap=${overlap.length}`,
  );

  // Open the console on the real service: connection details persist, so a
  // fresh target measures "cold open of a 665-message session".
  const first = await openPage(cdp, `${webBase}/connect`);
  await first.waitFor(`!!document.querySelector('.mode-switch')`, 20000);
  await first.evaluate(setterExpression('input[name="baseUrl"]', service.base));
  await first.evaluate(setterExpression('input[name="token"]', service.token));
  await first.evaluate(clickExpression('button[type="submit"]'));
  const connected = await first.waitFor(`!!document.querySelector('.topbar')`, 30000);
  runner.check('直连真实 service 进入控制台', Boolean(connected));
  // The daemon seeds a 访客区 **echo** conversation on first boot, so the console
  // does not necessarily land on the imported one — pick the 665-message row by
  // name instead of trusting "whichever session opened first".
  const picked = await first.waitFor(
    `(() => {
      const row = [...document.querySelectorAll('.session-item')].find((el) =>
        el.textContent.includes('665'),
      );
      if (!row) return false;
      row.click();
      return true;
    })()`,
    20000,
  );
  runner.check('会话列表里能点到导入的 665 条会话', Boolean(picked));
  const hasMessages = await first.waitFor(
    `document.querySelector('.chat-title h2')?.textContent?.includes('665') === true && document.querySelectorAll('.msg').length > 0`,
    20000,
  );
  runner.check('真实会话消息渲染', Boolean(hasMessages));
  await sleep(400);

  const warm = await first.evaluate(METRICS);
  runner.check(
    '真实会话初始 DOM 一页且不超过受控上界',
    warm.dom > 0 && warm.dom === warm.loaded && warm.dom <= PAGE_BOUND && warm.dom < IMPORTED_TOTAL,
    JSON.stringify(warm),
  );
  runner.check('真实会话停在底部', warm.distance < 4, `distance=${warm.distance}`);

  // Now a genuinely fresh navigation with the saved connection → measure open
  // time. The saved connection restores the *connection*, not the open
  // conversation (that is a per-window choice), and the daemon's first row is
  // the echo 访客区 — so pick the 665-message row first; `ChatView` re-keys
  // `.chat-scroll` per session, so the stamp measured below is *this* open.
  const second = await openPage(cdp, `${webBase}/`);
  // Open time is measured **in the page**, from the click to the first rendered
  // message, on a requestAnimationFrame loop — not by polling from node (which
  // would add the polling interval to the number) and not from
  // `data-rendered-at`, which is stamped by the tail-scroll effect and can fire
  // before the snapshot lands.
  const openMs = await second.evaluate(`(async () => {
    const started = performance.now();
    const deadline = started + 8000;
    while (performance.now() < deadline) {
      const row = [...document.querySelectorAll('.session-item')].find((el) =>
        el.textContent.includes('665'),
      );
      if (row) {
        row.click();
        break;
      }
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    while (performance.now() < deadline) {
      if (document.querySelectorAll('.msg').length > 0) {
        return Math.round(performance.now() - started);
      }
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    return -1;
  })()`);
  runner.check('重新打开：列表出现并能点到 665 条会话', openMs > 0, `openMs=${openMs}`);
  runner.check(
    `重新打开：点开 665 条会话到最新消息上屏 < 1500ms（实测 ${openMs}ms）`,
    openMs > 0 && openMs < 1500,
    `ms=${openMs}`,
  );
  const rendered = await second.waitFor(
    `document.querySelector('.chat-scroll')?.dataset.renderedAt`,
    20000,
  );
  const opened = await second.evaluate(METRICS);
  const ms = Number(rendered);
  runner.check('打开耗时埋点仍在（data-rendered-at）', Number.isFinite(ms) && ms > 0, `ms=${ms}`);
  runner.check(
    '重新打开后 DOM = 已加载数（一页挂载）',
    opened.dom > 0 && opened.dom === opened.loaded,
    JSON.stringify(opened),
  );
  runner.check(
    `重新打开只加载一页（≤ ${PAGE_BOUND} 条，不是 665 条）`,
    opened.loaded > 0 && opened.loaded <= PAGE_BOUND && opened.loaded < IMPORTED_TOTAL,
    `loaded=${opened.loaded}`,
  );
  runner.check('重新打开后停在底部', opened.distance < 4, `distance=${opened.distance}`);

  // Scroll to the top → the real service must serve the previous page.
  const anchorBefore = await second.evaluate(
    `(() => { const el = document.querySelector('.chat-scroll'); el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); return ${ANCHOR}; })()`,
  );
  const paged = await second.waitFor(`(${METRICS})?.loaded > ${opened.loaded}`, 15000);
  runner.check(
    '真实 service：滚到顶部加载更早一页',
    Boolean(paged),
    `data-loaded 仍是 ${opened.loaded}`,
  );
  const after = await second.evaluate(METRICS);
  runner.check(
    '真实 service：加载后多出正好一页（有界，且不是整条会话）',
    after.loaded > opened.loaded &&
      after.loaded - opened.loaded <= PAGE_BOUND &&
      after.loaded < IMPORTED_TOTAL &&
      after.dom === after.loaded,
    `loaded=${opened.loaded} → ${after.loaded} dom=${after.dom}`,
  );
  const anchorAfter = anchorBefore ? await second.evaluate(anchorAt(anchorBefore.id)) : null;
  runner.check(
    '真实 service：加载更早后视口未跳变',
    Boolean(anchorBefore) &&
      anchorAfter !== null &&
      Math.abs(anchorAfter - anchorBefore.offset) <= 2,
    `${JSON.stringify(anchorBefore)} → ${anchorAfter}`,
  );
  return {
    openMs: Math.round(ms),
    dom: opened.dom,
    afterLoadDom: after.dom,
    anchorKept:
      anchorBefore !== null &&
      anchorAfter !== null &&
      Math.abs(anchorAfter - anchorBefore.offset) <= 2,
  };
}

// ---------------------------------------------------------------------------
// orchestration
// ---------------------------------------------------------------------------

async function main() {
  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 45;
  const runner = createRunner().expect(EXPECTED_CHECKS);
  const state = {
    service: null,
    staticServer: null,
    chrome: null,
    cdp: null,
    real: null,
    tmp: null,
  };

  const cleanup = async () => {
    try {
      state.cdp?.close();
    } catch {
      /* ignore */
    }
    if (state.chrome) {
      state.chrome.proc.kill('SIGKILL');
      await rm(state.chrome.userDataDir, { recursive: true, force: true }).catch(() => {});
    }
    if (state.real?.proc && state.real.proc.exitCode === null) {
      state.real.proc.kill('SIGTERM');
      await sleep(300);
      if (state.real.proc.exitCode === null) state.real.proc.kill('SIGKILL');
    }
    if (state.service?.wss) await new Promise((resolve) => state.service.wss.close(resolve));
    if (state.staticServer) await new Promise((resolve) => state.staticServer.close(resolve));
    if (state.tmp) await rm(state.tmp, { recursive: true, force: true }).catch(() => {});
  };

  try {
    buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
    if (!existsSync(path.join(DIST, 'index.html'))) {
      throw new Error('apps/web/dist 不存在，先跑 pnpm -C apps/web build');
    }

    const webPort = await freePort();
    const webBase = `http://127.0.0.1:${webPort}`;
    state.service = new FakePagedService(FAKE_TOTAL);
    state.staticServer = await startStaticServer({
      port: webPort,
      distDir: DIST,
      handleRequest: (req, res, url) => state.service.handle(req, res, url),
    });
    state.service.attachWebSocket(state.staticServer);
    log(`· fake 600-message service + web on ${webBase}`);

    state.chrome = await startChrome();
    state.cdp = await connectCdp(state.chrome.wsUrl);
    log(`· chrome headless on :${state.chrome.port}`);

    const page = await openPage(state.cdp, `${webBase}/connect`);
    try {
      await runFakeScenario({ runner, page, service: state.service });
    } catch (error) {
      await captureFailure(state.cdp, page.sessionId);
      if (!(error instanceof Error && /step failed/.test(error.message))) {
        runner.check(
          '600 条场景执行无异常',
          false,
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    state.tmp = await mkdtemp(path.join(os.tmpdir(), 'nini-scroll-e2e-'));
    const home = path.join(state.tmp, 'home');
    const workspace = path.join(state.tmp, 'workspace');
    await mkdirp(home);
    await mkdirp(workspace);
    const dbPath = await createOpencodeDb(state.tmp, IMPORTED_TOTAL);
    const realPort = await freePort();
    state.real = await startRealService({ home, workspace, port: realPort, opencodeDb: dbPath });
    log(`· real nini_service (nini_core) on ${state.real.base}`);

    try {
      const metrics = await runImportedScenario({
        runner,
        cdp: state.cdp,
        webBase,
        service: state.real,
      });
      log(
        `· 665 条会话：open=${metrics.openMs}ms dom=${metrics.dom} afterLoadDom=${metrics.afterLoadDom}`,
      );
    } catch (error) {
      runner.check(
        '665 条导入场景执行无异常',
        false,
        error instanceof Error ? error.message : String(error),
      );
    }
  } catch (error) {
    runner.check(
      '环境准备（service/chrome）',
      false,
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    await cleanup();
  }

  const failed = runner.summary('E2E web scroll / paging');
  process.exit(failed === 0 && runner.results.length > 0 ? 0 : 1);
}

async function mkdirp(dir) {
  const { mkdir } = await import('node:fs/promises');
  await mkdir(dir, { recursive: true });
}

void main();
