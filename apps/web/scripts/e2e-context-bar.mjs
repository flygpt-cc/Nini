#!/usr/bin/env node
/**
 * 会话上下文条 end-to-end（composer 下方：项目 · 路径 / agent / 模型）。
 *
 *   node apps/web/scripts/e2e-context-bar.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-context-bar.mjs   # reuse dist/
 *
 * 单元测试（`context-bar.test.mjs`）钉的是规则与 store；这里钉的是**真实组件**
 * 在真浏览器里的一条完整路径：
 *
 *   A. 头部只剩标题 / 面板标签（T1382 起没有回合状态文案）：没有项目行、
 *      agent 徽章、模型按钮；
 *   B. 输入框下方渲染三项：`nini · apps/web`、agent、模型；
 *   C. 点项目 chip → 选另一个项目 → 二次确认弹窗（「后续回合将从该目录运行」），
 *      取消 → 一个 PATCH 都不发；
 *   D. 再选一次并确认 → 恰好一次 `PATCH /api/sessions/{id} {"cwd": 项目根}`，
 *      会话行被响应整行替换 → chip 立刻变成新项目（`other`）；
 *   E. 截图：桌面 chip 行 / 确认弹窗 / 移动之后 / 手机窄屏。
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

const TOKEN = 'e2e-context-bar-token';
const SESSION_ID = 'ses_bar_e2e';

const SESSION = {
  id: SESSION_ID,
  title: '上下文条：项目 · agent · 模型',
  cwd: '/w/nini/apps/web',
  model: 'alpha/alpha-1',
  status: 'idle',
  created_at: '2026-12-07T00:00:00.000Z',
  updated_at: '2026-12-07T00:00:00.000Z',
  project_id: 'prj_nini',
  path: 'apps/web',
  agent: 'claude',
};

const PROJECTS = [
  { id: 'prj_nini', name: 'nini', path: '/w/nini', remote: null, sessions: 1 },
  { id: 'prj_other', name: 'other', path: '/w/other', remote: null, sessions: 0 },
];

class FakeService {
  constructor() {
    this.seq = 1;
    this.sockets = new Set();
    /** The stub's row; a PATCH rewrites it exactly like the real service. */
    this.session = { ...SESSION };
    /** Every `PATCH /api/sessions/{id}` body, in order. */
    this.patches = [];
    /** T1091 — `ok` | `unsupported` | `not_available` for `PATCH {agent}`. */
    this.agentMode = 'ok';
    this.wss = null;
  }

  async handle(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== '/health' && !pathname.startsWith('/api/')) return false;
    if (pathname === '/health') {
      this.json(res, 200, { ok: true, name: 'nini-context-bar-e2e', version: '0.1.0' });
      return true;
    }
    if ((req.headers.authorization || '') !== `Bearer ${TOKEN}`) {
      this.json(res, 401, { code: 'unauthorized', message: 'bad token' });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/info') {
      this.json(res, 200, {
        server_id: 'srv_context_bar',
        name: 'nini-context-bar-e2e',
        version: '0.1.0',
        protocol: 1,
        workspace: '/w/nini',
        // T818: naming a project is `projects.select`, not `projects.list` — a
        // daemon that only lists project rows shows no project chip at all
        // (`lib/projects.ts#canSelectProject`). The fixture used to advertise
        // only `projects.list`, which is why the chip silently disappeared.
        capabilities: [
          'files',
          'providers',
          'sessions.model',
          'projects.list',
          'projects.select',
          'agents.multi',
        ],
        model: 'alpha/alpha-1',
        model_source: 'file',
        provider_id: 'alpha',
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/projects') {
      this.json(res, 200, { items: PROJECTS });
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
          {
            id: 'codex',
            name: 'Codex',
            transport: 'stdio',
            default: false,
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
      this.json(res, 200, { items: [this.session], has_more: false, next_before: null });
      return true;
    }
    const patch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
    if (patch && req.method === 'PATCH') {
      const body = await readJson(req);
      this.patches.push(body);
      if (typeof body?.agent === 'string') {
        // T1091 — the two refusals the client must tell apart, plus a real rebind.
        if (this.agentMode === 'unsupported') {
          this.json(res, 501, {
            code: 'agent_switch_unsupported',
            message: 'this runtime cannot bind a session to an agent (no `bind_session_agent`)',
          });
          return true;
        }
        if (this.agentMode === 'not_available') {
          this.json(res, 422, {
            code: 'agent_not_available',
            message: `agent '${body.agent}' is listed by this daemon but cannot serve sessions here`,
          });
          return true;
        }
        this.session = {
          ...this.session,
          agent: body.agent,
          engine: body.agent,
          updated_at: '2026-12-07T00:00:11.000Z',
        };
        this.json(res, 200, { session: this.session });
        return true;
      }
      const cwd = typeof body?.cwd === 'string' ? body.cwd : this.session.cwd;
      const project = PROJECTS.find((item) => item.path === cwd);
      this.session = {
        ...this.session,
        cwd,
        // The real service recomputes both: the project and the path inside it.
        project_id: project?.id ?? this.session.project_id,
        path: cwd === project?.path ? '' : this.session.path,
        updated_at: '2026-12-07T00:00:09.000Z',
      };
      this.broadcast({
        v: 1,
        seq: this.nextSeq(),
        ts: new Date().toISOString(),
        type: 'session.updated',
        session: SESSION_ID,
        data: { session: this.session },
      });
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
    if (/^\/api\/sessions\/[^/]+\/(messages|queue|children)$/.test(pathname)) {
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
        data: { seq: this.seq, server_id: 'srv_context_bar' },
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

// ---------------------------------------------------------------------------
// page helpers
// ---------------------------------------------------------------------------

async function shoot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  await mkdir(OUT, { recursive: true });
  await writeFile(path.join(OUT, name), Buffer.from(data, 'base64'));
  log(`· 截图：screenshots/${name}`);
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
    `!!document.querySelector('.session-item') && !!document.querySelector('.composer textarea')`,
    25000,
  );
  if (!ready) throw new Error('控制台没起来（会话列表或输入框缺失）');
  // Open the session so the chat (and its context bar) is mounted.
  await page.evaluate(clickExpression('.session-item'));
  const open = await page.waitFor(`!!document.querySelector('.context-bar')`, 15000);
  if (!open) throw new Error('上下文条没有渲染');
  await sleep(300);
}

const CHIPS = `(() => {
  const bar = document.querySelector('.context-bar');
  const head = document.querySelector('.chat-head');
  const text = (selector) => {
    const el = document.querySelector(selector);
    return el ? el.textContent.trim() : null;
  };
  return {
    bar: Boolean(bar),
    project: text('.context-project .context-chip-text'),
    agent: text('.context-agent .context-chip-text'),
    model: text('[data-context="model"] .model-trigger-name, [data-context="model"] .context-chip-text'),
    kinds: [...document.querySelectorAll('[data-context]')].map((el) => el.getAttribute('data-context')),
    headText: head ? head.textContent.replace(/\\s+/g, ' ').trim() : null,
    head: {
      hasLocation: Boolean(head && head.querySelector('[data-testid="chat-location"]')),
      hasBadge: Boolean(head && head.querySelector('.agent-badge')),
      hasModel: Boolean(head && head.querySelector('.model-trigger')),
      // T1382 把回合状态从头部整段删掉（只留左下角运行徽章）；这里量它没回来。
      hasTurnStatus: Boolean(head && head.querySelector('.turn-status, .chat-sub')),
    },
  };
})()`;

async function openProjectMenu(page) {
  await page.evaluate(clickExpression('.context-project'));
  const open = await page.waitFor(
    `!!document.querySelector('.context-pop .session-project-pop')`,
    4000,
  );
  if (!open) throw new Error('项目选择器没有打开');
  await sleep(150);
  // A zero-session project sits behind the disclosure (the same grouping the
  // sidebar uses); open it so the empty root is selectable, exactly as there.
  const hidden = await page.evaluate(
    `!document.querySelector('[data-testid="project-option-prj_other"]') && !!document.querySelector('[data-testid="project-empty-toggle"]')`,
  );
  if (hidden) {
    await page.evaluate(clickExpression('[data-testid="project-empty-toggle"]'));
    const unfolded = await page.waitFor(
      `!!document.querySelector('[data-testid="project-option-prj_other"]')`,
      3000,
    );
    if (!unfolded) throw new Error('无会话分组没有展开');
    await sleep(120);
  }
}

async function main() {
  const service = new FakeService();
  const port = await freePort();
  const server = await startStaticServer({
    port,
    distDir: DIST,
    handleRequest: (req, res, url) => service.handle(req, res, url),
  });
  service.attachWebSocket(server);
  const base = `http://127.0.0.1:${port}`;
  log(`· fake service + web on ${base}`);

  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);
  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 18;
  const runner = createRunner().expect(EXPECTED_CHECKS);

  let page = null;
  try {
    page = await openPage(cdp, 'about:blank');
    await setViewport(page, 1280, 900, false);
    await bootConsole(page, base, 'light');

    // A. the head is title + status + actions only.
    const chips = await page.evaluate(CHIPS);
    runner.check(
      'A. 上下文条存在，头部没有项目行 / agent 徽章 / 模型按钮',
      chips.bar && !chips.head.hasLocation && !chips.head.hasBadge && !chips.head.hasModel,
      JSON.stringify(chips.head),
    );
    // T1382：头部不再画回合口号（模型输出中 / 回合进行中 / 空闲），活回合只由
    // 左下角运行徽章表达 —— 所以这里钉的是「头部没有状态文案」，不是某个状态词。
    runner.check(
      'A. 头部只有标题与面板标签（T1382 起没有回合状态文案 / 模型名 / 路径 / agent）',
      typeof chips.headText === 'string' &&
        !chips.head.hasTurnStatus &&
        !/空闲|运行中|模型输出中|回合进行中|nini|apps\/web|alpha-1|Claude/.test(chips.headText),
      JSON.stringify({ headText: chips.headText, hasTurnStatus: chips.head.hasTurnStatus }),
    );

    // B. three chips, project = 项目名 · 相对路径.
    runner.check(
      'B. 三项都渲染：项目 · 路径 / agent / 模型',
      chips.kinds.join(',') === 'project,agent,model',
      JSON.stringify(chips.kinds),
    );
    runner.check(
      'B. 项目 chip 是「nini · apps/web」',
      chips.project === 'nini · apps/web',
      String(chips.project),
    );
    runner.check(
      'B. agent chip 是 Claude Code（只读）',
      chips.agent === 'Claude Code',
      String(chips.agent),
    );
    // T818: this row is bound to an **external** agent (`agent: 'claude'`), and an
    // external agent owns its model — the chip is the read-only line
    // 「模型 · 由该 agent 自己管理」, never a picker (`lib/engine.ts#modelControlMode`).
    // Pinned in full, so "the model name is shown" stays a real assertion.
    runner.check(
      'B. 模型 chip 是「alpha-1 · 模型由该 agent 自己管理」（外部 agent 只读）',
      chips.model === 'alpha-1 · 模型由该 agent 自己管理',
      String(chips.model),
    );
    await shoot(page, 'context-bar-desktop.png');

    // C. pick → confirm dialog → cancel sends nothing.
    await openProjectMenu(page);
    const menu = await page.evaluate(
      `[...document.querySelectorAll('.context-pop .session-project-option')].map((el) => el.textContent.trim())`,
    );
    runner.check(
      'C. 项目选择器列出全部项目 + 两个项目（零会话项目在折叠里）',
      menu.length === 3 &&
        menu.some((row) => row.includes('全部项目')) &&
        menu.some((row) => row.includes('other')),
      JSON.stringify(menu),
    );
    await page.evaluate(clickExpression('[data-testid="project-option-prj_other"]'));
    const dialog = await page.waitFor(
      `!!document.querySelector('[data-testid="context-move-dialog"]')`,
      4000,
    );
    runner.check('C. 选另一个项目 → 二次确认弹窗', dialog);
    const question = await page.evaluate(
      `document.querySelector('.context-dialog-text')?.textContent.trim()`,
    );
    runner.check(
      'C. 弹窗文案说明「后续回合将从该目录运行」',
      typeof question === 'string' &&
        question.includes('other') &&
        question.includes('后续回合将从该目录运行'),
      String(question),
    );
    await shoot(page, 'context-bar-move-dialog.png');
    await page.evaluate(
      `[...document.querySelectorAll('.context-dialog-actions .btn')].find((el) => !el.classList.contains('primary'))?.click()`,
    );
    await page.waitFor(`!document.querySelector('[data-testid="context-move-dialog"]')`, 3000);
    await sleep(200);
    runner.check(
      'C. 取消 → 一个 PATCH 都不发',
      service.patches.length === 0,
      JSON.stringify(service.patches),
    );
    const afterCancel = await page.evaluate(CHIPS);
    runner.check(
      'C. 取消后 chip 不变',
      afterCancel.project === 'nini · apps/web',
      String(afterCancel.project),
    );

    // D. confirm → exactly one PATCH with the project root → chip updates.
    await openProjectMenu(page);
    await page.evaluate(clickExpression('[data-testid="project-option-prj_other"]'));
    await page.waitFor(`!!document.querySelector('[data-testid="context-move-confirm"]')`, 4000);
    await page.evaluate(clickExpression('[data-testid="context-move-confirm"]'));
    const moved = await page.waitFor(
      `document.querySelector('.context-project .context-chip-text')?.textContent.trim() === 'other'`,
      6000,
    );
    runner.check('D. 确认后 chip 立刻变成新项目（other）', moved);
    runner.check(
      'D. 恰好一次 PATCH {"cwd": 项目根}',
      service.patches.length === 1 &&
        service.patches[0]?.cwd === '/w/other' &&
        Object.keys(service.patches[0]).join(',') === 'cwd',
      JSON.stringify(service.patches),
    );
    await sleep(250);
    await shoot(page, 'context-bar-moved.png');

    // F. T1091 — agent rebind: 501 (unsupported) and 422 (not_available + options)
    //    are different copy AND different actions.
    service.agentMode = 'unsupported';
    await page.evaluate(clickExpression('[data-testid="context-agent"]'));
    await page.waitFor(
      `!!document.querySelector('[data-testid="agent-switch-option-codex"]')`,
      4000,
    );
    await page.evaluate(clickExpression('[data-testid="agent-switch-option-codex"]'));
    const unsupported = await page.waitFor(
      `!!document.querySelector('[data-testid="agent-switch-unsupported"]')`,
      5000,
    );
    const unsupportedDom = await page.evaluate(`({
      text: document.querySelector('[data-testid="agent-switch-unsupported"]')?.textContent.trim() || '',
      buttons: document.querySelectorAll('.context-agent-pop button').length,
      optionCount: document.querySelectorAll('[data-testid^="agent-switch-option-"], [data-testid^="agent-switch-pick-"]').length,
    })`);
    runner.check(
      'F. 501 → 「此环境不支持切换 agent」，且没有任何可点选项/重试按钮',
      unsupported &&
        /此环境不支持切换 agent/.test(unsupportedDom.text) &&
        unsupportedDom.buttons === 0 &&
        unsupportedDom.optionCount === 0,
      JSON.stringify(unsupportedDom),
    );

    // Close, then reopen the menu for the 422 attempt.
    await page.evaluate(clickExpression('[data-testid="context-agent"]'));
    await page.waitFor(`!document.querySelector('[data-testid="agent-switch-menu"]')`, 3000);
    await page.evaluate(clickExpression('[data-testid="context-agent"]'));
    await page.waitFor(
      `!!document.querySelector('[data-testid="agent-switch-option-codex"]')`,
      4000,
    );
    service.agentMode = 'not_available';
    await page.evaluate(clickExpression('[data-testid="agent-switch-option-codex"]'));
    const notAvailable = await page.waitFor(
      `!!document.querySelector('[data-testid="agent-switch-not_available"]')`,
      5000,
    );
    const notAvailableDom = await page.evaluate(`({
      text: document.querySelector('[data-testid="agent-switch-not_available"]')?.textContent.trim() || '',
      picks: [...document.querySelectorAll('[data-testid^="agent-switch-pick-"]')].map((el) => el.getAttribute('data-testid')),
    })`);
    runner.check(
      'F. 422 → 「该 agent 在此环境不可用」+ 可选 agent 一键列表',
      notAvailable &&
        /该 agent 在此环境不可用/.test(notAvailableDom.text) &&
        notAvailableDom.picks.length > 0 &&
        notAvailableDom.picks.includes('agent-switch-pick-claude'),
      JSON.stringify(notAvailableDom),
    );
    runner.check(
      'F. 501 与 422 文案不同（两种处境不混成同一句）',
      unsupportedDom.text !== notAvailableDom.text,
      JSON.stringify({ unsupported: unsupportedDom.text, notAvailable: notAvailableDom.text }),
    );
    await shoot(page, 'context-bar-agent-422.png');

    // One-click another agent (from the 422 list) sends exactly one PATCH {agent}.
    service.agentMode = 'ok';
    const agentPatchesBefore = service.patches.filter(
      (body) => typeof body?.agent === 'string',
    ).length;
    await page.evaluate(clickExpression('[data-testid="agent-switch-pick-claude"]'));
    const closed = await page.waitFor(
      `!document.querySelector('[data-testid="agent-switch-menu"]')`,
      5000,
    );
    const agentPatches = service.patches.filter((body) => typeof body?.agent === 'string');
    runner.check(
      'F. 点可选列表里的 agent → 一次 PATCH {"agent"} 且菜单关闭',
      closed &&
        agentPatches.length === agentPatchesBefore + 1 &&
        agentPatches.at(-1)?.agent === 'claude',
      JSON.stringify(agentPatches),
    );

    // E. phone: chips are 44px touch targets and nothing overflows.
    // Close the side panel first — on a phone it is a bottom sheet that covers
    // the composer (and the bar) entirely.
    await page.evaluate(`document.querySelector('.chat-panel-tab.is-active')?.click()`);
    await page.waitFor(`!document.querySelector('.right-panel')`, 4000);
    await sleep(250);
    await setViewport(page, 390, 844, true);
    await sleep(500);
    const phone = await page.evaluate(`(() => {
      const doc = document.documentElement;
      const chips = [...document.querySelectorAll('.context-bar .context-chip, .context-bar .model-trigger')]
        .map((el) => { const r = el.getBoundingClientRect(); return { w: r.width, h: r.height }; })
        .filter((chip) => chip.w > 0 && chip.h > 0);
      return { overflow: doc.scrollWidth <= window.innerWidth + 1, chips };
    })()`);
    runner.check(
      'E. 390px 无横向溢出，chip 都是 44px 触控目标',
      phone.overflow && phone.chips.length >= 2 && phone.chips.every((chip) => chip.h >= 43.5),
      JSON.stringify(phone),
    );
    await shoot(page, 'context-bar-390.png');

    // dark theme on desktop, for the brand set.
    await setViewport(page, 1280, 900, false);
    await page.evaluate(
      `(() => { document.documentElement.dataset.theme = 'dark'; return true; })()`,
    );
    await sleep(400);
    await shoot(page, 'context-bar-desktop-dark.png');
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

  const failed = runner.summary('会话上下文条 e2e');
  if (failed > 0) process.exitCode = 1;
}

buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
await main();
