#!/usr/bin/env node
/**
 * Contract §23 approval scopes — web console, end to end (no real service).
 *
 *   node apps/web/scripts/e2e-permission-scope.mjs
 *
 * A same-origin fake service, so the console's real code path is exercised:
 * connect → prompt → **three bash calls in one turn**. Only the first asks; the
 * moment the user grants 「本轮都允许」 the service serves the other two from the
 * scope table and broadcasts `permission.resolved{by:"policy"}`.
 *
 * Checks:
 *  A. the dialog shows 「本回合第 1 个审批」 and the three tiers (允许 / 本轮都
 *     允许 / 更多 → 本轮全部允许 + 本会话都允许);
 *  B. Esc closes the sheet (and a pill brings it back) — no accidental decision;
 *  C. clicking 「本轮都允许」 sends `{scope:"turn", tool:"bash"}`;
 *  D. the 2nd/3rd bash calls never open a dialog; a quiet transcript line
 *     「已按本轮授权放行 bash」 appears, and it is NOT a toast;
 *  E. a new turn asks again, and Shift+A (`本轮全部允许`) sends
 *     `{scope:"turn", tool:"*"}` and silences the rest of that turn.
 *
 * Exit code 0 only when every check passes.
 *
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-permission-scope.mjs
 */

import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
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

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');

const TOKEN = 'e2e-scope-token';
const SESSION_ID = 'ses_scope_e2e';

const SESSION = {
  id: SESSION_ID,
  title: 'Scope demo session',
  cwd: '/tmp/nini-scope',
  model: 'nini-scope',
  status: 'idle',
  created_at: '2026-12-03T00:00:00.000Z',
  updated_at: '2026-12-03T00:00:00.000Z',
};

class FakeScopeService {
  constructor() {
    this.seq = 0;
    this.events = [];
    this.sockets = new Set();
    this.requests = [];
    /** tool names granted for the rest of the turn (`*` = every tool). */
    this.grants = new Set();
    this.pending = new Map();
    this.turn = 0;
    this.permissionRequests = 0;
    this.policyResolutions = [];
  }

  async handle(req, res, url) {
    if (!url.pathname.startsWith('/api/')) return false;
    const body = await this.readBody(req);
    this.requests.push({ method: req.method, path: url.pathname, body });
    const pathname = url.pathname;

    if (req.method === 'GET' && pathname === '/api/info') {
      this.json(res, 200, {
        server_id: 'srv_scope_e2e',
        name: 'nini-scope-e2e',
        version: '0.1.0-scope',
        protocol: 1,
        workspace: '/tmp/nini-scope',
        capabilities: ['files', 'pty'],
        model: 'nini-scope',
        model_source: 'file',
        provider_id: 'scopeprov',
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/providers') {
      this.json(res, 200, { default: null, providers: [] });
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
    if (req.method === 'POST' && pathname === `/api/sessions/${SESSION_ID}/prompt`) {
      this.json(res, 200, { message_id: `msg_u${this.turn + 1}` });
      this.startTurn();
      return true;
    }
    if (req.method === 'POST' && pathname.startsWith('/api/permissions/')) {
      const requestId = decodeURIComponent(pathname.slice('/api/permissions/'.length));
      this.json(res, 200, { ok: true, request_id: requestId });
      const wait = this.pending.get(requestId);
      if (wait) {
        this.pending.delete(requestId);
        wait(body ?? {});
      }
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
          {
            server_id: 'srv_scope_e2e',
            name: 'nini-scope-e2e',
            version: '0.1.0-scope',
            protocol: 1,
            workspace: '/tmp/nini-scope',
          },
          0,
        ),
      );
      for (const event of this.events) if (event.seq > since) this.send(socket, event);
    });
  }

  /** One user prompt = one turn = three bash tool calls, driven in order. */
  startTurn() {
    this.turn += 1;
    // §23: `turn` grants die with the turn.
    this.grants.clear();
    const n = this.turn;
    void this.driveTurn(n);
  }

