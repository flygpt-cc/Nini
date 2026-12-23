#!/usr/bin/env node
/**
 * `409 session_busy` in the web console — real DOM, fake service.
 *
 *   node apps/web/scripts/e2e-session-busy.mjs
 *
 * Three behaviours the desktop client must exhibit:
 *
 *   1. a refused send because the previous turn is running shows the readable
 *      banner 「上一回合仍在运行（已 12 秒），可等待或中止。」 — never
 *      `发送失败：<session>（HTTP 409）`, never a bare `HTTP 409`;
 *   2. 中止 aborts the running turn and resends the refused draft (the message
 *      lands, the banner disappears);
 *   3. a *stale* 409 (`running_ms` 0, nothing actually running) is recovered
 *      silently: `POST …/force-idle` then one retry, and no banner appears.
 *
 * Screenshot: `apps/web/screenshots/session-busy-409.png` (state 1).
 * Exit code 0 only when every check passed.
 *
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-session-busy.mjs
 */

import { existsSync } from 'node:fs';
import { rm, writeFile, mkdir } from 'node:fs/promises';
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
} from './lib/e2e-harness.mjs';
import { screenshots } from './screenshot-out.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const OUT = screenshots(WEB_DIR);

const TOKEN = 'e2e-session-busy-token';
const SESSION_ID = 'ses_busy_e2e';

const SESSION = {
  id: SESSION_ID,
  title: 'Busy session',
  cwd: '/tmp/nini-busy',
  model: 'deepseek-oversea/deepseek-flash',
  status: 'idle',
  created_at: '2026-12-03T00:00:00.000Z',
  updated_at: '2026-12-03T00:00:00.000Z',
};

/** Prompt outcomes the fake service will return, in order. */
export class FakeBusyService {
  constructor() {
    this.seq = 0;
    this.events = [];
    this.sockets = new Set();
    /** Each entry: `{status, body}` returned by the next prompt call. */
    this.promptPlan = [];
    this.calls = [];
    this.turn = 0;
  }

