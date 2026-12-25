#!/usr/bin/env node
/**
 * Policy approvals fold into one summary row per (turn, tool) — web console e2e.
 *
 *   node apps/web/scripts/e2e-policy-summary.mjs
 *
 * Fake same-origin service, two turns:
 *
 *   turn 1 — five bash calls resolved by `permission.resolved{by:"policy"}`.
 *            The transcript must show ONE row 「已按「本会话」授权自动放行 bash ×5」,
 *            never five lines, and the row must sit after the assistant reply.
 *   turn 2 — five different tools (bash/write/edit/grep/read). At most three
 *            rows plus 「… +2 类工具」; the previous turn's count stays frozen.
 *
 * Exit code 0 only when every check passes.
 *
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-policy-summary.mjs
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

export const POLICY_TOKEN = 'e2e-policy-token';
const TOKEN = POLICY_TOKEN;
const SESSION_ID = 'ses_policy_e2e';

const SESSION = {
  id: SESSION_ID,
  title: 'Policy summary session',
  cwd: '/tmp/nini-policy',
  model: 'nini-policy',
  status: 'idle',
  created_at: '2026-12-03T00:00:00.000Z',
  updated_at: '2026-12-03T00:00:00.000Z',
};

export class FakePolicyService {
  constructor({ autoStart = false, turnOneTools = null } = {}) {
    this.seq = 0;
    this.events = [];
    this.sockets = new Set();
    this.turn = 0;
    // Screenshot/demo mode: a turn starts as soon as a client subscribes.
    this.autoStart = autoStart;
    // Demo override for the mobile screenshot (default: five bash calls).
    this.turnOneTools = turnOneTools;
  }

  async handle(req, res, url) {
    if (!url.pathname.startsWith('/api/')) return false;
    const pathname = url.pathname;
    if (req.method === 'GET' && pathname === '/api/info') {
      this.json(res, 200, {
        server_id: 'srv_policy_e2e',
        name: 'nini-policy-e2e',
        version: '0.1.0-policy',
        protocol: 1,
        workspace: '/tmp/nini-policy',
        capabilities: ['files'],
        model: 'nini-policy',
        model_source: 'file',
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
      if (this.autoStart && this.turn === 0) setTimeout(() => this.startTurn(), 300);
      this.send(
        socket,
        this.envelope(
          'server.hello',
          {
            server_id: 'srv_policy_e2e',
            name: 'nini-policy-e2e',
            version: '0.1.0-policy',
            protocol: 1,
          },
          0,
        ),
      );
      for (const event of this.events) if (event.seq > since) this.send(socket, event);
    });
  }

  startTurn() {
    this.turn += 1;
    void this.driveTurn(this.turn);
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
      part: { id: `prt_u${n}`, message_id: `msg_u${n}`, type: 'text', text: `第 ${n} 回合` },
    });
    this.emit('message.created', {
      message: { id: `msg_a${n}`, session: SESSION_ID, role: 'assistant', created_at: now },
    });

    const tools =
      n === 1
        ? (this.turnOneTools ?? Array(5).fill('bash'))
        : ['bash', 'write', 'edit', 'grep', 'read'];
    for (let step = 0; step < tools.length; step += 1) {
      const tool = tools[step];
      const partId = `prt_${n}_${step}`;
      this.emit('tool.call', {
        message_id: `msg_a${n}`,
        part_id: partId,
        tool,
        input: { command: `run-${n}-${step}` },
      });
      // §23: the scope table answers without a request; a fresh request id.
      this.emit('permission.resolved', {
        request_id: `perm_${n}_${step}`,
        decision: 'allow',
        by: 'policy',
        scope: 'session',
        tool,
      });
      this.emit('tool.result', {
        message_id: `msg_a${n}`,
        part_id: partId,
        status: 'done',
        output: `ok-${n}-${step}`,
        duration_ms: 8,
      });
      await sleep(25);
    }

    this.emit('part.updated', {
      message_id: `msg_a${n}`,
      part: {
        id: `prt_text${n}`,
        message_id: `msg_a${n}`,
        type: 'text',
        text: `第 ${n} 回合完成。`,
      },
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

const summaries = `Array.from(document.querySelectorAll('[data-policy-summary]'))`;
const summaryText = `${summaries}.map((el) => el.textContent)`;

async function runScenario({ runner, page }) {
  const { evaluate, waitFor } = page;
  const must = makeMust(runner, waitFor);

  await must('连接页渲染', `!!document.querySelector('.mode-switch')`);
  await evaluate(setterExpression('input[name="baseUrl"]', ''));
  await evaluate(setterExpression('input[name="token"]', TOKEN));
  await evaluate(clickExpression('button[type="submit"]'));
  await must('进入控制台', `!!document.querySelector('.topbar')`, 20000);
  await must('会话列表加载', `document.body.textContent.includes('Policy summary session')`);

  await evaluate(setterExpression('.composer textarea', '跑五次 bash'));
  await evaluate(clickExpression('.composer-actions .btn.primary'));

  // Turn 1: five policy approvals → exactly one row, counted ×5.
  await must('第一回合完成', `document.body.textContent.includes('第 1 回合完成。')`, 20000);
  const first = await evaluate(summaryText);
  runner.check('5 次 policy 放行只渲染 1 行', first.length === 1, JSON.stringify(first));
  runner.check(
    '该行写明「已按「本会话」授权自动放行 bash ×5」',
    first.length === 1 && String(first[0]).includes('已按「本会话」授权自动放行 bash ×5'),
    JSON.stringify(first),
  );
  runner.check(
    '汇总行在该回合最后一条 assistant 消息之后',
    (await evaluate(`(() => {
      const rows = Array.from(document.querySelectorAll('.chat-scroll > *'));
      let lastAssistant = -1;
      rows.forEach((el, index) => {
        if (el.matches('article.msg.msg-assistant')) lastAssistant = index;
      });
      const summary = rows.findIndex((el) => el.querySelector('[data-policy-summary]'));
      return lastAssistant >= 0 && summary > lastAssistant;
    })()`)) === true,
  );
  runner.check(
    'policy 放行没有弹 toast',
    !(await evaluate(`document.querySelector('.toasts')?.textContent || ''`)).includes('已按'),
  );

  // Turn 2: five tool kinds → 3 rows + a fold line.
  await evaluate(setterExpression('.composer textarea', '再来五种工具'));
  await must(
    '发送按钮可用（第一回合已结束）',
    `!document.querySelector('.composer-actions .btn.primary')?.disabled`,
    15000,
  );
  await evaluate(clickExpression('.composer-actions .btn.primary'));
  await must('第二回合完成', `document.body.textContent.includes('第 2 回合完成。')`, 20000);

  const all = await evaluate(summaryText);
  runner.check(
    '两回合各一行汇总（第一回合冻结在 ×5）',
    all.length === 4 && String(all[0]).includes('bash ×5'),
    JSON.stringify(all),
  );
  const folded = await evaluate(
    `Array.from(document.querySelectorAll('[data-policy-more]')).map((el) => el.textContent)`,
  );
  runner.check(
    '第二回合 5 类工具折叠为「… +2 类工具」',
    folded.length === 1 && String(folded[0]).includes('+2 类工具'),
    JSON.stringify(folded),
  );
  runner.check('第二回合只显示 3 类工具行', all.length === 1 + 3, JSON.stringify(all));

  // 2026-12-25: 授权摘要是会话级备注，不占对话行高。量消息栏左侧还剩多少空白
  // （`--policy-gutter` = gutter − 10，ChatView 按实测宽度决定 data-policy-float）：
  //   · 右侧面板开着时 chat 列 = 窗口 − 258(侧栏) − 400(面板)，空白 ≈ (窗口−1586)/2；
  //   · 1360 → 空白 0：连短标签都放不下，退回旧的流内布局（锚点有高度）；
  //   · 1900 → 空白 ~157：浮进空白栏但显示短标签「bash ×5」（锚点 0 高）；
  //   · 2200 → 空白 260+：浮进空白栏并显示完整一句，且不侵入 880px 消息列。
  const LAYOUT_QUERY = `(() => {
    const scroller = document.querySelector('.chat-scroll');
    const anchor = document.querySelector('.policy-summary');
    if (!scroller || !anchor) return null;
    const box = anchor.getBoundingClientRect();
    const float = anchor.querySelector('.policy-float');
    const row = document.querySelector('.chat-scroll .msg');
    const scrollerLeft = Math.round(scroller.getBoundingClientRect().left);
    const rowLeft = row ? Math.round(row.getBoundingClientRect().left) : null;
    const visible = (el) => {
      if (!el) return '';
      const style = getComputedStyle(el);
      return style.display === 'none' ? '' : el.textContent.trim();
    };
    const button = anchor.querySelector('.policy-row .policy-notice');
    return {
      mode: scroller.dataset.policyFloat ?? null,
      anchorHeight: Math.round(box.height),
      anchorLeft: Math.round(box.left),
      floatRight: float ? Math.round(float.getBoundingClientRect().right) : null,
      floatWidth: float ? Math.round(float.getBoundingClientRect().width) : null,
      rowLeft,
      scrollerLeft,
      gutter: rowLeft === null ? null : rowLeft - scrollerLeft,
      visibleText: Array.from(anchor.querySelectorAll('.policy-text')).map(visible).filter(Boolean),
      title: button ? button.getAttribute('title') : null,
    };
  })()`;
  const resize = (width) =>
    page.send('Emulation.setDeviceMetricsOverride', {
      width,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

  const narrow = await evaluate(`${LAYOUT_QUERY}`);
  runner.check(
    '1360 窗口（空白 0）：连短标签都放不下，摘要留在流内',
    Boolean(narrow && narrow.mode === null && narrow.anchorHeight > 0),
    JSON.stringify(narrow),
  );

  // 空白只够短标签：仍然浮在空白栏、锚点 0 高，文字换成「bash ×5」。
  await resize(1900);
  const compact = await waitFor(
    `(() => {
      const m = ${LAYOUT_QUERY};
      return m && m.mode === 'compact' && m.anchorHeight === 0 ? m : null;
    })()`,
    5000,
  );
  runner.check(
    '1900 窗口（空白只够短标签）：浮在空白栏，显示「bash ×5」短标签，锚点 0 高',
    Boolean(
      compact &&
        compact.visibleText.length === 1 &&
        compact.visibleText[0] === 'bash ×5' &&
        compact.floatWidth > 0 &&
        compact.floatRight <= compact.anchorLeft,
    ),
    JSON.stringify(compact),
  );
  runner.check(
    '短标签的完整文案仍留在 title 里',
    Boolean(compact && String(compact.title).includes('已按「本会话」授权自动放行 bash ×5')),
    JSON.stringify(compact),
  );

  await resize(2200);
  const wide = await waitFor(
    `(() => {
      const m = ${LAYOUT_QUERY};
      return m && m.mode === '1' && m.anchorHeight === 0 ? m : null;
    })()`,
    5000,
  );
  runner.check(
    '2200 窗口（空白够宽）：摘要在空白栏里显示完整一句（锚点 0 高，行不越过消息列左缘）',
    Boolean(
      wide &&
        wide.visibleText.length === 1 &&
        wide.visibleText[0] === '已按「本会话」授权自动放行 bash ×5' &&
        wide.floatRight !== null &&
        wide.rowLeft !== null &&
        wide.floatRight <= wide.anchorLeft &&
        wide.floatRight <= wide.rowLeft &&
        wide.floatWidth > 0,
    ),
    JSON.stringify(wide),
  );
}

async function main() {
  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 17;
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
    state.service = new FakePolicyService();
    state.staticServer = await startStaticServer({
      port: webPort,
      distDir: DIST,
      handleRequest: (req, res, url) => state.service.handle(req, res, url),
    });
    state.service.attachWebSocket(state.staticServer);
    log(`· fake policy service + web on ${webBase}`);

    state.chrome = await startChrome();
    state.cdp = await connectCdp(state.chrome.wsUrl);
    log(`· chrome headless on :${state.chrome.port}`);

    const page = await openPage(state.cdp, `${webBase}/connect`);
    try {
      await runScenario({ runner, page });
    } catch (error) {
      await captureFailure(state.cdp, page.sessionId);
      throw error;
    }

    const failed = runner.summary('policy-summary e2e');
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
