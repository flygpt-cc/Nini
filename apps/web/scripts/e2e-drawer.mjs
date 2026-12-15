#!/usr/bin/env node
/**
 * Session timeline + drawer end-to-end (CDP, fake direct service, no backend).
 *
 *   node apps/web/scripts/e2e-drawer.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-drawer.mjs   # reuse dist/
 *
 * Pins `docs/PROJECTS.md` → “Session lists and the timeline” plus the narrow
 * shell pass (T661) and the drawer visual pass:
 *
 *   A. 390px — **列表屏，不是抽屉**（T661 的两屏栈 + T822 ①）：console 落地在
 *      **会话列表**（整宽可见；不是 86vw 抽屉、没有遮罩）；点一行是进对话屏的显式
 *      动作，`‹ 会话` 从对话屏回列表。列表页顶栏是状态点 / 连接名 / `⋯` / `⚙`；
 *      返回后列表 `scrollTop` 保留。
 *   B. paging — three keyset pages (30 / 30 / 15) load on scroll near the
 *      bottom; 75 rows, no duplicates, newest-first; the opaque `before` cursor
 *      is passed back verbatim. Day groups are `今天` / `昨天` / `2026-12-01`
 *      and appear as each day's rows arrive (fixed clock, no `has_more` left).
 *   C. search — instant, loaded rows only (no request), the “continue loading to
 *      search older” hint while `has_more`, Esc clears, clearing restores.
 *   D. row anatomy — selected row = `bg-selected` + a 2px indigo left rail, no
 *      rounded card / no border; `⌫` appears on hover; the dialog's cancel
 *      sends no DELETE; touch rows show `⋯`.
 *   E. 1024px — the sidebar keeps its desktop width and the same timeline.
 *   F. light + dark screenshots.
 *
 * The service stub is same-origin, so `baseUrl` is the page origin. `Date` is
 * frozen to a fixed instant (`addScriptToEvaluateOnNewDocument`) so `今天` /
 * `昨天` never depend on when the suite runs.
 *
 * Reading “which screen is in front” (T987 — one live reader, one snapshot):
 *
 *   | read             | answers                                                        | where |
 *   |------------------|----------------------------------------------------------------|-------|
 *   | `data-narrow`    | 窄屏两屏栈的当前屏（`list` / `chat`）；宽屏不渲染 → `null`      | `AppLayout.tsx` `data-narrow={isNarrow ? activeScreen : undefined}`；只经 `screenOf` 读 |
 *   | `screenOf`       | **唯一 live 读法**：`data-narrow ?? null`，供 evaluate/waitFor 插值 | 下方 `const screenOf`（`showList`、等待、断言） |
 *   | `landing.screen` | **落地那一刻**的屏：与 `landing.rect…` 同一 evaluate 快照，不是 live 读法 | `phoneScenario` 的 landing 快照 |
 *
 * 所以断言里：`landing.screen === 'list'` 说的是「落地在列表屏」，不是「现在还在列表屏」
 * （现在在不在要看 `screenOf`）。三种写法不是三个语义：live 判断统一走 `screenOf`
 * （`showList` 里重复的 raw `getAttribute` 已收敛），`landing.screen` 保留是因为
 * 落地断言必须读同一快照，事后重新 live 读会和 `rect` / `visibility` 竞态。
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
  makeMust,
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

const TOKEN = 'e2e-drawer-token';
/** Fixed local clock: 2026-12-03 12:00 (the day labels are derived from it). */
const FIXED_CLOCK = new Date(2026, 11, 3, 12, 0, 0);
const TWO_DAYS_AGO = '2026-12-01';
const PAGE = 30;
/** 40 today + 20 yesterday + 15 two days ago = 3 pages (30 / 30 / 15). */
const COUNTS = [40, 20, 15];
const TOTAL = COUNTS.reduce((sum, n) => sum + n, 0); // 75
const WEB_EVERY = 7;

// ---------------------------------------------------------------------------
// stub sessions: newest first, with a cross-midnight edge case
// ---------------------------------------------------------------------------

/** Local `HH:MM` on the given day (day 0 = today). */
function atLocal(dayOffset, hours, minutes) {
  return new Date(2026, 11, 3 - dayOffset, hours, minutes, 0);
}

/**
 * Newest → oldest. Day 0 spans 11:58 → 00:05 (so the midnight boundary is
 * inside `今天`), day 1 spans 23:50 → 06:00, day 2 spans 16:11 → 08:00.
 */
function buildTimeline() {
  const stamps = [];
  for (let i = 0; i < COUNTS[0]; i += 1) {
    // 40 slots from 11:58 down to 00:05.
    const minutesBefore = Math.round((i / (COUNTS[0] - 1)) * (11 * 60 + 53));
    stamps.push(new Date(atLocal(0, 11, 58).getTime() - minutesBefore * 60_000));
  }
  for (let i = 0; i < COUNTS[1]; i += 1) {
    const minutesBefore = Math.round((i / (COUNTS[1] - 1)) * (17 * 60 + 50));
    stamps.push(new Date(atLocal(1, 23, 50).getTime() - minutesBefore * 60_000));
  }
  for (let i = 0; i < COUNTS[2]; i += 1) {
    const minutesBefore = Math.round((i / (COUNTS[2] - 1)) * (8 * 60 + 11));
    stamps.push(new Date(atLocal(2, 16, 11).getTime() - minutesBefore * 60_000));
  }
  return stamps.map((date, index) => ({
    id: `ses_e2e_${String(index).padStart(3, '0')}`,
    title: index % WEB_EVERY === 0 ? `#${index + 1} Web 会话` : `#${index + 1} TUI 会话`,
    cwd: '/Users/example/nini',
    model: 'deepseek-flash',
    status: 'idle',
    created_at: date.toISOString(),
    updated_at: date.toISOString(),
  }));
}

const SESSIONS = buildTimeline();
const TITLES = SESSIONS.map((session) => session.title);

// ---------------------------------------------------------------------------
// fake direct service: keyset paging + snapshot + one WS
// ---------------------------------------------------------------------------

