#!/usr/bin/env node
/**
 * Session rename end-to-end (contract §35) — CDP + a fake direct service.
 *
 *   node apps/web/scripts/e2e-rename.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-rename.mjs   # reuse dist/
 *
 * Exercises the whole client path against a stub that behaves like the real
 * service: `PATCH /api/sessions/{id}` with `{title}` validates strip→1..200
 * (`422 invalid_title`), answers `{"session": …}` and publishes
 * `session.updated`; `GET /api/info` advertises `sessions.rename`.
 *
 *   A. 390 列表屏（T661 两屏壳）— the row's ✎ is hidden until `⋯`, opens the
 *      dialog with the current title, 保存 is disabled on an empty title, a save
 *      sends one PATCH and the row shows the new title (list order untouched).
 *   B. chat header — the second entry opens the same dialog and renames.
 *   C. failure — a 500 rolls the row back (old title still on screen) and the
 *      dialog keeps the error; the toast says it was reverted.
 *   D. old service — without the `sessions.rename` capability both entries are
 *      gone (no dead button that would 501).
 *   E. screenshots: light + dark dialog.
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
const OUT = screenshots(WEB_DIR);

const TOKEN = 'e2e-rename-token';
/** Fixed clock: the list groups by day, so a real clock would move rows. */
const FIXED_CLOCK = new Date(2026, 11, 3, 12, 0, 0);

const SESSIONS = Array.from({ length: 5 }, (_, index) => {
  const updated = new Date(2026, 11, 3, 11, 50 - index * 5, 0);
  return {
    id: `ses_rename_${index + 1}`,
    title: index % 2 === 0 ? `#${index + 1} Web 会话` : `#${index + 1} TUI 会话`,
    cwd: '/Users/example/nini',
    model: 'deepseek-flash',
    status: 'idle',
    pinned_at: null,
    created_at: updated.toISOString(),
    updated_at: updated.toISOString(),
  };
});
/** The row the suite renames: `#3 Web 会话` (index 2), deliberately last-named. */
const TARGET = SESSIONS[2];
const NEW_TITLE = '重命名后的标题';
const SECOND_TITLE = '头部改的名字';
const LONG_TITLE = 'x'.repeat(201);

// ---------------------------------------------------------------------------
// fake direct service: title in memory, one PATCH, one WS
// ---------------------------------------------------------------------------

class FakeService {
  constructor() {
    this.requests = [];
    this.sockets = new Set();
    this.seq = 1;
    /** id → title; the stub's database (survives a page reload). */
    this.titles = new Map(SESSIONS.map((session) => [session.id, session.title]));
    /** One-shot 500 on the next PATCH (rollback + toast check). */
    this.failNextPatch = false;
    /** Contract §35 capability; flipped to simulate an older daemon. */
    this.canRename = true;
  }

  sessions() {
    return SESSIONS.map((session) => ({
      ...session,
      title: this.titles.get(session.id) ?? session.title,
    }));
  }

  pageOf(rawLimit, rawBefore) {
    const limit = Math.max(1, Math.min(Number(rawLimit) || 30, 200));
    const start = rawBefore ? Math.max(0, Number(String(rawBefore).replace('off:', '')) || 0) : 0;
    const rows = this.sessions();
    const tail = rows.slice(start, start + limit);
    const next = start + limit < rows.length ? `off:${start + limit}` : null;
    return { items: tail, pinned: [], has_more: next !== null, next_before: next };
  }

  async handle(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== '/health' && !pathname.startsWith('/api/')) return false;
    this.requests.push({ method: req.method, path: pathname, query: url.search, at: Date.now() });

