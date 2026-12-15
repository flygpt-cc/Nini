#!/usr/bin/env node
/**
 * 「重启服务」 — real browser, real DOM, fake daemon.
 *
 *   node apps/web/scripts/e2e-restart.mjs
 *
 * The daemon route is already merged; this pins the console side against a
 * same-origin fake that answers the frozen contract:
 *
 *   A. `service.restart` + `/insights` → the 守护进程 card and the button;
 *   B. 「重启服务」 → confirm box names the disconnect + 2–5 s window; cancel
 *      sends nothing;
 *   C. confirm → one `POST /api/service/restart` (202), 「正在重启…」 while
 *      `/api/info` is down, then 「已重启 · 版本 0.4.12」 and the button again;
 *   D. 409 `restart_in_progress` → 「另一个重启正在进行中」 and no second POST;
 *   E. no capability → no card, no POST;
 *   F. `/api/info.restart.last_error` → warning + the exact SSH command.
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

const TOKEN = 'e2e-restart-token';
const SESSION_ID = 'ses_restart_demo';

const SESSIONS = [
  {
    id: SESSION_ID,
    title: '重启演示会话',
    cwd: '/tmp/nini-restart',
    model: 'demo/model',
    status: 'idle',
    created_at: '2026-12-07T07:00:00.000Z',
    updated_at: '2026-12-07T08:00:00.000Z',
  },
];

const EMPTY_INSIGHTS = {
  window_days: 7,
  generated_at: '2026-12-07T08:00:00.000Z',
  steps: { total: 0, measured: 0 },
  cached_ratio: { weighted: 0, p50: 0, p90: 0 },
  non_cached_tokens: { total: 0, per_turn_p50: 0 },
  triggers: { none: 0, message_count: 0, char_count: 0, both: 0, unknown: 0 },
  series: [],
  sessions: [],
};

/**
 * `mode` drives the daemon's answers:
 *   ok          — healthy, version 0.4.11, no `restart` block
 *   unsupported — capabilities without `service.restart`
 *   restart     — POST 202; `/api/info` fails twice, then 0.4.12 answers
 *   conflict    — POST 409 `restart_in_progress`
 *   lastError   — healthy, `info.restart.last_error` set
 */
class FakeService {
  constructor() {
    this.mode = 'ok';
    this.role = 'host';
    this.posts = 0;
    this.downProbes = 0;
    this.down = false;
    this.afterVersion = '0.4.12';
  }

  reset(mode, role = 'host') {
    this.mode = mode;
    this.role = role;
    this.posts = 0;
    this.downProbes = 0;
    this.down = false;
    this.afterVersion = '0.4.12';
  }

  json(res, status, body) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  capabilities() {
    const base = ['files', 'insights.context'];
    return this.mode === 'unsupported' ? base : [...base, 'service.restart'];
  }