class FakeService {
  constructor() {
    this.requests = [];
    this.sockets = new Set();
    this.seq = 1;
    /** One-shot 500 on the next `GET /api/sessions` (proves the retry row). */
    this.failNextSessionsPage = false;
  }

  /** `off:<n>` — deliberately opaque: the client must echo it, not rebuild it. */
  pageOf(rawLimit, rawBefore) {
    const limit = Math.max(1, Math.min(Number(rawLimit) || PAGE, 200));
    const start = rawBefore ? Math.max(0, Number(String(rawBefore).replace('off:', '')) || 0) : 0;
    const items = SESSIONS.slice(start, start + limit);
    const next = start + limit < SESSIONS.length ? `off:${start + limit}` : null;
    return { items, has_more: next !== null, next_before: next };
  }

  async handle(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== '/health' && !pathname.startsWith('/api/')) return false;
    this.requests.push({ method: req.method, path: pathname, query: url.search, at: Date.now() });

    if (pathname === '/health') {
      this.json(res, 200, { ok: true, name: 'nini-drawer-e2e', version: '0.1.0' });
      return true;
    }
    if ((req.headers.authorization || '') !== `Bearer ${TOKEN}`) {
      this.json(res, 401, { code: 'unauthorized', message: 'bad token' });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/info') {
      this.json(res, 200, {
        server_id: 'srv_drawer_e2e',
        name: 'nini-drawer-e2e',
        version: '0.1.0',
        protocol: 1,
        workspace: '/Users/example/nini',
        // T818: the footer's project marker (`项目 · ● 已连接 · 模型`) derives the
        // name from `server.workspace` only on a daemon that may *pick* a project
        // (`projects.select`, `SessionList.tsx#canPickProject`). Without it the
        // footer text loses the `nini` half — the T708 assertion below pins the
        // whole line, so the fixture has to carry the capability.
        capabilities: [
          'files',
          'providers',
          'sessions.pin',
          'sessions.rename',
          'projects.list',
          'projects.select',
        ],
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
      if (this.failNextSessionsPage) {
        this.failNextSessionsPage = false;
        this.json(res, 500, { code: 'internal', message: 'stub failure' });
        return true;
      }
      this.json(
        res,
        200,
        this.pageOf(url.searchParams.get('limit'), url.searchParams.get('before')),
      );
      return true;
    }
    if (req.method === 'DELETE' && /^\/api\/sessions\/[^/]+$/.test(pathname)) {
      // Never reached by the suite: cancelling the dialog must not delete.
      this.json(res, 200, { ok: true });
      return true;
    }
    const match = /^\/api\/sessions\/([^/]+)\/snapshot$/.exec(pathname);
    if (req.method === 'GET' && match) {
      const session = SESSIONS.find((item) => item.id === decodeURIComponent(match[1]));
      if (!session) {
        this.json(res, 404, { code: 'not_found', message: 'no session' });
        return true;
      }
      this.json(res, 200, {
        session,
        messages: [
          {
            id: `msg_${session.id}`,
            session: session.id,
            role: 'user',
            created_at: session.created_at,
            parts: [
              {
                id: `part_${session.id}`,
                message_id: `msg_${session.id}`,
                type: 'text',
                text: `占位消息：${session.title}`,
              },
            ],
          },
        ],
        last_seq: this.seq,
        has_more: false,
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/tree') {
      this.json(res, 200, {
        path: url.searchParams.get('path') || '.',
        children: [{ name: 'README.md', path: 'README.md', type: 'file', size: 12 }],
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/providers/presets') {
      this.json(res, 200, { items: [] });
      return true;
    }
    this.json(res, 404, { code: 'not_found', message: `${req.method} ${pathname}` });
    return true;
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
          server_id: 'srv_drawer_e2e',
          name: 'nini-drawer-e2e',
          version: '0.1.0',
          protocol: 1,
          workspace: '/Users/example/nini',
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

const rectOf = (selector) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x, y: r.y, w: r.width, h: r.height, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
})()`;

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
  // `mobile:true` alone does NOT flip `(hover: none)`; touch emulation is what
  // makes the CSS modality queries (hover / pointer) match a real phone. It is
  // also the *only* thing that moves the modality at all: `Emulation.
  // setEmulatedMedia` (both the `media` and the `features:{name:'hover'}`
  // forms) is a measured no-op for hover/pointer on Chromium 156 — see
  // `MOUSE_CAPABLE_FLAGS` in lib/e2e-harness.mjs, which is what gives the
  // desktop legs a mouse. So: touch on ⇒ `(hover: none)` / `(pointer: coarse)`,
  // touch off ⇒ back to the launcher's mouse ⇒ `(hover: hover)`.
  await page.send(
    'Emulation.setTouchEmulationEnabled',
    mobile ? { enabled: true, maxTouchPoints: 1 } : { enabled: false },
  );
}

/** The pointer modality the page sees (`matchMedia`, i.e. what the CSS gate reads). */
async function hoverModality(page) {
  return page.evaluate(
    `({ hover: matchMedia('(hover: hover)').matches, none: matchMedia('(hover: none)').matches })`,
  );
}

/**
 * Read when the browser did not hand us a mouse.
 *
 * This is no longer a known platform limit — `MOUSE_CAPABLE_FLAGS` gives the
 * launcher a fine/hover pointer on Linux too (T1118) — so a hit here means the
 * launch pin stopped working (a Chromium that dropped `--blink-settings`, a
 * different `CHROME_BIN`, …). The assertions skip **visibly** (they are printed
 * and counted, never a pass) rather than pretending to cover hover.
 */
const NO_MOUSE_REASON =
  '浏览器没有鼠标模态（hover:none）：MOUSE_CAPABLE_FLAGS 没生效（换过 CHROME_BIN / Chromium 丢了 --blink-settings？），鼠标 hover 行为不可观测（非断言放宽）';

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
 * T661 / T822 ① — 390px is a **two-screen stack**, not a drawer. The console now
 * *lands* on the list (a narrow window opens onto 会话列表, like the phone app);
 * tapping a row is the explicit action that opens the conversation, and
 * `‹ 会话` (`chat-back`) is the product's own way back. Sliding an 86vw panel in
 * no longer exists.
 *
 * Idempotent on purpose: callers that just need "the list in front" (row-action
 * scenarios) must keep working whichever screen the boot landed on.
 */
async function showList(page) {
  if (await page.evaluate(`(${screenOf}) === 'list'`)) {
    await sleep(150);
    return;
  }
  const back = await page.waitFor(`!!document.querySelector('[data-testid="chat-back"]')`, 5000);
  if (!back) throw new Error('窄屏对话屏没有「‹ 会话」');
  await page.evaluate(clickExpression('[data-testid="chat-back"]'));
  const opened = await page.waitFor(`(${screenOf}) === 'list'`, 3000);
  if (!opened) throw new Error('列表屏没有打开');
  await sleep(200);
}

/**
 * T987 — the one live reading of the screen in front: the shell's `data-narrow`
 * (`list` / `chat`; absent on wide → null). Answers “当前哪一屏在前 / 外壳模式”;
 * the landing snapshot below records this same expression at boot time.
 */
const screenOf = `document.querySelector('.shell')?.getAttribute('data-narrow') ?? null`;

// ---------------------------------------------------------------------------
// A. phone: 列表屏（T661 两屏壳）
// ---------------------------------------------------------------------------

async function phoneScenario({ runner, page, base, service }) {
  const must = makeMust(runner, page.waitFor);
  const { evaluate } = page;
  const width = 390;

  await freezeClock(page);
  await setViewport(page, 390, 844, true);
  await bootConsole(page, base, 'dark');

  // --- landing: T822 ① 列表屏在前面，对话屏只是被藏起来（整宽，不是离屏的抽屉）
  const landing = await evaluate(`(() => {
    const sessions = document.querySelector('.sessions');
    const rect = sessions?.getBoundingClientRect();
    const style = sessions ? getComputedStyle(sessions) : null;
    const chat = document.querySelector('.chat-col');
    const backdrop = document.querySelector('.drawer-backdrop');
    return {
      screen: ${screenOf},
      rect: rect ? { left: rect.left, right: rect.right, w: rect.width } : null,
      visibility: style?.visibility ?? '',
      transform: style?.transform ?? '',
      chatVisibility: chat ? getComputedStyle(chat).visibility : 'missing',
      backdrop: backdrop ? getComputedStyle(backdrop).display : 'missing',
      chatBackVisible: (() => {
        const el = document.querySelector('[data-testid="chat-back"]');
        return el ? getComputedStyle(el).visibility !== 'hidden' : false;
      })(),
      topbar: Boolean(document.querySelector('[data-testid="narrow-topbar"]')),
      tabs: Boolean(document.querySelector('.bottom-tabs')),
    };
  })()`);
  runner.check(
    '390 落地在列表屏：列表整宽可见、对话屏被藏起（无离屏抽屉、无遮罩）',
    landing.screen === 'list' &&
      Boolean(landing.rect) &&
      Math.round(landing.rect.w) === width &&
      landing.rect.left === 0 &&
      Math.round(landing.rect.right) === width &&
      landing.visibility === 'visible' &&
      landing.transform === 'none' &&
      landing.chatVisibility === 'hidden' &&
      landing.backdrop === 'none',
    JSON.stringify(landing),
  );
  runner.check(
    '390 列表屏有外壳（顶栏 + 底栏）；对话屏自己的「‹ 会话」不可见',
    landing.topbar === true && landing.tabs === true && landing.chatBackVisible === false,
    JSON.stringify(landing),
  );

  await shoot(page, 'drawer-390-list-landing.png');

  // --- 进对话屏是**显式动作**：点一行
  await evaluate(clickExpression('.session-item'));
  const enteredChat = await page.waitFor(
    `(${screenOf}) === 'chat' && getComputedStyle(document.querySelector('.chat-col')).visibility === 'visible'`,
    3000,
  );
  runner.check(
    '390 点一行 → 对话屏（显式动作，外壳收起）',
    Boolean(enteredChat) &&
      (await evaluate(`!document.querySelector('[data-testid="narrow-topbar"]')`)) === true,
  );
  runner.check(
    '390 对话屏头部有「‹ 会话」入口（可见）',
    (await evaluate(
      `(() => { const el = document.querySelector('[data-testid="chat-back"]'); return !!el && getComputedStyle(el).visibility !== 'hidden'; })()`,
    )) === true,
  );

  await shoot(page, 'drawer-390-closed.png');

  await showList(page);

  // --- 列表屏：整宽、可见；对话屏被藏起来（不是并排两栏）
  const list = await evaluate(`(() => {
    const sessions = document.querySelector('.sessions');
    const rect = sessions.getBoundingClientRect();
    const chat = document.querySelector('.chat-col');
    return {
      screen: ${screenOf},
      rect: { left: rect.left, right: rect.right, w: rect.width, h: rect.height },
      visibility: getComputedStyle(sessions).visibility,
      chatVisibility: chat ? getComputedStyle(chat).visibility : 'missing',
      backdrop: getComputedStyle(document.querySelector('.drawer-backdrop')).display,
    };
  })()`);
  runner.check(
    '390 列表屏是整宽一屏（390 = 视口，不是 min(360px, 86vw)）',
    list.screen === 'list' &&
      list.visibility === 'visible' &&
      Math.round(list.rect.w) === width &&
      list.rect.left === 0 &&
      list.rect.right === width &&
      list.rect.h > 600,
    JSON.stringify(list),
  );
  runner.check(
    '390 列表屏前面时对话屏被藏起、遮罩不渲染',
    list.chatVisibility === 'hidden' && list.backdrop === 'none',
    JSON.stringify(list),
  );

  // --- 列表页顶栏：● 连接名 ⋯ ⚙（主题 / 语言 / 模型 / 品牌都不在这一栏）
  const bar = await evaluate(`(() => {
    const topbar = document.querySelector('[data-testid="narrow-topbar"]');
    if (!topbar) return null;
    const box = (selector) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { inBar: topbar.contains(el), w: Math.round(r.width), h: Math.round(r.height) };
    };
    return {
      slots: [...topbar.querySelectorAll('[data-slot]')].map((el) => el.getAttribute('data-slot')),
      more: box('[data-testid="narrow-more"]'),
      settings: box('[data-testid="settings-open"]'),
      status: box('[data-slot="status"]'),
      conn: box('[data-testid="narrow-connection"]'),
      forbidden: ['topbar-settings', 'lang-toggle', 'theme-toggle'].filter((cls) =>
        topbar.querySelector('.' + cls),
      ).length,
    };
  })()`);
  // T711 从 ⋯ 里搬出「收藏」并给了它自己的槽位：现在的清单是五项（与
  // `NARROW_BAR_SLOTS` / `narrow-shell.test.mjs` 同一份真值）。
  runner.check(
    '390 列表页顶栏 = 状态 / 连接名 / ★收藏 / ⋯ / ⚙（五项，顺序固定）',
    Boolean(bar) &&
      JSON.stringify(bar.slots) ===
        JSON.stringify(['status', 'connection', 'favorites', 'more', 'settings']),
    JSON.stringify(bar),
  );
  runner.check(
    '390 `⋯` / `⚙` 在列表页顶栏里、触控 44px',
    Boolean(bar) &&
      bar.more?.inBar === true &&
      bar.more?.h === 44 &&
      bar.settings?.inBar === true &&
      bar.settings?.h === 44 &&
      bar.status?.inBar === true &&
      bar.conn?.inBar === true,
    JSON.stringify({ more: bar?.more, settings: bar?.settings }),
  );
  runner.check(
    '390 顶栏里没有主题 / 语言 / 模型（已收进设置页）',
    bar?.forbidden === 0,
    JSON.stringify(bar),
  );

  // --- no overflow, page or list
  const overflow = await evaluate(`(() => ({
    page: document.documentElement.scrollWidth - innerWidth,
    list: (() => { const s = document.querySelector('.session-scroll'); return s ? s.scrollWidth - s.clientWidth : 0; })(),
  }))()`);
  runner.check(
    '390 列表屏无横向溢出',
    overflow.page <= 0 && overflow.list <= 0,
    JSON.stringify(overflow),
  );

  // --- header: mark + 会话 + count + `+` 40 / `×` 44
  const head = await evaluate(`(() => {
    const add = document.querySelector('.session-add')?.getBoundingClientRect();
    const close = document.querySelector('.session-drawer-close')?.getBoundingClientRect();
    return {
      mark: Boolean(document.querySelector('.session-mark')),
      title: document.querySelector('.session-head-title')?.textContent ?? '',
      count: document.querySelector('.session-count')?.textContent ?? '',
      add: add ? { w: Math.round(add.width), h: Math.round(add.height) } : null,
      close: close ? { w: Math.round(close.width), h: Math.round(close.height) } : null,
    };
  })()`);
  runner.check(
    '390 头部：mark + 会话 + 条数',
    head.mark && head.title === '会话' && head.count === `${PAGE}+`,
    JSON.stringify(head),
  );
  runner.check(
    '390 头部 `+` 40px、`×` 44px',
    head.add?.w === 40 && head.add?.h === 40 && head.close?.w === 44 && head.close?.h === 44,
    JSON.stringify({ add: head.add, close: head.close }),
  );

  // --- search field + T708：窄屏不再有底部状态条
  // 用户口径（T708）：这条 `[同步点] 项目 · ● 已连接 · 模型` 在窄屏压住底部 tab，
  // 而窄屏顶栏已经有 `StatusPill`，所以**整条 display:none**；列表底边直接贴住
  // 底部 tab。footer 只是被隐藏，DOM / 文案仍在（不删代码），宽屏照旧是它。
  const chrome = await evaluate(`(() => {
    const input = document.querySelector('[data-testid="session-search"]');
    const footer = document.querySelector('.session-footer');
    const list = document.querySelector('.sessions').getBoundingClientRect();
    const tabs = document.querySelector('.bottom-tabs');
    return {
      placeholder: input?.getAttribute('placeholder') ?? '',
      inputHeight: input?.getBoundingClientRect().height ?? 0,
      footerText: footer?.textContent ?? '',
      footerDisplay: footer ? getComputedStyle(footer).display : 'missing',
      footerHeight: footer ? footer.getBoundingClientRect().height : -1,
      listBottom: list.bottom,
      tabsTop: tabs ? tabs.getBoundingClientRect().top : null,
    };
  })()`);
  runner.check(
    '390 搜索框「搜索会话」且触控 44px',
    chrome.placeholder === '搜索会话' && chrome.inputHeight >= 43.5,
    JSON.stringify(chrome),
  );
  runner.check(
    '390 底部状态条整条隐藏（T708），列表底边贴住底部 tab',
    chrome.footerDisplay === 'none' &&
      chrome.footerHeight === 0 &&
      // 只是被隐藏，文案还在 DOM 里（不删代码）
      ['nini', '已连接', 'deepseek-flash'].every((part) => chrome.footerText.includes(part)) &&
      chrome.tabsTop !== null &&
      Math.abs(chrome.listBottom - chrome.tabsTop) <= 1,
    JSON.stringify(chrome),
  );

  // --- day groups after page 1 (all 30 rows are today's)
  const groupsOf = () =>
    evaluate(
      `[...document.querySelectorAll('.session-group-head')].map((el) => el.textContent.trim())`,
    );
  runner.check(
    '390 第 1 页只有一个组头：今天',
    JSON.stringify(await groupsOf()) === JSON.stringify([`今天`]),
    JSON.stringify(await groupsOf()),
  );

  // --- search while `has_more`: local filter + hint, zero requests
  const beforeSearch = service.requests.filter((item) => item.path.startsWith('/api/')).length;
  await evaluate(
    `(() => {
      const el = document.querySelector('[data-testid="session-search"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(el, 'web');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`,
  );
  const search1 = await page.waitFor(
    `(() => {
    const rows = document.querySelectorAll('.session-item .session-title').length;
    const hint = document.querySelector('[data-testid="session-search-hint"]');
    return rows === 5 && Boolean(hint) ? true : false;
  })()`,
    5000,
  );
  runner.check(
    '390 搜索只过滤已加载（30 条中 5 条 Web）且提示继续加载',
    Boolean(search1),
    JSON.stringify({
      rows: await evaluate(`document.querySelectorAll('.session-item').length`),
      hint: await evaluate(
        `document.querySelector('[data-testid="session-search-hint"]')?.textContent ?? ''`,
      ),
    }),
  );
  const afterSearch = service.requests.filter((item) => item.path.startsWith('/api/')).length;
  runner.check(
    '390 搜索不发任何请求',
    afterSearch === beforeSearch,
    `${beforeSearch} → ${afterSearch}`,
  );
  await shoot(page, 'drawer-390-search.png');

  // --- Esc clears the query and restores the loaded page
  await evaluate(`(() => {
    const el = document.querySelector('[data-testid="session-search"]');
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return true;
  })()`);
  await must(
    '390 Esc 清空搜索并恢复 30 条',
    `document.querySelectorAll('.session-item').length === ${PAGE} && !document.querySelector('[data-testid="session-search-hint"]')`,
    5000,
  );

  // --- paging: scroll to the bottom twice, 75 rows, 3 pages
  const scrollBottom = `(() => {
    const scroller = document.querySelector('.session-scroll');
    scroller.scrollTop = scroller.scrollHeight;
    return true;
  })()`;

  // --- a failing page shows an inline retry row (no blank list, no toast)
  service.failNextSessionsPage = true;
  await evaluate(scrollBottom);
  await must(
    '390 第 2 页失败：底部出现「重试」行',
    `!!document.querySelector('[data-testid="session-retry"]')`,
    10000,
  );
  runner.check(
    '390 失败时保留已加载的 30 条（不清空、不跳走）',
    (await evaluate(`document.querySelectorAll('.session-item').length`)) === PAGE,
  );
  // The failure blocks auto-loading: a further scroll only brings the row into
  // view (it must not fire another request behind the user's back).
  await evaluate(scrollBottom);
  await sleep(700);
  const retryBox = await evaluate(`(() => {
    const row = document.querySelector('[data-testid="session-retry"]');
    const scroller = document.querySelector('.session-scroll');
    if (!row || !scroller) return null;
    const r = row.getBoundingClientRect();
    const s = scroller.getBoundingClientRect();
    return {
      row: { top: Math.round(r.top), bottom: Math.round(r.bottom), h: Math.round(r.height) },
      scroller: { top: Math.round(s.top), bottom: Math.round(s.bottom) },
      scrollTop: Math.round(scroller.scrollTop),
      scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight,
      rows: document.querySelectorAll('.session-item').length,
      loading: Boolean(document.querySelector('[data-testid="session-loading"]')),
    };
  })()`);
  runner.check(
    '390 重试行在列表底部可见（不悬空、不遮挡）',
    Boolean(retryBox) &&
      retryBox.row.h > 0 &&
      retryBox.row.top >= retryBox.scroller.top &&
      retryBox.row.bottom <= retryBox.scroller.bottom + 1,
    JSON.stringify(retryBox),
  );
  await shoot(page, 'drawer-390-retry.png');
  await evaluate(clickExpression('[data-testid="session-retry-btn"]'));
  await must(
    '390 点「重试」后加载第 2 页（≥60 条，重试行消失）',
    `document.querySelectorAll('.session-item').length >= 60 && !document.querySelector('[data-testid="session-retry"]')`,
    10000,
  );
  runner.check(
    '390 第 2 页后出现昨天组头',
    JSON.stringify(await groupsOf()) === JSON.stringify([`今天`, `昨天`]),
    JSON.stringify(await groupsOf()),
  );
  await shoot(page, 'drawer-390-loadmore.png');

  await evaluate(scrollBottom);
  await must(
    '390 滚到底加载第 3 页（75 条）',
    `document.querySelectorAll('.session-item').length === 75`,
    10000,
  );
  runner.check(
    '390 三个组头：今天 / 昨天 / 2026-12-01',
    JSON.stringify(await groupsOf()) === JSON.stringify([`今天`, `昨天`, TWO_DAYS_AGO]),
    JSON.stringify(await groupsOf()),
  );

  const paging = await evaluate(`(() => {
    const titles = [...document.querySelectorAll('.session-item .session-title')].map((el) => el.textContent.trim());
    return { titles, count: titles.length, unique: new Set(titles).size };
  })()`);
  runner.check(
    '390 75 条、无重复',
    paging.count === TOTAL && paging.unique === TOTAL,
    JSON.stringify({ count: paging.count, unique: paging.unique }),
  );
  runner.check(
    '390 顺序正确（服务端顺序 1:1）',
    JSON.stringify(paging.titles) === JSON.stringify(TITLES),
    JSON.stringify(paging.titles.slice(0, 3).concat(['…'], paging.titles.slice(-2))),
  );
  const pageCalls = service.requests.filter((item) => item.path === '/api/sessions');
  runner.check(
    '390 分页请求：游标按服务端原样回传（失败后用同一游标重试）',
    // bootstrap + failed page 2 + retried page 2 (same cursor) + page 3
    pageCalls.length === 4 &&
      pageCalls[0].query.includes('limit=30') &&
      !pageCalls[0].query.includes('before=') &&
      pageCalls[1].query.includes('before=off%3A30') &&
      pageCalls[2].query.includes('before=off%3A30') &&
      pageCalls[3].query.includes('before=off%3A60'),
    JSON.stringify(pageCalls.map((call) => call.query)),
  );
  runner.check(
    '390 翻完 has_more=false（无加载中/重试行）',
    !(await evaluate(
      `!!document.querySelector('[data-testid="session-loading"]') || !!document.querySelector('[data-testid="session-retry"]')`,
    )),
  );

  // --- 两屏导航：点行进对话屏（`‹ 会话` 在头部），返回后列表 scrollTop 保留
  await evaluate(`(() => {
    document.querySelector('.session-scroll').scrollTop = 420;
    return true;
  })()`);
  await sleep(150);
  const scrolledBefore = await evaluate(
    `Math.round(document.querySelector('.session-scroll').scrollTop)`,
  );

  await evaluate(clickExpression('.session-item'));
  const inChat = await page.waitFor(
    `(${screenOf}) === 'chat' && getComputedStyle(document.querySelector('.chat-col')).visibility === 'visible'`,
    3000,
  );
  runner.check(
    '390 点一行进对话屏（列表让位，对话可见）',
    Boolean(inChat) && scrolledBefore >= 400,
    JSON.stringify({ scrolledBefore }),
  );
  runner.check(
    '390 对话屏里没有列表页顶栏的 ⋯ / ⚙',
    (await evaluate(
      `document.querySelectorAll('[data-testid="narrow-topbar"] [data-testid="narrow-more"], [data-testid="narrow-topbar"] [data-testid="settings-open"]').length`,
    )) === 0,
  );

  await evaluate(clickExpression('[data-testid="chat-back"]'));
  const backToList = await page.waitFor(`(${screenOf}) === 'list'`, 3000);
  const scrolledAfter = await evaluate(
    `Math.round(document.querySelector('.session-scroll').scrollTop)`,
  );
  runner.check(
    '390 「‹ 会话」回列表屏，scrollTop 原样保留（不重挂载）',
    Boolean(backToList) && scrolledAfter === scrolledBefore,
    JSON.stringify({ scrolledBefore, scrolledAfter }),
  );
  await evaluate(
    `(() => { document.querySelector('.session-scroll').scrollTop = 0; return true; })()`,
  );
  await sleep(150);

  // --- search after everything is loaded: no hint, 11 rows
  await evaluate(
    `(() => {
      const el = document.querySelector('[data-testid="session-search"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(el, 'web');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`,
  );
  await must(
    '390 全量后搜索 Web = 11 条且无「继续加载」提示',
    `document.querySelectorAll('.session-item').length === 11 && !document.querySelector('[data-testid="session-search-hint"]')`,
    5000,
  );
  await evaluate(clickExpression('[data-testid="session-search-clear"]'));
  await must(
    '390 清空按钮恢复 75 条',
    `document.querySelectorAll('.session-item').length === 75`,
    5000,
  );
  // The hero shot shows the top of the timeline (今天), not wherever paging left us.
  await evaluate(
    `(() => { document.querySelector('.session-scroll').scrollTop = 0; return true; })()`,
  );
  await sleep(200);
  await shoot(page, 'drawer-390-dark.png');

  // --- row anatomy: selected row = bg-selected + 2px indigo rail, no card
  const anatomy = await evaluate(`(() => {
    const row = document.querySelector('.session-row.is-active');
    const item = row?.querySelector('.session-item');
    if (!item) return null;
    const style = getComputedStyle(item);
    const rail = getComputedStyle(item, '::before');
    return {
      bg: style.backgroundColor,
      border: style.borderTopWidth + ' ' + style.borderTopStyle,
      radius: style.borderTopLeftRadius,
      railWidth: rail.width,
      railColor: rail.backgroundColor,
      railLeft: rail.left,
    };
  })()`);
  runner.check(
    '390 选中行：bg-selected + 2px indigo 左轨',
    Boolean(anatomy) &&
      anatomy.bg === 'rgb(22, 22, 22)' &&
      anatomy.railWidth === '2px' &&
      anatomy.railColor === 'rgb(91, 91, 245)' &&
      anatomy.railLeft === '0px',
    JSON.stringify(anatomy),
  );
  runner.check(
    '390 选中行不是圆角卡片、没有外边框',
    Boolean(anatomy) && anatomy.radius === '0px' && anatomy.border === '0px none',
    JSON.stringify(anatomy),
  );

  // --- touch affordance: one `⋯` at the row end; tapping it opens the menu
  // Guard the premise first: the touch leg is only *touch* if the browser says
  // so. `⋯` 常显 comes from `@media (hover: none)`, so if touch emulation ever
  // stopped landing, the assertion below would pass off the mouse CSS instead.
  const touchModality = await hoverModality(page);
  runner.check(
    '390 触屏腿命中 hover:none 媒体查询（⋯ 常显的前提）',
    touchModality.none === true && touchModality.hover === false,
    JSON.stringify(touchModality),
  );
  const touch = await evaluate(`(() => {
    const row = document.querySelectorAll('.session-row')[2];
    const dots = row.querySelector('.session-dots');
    const dotsRect = dots.getBoundingClientRect();
    return {
      dotsOpacity: Number(getComputedStyle(dots).opacity),
      dotsSize: Math.round(dotsRect.width) + 'x' + Math.round(dotsRect.height),
      iconButtons: row.querySelectorAll('.session-action').length,
      items: row.querySelectorAll('[role="menuitem"]').length,
    };
  })()`);
  runner.check(
    '390 触屏行尾只有一个 ⋯，没有常驻图标',
    touch.dotsOpacity > 0 && touch.iconButtons === 1 && touch.items === 0,
    JSON.stringify(touch),
  );
  await evaluate(
    `document.querySelectorAll('.session-row')[2].querySelector('.session-dots').click()`,
  );
  await must(
    '390 点 ⋯ 弹出菜单（置顶 / 重命名 / 删除）',
    `(() => {
      const menu = document.querySelectorAll('.session-row')[2].querySelector('[role="menu"]');
      if (!menu) return false;
      // 读可见文案 span：菜单项里有一个 aria-hidden 的图标字形（✎ / ⌫），
      // 用 textContent 会把字形一起算进去。文案以 i18n 为准（删除项是「删除会话」）。
      const labels = [...menu.querySelectorAll('[role="menuitem"]')].map(
        (el) => (el.querySelector('.session-actions-glyph + span') ?? el).textContent.trim(),
      );
      return labels.join('|') === '置顶|重命名|删除会话';
    })()`,
    3000,
  );
  await evaluate(
    `document.querySelectorAll('.session-row')[2].querySelector('.session-dots').click()`,
  );
  await must(
    '390 再点 ⋯ 收起菜单',
    `document.querySelectorAll('.session-row')[2].querySelector('[role="menu"]') === null`,
    3000,
  );
}

// ---------------------------------------------------------------------------
// A2. row actions follow the pointer modality (`⋯` is not permanent on a mouse)
// ---------------------------------------------------------------------------

/**
 * Same 390 列表屏, but with a *fine* pointer (`mobile:false` ⇒ `hover:hover`):
 *   · at rest no row shows `⋯` (the selected row is scrolled out of view and the
 *     pointer sits on the top bar, not on a row — the list is full width now, so
 *     the old "x outside the 335px drawer" trick no longer means "no hover");
 *   · hovering one row shows `⋯` on that row only.
 * Touch (`hover:none`) keeps `⋯` permanent — asserted in `phoneScenario`.
 */
async function pointerScenario({ runner, page, base }) {
  const { evaluate } = page;

  await freezeClock(page);
  await setViewport(page, 390, 844, false);
  await bootConsole(page, base, 'dark');
  await showList(page);

  const modality = await hoverModality(page);
  if (!(modality.hover === true && modality.none === false)) {
    // The whole 390-mouse leg is unobservable here: the CSS hides `⋯` behind
    // `@media (hover: hover)` and a `hover: none` browser keeps it permanent, so
    // "no hover ⇒ no ⋯" cannot be reproduced. Skip (printed and counted, never a
    // pass) rather than weaken the assertions — and note that since T1118 this
    // path should be dead on Linux too (`MOUSE_CAPABLE_FLAGS` gives the launcher
    // a mouse), so a skip here is a regression in the harness, not the platform.
    runner.skip(
      '390（鼠标）命中 hover:hover 媒体查询',
      `${NO_MOUSE_REASON} ${JSON.stringify(modality)}`,
    );
    runner.skip('390（鼠标）未 hover：列表没有任何 ⋯', NO_MOUSE_REASON);
    runner.skip('390（鼠标）hover 一行：只有该行出现 ⋯', NO_MOUSE_REASON);
    runner.skip('390（鼠标）键盘 focus 也显示该行 ⋯', NO_MOUSE_REASON);
    return;
  }
  runner.check(
    '390（鼠标）命中 hover:hover 媒体查询',
    modality.hover === true && modality.none === false,
    JSON.stringify(modality),
  );

  // Row 1 is the selected one (its `⋯` is intentionally visible); scroll it and
  // the sticky header out so the screenshot can prove "no hover ⇒ no icon".
  await evaluate(`(() => {
    const scroller = document.querySelector('.session-scroll');
    // row 4 + the sticky header height, so no half-cut row peeks out below it
    scroller.scrollTop = 4 * 52 + 28;
    return true;
  })()`);
  // Top bar (48px), never a row: at 390 the list is the full screen.
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 200, y: 8 });
  await sleep(260);

  const dotsVisible = `(() => {
    const scroller = document.querySelector('.session-scroll').getBoundingClientRect();
    return [...document.querySelectorAll('.session-row')].filter((row) => {
      const dots = row.querySelector('.session-dots');
      if (!dots) return false;
      const style = getComputedStyle(dots);
      if (style.display === 'none' || Number(style.opacity) === 0) return false;
      const r = dots.getBoundingClientRect();
      // Rows scrolled out of the list are not "shown" in this screenshot.
      return r.width > 0 && r.top >= scroller.top - 1 && r.bottom <= scroller.bottom + 1;
    }).length;
  })()`;
  runner.check(
    '390（鼠标）未 hover：列表没有任何 ⋯',
    (await evaluate(dotsVisible)) === 0,
    String(await evaluate(dotsVisible)),
  );
  await shoot(page, 'drawer-390-nohover.png');

  // Hover one (non-selected) row: only that row shows the action icon.
  const point = await evaluate(`(() => {
    const row = document.querySelectorAll('.session-row')[6];
    const r = row.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
  await sleep(240);
  const hovered = await evaluate(`(() => {
    const scroller = document.querySelector('.session-scroll').getBoundingClientRect();
    const rows = [...document.querySelectorAll('.session-row')];
    const visible = (row) => {
      const dots = row.querySelector('.session-dots');
      if (!dots) return false;
      const style = getComputedStyle(dots);
      if (style.display === 'none' || Number(style.opacity) === 0) return false;
      const r = dots.getBoundingClientRect();
      return r.width > 0 && r.top >= scroller.top - 1 && r.bottom <= scroller.bottom + 1;
    };
    const shown = rows.filter(visible);
    return { count: shown.length, same: shown.length === 1 && shown[0] === rows[6] };
  })()`);
  runner.check(
    '390（鼠标）hover 一行：只有该行出现 ⋯',
    hovered.count === 1 && hovered.same === true,
    JSON.stringify(hovered),
  );
  await shoot(page, 'drawer-390-hover.png');

  // Keyboard focus is the third trigger (no pointer involved).
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 200, y: 8 });
  await evaluate(`document.querySelectorAll('.session-item')[6].focus()`);
  await sleep(200);
  runner.check(
    '390（鼠标）键盘 focus 也显示该行 ⋯',
    (await evaluate(
      `Number(getComputedStyle(document.querySelectorAll('.session-row')[6].querySelector('.session-dots')).opacity) > 0`,
    )) === true,
  );
}

// ---------------------------------------------------------------------------
// B. desktop sidebar + hover delete
// ---------------------------------------------------------------------------

async function desktopScenario({ runner, page, base, service }) {
  const must = makeMust(runner, page.waitFor);
  const { evaluate } = page;

  await freezeClock(page);
  await setViewport(page, 1024, 768, false);
  await bootConsole(page, base, 'dark');

  const sidebar = await evaluate(rectOf('.sessions'));
  // ≤1080px 时侧栏是 210px（既有断点），1024 正好落在其中。
  runner.check(
    '1024 侧栏是常驻三栏（210px，取自既有 ≤1080 断点）',
    Boolean(sidebar) && Math.round(sidebar.w) === 210 && sidebar.left >= -1,
    JSON.stringify(sidebar),
  );
  runner.check(
    '1024 侧栏也有搜索框与组头',
    Boolean(
      await evaluate(`!!document.querySelector('.sessions [data-testid="session-search"]')`),
    ) &&
      (await evaluate(`document.querySelector('.session-group-head')?.textContent.trim()`)) ===
        '今天',
  );

  // --- hover reveals `⋯`; the menu holds `⌫`; cancel sends no DELETE
  await evaluate(`(() => {
    const row = document.querySelectorAll('.session-row')[3];
    const r = row.getBoundingClientRect();
    window.__drawerHover = { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    return true;
  })()`);
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
  await sleep(100);
  const beforeHover = await evaluate(
    `Number(getComputedStyle(document.querySelectorAll('.session-row')[3].querySelector('.session-dots')).opacity)`,
  );
  const hoverPoint = await evaluate(`window.__drawerHover`);
  await page.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: hoverPoint.x,
    y: hoverPoint.y,
  });
  await sleep(160);
  const afterHover = await evaluate(
    `Number(getComputedStyle(document.querySelectorAll('.session-row')[3].querySelector('.session-dots')).opacity)`,
  );
  const desktopModality = await hoverModality(page);
  if (desktopModality.hover === true && desktopModality.none === false) {
    runner.check(
      '1024 行尾唯一入口 ⋯ hover 才出现（默认 0 → hover >0）',
      beforeHover === 0 && afterHover > 0,
      `${beforeHover} → ${afterHover}`,
    );
  } else {
    runner.skip(
      '1024 行尾唯一入口 ⋯ hover 才出现（默认 0 → hover >0）',
      `${NO_MOUSE_REASON}（默认 opacity ${beforeHover}）`,
    );
  }
  runner.check(
    '1024 行内没有并排的操作图标',
    (await evaluate(
      `document.querySelectorAll('.session-row')[3].querySelectorAll('.session-action').length`,
    )) === 1,
  );

  const deletesBefore = service.requests.filter((item) => item.method === 'DELETE').length;
  const rowsBefore = await evaluate(`document.querySelectorAll('.session-item').length`);
  const targetRow = await evaluate(
    `document.querySelectorAll('.session-row')[3].getAttribute('data-session-id')`,
  );
  await evaluate(
    `document.querySelectorAll('.session-row')[3].querySelector('.session-dots').click()`,
  );
  await must(
    '1024 点 ⋯ 弹出菜单（含删除）',
    `!!document.querySelectorAll('.session-row')[3].querySelector('[data-testid^="session-delete-"]')`,
    3000,
  );
  await evaluate(
    `document.querySelectorAll('.session-row')[3].querySelector('[data-testid^="session-delete-"]').click()`,
  );
  await must(
    '1024 点菜单里的「删除」打开确认对话框',
    `!!document.querySelector('[data-testid="session-delete-dialog"]')`,
    3000,
  );
  await evaluate(clickExpression('[data-testid="session-delete-cancel"]'));
  await must(
    '1024 取消关闭对话框',
    `!document.querySelector('[data-testid="session-delete-dialog"]')`,
    3000,
  );
  await sleep(400);
  const deletesAfter = service.requests.filter((item) => item.method === 'DELETE').length;
  runner.check(
    '1024 取消删除不发 DELETE 请求',
    deletesAfter === deletesBefore,
    `${deletesBefore} → ${deletesAfter}`,
  );
  // 断言的是「取消后那行还在」，不是「恰好 30 条」：控制台的冷启动会先画本地
  // 快照（T656，`fillSessionsFromLocal`），上一屏读过的页会留下更多行，绝对条数
  // 从来不是这个用例要证明的东西。
  await sleep(200);
  const rowsAfter = await evaluate(`document.querySelectorAll('.session-item').length`);
  runner.check(
    '1024 取消后那行还在（条数不变）',
    rowsAfter === rowsBefore &&
      (await evaluate(`!!document.querySelector('[data-session-id="${targetRow}"]')`)) === true,
    JSON.stringify({ rowsBefore, rowsAfter, targetRow }),
  );

  await sleep(200);
  await shoot(page, 'drawer-1024-sidebar.png');
}

// ---------------------------------------------------------------------------
// C. light theme on the 390 列表屏
// ---------------------------------------------------------------------------

async function lightScenario({ runner, page, base }) {
  const { evaluate } = page;
  await freezeClock(page);
  await setViewport(page, 390, 844, true);
  await bootConsole(page, base, 'light');
  await showList(page);
  await sleep(200);

  const surface = await evaluate(`(() => {
    const sessions = getComputedStyle(document.querySelector('.sessions')).backgroundColor;
    const footerEl = document.querySelector('.session-footer');
    const footer = getComputedStyle(footerEl).backgroundColor;
    // T708：窄屏这条已经整条隐藏；这里读它的 token 只是锁 drawer-bg 没被改。
    const footerDisplay = getComputedStyle(footerEl).display;
    const item = getComputedStyle(document.querySelector('.session-row.is-active .session-item')).backgroundColor;
    return { sessions, footer, footerDisplay, item };
  })()`);
  runner.check(
    '390 浅色列表屏用纸色 #F4F4F0（不是纯白）、状态条已隐藏（T708）',
    surface.sessions === 'rgb(244, 244, 240)' &&
      surface.footer === 'rgb(244, 244, 240)' &&
      surface.footerDisplay === 'none',
    JSON.stringify(surface),
  );
  runner.check(
    '390 浅色选中行 = bg-selected（#EAEAE4）',
    surface.item === 'rgb(234, 234, 228)',
    JSON.stringify(surface),
  );
  await shoot(page, 'drawer-390-light.png');
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 55;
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

    // A fresh page per viewport keeps the drawer state (and metrics) clean.
    await cdp.send('Target.closeTarget', { targetId: page.targetId });
    page = await openPage(cdp, 'about:blank');
    await pointerScenario({ runner, page, base });

    await cdp.send('Target.closeTarget', { targetId: page.targetId });
    page = await openPage(cdp, 'about:blank');
    await desktopScenario({ runner, page, base, service });

    await cdp.send('Target.closeTarget', { targetId: page.targetId });
    page = await openPage(cdp, 'about:blank');
    await lightScenario({ runner, page, base });
  } catch (error) {
    log(`· 场景中断：${error.message}`);
    if (page) await captureFailure(cdp, page.sessionId);
    runner.check('场景完整执行', false, error.message);
  } finally {
    cdp.close();
    await stopChrome(chrome);
    server.close();
  }

  const failed = runner.summary('drawer e2e');
  process.exit(failed > 0 ? 1 : 0);
}

await main();