  async handle(req, res, url) {
    if (!url.pathname.startsWith('/api/')) return false;
    const pathname = url.pathname;
    this.calls.push(`${req.method} ${pathname}`);

    if (req.method === 'GET' && pathname === '/api/info') {
      this.json(res, 200, {
        server_id: 'srv_busy_e2e',
        name: 'nini-busy-e2e',
        version: '0.1.0-busy',
        protocol: 1,
        workspace: '/tmp/nini-busy',
        capabilities: ['files'],
        model: 'deepseek-flash',
        model_source: 'file',
        provider_id: 'deepseek-mainland',
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/providers') {
      this.json(res, 200, { default: 'deepseek-mainland/deepseek-flash', providers: {} });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/sessions') {
      this.json(res, 200, { items: [SESSION] });
      return true;
    }
    if (req.method === 'GET' && pathname === `/api/sessions/${SESSION_ID}/snapshot`) {
      this.json(res, 200, { session: SESSION, messages: [], parts: [], last_seq: this.seq });
      return true;
    }
    if (req.method === 'GET' && pathname === `/api/sessions/${SESSION_ID}/messages`) {
      this.json(res, 200, { items: [] });
      return true;
    }
    if (req.method === 'POST' && pathname === `/api/sessions/${SESSION_ID}/abort`) {
      this.json(res, 200, { ok: true, session_id: SESSION_ID, aborted: true });
      // After an abort the next prompt succeeds: that is what 中止后重发 needs.
      if (this.promptPlan.length > 0) this.promptPlan.shift();
      return true;
    }
    if (req.method === 'POST' && pathname === `/api/sessions/${SESSION_ID}/force-idle`) {
      this.json(res, 200, {
        ok: true,
        session_id: SESSION_ID,
        status: 'idle',
        previous_status: 'running',
        reset: true,
        running: false,
      });
      return true;
    }
    if (req.method === 'POST' && pathname === `/api/sessions/${SESSION_ID}/prompt`) {
      const plan = this.promptPlan.shift();
      if (plan?.status === 409) {
        this.json(res, 409, plan.body);
        return true;
      }
      this.json(res, 200, { session: SESSION_ID, message_id: `msg_u${this.seq + 1}` });
      void this.driveTurn();
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/tree') {
      this.json(res, 200, { path: '.', children: [] });
      return true;
    }
    this.json(res, 404, { code: 'not_found', message: `no route for ${req.method} ${pathname}` });
    return true;
  }

  attachWebSocket(server) {
    this.wss = new WS.Server({ server, path: '/ws' });
    this.wss.on('connection', (socket, req) => {
      const url = new URL(req.url || '/ws', 'http://local');
      const since = Number(url.searchParams.get('since') || '0');
      if ((url.searchParams.get('token') || '') !== TOKEN) {
        socket.close(4401, 'unauthorized');
        return;
      }
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      this.send(
        socket,
        this.envelope(
          'server.hello',
          { server_id: 'srv_busy_e2e', name: 'nini-busy-e2e', protocol: 1 },
          0,
        ),
      );
      for (const event of this.events) if (event.seq > since) this.send(socket, event);
    });
  }

  async driveTurn() {
    this.turn += 1;
    const n = this.turn;
    const now = new Date().toISOString();
    this.emit('session.updated', { session: { ...SESSION, status: 'running', updated_at: now } });
    this.emit('turn.started', { message_id: 'msg_u1' });
    this.emit('message.created', {
      message: { id: 'msg_u1', session: SESSION_ID, role: 'user', created_at: now },
    });
    this.emit('part.updated', {
      message_id: 'msg_u1',
      part: { id: 'prt_u1', message_id: 'msg_u1', type: 'text', text: '重发成功。' },
    });
    this.emit('message.created', {
      message: { id: 'msg_a1', session: SESSION_ID, role: 'assistant', created_at: now },
    });
    await sleep(40);
    this.emit('part.updated', {
      message_id: 'msg_a1',
      part: {
        id: 'prt_a1',
        message_id: 'msg_a1',
        type: 'text',
        text: `第 ${n} 回合完成。`,
      },
    });
    this.emit('message.completed', {
      message_id: 'msg_a1',
      usage: { input_tokens: 8, output_tokens: 4 },
    });
    this.emit('session.updated', { session: { ...SESSION, status: 'idle', updated_at: now } });
    this.emit('turn.finished', { message_id: 'msg_a1', reason: 'completed' });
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

  json(res, status, payload) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  }
}

const BUSY_LIVE = {
  status: 409,
  body: {
    code: 'session_busy',
    message: 'a turn is still running for this session (12.4s)',
    running_ms: 12400,
  },
};

const BUSY_STALE = {
  status: 409,
  body: {
    code: 'session_busy',
    message: 'a turn is still running for this session',
    running_ms: 0,
  },
};

async function shoot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  await mkdir(OUT, { recursive: true });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}`);
  return file;
}

async function runScenario({ runner, page, service }) {
  const { evaluate, waitFor } = page;
  const must = makeMust(runner, waitFor);

  await must('连接页渲染', `!!document.querySelector('.mode-switch')`);
  await evaluate(setterExpression('input[name="baseUrl"]', ''));
  await evaluate(setterExpression('input[name="token"]', TOKEN));
  await evaluate(clickExpression('button[type="submit"]'));
  await must('进入控制台', `!!document.querySelector('.topbar')`, 20000);
  await must('会话列表加载', `document.body.textContent.includes('Busy session')`);

  // --- 1. live 409 → readable banner + abort action ----------------------
  service.promptPlan.push(BUSY_LIVE);
  await evaluate(setterExpression('.composer textarea', '这条被拒绝的草稿'));
  await must('发送按钮可用', `!document.querySelector('.composer-actions .btn.primary')?.disabled`);
  await evaluate(clickExpression('.composer-actions .btn.primary'));
  await must('出现忙回合提示条', `!!document.querySelector('.busy-turn')`, 15000);

  const banner = String(await evaluate(`document.querySelector('.busy-turn')?.textContent || ''`));
  runner.check('提示条写明「上一回合仍在运行」', banner.includes('上一回合仍在运行'), banner);
  runner.check('提示条写明已运行秒数（12 秒）', banner.includes('12'), banner);
  runner.check('提示条提供「中止」按钮', banner.includes('中止'), banner);
  const bodyText = String(await evaluate(`document.body.textContent || ''`));
  runner.check('页面上没有裸露的 HTTP 409', !bodyText.includes('HTTP 409'), bodyText.slice(0, 200));
  runner.check('页面上没有会话 id', !bodyText.includes(SESSION_ID), bodyText.slice(0, 200));
  runner.check(
    '没有出现「发送失败：…（HTTP 409）」toast',
    !String(await evaluate(`document.querySelector('.toasts')?.textContent || ''`)).includes(
      'HTTP 409',
    ),
  );
  await shoot(page, 'session-busy-409.png');

  // --- 2. 中止 → abort + resend -----------------------------------------
  service.promptPlan.push(BUSY_LIVE); // only reached if no abort happened
  await evaluate(clickExpression('.busy-turn-actions .btn.danger'));
  await must('重发后消息出现', `document.body.textContent.includes('重发成功。')`, 20000);
  await must('提示条消失', `!document.querySelector('.busy-turn')`, 10000);
  runner.check(
    '中止先 abort 再重发',
    service.calls.filter((call) => call.endsWith('/abort')).length >= 1 &&
      service.calls.filter((call) => call.endsWith('/prompt')).length >= 2,
    JSON.stringify(service.calls),
  );

  // --- 3. stale 409 → force-idle + one retry, no banner ------------------
  service.calls.length = 0;
  service.promptPlan.push(BUSY_STALE);
  await evaluate(setterExpression('.composer textarea', '第二次发送'));
  await must(
    '发送按钮可用（重发回合已结束）',
    `!document.querySelector('.composer-actions .btn.primary')?.disabled`,
    20000,
  );
  await evaluate(clickExpression('.composer-actions .btn.primary'));
  await must(
    'stale 409 被静默恢复（重试回合完成）',
    `document.body.textContent.includes('第 2 回合完成。')`,
    20000,
  );
  await must('stale 分支没有出现忙回合提示条', `!document.querySelector('.busy-turn')`, 5000);
  const order = service.calls.filter(
    (call) => call.endsWith('/prompt') || call.endsWith('/force-idle'),
  );
  runner.check(
    '调用顺序 prompt → force-idle → prompt',
    order.length === 3 &&
      order[0].endsWith('/prompt') &&
      order[1].endsWith('/force-idle') &&
      order[2].endsWith('/prompt'),
    JSON.stringify(order),
  );
  runner.check(
    'stale 分支不弹忙回合提示条',
    !String(await evaluate(`document.body.textContent || ''`)).includes('上一回合仍在运行'),
  );
}

async function main() {
  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 19;
  const runner = createRunner().expect(EXPECTED_CHECKS);
  const state = { service: null, staticServer: null, chrome: null, cdp: null };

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
    if (state.service?.wss) await new Promise((resolve) => state.service.wss.close(resolve));
    if (state.staticServer) await new Promise((resolve) => state.staticServer.close(resolve));
  };

  try {
    if (!process.env.E2E_SKIP_BUILD) buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
    if (!existsSync(path.join(DIST, 'index.html'))) {
      throw new Error('apps/web/dist 不存在，先跑 pnpm -C apps/web build');
    }
    const webPort = await freePort();
    const webBase = `http://127.0.0.1:${webPort}`;
    state.service = new FakeBusyService();
    state.staticServer = await startStaticServer({
      port: webPort,
      distDir: DIST,
      handleRequest: (req, res, url) => state.service.handle(req, res, url),
    });
    state.service.attachWebSocket(state.staticServer);
    log(`· fake busy service + web on ${webBase}`);

    state.chrome = await startChrome();
    state.cdp = await connectCdp(state.chrome.wsUrl);
    log(`· chrome headless on :${state.chrome.port}`);

    const page = await openPage(state.cdp, `${webBase}/connect`);
    try {
      await runScenario({ runner, page, service: state.service });
    } catch (error) {
      await captureFailure(state.cdp, page.sessionId);
      throw error;
    }

    const failed = runner.summary('session-busy e2e');
    await cleanup();
    process.exit(failed === 0 ? 0 : 1);
  } catch (error) {
    log(`FATAL: ${error?.stack || error}`);
    await cleanup();
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