  async handle(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== '/health' && !pathname.startsWith('/api/')) return false;
    if ((req.headers.authorization || '') !== `Bearer ${TOKEN}`) {
      this.json(res, 401, { code: 'unauthorized', message: 'bad token' });
      return true;
    }
    if (req.method === 'GET' && pathname === '/health') {
      this.json(res, 200, { ok: true, name: 'nini-restart-e2e', version: '0.1.0' });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/info') {
      if (this.down) {
        if (this.downProbes < 2) {
          // The process is stopping: the console must keep polling, not fail.
          this.downProbes += 1;
          this.json(res, 502, { code: 'bad_gateway', message: 'service is restarting' });
          return true;
        }
        this.down = false;
      }
      this.json(res, 200, {
        server_id: 'srv_restart_e2e',
        name: 'nini-restart-e2e',
        version: this.down || this.posts > 0 ? this.afterVersion : '0.4.11',
        protocol: 1,
        workspace: '/tmp/nini-restart',
        capabilities: this.capabilities(),
        actor_role: this.role,
        model: 'demo/model',
        model_source: 'file',
        provider_id: 'demo',
        ...(this.mode === 'lastError'
          ? { restart: { requested_at: 1_766_000_000, last_error: 'helper died' } }
          : {}),
      });
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/service/restart') {
      this.posts += 1;
      if (this.mode === 'conflict') {
        // Another client owns the restart: this one is still down for a bit.
        this.down = true;
        this.downProbes = 0;
        this.json(res, 409, {
          code: 'restart_in_progress',
          message: 'a restart was already requested; wait for it to finish',
        });
        return true;
      }
      this.down = true;
      this.downProbes = 0;
      this.json(res, 202, {
        restarting: true,
        pid: 4242,
        version: '0.4.11',
        wait: false,
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/providers') {
      this.json(res, 200, { default: null, providers: [] });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/sessions') {
      this.json(res, 200, { items: SESSIONS });
      return true;
    }
    const sessionMatch = /^\/api\/sessions\/([^/]+)\/snapshot$/.exec(pathname);
    if (req.method === 'GET' && sessionMatch) {
      const session = SESSIONS.find((item) => item.id === decodeURIComponent(sessionMatch[1]));
      this.json(
        res,
        session ? 200 : 404,
        session
          ? { session, messages: [], last_seq: 0, has_more: false, oldest_seq: null }
          : { code: 'not_found', message: 'no session' },
      );
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/tree') {
      this.json(res, 200, { path: url.searchParams.get('path') || '.', children: [] });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/insights/context') {
      this.json(res, 200, EMPTY_INSIGHTS);
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/insights/delivery') {
      this.json(res, 404, { code: 'not_found', message: 'no delivery board' });
      return true;
    }
    this.json(res, 404, { code: 'not_found', message: `${req.method} ${pathname}` });
    return true;
  }

  attachWebSocket(server) {
    const wss = new WS.Server({ server, path: '/ws' });
    wss.on('connection', (socket) => {
      socket.on('message', (data) => {
        try {
          if (JSON.parse(data.toString()).type === 'ping') {
            socket.send(JSON.stringify({ type: 'pong', seq: 0 }));
          }
        } catch {
          /* ignore */
        }
      });
      socket.send(
        JSON.stringify({
          v: 1,
          seq: 0,
          ts: new Date().toISOString(),
          type: 'server.hello',
          session: null,
          data: {
            server_id: 'srv_restart_e2e',
            name: 'nini-restart-e2e',
            version: '0.4.11',
            protocol: 1,
            workspace: '/tmp/nini-restart',
          },
        }),
      );
    });
    return wss;
  }
}

async function screenshot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${file}`);
}

async function boot(page, webBase) {
  const origin = await page.evaluate('location.origin');
  if (origin !== webBase) {
    await page.evaluate(`window.location.assign(${JSON.stringify(`${webBase}/connect`)}); true`);
    await page.waitFor(`location.origin === ${JSON.stringify(webBase)}`, 10000);
  }
  await page.evaluate(
    `window.localStorage.setItem('nini.web.connection', JSON.stringify({ mode: 'direct', baseUrl: '', token: ${JSON.stringify(TOKEN)} })); true`,
  );
  await page.evaluate(`window.localStorage.setItem('nini.theme', 'dark'); true`);
  await page.evaluate(`window.location.assign(${JSON.stringify(`${webBase}/insights`)}); true`);
  return (await page.waitFor(`document.querySelector('.pill-connected') !== null`, 15000)) === true;
}

const text = (selector) => `document.querySelector(${JSON.stringify(selector)})?.textContent || ''`;
const exists = (selector) => `document.querySelector(${JSON.stringify(selector)}) !== null`;

let server;
let chrome;
let cdp;
let page;

try {
  await mkdir(OUT, { recursive: true });
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 22;
  const runner = createRunner().expect(EXPECTED_CHECKS);
  const service = new FakeService();
  const port = await freePort();
  server = await startStaticServer({
    port,
    distDir: DIST,
    handleRequest: (req, res, url) => service.handle(req, res, url),
  });
  service.attachWebSocket(server);
  const webBase = `http://127.0.0.1:${port}`;

