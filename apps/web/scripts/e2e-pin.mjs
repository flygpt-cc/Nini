#!/usr/bin/env node
/**
 * Session pinning end-to-end (contract §32) — CDP + a fake direct service.
 *
 *   node apps/web/scripts/e2e-pin.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-pin.mjs   # reuse dist/
 *
 * Exercises the whole client path against a stub that behaves like the real
 * service: `GET /api/sessions` keeps pinned rows out of the paged `items` and
 * answers a separate `pinned[]` (`pinned_at DESC`); `POST/DELETE
 * /api/sessions/{id}/pin` changes one row and answers `{ok, session}`; the stub
 * state survives a reload (that is the persistence check).
 *
 *   A. 390 列表屏（T661 两屏壳）— pin through `⋯` → `置顶` action: the pin group
 *      appears above `今天`, the row is marked and the timeline no longer
 *      duplicates it.
 *   B. reload — the stub still has the pin, so the group is there on cold boot.
 *   C. search — a query filters the pin group *and* the timeline (no request).
 *   D. unpin — the row returns to its exact timeline position.
 *   E. desktop sidebar — the pin action follows hover, clicking it pins.
 *   F. light + dark screenshots, plus one with the row actions revealed.
 *   G. race — a foreground resume's list read is held 800ms; a pin clicked
 *      inside that window must survive the stale page (no dropped block, no
 *      nulled `pinned_at`, no duplicate row), and the next authoritative page
 *      must place the block in the service's order.
 *   H. T680 — another client unpins while this client holds the pin: the block
 *      and the row's `pinned_at` must be reconciled (the row wins), so the row
 *      is not rendered under 置顶 with a menu that offers 「置顶」, and nothing
 *      re-posts the pin. See `reconcileScenario`.
 *
 * Exit code 0 only when every check passes.
 */

import { mkdir, writeFile } from 'node:fs/promises';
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
  log,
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
const OUT = screenshots(WEB_DIR);

const TOKEN = 'e2e-pin-token';
/** Fixed local clock so `今天` / `昨天` never depend on when the suite runs. */
const FIXED_CLOCK = new Date(2026, 11, 3, 12, 0, 0);

/** 8 today-sessions, newest first; every other one is a `Web` title. */
const SESSIONS = Array.from({ length: 8 }, (_, index) => {
  const updated = new Date(2026, 11, 3, 11, 50 - index * 5, 0);
  return {
    id: `ses_pin_${index + 1}`,
    title: index % 2 === 0 ? `#${index + 1} Web 会话` : `#${index + 1} TUI 会话`,
    cwd: '/Users/example/nini',
    model: 'deepseek-flash',
    status: 'idle',
    pinned_at: null,
    created_at: updated.toISOString(),
    updated_at: updated.toISOString(),
  };
});
const TITLES = SESSIONS.map((session) => session.title);
/** The row the suite pins: `#3 Web 会话` (index 2). */
const TARGET = SESSIONS[2];
const PINNED_AT = '2026-12-03T11:59:00.000Z';

// ---------------------------------------------------------------------------
// fake direct service: persistent pins + keyset paging + one WS
// ---------------------------------------------------------------------------

class FakeService {
  constructor() {
    this.requests = [];
    this.sockets = new Set();
    this.seq = 1;
    /** id → pin instant; the stub's database (survives a page reload). */
    this.pins = new Map();
    /** One-shot 500 on the next pin write (rollback + toast check). */
    this.failNextPin = false;
    /** When > 0, the next `GET /api/sessions` snapshots now and answers after this many ms. */
    this.delayNextListMs = 0;
    /** `GET /api/sessions` requests currently held open (the race window is `1`). */
    this.inflightLists = 0;
    /** `GET /api/sessions` responses that actually landed (each landing is observable). */
    this.listResponses = 0;
    /** What the last list snapshot contained — proves a delayed body was stale. */
    this.lastListSnapshot = null;
    /** Every list page this stub answered, in order (timing + what it carried). */
    this.listLog = [];
    /**
     * T680 — answer `GET /api/sessions` **without** a `pinned` key. That is the
     * shape contract §32 allows when the service's pin lookup is unavailable:
     * absence means *unknown*, so the client keeps whatever block it holds and
     * the row's own `pinned_at` is the only evidence left.
     */
    this.omitPinnedKey = false;
    /**
     * T680 — a manual gate for the next `GET /api/sessions` answer. Unlike
     * `delayNextListMs` (a timer, which a second request can consume) this is
     * resolved by the test, so "the first paint is still the snapshot" is a
     * fact, not a race.
     */
    this.listGate = null;
  }

  /** Hold the next list answer until the returned release is called. */
  holdNextList() {
    let release = () => {};
    this.listGate = new Promise((resolve) => {
      release = () => resolve();
    });
    return release;
  }

  sessions() {
    return SESSIONS.map((session) => ({
      ...session,
      pinned_at: this.pins.get(session.id) ?? null,
    }));
  }

  /** Contract §32: pinned rows are lifted out of `items` (cap 50 here). */
  pageOf(rawLimit, rawBefore) {
    const limit = Math.max(1, Math.min(Number(rawLimit) || 30, 200));
    const start = rawBefore ? Math.max(0, Number(String(rawBefore).replace('off:', '')) || 0) : 0;
    const pinned = this.sessions()
      .filter((session) => session.pinned_at)
      .sort((a, b) => (a.pinned_at < b.pinned_at ? 1 : a.pinned_at > b.pinned_at ? -1 : 0));
    const pinnedIds = new Set(pinned.map((session) => session.id));
    const items = this.sessions().filter((session) => !pinnedIds.has(session.id));
    const tail = items.slice(start, start + limit);
    const next = start + limit < items.length ? `off:${start + limit}` : null;
    const page = { items: tail, pinned, has_more: next !== null, next_before: next };
    // §32: a degraded pin lookup omits the key instead of inventing `[]`.
    if (this.omitPinnedKey) delete page.pinned;
    return page;
  }

  async handle(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== '/health' && !pathname.startsWith('/api/')) return false;
    this.requests.push({ method: req.method, path: pathname, query: url.search, at: Date.now() });

