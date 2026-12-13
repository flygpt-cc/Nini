#!/usr/bin/env node
/**
 * 「＋ 新建项目…」 in the **composer's** project menu — real build, real Chrome.
 *
 *   node apps/web/scripts/capture-context-project-add.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/capture-context-project-add.mjs   # reuse dist/
 *
 * The bug: the context bar under the input box opened the shared `ProjectMenu`
 * without `onAddProject`, so 新建项目 was missing there. This script walks the
 * user's path against a fake service that advertises `workspaces`:
 *
 *   A. open the session → click the project chip → the menu's **last** row is
 *      「＋ 新建项目…」 → screenshot `context-project-add-{zh,en}.png`;
 *   B. click it → the popover is gone and 「新建项目」 dialog is up; submit
 *      `/tmp/nini-demo-project` → `POST /api/workspaces`;
 *   C. after success the picker is back **once**, the 无会话 group is unfolded
 *      and the new row is there → screenshot `context-project-add-{zh,en}-reopened.png`;
 *   D. the open conversation was not moved and not dropped: the chip is still
 *      `nini · apps/web`, the session is still selected, no `PATCH` was sent.
 *
 * Exit code 0 only when every check passes.
 */

import { mkdir, stat, writeFile } from 'node:fs/promises';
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

const TOKEN = 'capture-context-project-add-token';
const SESSION_ID = 'ses_ctx_add';
const NEW_PATH = '/tmp/nini-demo-project';

const SESSION = {
  id: SESSION_ID,
  title: '上下文栏里新建项目',
  cwd: '/w/nini/apps/web',
  model: 'alpha/alpha-1',
  status: 'idle',
  created_at: '2026-12-08T00:00:00.000Z',
  updated_at: '2026-12-08T00:00:00.000Z',
  project_id: 'prj_nini',
  path: 'apps/web',
  agent: 'claude',
};

const SEED_PROJECTS = [
  { id: 'prj_nini', path: '/w/nini', name: 'nini', remote: null, sessions: 1 },
  { id: 'prj_other', path: '/w/other', name: 'other', remote: null, sessions: 0 },
];

/** `workspaces` is the bit that grows the entry — the whole point here. */
const CAPS = [
  'files',
  'providers',
  'sessions.model',
  'projects.list',
  'agents.multi',
  'workspaces',
];

class FakeService {
  constructor() {
    this.seq = 1;
    this.sockets = new Set();
    this.session = { ...SESSION };
    this.projects = SEED_PROJECTS.map((row) => ({ ...row }));
    this.caps = [...CAPS];
    /** Every `POST /api/workspaces` body, in order. */
    this.posts = [];
    /** Every `PATCH /api/sessions/{id}` body — must stay empty here. */
    this.patches = [];
    this.wss = null;
  }