  async driveTurn(n) {
    const now = new Date().toISOString();
    this.emit('session.updated', { session: { ...SESSION, status: 'running', updated_at: now } });
    this.emit('turn.started', { message_id: `msg_u${n}` });
    this.emit('message.created', {
      message: { id: `msg_u${n}`, session: SESSION_ID, role: 'user', created_at: now },
    });
    this.emit('part.updated', {
      message_id: `msg_u${n}`,
      part: {
        id: `prt_u${n}`,
        message_id: `msg_u${n}`,
        type: 'text',
        text: `第 ${n} 次：跑 3 段 bash`,
      },
    });
    this.emit('message.created', {
      message: {
        id: `msg_a${n}`,
        session: SESSION_ID,
        role: 'assistant',
        created_at: now,
        status: 'streaming',
      },
    });

    for (let step = 1; step <= 3; step += 1) {
      const partId = `prt_${n}_${step}`;
      const requestId = `perm_${n}_${step}`;
      this.emit('tool.call', {
        message_id: `msg_a${n}`,
        part_id: partId,
        tool: 'bash',
        input: { command: `echo scope-${n}-${step}` },
      });

      const standing = this.grants.has('bash') || this.grants.has('*');
      if (standing) {
        // Served from the scope table: no dialog, attributed to `policy`.
        this.permissionRequests += 0; // nothing was asked
        const event = this.emit('permission.resolved', {
          request_id: requestId,
          decision: 'allow',
          by: 'policy',
          scope: 'turn',
          tool: 'bash',
        });
        this.policyResolutions.push(event.data);
      } else {
        this.permissionRequests += 1;
        this.emit('permission.requested', {
          request: {
            id: requestId,
            session: SESSION_ID,
            message_id: `msg_a${n}`,
            tool: 'bash',
            title: `执行 bash（第 ${step} 段）`,
            payload: { command: `echo scope-${n}-${step}` },
            created_at: new Date().toISOString(),
          },
        });
        const decision = await new Promise((resolve) => this.pending.set(requestId, resolve));
        const allow = decision.decision !== 'deny';
        const scope = allow ? decision.scope || 'once' : 'once';
        this.emit('permission.resolved', {
          request_id: requestId,
          decision: allow ? 'allow' : 'deny',
          by: 'web',
          ...(allow ? { scope, tool: decision.tool ?? 'bash' } : {}),
        });
        if (allow && (scope === 'turn' || scope === 'session')) {
          this.grants.add(decision.tool || 'bash');
        }
      }

      this.emit('tool.result', {
        message_id: `msg_a${n}`,
        part_id: partId,
        status: 'done',
        output: `scope-${n}-${step}`,
        duration_ms: 12,
      });
      await sleep(40);
    }

    this.emit('part.delta', {
      message_id: `msg_a${n}`,
      part_id: `prt_text${n}`,
      delta: `第 ${n} 次完成。`,
    });
    this.emit('message.completed', {
      message_id: `msg_a${n}`,
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    this.emit('session.updated', {
      session: { ...SESSION, status: 'idle', updated_at: new Date().toISOString() },
    });
    this.emit('turn.finished', { message_id: `msg_a${n}`, reason: 'completed' });
  }

  envelope(type, data, seq) {
    return {
      v: 1,
      seq,
      ts: new Date().toISOString(),
      type,
      session: SESSION_ID,
      data,
    };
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

  async readBody(req) {
    if (req.method === 'GET' || req.method === 'DELETE') return undefined;
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (!raw) return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
}

// ---------------------------------------------------------------------------
// scenario
// ---------------------------------------------------------------------------

const modalCount = (page) => page.evaluate(`document.querySelectorAll('.modal-backdrop').length`);

async function runScenario({ runner, page, service }) {
  const { evaluate, waitFor } = page;
  const must = makeMust(runner, waitFor);

  await must('连接页渲染', `!!document.querySelector('.mode-switch')`);
  await evaluate(setterExpression('input[name="baseUrl"]', ''));
  await evaluate(setterExpression('input[name="token"]', TOKEN));
  await evaluate(clickExpression('button[type="submit"]'));
  await must('进入控制台', `!!document.querySelector('.topbar')`, 20000);
  await must('会话列表加载', `document.body.textContent.includes('Scope demo session')`);

  await evaluate(setterExpression('.composer textarea', '跑三段 bash'));
  await evaluate(clickExpression('.composer-actions .btn.primary'));

  await must('第一个 bash 弹出审批', `!!document.querySelector('.modal-backdrop')`, 15000);
  const eyebrow = await evaluate(`document.querySelector('.modal-eyebrow')?.textContent || ''`);
  runner.check('弹窗标明「本回合第 1 个审批」', eyebrow.includes('本回合第 1 个审批'), eyebrow);

  runner.check(
    '三档按钮：允许（once）/ 本轮都允许（turn）',
    (await evaluate(
      `!!document.querySelector('.modal-actions .btn.primary') && (document.querySelector('.modal')?.textContent || '').includes('本轮都允许')`,
    )) === true,
  );
  await evaluate(clickExpression('.modal-scope-row .scope-more'));
  await must(
    '更多里出现「本轮全部允许」与「本会话都允许」',
    `!!document.querySelector('.modal-menu')`,
  );
  const menuText = await evaluate(`document.querySelector('.modal-menu')?.textContent || ''`);
  runner.check(
    '更多菜单包含 wildcard 与 session 两档',
    menuText.includes('本轮全部允许') && menuText.includes('本会话都允许'),
    menuText,
  );
  runner.check(
    'wildcard 是菜单最后一项（更弱的位置）',
    (
      await evaluate(`document.querySelector('.modal-menu .btn:last-child')?.textContent || ''`)
    ).includes('本会话都允许'),
  );
  await evaluate(clickExpression('.modal-scope-row .scope-more'));
  await must('再点「更多」收起菜单', `!document.querySelector('.modal-menu')`);

  // Esc: close without deciding, and get a way back.
  await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
  await must('Esc 关闭弹窗', `!document.querySelector('.modal-backdrop')`);
  await must('关闭后出现「审批」回开按钮', `!!document.querySelector('.permission-reopen')`);
  runner.check('Esc 没有提交任何审批', service.permissionRequests === 1 && !service.grants.size);
  await evaluate(clickExpression('.permission-reopen'));
  await must('回开按钮恢复弹窗', `!!document.querySelector('.modal-backdrop')`);

  // Grant this tool for the rest of the turn.
  await evaluate(clickExpression('.modal-scope-row .scope-turn'));
  await must('授权后弹窗关闭', `!document.querySelector('.modal-backdrop')`);

  const grantBody = service.requests.find(
    (item) => item.method === 'POST' && item.path === '/api/permissions/perm_1_1',
  )?.body;
  runner.check(
    '「本轮都允许」发送 {scope:"turn", tool:"bash"}',
    grantBody?.decision === 'allow' && grantBody?.scope === 'turn' && grantBody?.tool === 'bash',
    JSON.stringify(grantBody),
  );

  // The other two bash calls must resolve silently through policy — and fold
  // into ONE summary row with a live count, not two lines.
  await must(
    '后两段 bash 静默放行（折叠成一行汇总）',
    `document.querySelectorAll('[data-policy-summary]').length === 1`,
    15000,
  );
  const notices = await evaluate(
    `Array.from(document.querySelectorAll('[data-policy-summary]')).map((el) => el.textContent)`,
  );
  runner.check(
    '汇总行写明「已按「本回合」授权自动放行 bash ×2」',
    notices.length === 1 && String(notices[0]).includes('已按「本回合」授权自动放行 bash ×2'),
    JSON.stringify(notices),
  );
  const placement = await evaluate(`(() => {
      const rows = Array.from(document.querySelectorAll('.chat-scroll-flow > *'));
      let lastAssistant = -1;
      rows.forEach((el, index) => {
        if (el.matches('article.msg.msg-assistant')) lastAssistant = index;
      });
      const summary = rows.findIndex((el) => el.querySelector('[data-policy-summary]'));
      return { lastAssistant, summary, rows: rows.length };
    })()`);
  runner.check(
    '汇总行在该回合最后一条 assistant 消息之后',
    Boolean(placement) &&
      placement.lastAssistant >= 0 &&
      placement.summary > placement.lastAssistant,
    JSON.stringify(placement),
  );

  runner.check(
    '全程只弹过一次审批（后两次没弹窗）',
    (await modalCount(page)) === 0 && service.permissionRequests === 1,
    `modal=${await modalCount(page)} asked=${service.permissionRequests}`,
  );
  runner.check(
    'policy 放行没有用 toast 打断',
    !(await evaluate(`document.querySelector('.toasts')?.textContent || ''`)).includes('已按'),
  );
  runner.check(
    '服务端只发出 2 个 policy 放行事件',
    service.policyResolutions.length === 2 &&
      service.policyResolutions.every((item) => item.scope === 'turn' && item.tool === 'bash'),
    JSON.stringify(service.policyResolutions),
  );

  // A new turn clears the turn grant: the first bash asks again.
  await must('第一回合跑完', `document.body.textContent.includes('第 1 次完成。')`, 15000);
  await evaluate(setterExpression('.composer textarea', '再来三段 bash'));
  await must(
    '发送按钮可用（回合已结束）',
    `!document.querySelector('.composer-actions .btn.primary')?.disabled`,
  );
  await evaluate(clickExpression('.composer-actions .btn.primary'));
  await must('新回合重新弹审批', `!!document.querySelector('.modal-backdrop')`, 15000);
  const eyebrow2 = await evaluate(`document.querySelector('.modal-eyebrow')?.textContent || ''`);
  runner.check('新回合计数回到「第 1 个审批」', eyebrow2.includes('本回合第 1 个审批'), eyebrow2);

  // Shift+A = wildcard for this turn (the CLI's `A`).
  await evaluate(
    `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'A', shiftKey: true }))`,
  );
  await must('Shift+A 后弹窗关闭', `!document.querySelector('.modal-backdrop')`);
  const wildcardBody = service.requests.find(
    (item) => item.method === 'POST' && item.path === '/api/permissions/perm_2_1',
  )?.body;
  runner.check(
    'Shift+A 发送 {scope:"turn", tool:"*"}',
    wildcardBody?.scope === 'turn' && wildcardBody?.tool === '*',
    JSON.stringify(wildcardBody),
  );
  await must(
    '第二回合也只剩一行汇总（共两行，第一回合的冻结）',
    `document.querySelectorAll('[data-policy-summary]').length === 2`,
    15000,
  );
  const afterTwoTurns = await evaluate(
    `Array.from(document.querySelectorAll('[data-policy-summary]')).map((el) => el.textContent)`,
  );
  runner.check(
    '两行各记各的回合计数（×2 / ×2）',
    afterTwoTurns.length === 2 &&
      afterTwoTurns.every((text) => String(text).includes('已按「本回合」授权自动放行 bash ×2')),
    JSON.stringify(afterTwoTurns),
  );
  runner.check(
    '第二回合只弹过一次审批',
    service.permissionRequests === 2,
    `asked=${service.permissionRequests}`,
  );
}

// ---------------------------------------------------------------------------
// orchestration
// ---------------------------------------------------------------------------

async function main() {
  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 31;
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
    buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
    if (!existsSync(path.join(DIST, 'index.html'))) {
      throw new Error('apps/web/dist 不存在，先跑 pnpm -C apps/web build');
    }
    const webPort = await freePort();
    const webBase = `http://127.0.0.1:${webPort}`;
    state.service = new FakeScopeService();
    state.staticServer = await startStaticServer({
      port: webPort,
      distDir: DIST,
      handleRequest: (req, res, url) => state.service.handle(req, res, url),
    });
    state.service.attachWebSocket(state.staticServer);
    log(`· fake scope service + web on ${webBase}`);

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

    const failed = runner.summary('permission-scope e2e');
    await cleanup();
    process.exit(failed === 0 ? 0 : 1);
  } catch (error) {
    log(`FATAL: ${error?.stack || error}`);
    await cleanup();
    process.exit(1);
  }
}

await main();