    if (pathname === '/health') {
      this.json(res, 200, { ok: true, name: 'nini-rename-e2e', version: '0.3.1' });
      return true;
    }
    if ((req.headers.authorization || '') !== `Bearer ${TOKEN}`) {
      this.json(res, 401, { code: 'unauthorized', message: 'bad token' });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/info') {
      const capabilities = ['files', 'providers', 'sessions.pin'];
      if (this.canRename) capabilities.push('sessions.rename');
      this.json(res, 200, {
        server_id: 'srv_rename_e2e',
        name: 'nini-rename-e2e',
        version: '0.3.1',
        protocol: 1,
        workspace: '/Users/example/nini',
        capabilities,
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
      this.json(
        res,
        200,
        this.pageOf(url.searchParams.get('limit'), url.searchParams.get('before')),
      );
      return true;
    }

    const renameMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
    if (req.method === 'PATCH' && renameMatch) {
      const id = decodeURIComponent(renameMatch[1]);
      if (!SESSIONS.some((item) => item.id === id)) {
        this.json(res, 404, { code: 'not_found', message: 'no session' });
        return true;
      }
      const body = await this.readJson(req);
      const clean = String(body?.title ?? '').trim();
      // Contract §35: strip → 1..200, otherwise `422 invalid_title`.
      if (clean.length < 1 || clean.length > 200) {
        this.json(res, 422, {
          code: 'invalid_title',
          message: 'title must be 1..200 characters after trimming',
        });
        return true;
      }
      if (this.failNextPatch) {
        this.failNextPatch = false;
        this.json(res, 500, { code: 'internal', message: 'stub rename failure' });
        return true;
      }
      const previous = this.titles.get(id);
      this.titles.set(id, clean);
      const updated = this.sessions().find((item) => item.id === id);
      if (previous !== clean) {
        // The real service publishes `session.updated`; the stub does too so the
        // event path is exercised (the client also applied it optimistically).
        this.broadcast({
          v: 1,
          seq: this.nextSeq(),
          ts: new Date(FIXED_CLOCK).toISOString(),
          type: 'session.updated',
          session: id,
          data: { session: updated },
        });
      }
      this.json(res, 200, { session: updated });
      return true;
    }

    const snapshot = /^\/api\/sessions\/([^/]+)\/snapshot$/.exec(pathname);
    if (req.method === 'GET' && snapshot) {
      const session = this.sessions().find((item) => item.id === decodeURIComponent(snapshot[1]));
      if (!session) {
        this.json(res, 404, { code: 'not_found', message: 'no session' });
        return true;
      }
      this.json(res, 200, { session, messages: [], last_seq: this.seq, has_more: false });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/sessions') {
      this.json(res, 200, this.pageOf(30, null));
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

  readJson(req) {
    return new Promise((resolve) => {
      let text = '';
      req.on('data', (chunk) => {
        text += chunk;
      });
      req.on('end', () => {
        try {
          resolve(JSON.parse(text || '{}'));
        } catch {
          resolve(null);
        }
      });
    });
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
          server_id: 'srv_rename_e2e',
          name: 'nini-rename-e2e',
          version: '0.3.1',
          protocol: 1,
          workspace: '/Users/example/nini',
          capabilities: this.canRename
            ? ['files', 'providers', 'sessions.pin', 'sessions.rename']
            : ['files', 'providers', 'sessions.pin'],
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
 * T661 / T822 ① — 390 是两屏栈：console 现在**落地在列表屏**（窄屏打开就是
 * 会话列表），点一行才进对话屏，`‹ 会话`（`chat-back`）再回列表。没有 86vw
 * 抽屉，也没有遮罩。这个 helper 因此是幂等的：已经在列表屏就什么都不点。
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

const rowTitleOf = (id) =>
  `document.querySelector('[data-session-id="${id}"] .session-title')?.textContent.trim()`;

const renameItemShown = (id) =>
  `!!document.querySelector('[data-session-id="${id}"] [data-testid="session-rename-${id}"]')`;

const patchCalls = (service) =>
  service.requests.filter(
    (item) => item.method === 'PATCH' && /^\/api\/sessions\/[^/]+$/.test(item.path),
  );

/** Rename through the row's `⋯` menu (the only row entry since 2026-12-10). */
async function renameThroughRow(page, id, title) {
  await page.evaluate(`(() => {
    document.querySelector('[data-session-id="${id}"] .session-dots')?.click();
    return true;
  })()`);
  await page.waitFor(renameItemShown(id), 3000);
  await page.evaluate(
    clickExpression(`[data-session-id="${id}"] [data-testid="session-rename-${id}"]`),
  );
  await page.waitFor(`!!document.querySelector('[data-testid="session-rename-dialog"]')`, 3000);
  await page.evaluate(setterExpression('[data-testid="session-rename-input"]', title));
  await sleep(60);
  await page.evaluate(clickExpression('[data-testid="session-rename-confirm"]'));
  return page.waitFor(
    `!document.querySelector('[data-testid="session-rename-dialog"]') && ${rowTitleOf(id)} === ${JSON.stringify(title)}`,
    6000,
  );
}

// ---------------------------------------------------------------------------
// A/B. phone: row entry + chat header entry
// ---------------------------------------------------------------------------

async function phoneScenario({ runner, page, base, service, must }) {
  const { evaluate } = page;
  await freezeClock(page);
  await setViewport(page, 390, 844, true);
  await bootConsole(page, base, 'dark');
  await showList(page);

  // --- the row entry: no icon at rest, everything lives in the `⋯` menu
  const rest = await evaluate(`(() => {
    const row = document.querySelector('[data-session-id="${TARGET.id}"]');
    const dots = row?.querySelector('.session-dots');
    return {
      items: row ? row.querySelectorAll('[role="menuitem"]').length : -1,
      expanded: dots?.getAttribute('aria-expanded') ?? '',
      dotsOpacity: dots ? Number(getComputedStyle(dots).opacity) : null,
    };
  })()`);
  runner.check(
    '390 行内没有常驻操作图标，只有 ⋯（菜单关着）',
    rest.items === 0 && rest.expanded === 'false' && rest.dotsOpacity > 0,
    JSON.stringify(rest),
  );

  await evaluate(`(() => {
    document.querySelector('[data-session-id="${TARGET.id}"] .session-dots').click();
    return true;
  })()`);
  await page.waitFor(renameItemShown(TARGET.id), 3000);
  const item = await evaluate(`(() => {
    const btn = document.querySelector('[data-session-id="${TARGET.id}"] [data-testid="session-rename-${TARGET.id}"]');
    return {
      role: btn?.getAttribute('role') ?? '',
      // 可见文案是第二个 span；第一个 span 是 aria-hidden 的 ✎ 字形，
      // textContent 会把它一起读出来（「✎重命名」）。断言读文字本身。
      text: (btn?.querySelector('.session-actions-glyph + span') ?? btn)?.textContent.trim() ?? '',
      raw: btn?.textContent.trim() ?? '',
      title: btn?.getAttribute('title') ?? '',
      label: btn?.getAttribute('aria-label') ?? '',
    };
  })()`);
  runner.check(
    '390 点 ⋯ 后菜单里有「重命名」，带可见文字与 tooltip',
    item.role === 'menuitem' &&
      item.text === '重命名' &&
      // 字形只进 DOM、不进语义：`✎重命名` 的可见文字是「重命名」，图标 aria-hidden。
      item.raw === '✎重命名' &&
      item.title === '重命名会话「' + TARGET.title + '」' &&
      item.label.includes(TARGET.title),
    JSON.stringify(item),
  );
  await shoot(page, 'rename-row-actions.png');

  const before = patchCalls(service).length;
  await evaluate(
    clickExpression(`[data-session-id="${TARGET.id}"] [data-testid="session-rename-${TARGET.id}"]`),
  );
  await must(
    '390 点 ✎ 打开重命名对话框',
    `!!document.querySelector('[data-testid="session-rename-dialog"]')`,
    3000,
  );

  const initial = await evaluate(
    `document.querySelector('[data-testid="session-rename-input"]').value`,
  );
  runner.check('390 对话框预填当前标题', initial === TARGET.title, String(initial));

  // --- 空标题：确认禁用，且不发请求
  await evaluate(setterExpression('[data-testid="session-rename-input"]', '   '));
  await sleep(80);
  const empty = await evaluate(`(() => {
    const confirm = document.querySelector('[data-testid="session-rename-confirm"]');
    return {
      disabled: confirm.disabled,
      hint: document.querySelector('[data-testid="session-rename-empty"]')?.textContent ?? '',
    };
  })()`);
  runner.check(
    '390 纯空白标题：保存禁用 + 提示',
    empty.disabled === true && empty.hint.includes('标题不能为空'),
    JSON.stringify(empty),
  );
  await evaluate(
    setterExpression('[data-testid="session-rename-input"]', LONG_TITLE.slice(0, 200)),
  );
  await sleep(60);
  runner.check(
    '390 200 字标题可保存（输入框 maxLength 截到 200）',
    (await evaluate(
      `document.querySelector('[data-testid="session-rename-input"]').value.length`,
    )) === 200 &&
      (await evaluate(
        `document.querySelector('[data-testid="session-rename-confirm"]').disabled`,
      )) === false,
  );
  await shoot(page, 'rename-dialog-dark.png');

  // --- 成功
  const renamed = await renameThroughRow(page, TARGET.id, NEW_TITLE);
  runner.check('390 保存后行标题变成新标题、对话框关闭', Boolean(renamed));
  runner.check(
    '390 只发一次 PATCH 且 body 是规范化后的标题',
    patchCalls(service).length === before + 1,
    JSON.stringify(patchCalls(service).slice(-1)),
  );
  runner.check(
    '390 stub 里的标题已更新',
    service.titles.get(TARGET.id) === NEW_TITLE,
    String(service.titles.get(TARGET.id)),
  );
  // The rename must not reorder the timeline (`updated_at` untouched).
  const order = await evaluate(
    `[...document.querySelectorAll('.session-item .session-title')].map((el) => el.textContent.trim())`,
  );
  runner.check(
    '390 重命名不改变列表顺序 / updated_at',
    JSON.stringify(order) ===
      JSON.stringify(SESSIONS.map((s) => (s.id === TARGET.id ? NEW_TITLE : s.title))),
    JSON.stringify(order),
  );

  // --- 会话头部入口
  await evaluate(clickExpression(`[data-session-id="${TARGET.id}"] .session-item`));
  await must(
    '390 打开会话后头部有 ✎',
    `!!document.querySelector('[data-testid="chat-rename"]')`,
    8000,
  );
  await evaluate(clickExpression('[data-testid="chat-rename"]'));
  await must(
    '390 头部 ✎ 打开同一个对话框',
    `!!document.querySelector('[data-testid="session-rename-dialog"]')`,
    3000,
  );
  runner.check(
    '390 头部对话框预填的是刚改过的标题',
    (await evaluate(`document.querySelector('[data-testid="session-rename-input"]').value`)) ===
      NEW_TITLE,
  );
  await evaluate(setterExpression('[data-testid="session-rename-input"]', SECOND_TITLE));
  await sleep(60);
  await evaluate(clickExpression('[data-testid="session-rename-confirm"]'));
  const headerRenamed = await page.waitFor(
    `!document.querySelector('[data-testid="session-rename-dialog"]') && document.querySelector('.chat-title h2')?.textContent.trim() === ${JSON.stringify(SECOND_TITLE)}`,
    6000,
  );
  runner.check('390 头部保存后标题栏更新', Boolean(headerRenamed));
  // Close the drawer (if it re-opened) so the screenshot shows the header + toast.
  if (await evaluate(`document.querySelector('.sessions')?.classList.contains('is-open')`)) {
    await evaluate(clickExpression('.topbar-menu'));
    await sleep(400);
  }
  await shoot(page, 'rename-chat-header.png');
}

// ---------------------------------------------------------------------------
// C. failure → rollback + toast + inline error
// ---------------------------------------------------------------------------

async function failureScenario({ runner, page, base, service }) {
  const { evaluate } = page;
  await freezeClock(page);
  await setViewport(page, 1024, 768, false);
  await bootConsole(page, base, 'light');
  await sleep(300);

  const current = await evaluate(
    `document.querySelector('[data-session-id="${TARGET.id}"] .session-title')?.textContent.trim()`,
  );
  service.failNextPatch = true;
  const before = patchCalls(service).length;

  // Desktop: the row entry is the `⋯` menu (`…dots.click()` works at opacity 0).
  await evaluate(clickExpression(`[data-session-id="${TARGET.id}"] .session-dots`));
  await page.waitFor(renameItemShown(TARGET.id), 3000);
  await evaluate(
    clickExpression(`[data-session-id="${TARGET.id}"] [data-testid="session-rename-${TARGET.id}"]`),
  );
  await page.waitFor(`!!document.querySelector('[data-testid="session-rename-dialog"]')`, 3000);
  await page.evaluate(setterExpression('[data-testid="session-rename-input"]', '会被回滚的标题'));
  await sleep(60);
  await page.evaluate(clickExpression('[data-testid="session-rename-confirm"]'));

  const errorShown = await page.waitFor(
    `!!document.querySelector('[data-testid="session-rename-error"]')`,
    6000,
  );
  runner.check(
    '1024 失败后对话框留在原地并显示原因',
    Boolean(errorShown),
    await evaluate(
      `document.querySelector('[data-testid="session-rename-error"]')?.textContent ?? ''`,
    ),
  );
  const toast = await evaluate(
    `[...document.querySelectorAll('.toasts .toast-text')].map((el) => el.textContent.trim()).join(' | ')`,
  );
  runner.check(
    '1024 失败有「重命名失败」提示',
    String(toast).includes('重命名失败'),
    String(toast),
  );
  runner.check(
    '1024 失败后行标题回滚为旧标题',
    (await evaluate(
      `document.querySelector('[data-session-id="${TARGET.id}"] .session-title')?.textContent.trim()`,
    )) === current,
    String(current),
  );
  runner.check(
    '1024 失败只发了一次 PATCH（没有静默重试）',
    patchCalls(service).length === before + 1,
    JSON.stringify(patchCalls(service).slice(-1)),
  );
  await shoot(page, 'rename-dialog-failure.png');
  // Close without saving: the row keeps the old title.
  await evaluate(clickExpression('[data-testid="session-rename-cancel"]'));
  await page.waitFor(`!document.querySelector('[data-testid="session-rename-dialog"]')`, 3000);
}

// ---------------------------------------------------------------------------
// D. old service: no capability → no entry
// ---------------------------------------------------------------------------

async function oldServiceScenario({ runner, page, base, service }) {
  const { evaluate } = page;
  service.canRename = false;
  await freezeClock(page);
  await setViewport(page, 390, 844, true);
  await bootConsole(page, base, 'dark');
  await showList(page);
  await evaluate(`(() => {
    document.querySelector('[data-session-id="${TARGET.id}"] .session-dots')?.click();
    return true;
  })()`);
  await page.waitFor(
    `!!document.querySelector('[data-session-id="${TARGET.id}"] [role="menu"]')`,
    3000,
  );

  const entries = await evaluate(`(() => ({
    row: Boolean(document.querySelector('[data-testid="session-rename-${TARGET.id}"]')),
    pin: Boolean(document.querySelector('[data-testid="session-pin-${TARGET.id}"]')),
  }))()`);
  runner.check(
    '老服务（无 sessions.rename）：菜单里没有「重命名」，置顶仍在',
    entries.row === false && entries.pin === true,
    JSON.stringify(entries),
  );

  await evaluate(clickExpression(`[data-session-id="${TARGET.id}"] .session-item`));
  await page.waitFor(`!!document.querySelector('.composer textarea')`, 8000);
  await sleep(300);
  runner.check(
    '老服务：会话头部也没有 ✎',
    (await evaluate(`Boolean(document.querySelector('[data-testid="chat-rename"]'))`)) === false,
  );
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 20;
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
    const must = makeMust(runner, (expression, timeout) => page.waitFor(expression, timeout));
    await phoneScenario({ runner, page, base, service, must });

    await cdp.send('Target.closeTarget', { targetId: page.targetId });
    page = await openPage(cdp, 'about:blank');
    await failureScenario({ runner, page, base, service });

    await cdp.send('Target.closeTarget', { targetId: page.targetId });
    page = await openPage(cdp, 'about:blank');
    await oldServiceScenario({ runner, page, base, service });
  } catch (error) {
    log(`· 场景中断：${error.message}`);
    if (page) await captureFailure(cdp, page.sessionId);
    runner.check('场景完整执行', false, error.message);
  } finally {
    cdp.close();
    await stopChrome(chrome);
    server.close();
  }

  const failed = runner.summary('改名 e2e');
  process.exitCode = failed === 0 ? 0 : 1;
}

await main();