  async handle(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== '/health' && !pathname.startsWith('/api/')) return false;
    if (pathname === '/health') {
      this.json(res, 200, { ok: true, name: 'nini-ctx-add', version: '0.1.0' });
      return true;
    }
    if ((req.headers.authorization || '') !== `Bearer ${TOKEN}`) {
      this.json(res, 401, { code: 'unauthorized', message: 'bad token' });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/info') {
      this.json(res, 200, {
        server_id: 'srv_ctx_add',
        name: 'nini-ctx-add',
        version: '0.1.0',
        protocol: 1,
        workspace: '/w/nini',
        // `workspaces` is the bit that grows the entry — the whole point here.
        capabilities: this.caps,
        model: 'alpha/alpha-1',
        model_source: 'file',
        provider_id: 'alpha',
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/projects') {
      this.json(res, 200, { items: this.projects });
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/workspaces') {
      const body = await readJson(req);
      this.posts.push(body);
      const rootPath = String(body?.path ?? '').replace(/\/+$/, '');
      const existing = this.projects.find((row) => row.path === rootPath);
      if (existing) {
        this.json(res, 200, { root: existing });
        return true;
      }
      const row = {
        id: `prj_${rootPath.slice(rootPath.lastIndexOf('/') + 1)}`,
        path: rootPath,
        name: String(body?.name ?? '').trim() || rootPath.slice(rootPath.lastIndexOf('/') + 1),
        remote: null,
        sessions: 0,
      };
      this.projects = [...this.projects, row];
      this.json(res, 200, { root: row });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/agents') {
      this.json(res, 200, {
        items: [
          {
            id: 'claude',
            name: 'Claude Code',
            transport: 'stdio',
            default: true,
            running: true,
            capabilities: [],
            error: null,
          },
        ],
        default: 'claude',
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/providers') {
      this.json(res, 200, {
        default: 'alpha/alpha-1',
        providers: [
          {
            id: 'alpha',
            name: 'Alpha',
            base_url: 'https://example.invalid/v1',
            models: [{ id: 'alpha-1', name: 'Alpha One' }],
            has_key: true,
            source: 'manual',
          },
        ],
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/sessions') {
      // The scoped first page: only the project's own sessions (the new project
      // has none, which is exactly why `select:false` matters).
      const project = url.searchParams.get('project');
      const items = !project || project === this.session.project_id ? [this.session] : [];
      this.json(res, 200, { items, has_more: false, next_before: null, pinned: [] });
      return true;
    }
    const patch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
    if (patch && req.method === 'PATCH') {
      // A move would land here; this flow must never send one.
      this.patches.push(await readJson(req));
      this.json(res, 200, { session: this.session });
      return true;
    }
    const snapshot = /^\/api\/sessions\/([^/]+)\/snapshot$/.exec(pathname);
    if (req.method === 'GET' && snapshot) {
      this.json(res, 200, {
        session: this.session,
        messages: [],
        parts: [],
        last_seq: this.seq,
        has_more: false,
        oldest_seq: null,
      });
      return true;
    }
    if (/^\/api\/sessions\/[^/]+\/(messages|queue|children|loop)$/.test(pathname)) {
      this.json(res, 200, { items: [], has_more: false, oldest_seq: null });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/tree') {
      this.json(res, 200, { path: '.', children: [] });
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
    this.wss = wss;
    wss.on('connection', (socket) => {
      this.sockets.add(socket);
      this.send(socket, {
        v: 1,
        seq: this.seq,
        ts: new Date().toISOString(),
        type: 'server.hello',
        data: { seq: this.seq, server_id: 'srv_ctx_add' },
      });
      socket.on('close', () => this.sockets.delete(socket));
      socket.on('message', (raw) => {
        let message;
        try {
          message = JSON.parse(String(raw));
        } catch {
          return;
        }
        if (message?.type === 'ping') {
          this.send(socket, {
            v: 1,
            seq: this.nextSeq(),
            ts: new Date().toISOString(),
            type: 'pong',
          });
        }
      });
    });
    return wss;
  }

  close() {
    for (const socket of this.sockets) {
      try {
        socket.close();
      } catch {
        /* ignore */
      }
    }
    this.wss?.close();
  }

  send(socket, message) {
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

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ helpers */

async function shoot(page, name, runner, label) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  await mkdir(OUT, { recursive: true });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  const info = await stat(file);
  runner.check(`${label}: 截图已写出`, info.size > 10_000, `${info.size} bytes → ${name}`);
  log(`· 截图：screenshots/${name}`);
}

async function bootConsole(page, base, lang) {
  await page.send('Page.navigate', { url: `${base}/connect` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await page.evaluate(`(() => {
    localStorage.setItem('nini.theme', 'light');
    localStorage.setItem('nini.web.lang', ${JSON.stringify(lang)});
    localStorage.setItem('nini.web.connection', JSON.stringify({
      mode: 'direct',
      baseUrl: location.origin,
      token: ${JSON.stringify(TOKEN)},
    }));
    return true;
  })()`);
  await page.send('Page.navigate', { url: `${base}/` });
  const ready = await page.waitFor(
    `!!document.querySelector('.session-item') && !!document.querySelector('.composer textarea')`,
    25000,
  );
  if (!ready) throw new Error('控制台没起来（会话列表或输入框缺失）');
  await page.evaluate(clickExpression('.session-item'));
  const open = await page.waitFor(`!!document.querySelector('.context-bar')`, 15000);
  if (!open) throw new Error('上下文条没有渲染');
  await sleep(350);
}

const MENU_STATE = `(() => {
  const pop = document.querySelector('.context-pop .session-project-pop');
  const entry = document.querySelector('[data-testid="project-add-entry"]');
  const chip = document.querySelector('.context-project .context-chip-text');
  return {
    open: Boolean(pop),
    add: entry ? (entry.textContent || '').trim() : null,
    // The entry is the last row of the menu (it sits under the disclosure).
    lastRow: pop ? [...pop.children].filter((el) => el.matches('button, div')).pop()?.textContent.trim() : null,
    chip: chip ? chip.textContent.trim() : null,
    sessionOpen: Boolean(document.querySelector('.composer textarea')),
  };
})()`;

/* --------------------------------------------------------------------- main */

const main = async () => {
  await mkdir(OUT, { recursive: true });
  if (process.env.E2E_SKIP_BUILD) log('· skip build (E2E_SKIP_BUILD=1)');
  else buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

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
  const runner = createRunner();

  let page = null;
  try {
    for (const lang of ['zh', 'en']) {
      const label = lang === 'zh' ? '中文' : 'English';
      // Every language starts from the same seeded state.
      service.projects = SEED_PROJECTS.map((row) => ({ ...row }));
      service.posts.length = 0;
      service.patches.length = 0;

      page = await openPage(cdp, 'about:blank');
      await page.send('Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 900,
        deviceScaleFactor: 2,
        mobile: false,
      });
      await bootConsole(page, base, lang);

      // A. the chip opens the shared menu; 「＋ 新建项目…」 is its last row.
      await page.evaluate(clickExpression('.context-project'));
      const opened = await page.waitFor(
        `!!document.querySelector('.context-pop .session-project-pop [data-testid="project-add-entry"]')`,
        6000,
      );
      runner.check(`${label}: 上下文栏菜单底部有「新建项目」入口`, Boolean(opened));
      const state = await page.evaluate(MENU_STATE);
      runner.check(
        `${label}: 入口文案`,
        lang === 'zh' ? state.add === '＋ 新建项目…' : state.add === '+ New project…',
        String(state.add),
      );
      runner.check(
        `${label}: 入口是菜单最后一行`,
        typeof state.lastRow === 'string' && state.lastRow === state.add,
        JSON.stringify(state.lastRow),
      );
      await sleep(250);
      await shoot(page, `context-project-add-${lang}.png`, runner, label);

      // B. click it → popover gone, dialog up, filled, submitted.
      await page.evaluate(clickExpression('[data-testid="project-add-entry"]'));
      const dialogUp = await page.waitFor(
        `!!document.querySelector('[data-testid="project-add-dialog"]')`,
        6000,
      );
      runner.check(`${label}: 打开新建项目对话框`, Boolean(dialogUp));
      const popoverGone = await page.evaluate(
        `!document.querySelector('.context-pop .session-project-pop')`,
      );
      runner.check(`${label}: 弹层已关闭（对话框不在弹层里）`, popoverGone === true);
      await page.evaluate(setterExpression('[data-testid="project-add-path"]', NEW_PATH));
      await page.evaluate(clickExpression('[data-testid="project-add-submit"]'));

      // C. success → the picker is back once, the new row is visible.
      const reopened = await page.waitFor(
        `(() => {
          if (document.querySelector('[data-testid="project-add-dialog"]')) return false;
          const pop = document.querySelector('.context-pop .session-project-pop');
          const row = document.querySelector('[data-testid="project-option-prj_nini-demo-project"]');
          return Boolean(pop && row);
        })()`,
        15000,
      );
      runner.check(`${label}: 成功后菜单重新打开`, Boolean(reopened));
      const after = await page.evaluate(MENU_STATE);
      runner.check(
        `${label}: 新项目在列表里（无会话分组已展开）`,
        Boolean(reopened),
        JSON.stringify(after.lastRow),
      );
      runner.check(
        `${label}: POST 只发了一次，路径正确`,
        service.posts.length === 1 && service.posts[0]?.path === NEW_PATH,
        JSON.stringify(service.posts),
      );
      runner.check(
        `${label}: 会话未被移动（没有 PATCH）`,
        service.patches.length === 0,
        JSON.stringify(service.patches),
      );
      runner.check(
        `${label}: 会话仍打开，chip 仍是 nini · apps/web`,
        after.sessionOpen && after.chip === 'nini · apps/web',
        JSON.stringify({ sessionOpen: after.sessionOpen, chip: after.chip }),
      );
      // The new row is really clickable: a click highlights it (and asks the
      // move confirmation — the session is not moved behind the user's back).
      // Screenshot first: the point is the re-opened list with the new row in it.
      await sleep(250);
      await shoot(page, `context-project-add-${lang}-reopened.png`, runner, label);
      await page.evaluate(
        clickExpression('[data-testid="project-option-prj_nini-demo-project"]'),
      );
      const asked = await page.waitFor(
        `!!document.querySelector('[data-testid="context-move-dialog"]')`,
        5000,
      );
      runner.check(`${label}: 点新项目 → 二次确认（不自动移动）`, Boolean(asked));

      await page.evaluate(
        `[...document.querySelectorAll('.context-dialog-actions .btn')].find((el) => !el.classList.contains('primary'))?.click()`,
      );
      await page.waitFor(`!document.querySelector('[data-testid="context-move-dialog"]')`, 4000);
    }

    // E. the gate, in the browser: a daemon without `workspaces` shows no entry
    //    at all (not a disabled button), exactly like the sidebar.
    service.caps = CAPS.filter((cap) => cap !== 'workspaces');
    page = await openPage(cdp, 'about:blank');
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await bootConsole(page, base, 'zh');
    await page.evaluate(clickExpression('.context-project'));
    const menuStillThere = await page.waitFor(
      `!!document.querySelector('.context-pop .session-project-pop')`,
      6000,
    );
    runner.check('无 workspaces: 项目菜单照常打开（只是没有入口）', Boolean(menuStillThere));
    const noEntry = await page.evaluate(`(() => {
      const pop = document.querySelector('.context-pop .session-project-pop');
      return {
        entry: Boolean(document.querySelector('[data-testid="project-add-entry"]')),
        anyAddButton: pop
          ? [...pop.querySelectorAll('button')].some((el) => /新建项目/.test(el.textContent || ''))
          : true,
        dialog: Boolean(document.querySelector('[data-testid="project-add-dialog"]')),
      };
    })()`);
    runner.check(
      '无 workspaces: 不渲染入口（不是灰按钮）',
      noEntry.entry === false && noEntry.anyAddButton === false && noEntry.dialog === false,
      JSON.stringify(noEntry),
    );
  } catch (error) {
    log(`· 场景中断：${error.message}`);
    if (page) await captureFailure(cdp, page.sessionId);
    runner.check('场景完整执行', false, error.message);
  } finally {
    cdp.close();
    service.close();
    await stopChrome(chrome);
    await new Promise((resolve) => server.close(resolve));
  }

  const failed = runner.summary('上下文栏「新建项目」');
  if (failed > 0) process.exitCode = 1;
};

await main();