    if (pathname === '/health') {
      this.json(res, 200, { ok: true, name: 'nini-pin-e2e', version: '0.1.0' });
      return true;
    }
    if ((req.headers.authorization || '') !== `Bearer ${TOKEN}`) {
      this.json(res, 401, { code: 'unauthorized', message: 'bad token' });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/info') {
      this.json(res, 200, {
        server_id: 'srv_pin_e2e',
        name: 'nini-pin-e2e',
        version: '0.1.0',
        protocol: 1,
        workspace: '/Users/example/nini',
        // Contract §32 / §35: the pin *and* rename row actions only render when
        // the service advertises them, and the real daemon advertises both.
        capabilities: ['files', 'providers', 'sessions.pin', 'sessions.rename'],
        model: 'deepseek-flash',
        model_source: 'file',
        provider_id: 'deepseek-mainland',
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/providers') {
      this.json(res, 200, {
        default: 'deepseek-mainland/deepseek-flash',
        providers: [
          {
            id: 'deepseek-mainland',
            name: 'DeepSeek',
            base_url: 'https://example.invalid/v1',
            models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }],
            has_key: true,
            source: 'manual',
          },
        ],
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/sessions') {
      // Snapshot at arrival, answer later: a delayed body is the page the service
      // computed *before* whatever the user does while the request is in flight.
      // That is exactly the production race (a stale page landing after a pin).
      const page = this.pageOf(url.searchParams.get('limit'), url.searchParams.get('before'));
      const delay = Math.max(0, Number(this.delayNextListMs) || 0);
      this.delayNextListMs = 0;
      const gate = this.listGate;
      this.listGate = null;
      this.listLog.push({
        at: Date.now(),
        pinned: Array.isArray(page.pinned) ? page.pinned.map((x) => x.id) : 'OMITTED',
        items: page.items.map((x) => `${x.id}:${x.pinned_at ? 'P' : 'n'}`),
        delay,
        gate: Boolean(gate),
      });
      this.lastListSnapshot = {
        delay,
        // `null` = the key was omitted (T680's degraded shape), not "empty".
        pinned: Array.isArray(page.pinned) ? page.pinned.map((session) => session.id) : null,
      };
      this.inflightLists += 1;
      const answer = () => {
        this.inflightLists -= 1;
        this.listResponses += 1;
        this.json(res, 200, page);
      };
      if (gate) gate.then(answer);
      else if (delay > 0) setTimeout(answer, delay);
      else answer();
      return true;
    }

    const pinMatch = /^\/api\/sessions\/([^/]+)\/pin$/.exec(pathname);
    if (pinMatch && (req.method === 'POST' || req.method === 'DELETE')) {
      const id = decodeURIComponent(pinMatch[1]);
      const session = SESSIONS.find((item) => item.id === id);
      if (!session) {
        this.json(res, 404, { code: 'not_found', message: 'no session' });
        return true;
      }
      if (this.failNextPin) {
        this.failNextPin = false;
        this.json(res, 500, { code: 'internal', message: 'stub pin failure' });
        return true;
      }
      const first = this.pins.get(id);
      if (req.method === 'POST') this.pins.set(id, first ?? PINNED_AT);
      else this.pins.delete(id);
      const updated = {
        ...session,
        pinned_at: this.pins.get(id) ?? null,
      };
      // The real service publishes `session.updated`; the stub sends it so the
      // event path is exercised too (the client also applied it optimistically).
      this.broadcast({
        v: 1,
        seq: this.nextSeq(),
        ts: new Date(FIXED_CLOCK).toISOString(),
        type: 'session.updated',
        session: id,
        data: { session: updated },
      });
      this.json(res, 200, { ok: true, session: updated });
      return true;
    }

    const snapshot = /^\/api\/sessions\/([^/]+)\/snapshot$/.exec(pathname);
    if (req.method === 'GET' && snapshot) {
      const session = this.sessions().find((item) => item.id === decodeURIComponent(snapshot[1]));
      if (!session) {
        this.json(res, 404, { code: 'not_found', message: 'no session' });
        return true;
      }
      this.json(res, 200, {
        session,
        messages: [],
        last_seq: this.seq,
        has_more: false,
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/tree') {
      this.json(res, 200, { path: '.', children: [] });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/providers/presets') {
      this.json(res, 200, { items: [] });
      return true;
    }
    this.json(res, 404, { code: 'not_found', message: `${req.method} ${pathname}` });
    return true;
  }

  nextSeq() {
    this.seq += 1;
    return this.seq;
  }

  broadcast(message) {
    for (const socket of this.sockets) this.send(socket, message);
  }

  attachWebSocket(server) {
    const wss = new WS.Server({ server, path: '/ws' });
    wss.on('connection', (socket, req) => {
      const url = new URL(req.url || '/ws', 'http://local');
      if (url.searchParams.get('token') !== TOKEN) {
        socket.close(4401, 'unauthorized');
        return;
      }
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      socket.on('message', (data) => {
        try {
          if (JSON.parse(data.toString()).type === 'ping') {
            socket.send(JSON.stringify({ type: 'pong', seq: this.seq }));
          }
        } catch {
          /* ignore */
        }
      });
      this.send(socket, {
        v: 1,
        seq: this.seq,
        ts: new Date(FIXED_CLOCK).toISOString(),
        type: 'server.hello',
        session: null,
        data: {
          server_id: 'srv_pin_e2e',
          name: 'nini-pin-e2e',
          version: '0.1.0',
          protocol: 1,
          workspace: '/Users/example/nini',
          capabilities: ['files', 'providers', 'sessions.pin', 'sessions.rename'],
        },
      });
    });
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
// page helpers
// ---------------------------------------------------------------------------

async function shoot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  await mkdir(OUT, { recursive: true });
  await writeFile(path.join(OUT, name), Buffer.from(data, 'base64'));
  log(`· 截图：screenshots/${name}`);
}

/** Freeze `Date` so `今天` / `昨天` are stable regardless of wall-clock time. */
async function freezeClock(page) {
  await page.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const RealDate = Date;
      const FIXED = ${FIXED_CLOCK.getTime()};
      class FrozenDate extends RealDate {
        constructor(...args) {
          if (args.length === 0) super(FIXED);
          else super(...args);
        }
        static now() { return FIXED; }
      }
      window.Date = FrozenDate;
    })();`,
  });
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

/** Seed the direct connection (same origin) so `/` boots without the form. */
async function bootConsole(page, base, theme) {
  await page.send('Page.navigate', { url: `${base}/connect` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await page.evaluate(`(() => {
    localStorage.setItem('nini.theme', ${JSON.stringify(theme)});
    localStorage.setItem('nini.web.connection', JSON.stringify({
      mode: 'direct',
      baseUrl: location.origin,
      token: ${JSON.stringify(TOKEN)},
    }));
    return true;
  })()`);
  await page.send('Page.navigate', { url: `${base}/` });
  const ready = await page.waitFor(
    `!!document.querySelector('.sessions .session-item') && !!document.querySelector('.composer textarea')`,
    25000,
  );
  if (!ready) throw new Error('控制台没起来（会话列表或输入框缺失）');
  await sleep(300);
}

/**
 * T661 / T822 ① — 390 是两屏栈：console 落地在**列表屏**（窄屏打开就是会话
 * 列表），点一行进对话屏，`‹ 会话`（`chat-back`）再回列表。没有 86vw 抽屉，
 * 也没有遮罩。这个 helper 因此是幂等的：已经在列表屏就什么都不点。
 */
async function showList(page) {
  if (
    await page.evaluate(`document.querySelector('.shell')?.getAttribute('data-narrow') === 'list'`)
  ) {
    await sleep(150);
    return;
  }
  const back = await page.waitFor(`!!document.querySelector('[data-testid="chat-back"]')`, 5000);
  if (!back) throw new Error('窄屏对话屏没有「‹ 会话」');
  await page.evaluate(clickExpression('[data-testid="chat-back"]'));
  const opened = await page.waitFor(
    `document.querySelector('.shell')?.getAttribute('data-narrow') === 'list'`,
    3000,
  );
  if (!opened) throw new Error('列表屏没有打开');
  await sleep(200);
}

const groupHeads = () =>
  `[...document.querySelectorAll('.session-group-head')].map((el) => el.textContent.trim())`;
const rowTitles = () =>
  `[...document.querySelectorAll('.session-item .session-title')].map((el) => el.textContent.trim())`;

/**
 * Every pin write the stub actually received. The store is **local-first**
 * (`setSessionPinned` awaits `enqueueSessionLocal` before the wire request), so
 * "did it POST?" must be waited for, never counted right after the optimistic
 * move — that would assert on a timer, not on the product.
 */
const pinWrites = (service) =>
  service.requests.filter(
    (item) => /\/pin$/.test(item.path) && (item.method === 'POST' || item.method === 'DELETE'),
  );

/**
 * Open the row's `⋯` menu and click its pin item (the menu is the only entry).
 * `…dots.click()` works at opacity 0 too, so this is the same call in both
 * modalities; what changes is only whether the user had to hover first.
 */
async function togglePin(page, sessionId) {
  const opened = await page.evaluate(`(() => {
    const row = document.querySelector('[data-session-id=${JSON.stringify(sessionId)}]');
    if (!row) return 'no-row';
    const dots = row.querySelector('.session-dots');
    if (!dots) return 'no-dots';
    dots.click();
    return 'ok';
  })()`);
  if (opened !== 'ok') throw new Error(`row action unavailable: ${opened}`);
  const hasItem = await page.waitFor(
    `!!document.querySelector('[data-session-id=${JSON.stringify(sessionId)}] [data-testid="session-pin-${sessionId}"]')`,
    3000,
  );
  if (!hasItem) throw new Error('menu did not open');
  await page.evaluate(
    clickExpression(
      `[data-session-id=${JSON.stringify(sessionId)}] [data-testid="session-pin-${sessionId}"]`,
    ),
  );
}

/**
 * 把「屏幕上还挂着的置顶」按产品路径清掉（见 `raceScenario` 的注释）。
 * 返回 `true` 表示起点已经没有任何置顶组。
 *
 * T680 起每次点的是**置顶组的第一行**，不是固定的 `TARGET`：上一屏可能留下两条
 * 置顶，盯着同一条来回点只会把它 pin/unpin 循环（组一直在），永远清不完。
 * 行与块现在由 `reconcilePinList` 对账，点一次就真的少一条。
 */
async function clearStalePin(page, service) {
  const pinnedIds = () =>
    `[...document.querySelectorAll('.session-group[data-group="pinned"] .session-row')].map((row) => row.getAttribute('data-session-id'))`;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const ids = await page.evaluate(pinnedIds());
    if (ids.length === 0) return true;
    const writesBefore = pinWrites(service).length;
    await togglePin(page, ids[0]);
    // 本地优先写入 ⇒ 等请求到站，再用两帧确认 UI 已落。
    await waitUntil(() => pinWrites(service).length > writesBefore, 3000);
    await uiSettle(page);
  }
  return (await page.evaluate(pinnedIds())).length === 0;
}

// ---------------------------------------------------------------------------
// A. 390 列表屏: pin through the row action
// ---------------------------------------------------------------------------

async function phoneScenario({ runner, page, base, service }) {
  const { evaluate } = page;

  await freezeClock(page);
  await setViewport(page, 390, 844, true);
  await bootConsole(page, base, 'dark');
  await showList(page);

  runner.check(
    '390 初始只有「今天」一个组',
    JSON.stringify(await evaluate(groupHeads())) === JSON.stringify(['今天']),
    JSON.stringify(await evaluate(groupHeads())),
  );
  runner.check(
    '390 初始 8 条且没有置顶组',
    (await evaluate(`document.querySelectorAll('.session-item').length`)) === SESSIONS.length,
    String(await evaluate(`document.querySelectorAll('.session-item').length`)),
  );

  // Touch: `⋯` is permanent; tapping it opens the menu (置顶 / 重命名 / 删除).
  const closedState = await evaluate(`(() => {
    const row = document.querySelector('[data-session-id="${TARGET.id}"]');
    const dots = row?.querySelector('.session-dots');
    if (!row || !dots) return null;
    return {
      dotsOpacity: Number(getComputedStyle(dots).opacity),
      menu: Boolean(row.querySelector('[role="menu"]')),
      pin: Boolean(row.querySelector('[data-testid="session-pin-${TARGET.id}"]')),
      expanded: dots.getAttribute('aria-expanded'),
      hasPopup: dots.getAttribute('aria-haspopup'),
    };
  })()`);
  runner.check(
    '390 触屏 ⋯ 常驻、菜单关闭时行内没有任何操作图标',
    Boolean(closedState) &&
      closedState.dotsOpacity > 0 &&
      closedState.menu === false &&
      closedState.pin === false &&
      closedState.expanded === 'false' &&
      closedState.hasPopup === 'menu',
    JSON.stringify(closedState),
  );

  await evaluate(`(() => {
    document.querySelector('[data-session-id="${TARGET.id}"] .session-dots').click();
    return true;
  })()`);
  await page.waitFor(
    `!!document.querySelector('[data-session-id="${TARGET.id}"] [role="menu"]')`,
    3000,
  );
  // 菜单在挂载后的第一个 `requestAnimationFrame` 里把焦点交给第一项
  // （SessionList 的可达性契约）。等两帧再读 activeElement —— 不能把「动画帧还没
  // 跑」判成「焦点没进去」。
  await evaluate(
    `new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`,
  );
  const action = await evaluate(`(() => {
    const row = document.querySelector('[data-session-id="${TARGET.id}"]');
    const dots = row.querySelector('.session-dots');
    const menu = row.querySelector('[role="menu"]');
    const items = [...menu.querySelectorAll('[role="menuitem"]')];
    const pin = row.querySelector('[data-testid="session-pin-${TARGET.id}"]');
    return {
      expanded: dots.getAttribute('aria-expanded'),
      items: items.length,
      // 读可见文案 span：菜单项里有一个 aria-hidden 的图标字形（✎ / ⌫），
      // 用 textContent 会把字形一起算进去（e2e-drawer 同一条经验）。
      labels: items.map(
        (item) => (item.querySelector('.session-actions-glyph + span') ?? item).textContent.trim(),
      ),
      pinTitle: pin?.getAttribute('title') ?? '',
      pinSvg: Boolean(pin?.querySelector('svg')),
      pinLabel: pin?.getAttribute('aria-label') ?? '',
      focusFirst: document.activeElement === items[0],
    };
  })()`);
  runner.check(
    '390 点 ⋯ 弹出菜单：三项、条目带文字与 tooltip、焦点在第一项',
    action.expanded === 'true' &&
      action.items === 3 &&
      action.labels.join('|') === '置顶|重命名|删除会话' &&
      action.pinSvg === true &&
      action.pinTitle === `置顶会话「${TARGET.title}」` &&
      action.pinLabel.includes(TARGET.title) &&
      action.focusFirst === true,
    JSON.stringify(action),
  );
  await sleep(150);
  await shoot(page, 'pin-row-actions.png');

  // 写入是「本地优先」的：store 先落本地（`enqueueSessionLocal`），再发网络请求。
  // 所以断言要**等请求到站**，不能在乐观更新落地的那一刻就数（那是在测定时器）。
  const writesBefore = pinWrites(service).length;
  await evaluate(
    clickExpression(`[data-session-id="${TARGET.id}"] [data-testid="session-pin-${TARGET.id}"]`),
  );

  const pinned = await page.waitFor(
    `document.querySelector('.session-group-head')?.textContent.trim() === '置顶'`,
    5000,
  );
  runner.check('390 置顶后出现「置顶」组（在「今天」之前）', Boolean(pinned));
  const afterPinHeads = await evaluate(groupHeads());
  runner.check(
    '390 组顺序：置顶 / 今天',
    JSON.stringify(afterPinHeads) === JSON.stringify(['置顶', '今天']),
    JSON.stringify(afterPinHeads),
  );
  const pinnedShape = await evaluate(
    `(() => {
      const group = document.querySelector('.session-group[data-group="pinned"]');
      const rows = group ? [...group.querySelectorAll('.session-row')] : [];
      return {
        count: rows.length,
        first: rows[0]?.getAttribute('data-session-id'),
        pinned: rows[0]?.getAttribute('data-pinned'),
        mark: Boolean(rows[0]?.querySelector('.session-pin svg')),
        total: document.querySelectorAll('.session-item').length,
      };
    })()`,
  );
  runner.check(
    '390 置顶组只有 1 行、带 pin 标记、总数仍是 8（无重复）',
    pinnedShape.count === 1 &&
      pinnedShape.first === TARGET.id &&
      pinnedShape.pinned === 'true' &&
      pinnedShape.mark === true &&
      pinnedShape.total === SESSIONS.length,
    JSON.stringify(pinnedShape),
  );
  const postLanded = await waitUntil(() => pinWrites(service).length === writesBefore + 1);
  runner.check(
    '390 置顶发出 POST /api/sessions/{id}/pin',
    postLanded.ok && pinWrites(service).at(-1)?.method === 'POST',
    `${writesBefore} → ${pinWrites(service).length}（${JSON.stringify(pinWrites(service).at(-1)?.method)}，等待 ${postLanded.elapsed}ms）`,
  );

  // The optimistic move must not have dropped the row from the timeline order.
  const timelineTitles = await evaluate(
    `[...document.querySelectorAll('.session-group:not([data-group="pinned"]) .session-item .session-title')].map((el) => el.textContent.trim())`,
  );
  runner.check(
    '390 时间线保持原顺序（去掉置顶那条）',
    JSON.stringify(timelineTitles) === JSON.stringify(TITLES.filter((_, i) => i !== 2)),
    JSON.stringify(timelineTitles),
  );

  await evaluate(
    `(() => { document.querySelector('.session-scroll').scrollTop = 0; return true; })()`,
  );
  await sleep(200);
  await shoot(page, 'pin-drawer-dark.png');

  // --- reload: the stub keeps the pin, so a cold boot shows the group again
  await page.send('Page.navigate', { url: `${base}/` });
  await page.waitFor(`!!document.querySelector('.sessions .session-item')`, 20000);
  await sleep(500);
  await showList(page);
  const persisted = await evaluate(
    `(() => {
      const heads = [...document.querySelectorAll('.session-group-head')].map((el) => el.textContent.trim());
      const group = document.querySelector('.session-group[data-group="pinned"]');
      return { heads, first: group?.querySelector('.session-row')?.getAttribute('data-session-id') ?? null };
    })()`,
  );
  runner.check(
    '390 刷新后置顶仍在（stub 持久化，pinned[] 进入 store）',
    JSON.stringify(persisted.heads) === JSON.stringify(['置顶', '今天']) &&
      persisted.first === TARGET.id,
    JSON.stringify(persisted),
  );

  // --- search filters the pin group and the timeline, without a request
  const requestsBefore = service.requests.length;
  await evaluate(`(() => {
    const el = document.querySelector('[data-testid="session-search"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, 'web');
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  const searched = await page.waitFor(
    `(() => {
      const heads = [...document.querySelectorAll('.session-group-head')].map((el) => el.textContent.trim());
      const titles = [...document.querySelectorAll('.session-item .session-title')].map((el) => el.textContent.trim());
      return heads[0] === '置顶' && titles.length === 4 && titles.every((t) => t.toLowerCase().includes('web'));
    })()`,
    5000,
  );
  runner.check(
    '390 搜索同时过滤置顶区与时间线（4 条 Web）',
    Boolean(searched),
    JSON.stringify({
      heads: await evaluate(groupHeads()),
      titles: await evaluate(rowTitles()),
    }),
  );

  // A query that only matches timeline rows drops the (empty) pin group.
  await evaluate(`(() => {
    const el = document.querySelector('[data-testid="session-search"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, 'tui');
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  runner.check(
    '390 置顶行不匹配搜索时置顶组消失',
    JSON.stringify(await evaluate(groupHeads())) === JSON.stringify(['今天']) &&
      (await evaluate(`document.querySelectorAll('.session-item').length`)) === 4,
    JSON.stringify({ heads: await evaluate(groupHeads()) }),
  );
  const requestsAfter = service.requests.length;
  runner.check(
    '390 搜索不发任何请求',
    requestsAfter === requestsBefore,
    `${requestsBefore} → ${requestsAfter}`,
  );
  await evaluate(clickExpression('[data-testid="session-search-clear"]'));
  await page.waitFor(
    `document.querySelectorAll('.session-item').length === ${SESSIONS.length}`,
    5000,
  );

  const unpinBefore = pinWrites(service).length;
  // --- unpin: the row goes back to its exact timeline position
  await togglePin(page, TARGET.id);
  const unpinned = await page.waitFor(
    `(() => {
      const heads = [...document.querySelectorAll('.session-group-head')].map((el) => el.textContent.trim());
      return heads.length === 1 && heads[0] === '今天';
    })()`,
    5000,
  );
  runner.check('390 取消置顶后「置顶」组消失', Boolean(unpinned));
  const restored = await evaluate(
    `[...document.querySelectorAll('.session-item .session-title')].map((el) => el.textContent.trim())`,
  );
  runner.check(
    '390 取消置顶后回到时间线原位（顺序 1:1）',
    JSON.stringify(restored) === JSON.stringify(TITLES),
    JSON.stringify(restored),
  );
  const deleteLanded = await waitUntil(() => pinWrites(service).length === unpinBefore + 1);
  const deletes = pinWrites(service).filter((item) => item.method === 'DELETE').length;
  runner.check(
    '390 取消置顶发出 DELETE /api/sessions/{id}/pin',
    deleteLanded.ok && deletes === 1,
    `${deletes}（等待 ${deleteLanded.elapsed}ms）`,
  );

  // --- a failed pin rolls back and toasts (still 今天, still 8 rows)
  service.failNextPin = true;
  await togglePin(page, TARGET.id);
  const rolledBack = await page.waitFor(
    `(() => {
      const heads = [...document.querySelectorAll('.session-group-head')].map((el) => el.textContent.trim());
      return heads.length === 1 && heads[0] === '今天' && document.querySelectorAll('.session-item').length === ${SESSIONS.length};
    })()`,
    5000,
  );
  const toast = await evaluate(`document.querySelector('.toasts')?.textContent ?? ''`);
  runner.check(
    '390 置顶失败回滚并提示（无置顶组、8 条不变）',
    Boolean(rolledBack) && toast.includes('置顶失败'),
    JSON.stringify({ rolledBack, toast }),
  );

  await shoot(page, 'pin-rollback.png');
}

// ---------------------------------------------------------------------------
// B. desktop sidebar: hover reveals the pin action
// ---------------------------------------------------------------------------

async function desktopScenario({ runner, page, base, service }) {
  const { evaluate } = page;
  await freezeClock(page);
  await setViewport(page, 1024, 768, false);
  await bootConsole(page, base, 'dark');

  runner.check(
    '1024 侧栏是常驻会话列表',
    Boolean(await evaluate(`!!document.querySelector('.sessions .session-item')`)),
  );

  const rows = await evaluate(
    `[...document.querySelectorAll('.session-row')].map((row) => ({
      id: row.getAttribute('data-session-id'),
      title: row.querySelector('.session-title')?.textContent.trim(),
    }))`,
  );
  const rowIndex = rows.findIndex((row) => row.id === TARGET.id);
  const point = await evaluate(`(() => {
    const row = document.querySelectorAll('.session-row')[${rowIndex}];
    const r = row.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);
  const dotsOpacity = () =>
    evaluate(
      `Number(getComputedStyle(document.querySelector('[data-session-id="${TARGET.id}"] .session-dots')).opacity)`,
    );
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
  await sleep(150);
  const resting = await dotsOpacity();
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
  await sleep(220);
  const hovered = await dotsOpacity();
  runner.check(
    '1024 鼠标 hover 才显示 ⋯（0 → >0），行内没有其它操作图标',
    resting === 0 &&
      hovered > 0 &&
      (await evaluate(
        `document.querySelectorAll('[data-session-id="${TARGET.id}"] [role="menuitem"]').length`,
      )) === 0,
    `${resting} → ${hovered}`,
  );

  // The only entry opens the menu; the pin item carries a tooltip with the title.
  await evaluate(clickExpression(`[data-session-id="${TARGET.id}"] .session-dots`));
  await page.waitFor(
    `!!document.querySelector('[data-session-id="${TARGET.id}"] [data-testid="session-pin-${TARGET.id}"]')`,
    3000,
  );
  // 产品把 tooltip 做成带会话名的可读句子（i18n `session.pinAria`），
  // 不是光秃秃的「置顶」——断言口径改成 i18n 的那一句，同时要求 title 与
  // aria-label 一致（两者必须是同一句话，否则读屏和鼠标看到的信息不同）。
  const title = await evaluate(`(() => {
    const btn = document.querySelector('[data-session-id="${TARGET.id}"] [data-testid="session-pin-${TARGET.id}"]');
    return { title: btn?.getAttribute('title') ?? '', label: btn?.getAttribute('aria-label') ?? '' };
  })()`);
  runner.check(
    '1024 菜单项「置顶」带 tooltip（置顶会话「<标题>」，title = aria-label）',
    title.title === `置顶会话「${TARGET.title}」` &&
      title.label === title.title &&
      title.title.includes(TARGET.title),
    JSON.stringify(title),
  );

  await evaluate(
    clickExpression(`[data-session-id="${TARGET.id}"] [data-testid="session-pin-${TARGET.id}"]`),
  );
  const group = await page.waitFor(
    `document.querySelector('.session-group-head')?.textContent.trim() === '置顶'`,
    5000,
  );
  runner.check('1024 点置顶后侧栏出现置顶组', Boolean(group));
  runner.check(
    '1024 点完菜单项菜单关闭',
    (await evaluate(
      `document.querySelectorAll('[data-session-id="${TARGET.id}"] [role="menu"]').length`,
    )) === 0,
  );
  // Re-open: the same item now reads 「取消置顶」 (the state flipped).
  await evaluate(clickExpression(`[data-session-id="${TARGET.id}"] .session-dots`));
  await page.waitFor(
    `!!document.querySelector('[data-session-id="${TARGET.id}"] [data-testid="session-pin-${TARGET.id}"]')`,
    3000,
  );
  const label = await evaluate(
    `document.querySelector('[data-session-id="${TARGET.id}"] [data-testid="session-pin-${TARGET.id}"]').getAttribute('title')`,
  );
  runner.check(
    '1024 置顶后菜单项变成「取消置顶」',
    label === `取消置顶会话「${TARGET.title}」`,
    String(label),
  );
  // Close it again (the same entry toggles) so the screenshot is the calm sidebar.
  await evaluate(clickExpression(`[data-session-id="${TARGET.id}"] .session-dots`));
  await page.waitFor(
    `document.querySelectorAll('[data-session-id="${TARGET.id}"] [role="menu"]').length === 0`,
    3000,
  );
  const desktopWrite = await waitUntil(() => service.pins.get(TARGET.id) === PINNED_AT);
  runner.check(
    '1024 置顶写入 stub',
    desktopWrite.ok,
    `${JSON.stringify([...service.pins.entries()])}（等待 ${desktopWrite.elapsed}ms）`,
  );
  await shoot(page, 'pin-sidebar-1024.png');
}

// ---------------------------------------------------------------------------
// C. light theme
// ---------------------------------------------------------------------------

async function lightScenario({ runner, page, base, service }) {
  const { evaluate } = page;
  // Pinned on the stub from the desktop pass: a cold boot must render it.
  service.pins.set(TARGET.id, PINNED_AT);
  await freezeClock(page);
  await setViewport(page, 390, 844, true);
  await bootConsole(page, base, 'light');
  await showList(page);
  await sleep(200);

  const surface = await evaluate(`(() => {
    const group = document.querySelector('.session-group[data-group="pinned"]');
    const head = group?.querySelector('.session-group-head');
    return {
      heads: [...document.querySelectorAll('.session-group-head')].map((el) => el.textContent.trim()),
      rows: group ? group.querySelectorAll('.session-row').length : 0,
      headBg: head ? getComputedStyle(head).backgroundColor : '',
      pinColor: group ? getComputedStyle(group.querySelector('.session-pin')).color : '',
    };
  })()`);
  runner.check(
    '390 浅色：置顶组在「今天」前且可见',
    JSON.stringify(surface.heads) === JSON.stringify(['置顶', '今天']) && surface.rows === 1,
    JSON.stringify(surface),
  );
  runner.check(
    '390 浅色置顶组头是纸色背景（sticky 不透明）',
    surface.headBg === 'rgb(244, 244, 240)',
    surface.headBg,
  );
  await shoot(page, 'pin-drawer-light.png');
}

// ---------------------------------------------------------------------------
// G. pin race: a pin made while the session list is in flight survives
// ---------------------------------------------------------------------------

/**
 * Node-side poll for stub bookkeeping (page state uses `page.waitFor`). Returns
 * the elapsed ms so the report can show the wait was condition-driven, not a
 * fixed sleep.
 */
async function waitUntil(predicate, timeout = 8000, interval = 10) {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return { ok: true, elapsed: Date.now() - started };
    if (Date.now() - started > timeout) return { ok: false, elapsed: Date.now() - started };
    await sleep(interval);
  }
}

/**
 * Flip `document.visibilityState` for real product code: the console listens to
 * `visibilitychange` and runs its background/foreground transitions, so this is
 * the same path a tab switch takes (no store reaching-in).
 */
async function setVisibilityState(page, state) {
  await page.evaluate(`(() => {
    Object.defineProperty(Document.prototype, 'visibilityState', {
      configurable: true,
      get: () => ${JSON.stringify(state)},
    });
    Object.defineProperty(Document.prototype, 'hidden', {
      configurable: true,
      get: () => ${state === 'hidden'},
    });
    document.dispatchEvent(new Event('visibilitychange'));
    return true;
  })()`);
}

/**
 * A foreground resume — the product path a tab switch takes:
 * `visibilitychange` → `resumeFromForeground` → `refreshSessions({cache:false})`.
 * `listDelayMs` holds that one `GET /api/sessions` answer open.
 *
 * The page must actually be backgrounded first: `resumeFromForeground` no-ops
 * while `visible` is already true, and `pauseForBackground` marks itself with
 * `html.nini-bg`, which gives us a real "the pause happened" signal instead of
 * a guessed sleep.
 */
async function goForeground(page, service, listDelayMs) {
  await setVisibilityState(page, 'hidden');
  const paused = await page.waitFor(`document.documentElement.classList.contains('nini-bg')`, 3000);
  if (!paused) throw new Error('后台暂停没生效（html.nini-bg 缺失）');
  service.delayNextListMs = listDelayMs;
  const responsesBefore = service.listResponses;
  await setVisibilityState(page, 'visible');
  const resumed = await page.waitFor(
    `!document.documentElement.classList.contains('nini-bg')`,
    3000,
  );
  if (!resumed) throw new Error('回到前台没生效（html.nini-bg 未移除）');
  return { responsesBefore };
}

/** Wait for two animation frames: the commit after the last store update is painted. */
async function uiSettle(page) {
  await page.evaluate(
    `new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`,
  );
}

async function raceScenario({ runner, page, base, service }) {
  const { evaluate } = page;
  // Race starts from "nothing pinned", whatever the earlier passes left behind.
  service.pins.clear();
  service.delayNextListMs = 0;
  service.requests.length = 0;
  await freezeClock(page);
  await setViewport(page, 390, 844, true);
  await bootConsole(page, base, 'dark');
  await showList(page);

  // 起点必须真的「什么都没置顶」。上一屏（lightScenario）在 stub 和**本地库**
  // 里都留下了这条置顶，而控制台冷启动会先画本地快照 / 本地库（T656
  // `fillSessionsFromLocal`）：只清 `service.pins` 是伪造起点，屏幕会诚实地继续
  // 画它本地记住的置顶。所以用产品自己的入口点到组消失为止。
  //
  // （T680 之前这里还兼着一条：本地块里的 id 与首个网络页的行字段打架时，行会
  // 「在置顶组里、`pinned_at` 却是 null」，菜单给「置顶」、点一下再 POST 一次。
  // 现在块每写一次都按行对账，那种状态不再存在，见 `reconcileScenario`。）
  const clearedStart = await clearStalePin(page, service);
  if (!clearedStart) throw new Error('起点的置顶没能清掉');

  const startHeads = await evaluate(groupHeads());
  runner.check(
    '390 竞态起点：只有「今天」，没有置顶组',
    JSON.stringify(startHeads) === JSON.stringify(['今天']),
    JSON.stringify(startHeads),
  );

  // --- 1. foreground resume fires the list read; hold its answer 800ms ---------
  const { responsesBefore } = await goForeground(page, service, 800);
  const arrived = await waitUntil(() => service.inflightLists === 1);
  runner.check(
    '390 回到前台后 GET /api/sessions 在途（延迟 800ms 未落）',
    arrived.ok,
    `inflight=${service.inflightLists}, waited ${arrived.elapsed}ms`,
  );
  if (!arrived.ok) throw new Error('列表请求没有在途，竞态无法构造');
  runner.check(
    '390 在途响应的快照确实没有置顶（这才是「旧响应」）',
    service.lastListSnapshot?.pinned.length === 0 && service.lastListSnapshot?.delay === 800,
    JSON.stringify(service.lastListSnapshot),
  );

  // --- 2. pin through the same `⋯` → `置顶` path as A/E, inside the window ----
  const postsBefore = pinWrites(service).length;
  await togglePin(page, TARGET.id);
  const pinnedShown = await page.waitFor(
    `document.querySelector('.session-group[data-group="pinned"] .session-row[data-session-id="${TARGET.id}"]') !== null`,
    5000,
  );
  runner.check('390 在途窗口内置顶成功（置顶块当场出现）', Boolean(pinnedShown));
  // 本地优先：乐观块先出现，POST 随后才发。等它到站（800ms 的旧响应还压着），
  // 而不是在乐观更新那一帧就数请求。
  const writeArrived = await waitUntil(() => pinWrites(service).length === postsBefore + 1, 700, 5);
  const postsDuringFlight = pinWrites(service).length;
  runner.check(
    '390 置顶发生在旧响应落地之前（列表仍在途且 POST 已发出）',
    service.inflightLists === 1 && postsDuringFlight === postsBefore + 1,
    `inflight=${service.inflightLists}, posts ${postsBefore} → ${postsDuringFlight}, ` +
      `waited ${writeArrived.elapsed}ms`,
  );
  await uiSettle(page);
  await shoot(page, 'pin-race-before-response.png');

  // --- 3. let the stale page land, then look at the UI -----------------------
  // 「落地」= 在途归零、并且至少多了一次响应。**不能**写 `=== +1`：置顶确认
  // 会让控制台再刷一次列表（`session.updated` 之后的 refresh），两次响应完全正常，
  // 精确计数只会把正常行为判成超时。
  const landed = await waitUntil(
    () => service.inflightLists === 0 && service.listResponses > responsesBefore,
  );
  runner.check(
    '390 旧响应落地（inflight → 0）',
    landed.ok,
    `responses +${service.listResponses - responsesBefore}, waited ${landed.elapsed}ms`,
  );
  if (!landed.ok) throw new Error('旧响应没有落地，竞态后半段无法断言');
  if (!(await evaluate(`document.querySelector('.sessions')?.classList.contains('is-open')`))) {
    await showList(page);
  }
  await uiSettle(page);

  const after = await evaluate(`(() => {
    const rows = [...document.querySelectorAll('.session-row')];
    const ids = rows.map((row) => row.getAttribute('data-session-id'));
    const group = document.querySelector('.session-group[data-group="pinned"]');
    const pinnedRows = group ? [...group.querySelectorAll('.session-row')] : [];
    return {
      heads: [...document.querySelectorAll('.session-group-head')].map((el) => el.textContent.trim()),
      pinned: pinnedRows.map((row) => ({
        id: row.getAttribute('data-session-id'),
        flag: row.getAttribute('data-pinned'),
        mark: Boolean(row.querySelector('.session-pin svg')),
      })),
      total: ids.length,
      unique: new Set(ids).size,
      targetRows: ids.filter((id) => id === ${JSON.stringify(TARGET.id)}).length,
      timelineTitles: [...document.querySelectorAll('.session-group:not([data-group="pinned"]) .session-item .session-title')].map((el) => el.textContent.trim()),
    };
  })()`);
  runner.check(
    '390 旧响应落地后置顶块仍在，且就是这一条',
    JSON.stringify(after.heads) === JSON.stringify(['置顶', '今天']) &&
      after.pinned.length === 1 &&
      after.pinned[0].id === TARGET.id,
    JSON.stringify(after),
  );
  runner.check(
    '390 旧响应没把行的 pinned_at 清回 null（R3：pinned 标记仍在）',
    after.pinned[0]?.flag === 'true' && after.pinned[0]?.mark === true,
    JSON.stringify(after.pinned),
  );
  runner.check(
    '390 时间线没有重复行（8 行 / 8 个 id / 目标行只出现一次）',
    after.total === SESSIONS.length && after.unique === SESSIONS.length && after.targetRows === 1,
    JSON.stringify({ total: after.total, unique: after.unique, targetRows: after.targetRows }),
  );
  runner.check(
    '390 时间线仍是原顺序（去掉置顶那条）',
    JSON.stringify(after.timelineTitles) === JSON.stringify(TITLES.filter((_, i) => i !== 2)),
    JSON.stringify(after.timelineTitles),
  );
  // The success toast auto-dismisses after 5s (`Toasts.tsx`). Waiting for the
  // product to clear it is what makes the two shots distinguishable: after the
  // stale page has landed and the toast is gone, the pin block is still there
  // with nothing left on screen to explain it (condition wait, not a guess).
  await page.waitFor(`!document.querySelector('.toasts')`, 8000);
  await uiSettle(page);
  await shoot(page, 'pin-race-after-response.png');

  // --- 4. the next (undelayed) page is authoritative: it must place the block
  // in the service's order. A second, older pin is seeded in the stub database
  // so "order" is actually observable (pinned_at DESC ⇒ target first).
  const OLDER = 'ses_pin_5';
  const OLDER_PINNED_AT = '2026-12-03T11:30:00.000Z';
  service.pins.set(OLDER, OLDER_PINNED_AT);
  const next = await goForeground(page, service, 0);
  const landedNext = await waitUntil(
    () => service.listResponses > next.responsesBefore && service.inflightLists === 0,
  );
  runner.check(
    '390 第二次列表响应（不延迟）正常落地',
    landedNext.ok,
    `waited ${landedNext.elapsed}ms`,
  );
  if (!landedNext.ok) throw new Error('第二次列表响应没有落地');
  await uiSettle(page);

  const fresh = await evaluate(
    `(() => {
      const rows = [...document.querySelectorAll('.session-row')];
      const ids = rows.map((row) => row.getAttribute('data-session-id'));
      const group = document.querySelector('.session-group[data-group="pinned"]');
      const pinnedRows = group ? [...group.querySelectorAll('.session-row')] : [];
      return {
        heads: [...document.querySelectorAll('.session-group-head')].map((el) => el.textContent.trim()),
        pinnedIds: pinnedRows.map((row) => row.getAttribute('data-session-id')),
        pinnedFlags: pinnedRows.map((row) => row.getAttribute('data-pinned')),
        total: ids.length,
        unique: new Set(ids).size,
      };
    })()`,
  );
  runner.check(
    '390 最新响应把置顶块按服务端顺序落位（目标在前、老 pin 在后）',
    JSON.stringify(fresh.heads) === JSON.stringify(['置顶', '今天']) &&
      JSON.stringify(fresh.pinnedIds) === JSON.stringify([TARGET.id, OLDER]) &&
      fresh.pinnedFlags.every((flag) => flag === 'true'),
    JSON.stringify(fresh),
  );
  runner.check(
    '390 两条 pin 抬起后总数仍是 8、无重复',
    fresh.total === SESSIONS.length && fresh.unique === SESSIONS.length,
    JSON.stringify({ total: fresh.total, unique: fresh.unique }),
  );
  runner.check(
    '390 服务端记录两条 pin（证据：stub 数据库）',
    service.pins.size === 2 && service.pins.get(TARGET.id) === PINNED_AT,
    JSON.stringify([...service.pins.entries()]),
  );
}

// ---------------------------------------------------------------------------
// H. T680 — another client unpins; this client's first paint must agree with
//    the rows instead of the block it happens to hold
// ---------------------------------------------------------------------------

/**
 * The reported bug (§32): the pin block (`pinnedIds`) and each row's
 * `pinned_at` are two copies of one fact, and the block used to win outright
 * (`state.pinnedIds.length > 0 ? state.pinnedIds : local.pinnedIds`). B unpins
 * `TARGET` on another device; A cold-starts with a block it already held, so the
 * row rendered under 置顶 while its row menu — which reads the row — offered
 * 「置顶」, and clicking it posted the same pin a second time. Nothing looked
 * broken; the state was.
 *
 * Getting there is the interesting part, and it is deterministic:
 *
 *   1. A pins TARGET through the row menu (block, snapshot and local row agree);
 *   2. B unpins on the stub (`service.pins.delete`) *and* the next
 *      `GET /api/sessions` omits `pinned` — §32's "unknown" shape, a failed pin
 *      lookup. That is what lets a block survive a page: R1 keeps the local
 *      block because the response says nothing about it, while the response's
 *      own row for TARGET says `pinned_at: null`;
 *   3. A foreground resume (the product path: `visibilitychange`) folds that
 *      page in and persists the list — the drift, if any, is now in the
 *      snapshot;
 *   4. A cold-starts (`Page.navigate`): the first paint is the snapshot, so the
 *      persisted drift is what the user sees;
 *   5. assert: ① no 置顶 group and no pinned row, ② the row menu says 「置顶」,
 *      and ③ no second POST/DELETE was sent (the fix is local — it never
 *      re-asserts a pin).
 *
 * Step 3 + 4 matter together: `reconcilePinList` runs at every place a block is
 * written (local fill, every page fold, the snapshot paint), so the drift is
 * corrected before it can be persisted *and* healed if an older build persisted
 * one. Only the fold/page half would still fail step 4 on a stale snapshot, and
 * only the snapshot half would show the drift for a whole session.
 */
async function reconcileScenario({ runner, page, base, service }) {
  const { evaluate } = page;
  service.pins.clear();
  service.omitPinnedKey = false;
  service.delayNextListMs = 0;
  service.requests.length = 0;
  await freezeClock(page);
  await setViewport(page, 390, 844, true);
  await bootConsole(page, base, 'dark');
  await showList(page);

  // 上一屏（raceScenario）在 stub 和本地都留了两条置顶：先按产品入口清干净。
  const cleared = await clearStalePin(page, service);
  if (!cleared) throw new Error('起点置顶没清掉');
  runner.check(
    'T680 起点：没有任何置顶组',
    JSON.stringify(await evaluate(groupHeads())) === JSON.stringify(['今天']),
    JSON.stringify(await evaluate(groupHeads())),
  );

  // --- 1. A pins TARGET through the product path ---------------------------
  const postsBeforePin = pinWrites(service).length;
  await togglePin(page, TARGET.id);
  const pinnedNow = await page.waitFor(
    `document.querySelector('.session-group[data-group="pinned"] .session-row[data-session-id="${TARGET.id}"]') !== null`,
    5000,
  );
  const pinLanded = await waitUntil(() => pinWrites(service).length === postsBeforePin + 1);
  runner.check(
    'T680 A 端置顶 TARGET（块 + 行 + 本地写入，POST 到站）',
    pinnedNow === true && pinLanded.ok,
    `pinned=${pinnedNow}, waiting ${pinLanded.elapsed}ms`,
  );
  if (!pinnedNow || !pinLanded.ok) throw new Error('T680 前置置顶失败，无法构造场景');

  // --- 2. B unpins on the stub; the pin lookup then degrades ----------------
  service.pins.delete(TARGET.id);
  service.omitPinnedKey = true;

  // --- 3. A reconnects (foreground resume) ---------------------------------
  // The SDK caches a list for 3s; a resume inside that window is answered from
  // the cache and never reaches the stub, so nothing gets folded.
  await sleep(3200);
  const pagesBefore = service.listLog.length;
  await goForeground(page, service, 0);
  const resumedPage = await waitUntil(
    () =>
      service.listLog.length > pagesBefore &&
      service.inflightLists === 0 &&
      service.lastListSnapshot?.pinned === null,
  );
  await uiSettle(page);
  runner.check(
    'T680 A 端重连后的列表页落地，且这次 `pinned` 缺失（§32 的「未知」形状）',
    resumedPage.ok && service.lastListSnapshot?.pinned === null,
    JSON.stringify({
      landed: resumedPage.ok,
      pages: service.listLog.length,
      snapshot: service.lastListSnapshot,
    }),
  );
  if (!resumedPage.ok) throw new Error('T680 重连后的列表页没有落地');

  // --- 4. the UI: block and rows must agree --------------------------------
  const view = await evaluate(`(() => {
    const group = document.querySelector('.session-group[data-group="pinned"]');
    const row = document.querySelector('.session-row[data-session-id=${JSON.stringify(TARGET.id)}]');
    return {
      heads: [...document.querySelectorAll('.session-group-head')].map((el) => el.textContent.trim()),
      pinnedIds: group
        ? [...group.querySelectorAll('.session-row')].map((el) => el.getAttribute('data-session-id'))
        : [],
      inPinnedGroup: Boolean(group && group.querySelector('.session-row[data-session-id=${JSON.stringify(TARGET.id)}]')),
      rowPinned: row ? (row.getAttribute('data-pinned') ?? 'none') : 'missing',
      total: document.querySelectorAll('.session-item').length,
    };
  })()`);
  runner.check(
    'T680 ① 置顶组里没有 TARGET（也没有任何置顶组），行回到时间线且不带置顶标记',
    JSON.stringify(view.heads) === JSON.stringify(['今天']) &&
      view.pinnedIds.length === 0 &&
      view.inPinnedGroup === false &&
      view.rowPinned !== 'true' &&
      view.total === SESSIONS.length,
    JSON.stringify(view),
  );

  // The row menu reads the ROW: it must agree with where the row now is.
  await evaluate(clickExpression(`[data-session-id="${TARGET.id}"] .session-dots`));
  const menuOpen = await page.waitFor(
    `!!document.querySelector('[data-session-id="${TARGET.id}"] [data-testid="session-pin-${TARGET.id}"]')`,
    3000,
  );
  const label = await evaluate(
    `document.querySelector('[data-session-id="${TARGET.id}"] [data-testid="session-pin-${TARGET.id}"]')?.getAttribute('title') ?? ''`,
  );
  runner.check(
    'T680 ② 行菜单给的是「置顶」（与行字段一致，不是「取消置顶」）',
    menuOpen === true && label === `置顶会话「${TARGET.title}」`,
    JSON.stringify({ menuOpen, label }),
  );
  await shoot(page, 'pin-reconcile-after-reconnect.png');
  await evaluate(clickExpression(`[data-session-id="${TARGET.id}"] .session-dots`));
  await page.waitFor(
    `document.querySelectorAll('[data-session-id="${TARGET.id}"] [role="menu"]').length === 0`,
    3000,
  );

  // ③ The fix is a local reconciliation: it must never re-assert the pin. Give
  // the console a full toast/refresh window, then count the writes.
  await sleep(800);
  const writesAfterReconnect = pinWrites(service).length;
  runner.check(
    'T680 ③ 重连没有产生第二次 POST/DELETE（stub 写入计数不变）',
    writesAfterReconnect === postsBeforePin + 1,
    `writes ${postsBeforePin + 1} → ${writesAfterReconnect}（${JSON.stringify(pinWrites(service).slice(-2))}）`,
  );

  // --- 5. cold start: what the next boot paints ----------------------------
  const writesBeforeBoot = pinWrites(service).length;
  const releaseList = service.holdNextList();
  await page.send('Page.navigate', { url: `${base}/` });
  const held = await waitUntil(() => service.inflightLists === 1, 8000);
  const persisted = await evaluate(`(() => {
    const key = Object.keys(sessionStorage).find((item) => item.includes('sessionSnapshot'));
    const raw = key ? JSON.parse(sessionStorage.getItem(key)) : null;
    const block = raw?.pinnedIds ?? [];
    const rows = raw?.sessions ?? [];
    const drifted = block.filter((id) => {
      const row = rows.find((item) => item.id === id);
      return !row || !row.pinned_at;
    });
    return { block, drifted, target: rows.find((row) => row.id === ${JSON.stringify(TARGET.id)})?.pinned_at ?? null };
  })()`);
  runner.check(
    'T680 冷启动（首个列表页在途，判的是本地首帧的数据）之前：快照里没有「块有 id / 行却是 null」的对子',
    held.ok && persisted.drifted.length === 0 && persisted.target === null,
    JSON.stringify({ inflight: service.inflightLists, persisted }),
  );
  releaseList();
  const landed = await waitUntil(
    () => service.inflightLists === 0 && service.listResponses > 0,
    8000,
  );
  await page.waitFor(`!!document.querySelector('.sessions .session-item')`, 15000);
  await uiSettle(page);
  if (!(await evaluate(`document.querySelector('.sessions')?.classList.contains('is-open')`))) {
    await showList(page);
  }
  await uiSettle(page);
  const after = await evaluate(`(() => {
    const group = document.querySelector('.session-group[data-group="pinned"]');
    return {
      heads: [...document.querySelectorAll('.session-group-head')].map((el) => el.textContent.trim()),
      pinnedIds: group
        ? [...group.querySelectorAll('.session-row')].map((el) => el.getAttribute('data-session-id'))
        : [],
      total: document.querySelectorAll('.session-item').length,
      row: document.querySelector('.session-row[data-session-id=${JSON.stringify(TARGET.id)}]')?.getAttribute('data-pinned') ?? 'none',
    };
  })()`);
  runner.check(
    'T680 冷启动落地后仍没有置顶组，8 行不重不漏',
    landed.ok &&
      JSON.stringify(after.heads) === JSON.stringify(['今天']) &&
      after.pinnedIds.length === 0 &&
      after.total === SESSIONS.length &&
      after.row !== 'true',
    JSON.stringify({ landed: landed.ok, after }),
  );
  await sleep(600);
  runner.check(
    'T680 冷启动也没有二次写入；服务端仍是「没置顶」（证据：stub 数据库）',
    pinWrites(service).length === writesBeforeBoot && !service.pins.has(TARGET.id),
    `${writesBeforeBoot} → ${pinWrites(service).length}, pins=${JSON.stringify([...service.pins.entries()])}`,
  );
  await shoot(page, 'pin-reconcile-cold-start.png');
  service.omitPinnedKey = false;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 49;
  const runner = createRunner().expect(EXPECTED_CHECKS);
  const service = new FakeService();
  const port = await freePort();
  const server = await startStaticServer({
    port,
    distDir: DIST,
    handleRequest: (req, res, url) => service.handle(req, res, url),
  });
  service.attachWebSocket(server);
  const base = `http://127.0.0.1:${port}`;

  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);
  let page;

  try {
    page = await openPage(cdp, 'about:blank');
    await phoneScenario({ runner, page, base, service });

    await cdp.send('Target.closeTarget', { targetId: page.targetId });
    page = await openPage(cdp, 'about:blank');
    await desktopScenario({ runner, page, base, service });

    await cdp.send('Target.closeTarget', { targetId: page.targetId });
    page = await openPage(cdp, 'about:blank');
    await lightScenario({ runner, page, base, service });

    await cdp.send('Target.closeTarget', { targetId: page.targetId });
    page = await openPage(cdp, 'about:blank');
    await raceScenario({ runner, page, base, service });

    await cdp.send('Target.closeTarget', { targetId: page.targetId });
    page = await openPage(cdp, 'about:blank');
    await reconcileScenario({ runner, page, base, service });
  } catch (error) {
    log(`· 场景中断：${error.message}`);
    if (page) await captureFailure(cdp, page.sessionId);
    runner.check('场景完整执行', false, error.message);
  } finally {
    cdp.close();
    await stopChrome(chrome);
    server.close();
  }

  const failed = runner.summary('pin e2e');
  process.exit(failed > 0 ? 1 : 0);
}

await main();