  chrome = await startChrome();
  cdp = await connectCdp(chrome.wsUrl);
  page = await openPage(cdp, 'about:blank');
  await page.send('Network.enable');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });

  // E first: without the capability there is no card and no request at all.
  service.reset('unsupported');
  const bootedUnsupported = await boot(page, webBase);
  runner.check('无能力位：控制台仍能连上', bootedUnsupported);
  const absent = await page.evaluate(exists('[data-testid="restart-panel"]'));
  runner.check('E. 无 service.restart → 不渲染卡片', absent === false);
  runner.check('E. 无能力位 → 一次 POST 都没有', service.posts === 0, String(service.posts));

  // T1301: role gate — a member with service.restart still gets no card, and
  // an admin guest gets it like the host (role alone, no extra capability).
  service.reset('ok', 'member');
  const bootedMember = await boot(page, webBase);
  runner.check('T1301 成员 + /insights → 页面可用', bootedMember);
  const memberPanel = await page.evaluate(exists('[data-testid="restart-panel"]'));
  runner.check(
    'T1301 成员：有 service.restart 也不渲染重启卡片',
    memberPanel === false && service.posts === 0,
    JSON.stringify({ memberPanel, posts: service.posts }),
  );

  service.reset('ok', 'admin');
  await boot(page, webBase);
  const adminPanel = await page.waitFor(
    `document.querySelector('[data-testid="restart-panel"]') !== null`,
    5000,
  );
  runner.check('T1301 管理员访客：照常渲染重启卡片', adminPanel === true);

  // A. healthy daemon: card + button.
  service.reset('ok');
  const booted = await boot(page, webBase);
  runner.check('能力位 + /insights → 页面可用', booted);
  const title = await page.evaluate(text('[data-testid="restart-panel"] .insights-card-label'));
  const action = await page.evaluate(text('[data-testid="restart-button"]'));
  runner.check(
    'A. 守护进程卡片 + 重启服务按钮',
    title === '守护进程' && action === '重启服务',
    `${title} / ${action}`,
  );
  runner.check(
    'A. 按钮可点',
    (await page.evaluate(`document.querySelector('[data-testid="restart-button"]').disabled`)) ===
      false,
  );
  await screenshot(page, 'restart-idle-dark.png');

  // B. confirm box, cancel sends nothing.
  await page.evaluate(`document.querySelector('[data-testid="restart-button"]').click()`);
  await page.waitFor(`document.querySelector('[data-testid="restart-confirm"]') !== null`, 5000);
  const confirmTitle = await page.evaluate(
    text('[data-testid="restart-confirm"] .restart-confirm-title'),
  );
  const confirmBody = await page.evaluate(text('[data-testid="restart-confirm"] .insights-hint'));
  runner.check('B. 二次确认出现', confirmTitle === '重启服务？', confirmTitle);
  runner.check(
    'B. 确认文案说明断连与 2–5 秒',
    confirmBody.includes('断开所有客户端的连接') && confirmBody.includes('2–5 秒'),
    confirmBody,
  );
  await screenshot(page, 'restart-confirm-dark.png');
  await page.evaluate(`document.querySelector('[data-testid="restart-cancel"]').click()`);
  await page.waitFor(`document.querySelector('[data-testid="restart-confirm"]') === null`, 5000);
  runner.check('B. 取消后不发请求', service.posts === 0, String(service.posts));

  // C. confirm → 202 → down → recovered.
  service.reset('restart');
  await page.evaluate(`document.querySelector('[data-testid="restart-button"]').click()`);
  await page.waitFor(`document.querySelector('[data-testid="restart-confirm"]') !== null`, 5000);
  await page.evaluate(`document.querySelector('[data-testid="restart-confirm-go"]').click()`);
  const restarting = await page.waitFor(
    `document.querySelector('[data-testid="restart-status"]')?.textContent === '正在重启…'`,
    5000,
  );
  runner.check('C. 202 → 正在重启…', restarting === true);
  runner.check(
    'C. 进度文案说明最多等 30 秒',
    (await page.evaluate(text('[data-testid="restart-waiting-hint"]'))).includes('最多等待 30 秒'),
    await page.evaluate(text('[data-testid="restart-waiting-hint"]')),
  );
  runner.check('C. 只发一次 POST', service.posts === 1, String(service.posts));
  runner.check(
    'C. 轮询期间按钮禁用',
    (await page.evaluate(`document.querySelector('[data-testid="restart-button"]').disabled`)) ===
      true,
  );
  await screenshot(page, 'restart-restarting-dark.png');

  const recovered = await page.waitFor(
    `document.querySelector('[data-testid="restart-status"]')?.textContent === '已重启 · 版本 0.4.12'`,
    10000,
  );
  runner.check(
    'C. 恢复后显示「已重启 · 版本 0.4.12」',
    recovered === true,
    await page.evaluate(text('[data-testid="restart-status"]')),
  );
  runner.check(
    'C. 恢复后按钮重新可用',
    (await page.evaluate(`document.querySelector('[data-testid="restart-button"]').disabled`)) ===
      false,
  );
  await screenshot(page, 'restart-recovered-dark.png');

  // D. 409 → busy copy, strictly one POST, no second trigger.
  service.reset('conflict');
  await boot(page, webBase);
  await page.evaluate(`document.querySelector('[data-testid="restart-button"]').click()`);
  await page.waitFor(`document.querySelector('[data-testid="restart-confirm"]') !== null`, 5000);
  await page.evaluate(`document.querySelector('[data-testid="restart-confirm-go"]').click()`);
  const busy = await page.waitFor(
    `(document.querySelector('[data-testid="restart-status"]')?.textContent || '').includes('另一个重启正在进行中')`,
    5000,
  );
  runner.check(
    'D. 409 → 另一个重启正在进行中',
    busy === true,
    await page.evaluate(text('[data-testid="restart-status"]')),
  );
  await page.evaluate(`document.querySelector('[data-testid="restart-button"]').click()`);
  await sleep(200);
  runner.check('D. 409 后按钮不可再次触发', service.posts === 1, String(service.posts));
  await screenshot(page, 'restart-busy-dark.png');

  // F. A recorded failure warns, with the exact recovery command.
  service.reset('lastError');
  await boot(page, webBase);
  await page.waitFor(
    `document.querySelector('[data-testid="restart-last-error"]') !== null`,
    10000,
  );
  const warning = await page.evaluate(
    text('[data-testid="restart-last-error"] .restart-last-error-title'),
  );
  const command = await page.evaluate(text('[data-testid="restart-last-error-command"]'));
  runner.check('F. 上次失败 → 警告', warning === '上次重启失败：helper died', warning);
  runner.check('F. 恢复命令给出已知端口', command === 'nini serve --detach --port 4096', command);
  await screenshot(page, 'restart-last-error-dark.png');

  const failed = runner.summary('restart e2e');
  if (failed > 0) await captureFailure(cdp, page.sessionId);
  process.exitCode = failed === 0 ? 0 : 1;
} catch (error) {
  log(`FAIL  ${error instanceof Error ? error.stack : String(error)}`);
  if (cdp && page) await captureFailure(cdp, page.sessionId);
  process.exitCode = 1;
} finally {
  await stopChrome(chrome);
  if (server) await new Promise((resolve) => server.close(resolve));
  await sleep(100);
}
