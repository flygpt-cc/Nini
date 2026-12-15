#!/usr/bin/env node
/**
 * T709 — 窄屏的 git 浮球只在**会话详情页**出现（浏览器验收 + 截图）。
 *
 *   node apps/web/scripts/e2e-git-fab-narrow.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-git-fab-narrow.mjs   # 复用 dist/
 *
 * 为什么是一个「假直连服务」而不是 `?mock=1`：浮球只从 `gitProbe.isRoot` 出，
 * 而 `MockTransport` 没有 `/api/git/*`（探测 404 → 没有球）。这里起一个同源的假
 * nini-service（REST + `/ws` + token），只多给一条 `GET /api/git/probe` 回答
 * `{ is_root: true }`，于是球在**真代码路径**上出现（`probeGit` → store →
 * `GitFab` 的 `isRoot` 门），不需要改产品代码、也不需要在列表页加探测。
 *
 * 断言（390×844）：
 *   · 列表页：`[data-testid="git-fab"]` **不在 DOM 里**（不是 display:none）；
 *     顶栏 / 底部 tab 仍在（列表页的外壳）；
 *   · 会话详情页：球在，且 `data-branch` 就是假服务给的 branch（证明是 is_root
 *     那条探测喂出来的）；
 *   · 返回列表：球再次消失，且 `/api/git/probe` 的调用次数**不增加**（隐藏球
 *     不触发重探，探测仍是一次「当前会话」）；
 *   · 1024×900：球仍在（桌面不变），会话列表同时可见。
 *
 * 截图：`apps/web/screenshots/narrow-20261212-t709/*.png`。
 */

import { existsSync } from 'node:fs';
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
const OUT = screenshots(WEB_DIR, 'narrow-20261212-t709');

const TOKEN = 'e2e-gitfab-token';
const SESSION_ID = 'ses_gitfab_e2e';
const ROOT = '/tmp/nini-gitfab';
const BRANCH = 'feat/t709-git-fab-narrow';
const SHA = '4f9c1ab';

// ---------------------------------------------------------------------------
// fake direct service: just enough REST for the console + one git probe
// ---------------------------------------------------------------------------

const SESSION = {
  id: SESSION_ID,
  title: 'T709 git 浮球窄屏',
  cwd: ROOT,
  model: 'nini-gitfab',
  status: 'idle',
  created_at: '2026-12-12T00:00:00.000Z',
  updated_at: '2026-12-12T00:00:00.000Z',
};

const PROVIDERS = [
  {
    id: 'local',
    name: 'Local',
    base_url: 'https://example.invalid/local/v1',
    models: [{ id: 'nini-gitfab', name: 'Nini GitFab', context: 200000, output: 8192 }],
    has_key: true,
    source: 'manual',
  },
];

class FakeGitFabService {
  constructor() {
    this.seq = 0;
    this.requests = [];
    this.probes = 0;
    this.sockets = new Set();
  }

  async handle(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== '/health' && !pathname.startsWith('/api/')) return false;
    this.requests.push({ method: req.method, path: pathname });
    if (pathname === '/health') {
      this.json(res, 200, { ok: true, name: 'nini-gitfab-e2e', version: '0.1.0' });
      return true;
    }
    if ((req.headers.authorization || '') !== `Bearer ${TOKEN}`) {
      this.json(res, 401, { code: 'unauthorized', message: 'bad token' });
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/info') {
      this.json(res, 200, {
        server_id: 'srv_gitfab_e2e',
        name: 'nini-gitfab-e2e',
        version: '0.1.0',
        protocol: 1,
        workspace: ROOT,
        capabilities: ['files', 'pty', 'insights.context'],
        model: 'nini-gitfab',
        model_source: 'file',
        provider_id: 'local',
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/providers') {
      this.json(res, 200, { default: 'local/nini-gitfab', providers: PROVIDERS });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/models') {
      this.json(res, 200, [
        {
          ref: 'local/nini-gitfab',
          provider: 'local',
          name: 'Nini GitFab',
          context: 200000,
          output: 8192,
          reasoning: false,
          current: true,
        },
      ]);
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
    // 唯一的“特殊”回答：这个会话的 cwd 就是仓库根（与 `git_api.py` 的
    // `is_root = repo top == directory` 同一个语义），所以浮球应该出现。
    if (req.method === 'GET' && pathname === '/api/git/probe') {
      this.probes += 1;
      const session = url.searchParams.get('session');
      const isRoot = session === SESSION_ID;
      this.json(res, 200, {
        is_git: isRoot,
        is_root: isRoot,
        root: isRoot ? ROOT : '',
        branch: isRoot ? BRANCH : '',
        sha: isRoot ? SHA : '',
      });
      return true;
    }
    this.json(res, 404, { code: 'not_found', message: `no route for ${req.method} ${pathname}` });
    return true;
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
        let message;
        try {
          message = JSON.parse(data.toString());
        } catch {
          return;
        }
        if (message.type === 'ping') this.send(socket, { type: 'pong', seq: this.seq });
      });
      this.send(socket, {
        v: 1,
        seq: 0,
        ts: new Date().toISOString(),
        type: 'server.hello',
        session: null,
        data: {
          server_id: 'srv_gitfab_e2e',
          name: 'nini-gitfab-e2e',
          version: '0.1.0',
          protocol: 1,
          workspace: ROOT,
        },
      });
    });
  }

  json(res, status, payload) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  }

  send(socket, message) {
    if (socket.readyState !== WS.OPEN) return;
    try {
      socket.send(JSON.stringify(message));
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------------------
// page helpers
// ---------------------------------------------------------------------------

const FAB = '[data-testid="git-fab"]';
const fabCountExpr = `document.querySelectorAll('${FAB}').length`;
const fabExpr = `(() => {
  const el = document.querySelector('${FAB}');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const style = getComputedStyle(el);
  return {
    branch: el.getAttribute('data-branch'),
    testid: el.getAttribute('data-testid'),
    visible: style.display !== 'none' && style.visibility !== 'hidden' && r.width > 0 && r.height > 0,
    x: Math.round(r.x),
    y: Math.round(r.y),
    w: Math.round(r.width),
    h: Math.round(r.height),
  };
})()`;

async function viewport(page, { width, height, mobile }) {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: mobile ? 2 : 1,
    mobile: Boolean(mobile),
  });
  await sleep(250);
}

/** Deterministic shots: no caret, no animation tail (capture-only). */
async function freeze(page) {
  await page.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  await page.evaluate(`(() => {
    if (document.getElementById('nini-shot-freeze')) return;
    const style = document.createElement('style');
    style.id = 'nini-shot-freeze';
    style.textContent = '*, *::before, *::after { caret-color: transparent !important; animation: none !important; transition: none !important; }';
    document.head.appendChild(style);
  })()`);
}

async function shoot(page, name) {
  await freeze(page);
  await sleep(120);
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const buffer = Buffer.from(data, 'base64');
  const file = path.join(OUT, name);
  await writeFile(file, buffer);
  log(`· 截图：screenshots/narrow-20261212-t709/${name}（${buffer.byteLength} bytes）`);
  return file;
}

// ---------------------------------------------------------------------------
// scenario
// ---------------------------------------------------------------------------

async function scenario({ runner, page, service, webBase }) {
  const { evaluate, waitFor } = page;
  const must = makeMust(runner, waitFor);

  // ------------------------------------------------ 390×844 直连握手
  await viewport(page, { width: 390, height: 844, mobile: true });
  await page.send('Page.navigate', { url: `${webBase}/connect` });
  await must('连接页渲染', `!!document.querySelector('.mode-switch')`, 20000);
  await evaluate(setterExpression('input[name="baseUrl"]', ''));
  await evaluate(setterExpression('input[name="token"]', TOKEN));
  await evaluate(clickExpression('button[type="submit"]'));
  await must('直连握手后进入控制台', `!!document.querySelector('.chat-col')`, 20000);
  await must('会话列表有一行', `!!document.querySelector('.session-item')`, 20000);

  // 窄屏落地在列表屏（T822 ①）：先确认自己在哪一屏，若还停在对话屏才点 `‹ 会话` 回列表。
  const onList = async () =>
    evaluate(`getComputedStyle(document.querySelector('.sessions')).visibility === 'visible'`);
  if (!(await onList())) {
    await evaluate(clickExpression('[data-testid="chat-back"]'));
  }
  await must(
    '窄屏列表页：列表在前、对话被藏起来',
    `getComputedStyle(document.querySelector('.sessions')).visibility === 'visible'
     && getComputedStyle(document.querySelector('.chat-col')).visibility === 'hidden'`,
    8000,
  );

  // ------------------------------------------------ 列表页：没有球
  await sleep(400);
  const listFabs = await evaluate(fabCountExpr);
  runner.check(
    '390 列表页：`[data-testid="git-fab"]` 不在 DOM 里',
    listFabs === 0,
    `count=${listFabs}`,
  );
  runner.check(
    '390 列表页：外壳（顶栏 + 底部 tab）仍在',
    await evaluate(
      `!!document.querySelector('[data-testid="narrow-topbar"]') && !!document.querySelector('.bottom-tabs')`,
    ),
  );
  runner.check(
    '390 列表页：这个会话确实是 git 根项目（探针回答 is_root，只是球被门控）',
    service.probes > 0,
    `probes=${service.probes}`,
  );
  const listShot = await shoot(page, '01-narrow-390-list-no-fab.png');

  // ------------------------------------------------ 会话详情：球在
  await evaluate(clickExpression('.session-item'));
  await must(
    '点行 → 会话详情页',
    `getComputedStyle(document.querySelector('.chat-col')).visibility === 'visible'
     && !!document.querySelector('${FAB}')`,
    8000,
  );
  const detailFab = await evaluate(fabExpr);
  runner.check(
    '390 详情页：球在，且来自 is_root 那条探测（data-branch）',
    Boolean(detailFab) && detailFab.visible && detailFab.branch === BRANCH,
    JSON.stringify(detailFab),
  );
  // 球在详情页还必须是**看得见、点得到**的：默认落点在右下的输入卡上方。
  const detailOcclusion = await evaluate(`(() => {
    const el = document.querySelector('${FAB}');
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2));
    return {
      x: Math.round(r.x),
      y: Math.round(r.y),
      onTop: Boolean(hit) && (hit === el || el.contains(hit)),
      hit: hit ? String(hit.className || hit.tagName) : null,
      opacity: getComputedStyle(el).opacity,
    };
  })()`);
  runner.check(
    '390 详情页：球没被输入卡 / 底栏挡住（命中点就是球本身）',
    detailOcclusion.onTop === true && Number(detailOcclusion.opacity) > 0.5,
    JSON.stringify(detailOcclusion),
  );
  const detailShot = await shoot(page, '02-narrow-390-detail-fab.png');

  // ------------------------------------------------ 返回列表：球消失，且不重探
  const probesAfterDetail = service.probes;
  await evaluate(clickExpression('[data-testid="chat-back"]'));
  await must(
    '`‹ 会话` → 列表页',
    `getComputedStyle(document.querySelector('.sessions')).visibility === 'visible'`,
    8000,
  );
  await sleep(400);
  const backFabs = await evaluate(fabCountExpr);
  runner.check('返回列表：球再次消失（不在 DOM 里）', backFabs === 0, `count=${backFabs}`);
  runner.check(
    '返回列表不重新探测（/api/git/probe 次数不增加）',
    service.probes === probesAfterDetail,
    `${probesAfterDetail} → ${service.probes}`,
  );

  // ------------------------------------------------ 娱乐 / 创作也是列表页：没有球
  await evaluate(clickExpression('[data-testid="bottom-tab-entertainment"]'));
  await must(
    '娱乐首页出现（T772：真实页面，不是空态）',
    `!!document.querySelector('[data-testid="entertainment-home"]')`,
    4000,
  );
  const entertainmentFabs = await evaluate(fabCountExpr);
  runner.check(
    '390 娱乐页（列表页）：没有球',
    entertainmentFabs === 0,
    `count=${entertainmentFabs}`,
  );
  await evaluate(clickExpression('[data-testid="bottom-tab-chat"]'));
  await must(
    '回对话 tab 的列表屏',
    `getComputedStyle(document.querySelector('.sessions')).visibility === 'visible'`,
    4000,
  );

  // ------------------------------------------------ /settings：整页详情，也没有球
  const probesBeforeSettings = service.probes;
  await evaluate(clickExpression('[data-testid="narrow-topbar"] [data-testid="settings-open"]'));
  await must('⚙ → 设置页', `!!document.querySelector('[data-testid="settings-page"]')`, 8000);
  await sleep(400);
  const settingsFabs = await evaluate(fabCountExpr);
  runner.check(
    '390 设置页（/settings）：没有球',
    settingsFabs === 0,
    `count=${settingsFabs} path=${await evaluate('location.pathname')}`,
  );
  runner.check(
    '390 设置页：路径确实是 /settings（不是别的东西挡住了球）',
    (await evaluate('location.pathname')) === '/settings',
  );
  runner.check(
    '390 设置页：store 里的探针仍是 is_root（球是被门控掉的，不是探针没了）',
    service.probes === probesBeforeSettings,
    `probes ${probesBeforeSettings} → ${service.probes}`,
  );
  await shoot(page, '03-narrow-390-settings-no-fab.png');

  // ------------------------------------------------ /insights：整页详情，也没有球
  await evaluate(clickExpression('[data-testid="settings-back"]'));
  await must(
    '设置页返回 → 对话（列表屏）',
    `!document.querySelector('[data-testid="settings-page"]')
     && getComputedStyle(document.querySelector('.sessions')).visibility === 'visible'`,
    8000,
  );
  await evaluate(clickExpression('[data-testid="session-insights-link"]'));
  await must(
    '洞察入口 → 洞察页',
    `!!document.querySelector('[data-testid="insights-back"]')`,
    8000,
  );
  await sleep(400);
  const insightsFabs = await evaluate(fabCountExpr);
  runner.check(
    '390 洞察页（/insights）：没有球',
    insightsFabs === 0,
    `count=${insightsFabs} path=${await evaluate('location.pathname')}`,
  );
  runner.check(
    '390 洞察页：路径确实是 /insights',
    (await evaluate('location.pathname')) === '/insights',
  );
  await evaluate(clickExpression('[data-testid="insights-back"]'));
  await must('洞察页返回 → 对话', `!document.querySelector('[data-testid="insights-back"]')`, 8000);

  // ------------------------------------------------ 1024：桌面不变
  await viewport(page, { width: 1024, height: 900, mobile: false });
  await sleep(500);
  await must('1024 宽：球在', `!!document.querySelector('${FAB}')`, 8000);
  const desktopFab = await evaluate(fabExpr);
  runner.check(
    '1024 宽：球仍在（桌面不变），branch 不变',
    Boolean(desktopFab) && desktopFab.visible && desktopFab.branch === BRANCH,
    JSON.stringify(desktopFab),
  );
  runner.check(
    '1024 宽：会话列表与详情并排（不是窄屏两屏栈）',
    (await evaluate(`!document.querySelector('[data-narrow]')`)) === true &&
      (await evaluate(
        `getComputedStyle(document.querySelector('.sessions')).visibility === 'visible'
         && getComputedStyle(document.querySelector('.chat-col')).visibility === 'visible'`,
      )) === true,
  );
  const desktopShot = await shoot(page, '04-desktop-1024-fab.png');

  // ------------------------------------------------ 回到 390 详情：拖动后仍清晰可见
  // 390 宽时默认角落（`height - 44 - 140`）正好压在输入卡的动作按钮上 —— 这是
  // 改动前就有的默认位置，不是这次门控引入的。拖到空白处再截一张，证明球既在、
  // 也还拖得动（拖的是同一个 `GitFab`，位置逻辑没改）。
  await viewport(page, { width: 390, height: 844, mobile: true });
  await sleep(400);
  if (!(await onList())) await evaluate(clickExpression('[data-testid="chat-back"]'));
  await must(
    '回到窄屏列表页',
    `getComputedStyle(document.querySelector('.sessions')).visibility === 'visible'`,
  );
  await evaluate(clickExpression('.session-item'));
  await must('再进详情页：球在', `!!document.querySelector('${FAB}')`, 8000);
  const before = await evaluate(fabExpr);
  await page.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: Math.round(before.x ?? 0) + 22,
    y: Math.round(before.y ?? 0) + 22,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  });
  for (const step of [0.25, 0.5, 0.75, 1]) {
    await page.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: Math.round(22 + (300 - 22) * step),
      y: Math.round(700 + (260 - 700) * step),
      button: 'left',
      buttons: 1,
    });
    await sleep(60);
  }
  await page.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: 300,
    y: 260,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  });
  await sleep(400);
  const dragged = await evaluate(fabExpr);
  runner.check(
    '390 详情页：球拖得动（位置真的变了）且拖完还在',
    Boolean(dragged) &&
      dragged.visible &&
      (Math.abs(dragged.x - before.x) >= 80 || Math.abs(dragged.y - before.y) >= 80) &&
      dragged.x >= 8 &&
      dragged.y >= 8,
    `${JSON.stringify(before)} → ${JSON.stringify(dragged)}`,
  );
  const draggedShot = await shoot(page, '05-narrow-390-detail-fab-dragged.png');
  // 拖动落盘（localStorage），窗格没被当成点击打开。
  runner.check(
    '拖动不会误触打开 git 浮窗（拖拽阈值仍有效）',
    (await evaluate(`!document.querySelector('[data-testid="git-panel"]')`)) === true,
  );

  // ------------------------------------------------ 文字证据
  runner.check(
    '全程只探测了一个会话（1 次，无额外 probe）',
    service.probes === 1,
    `probes=${service.probes} ${JSON.stringify(
      service.requests.filter((item) => item.path === '/api/git/probe'),
    )}`,
  );
  return { listShot, detailShot, desktopShot, draggedShot };
}

// ---------------------------------------------------------------------------
// orchestration
// ---------------------------------------------------------------------------

async function main() {
  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 33;
  const runner = createRunner().expect(EXPECTED_CHECKS);
  const state = { service: null, staticServer: null, chrome: null, cdp: null };

  const cleanup = async () => {
    try {
      state.cdp?.close();
    } catch {
      /* ignore */
    }
    if (state.chrome) await stopChrome(state.chrome);
    if (state.service?.wss) await new Promise((resolve) => state.service.wss.close(resolve));
    if (state.staticServer) await new Promise((resolve) => state.staticServer.close(resolve));
  };

  try {
    await mkdir(OUT, { recursive: true });
    buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
    if (!existsSync(path.join(DIST, 'index.html'))) {
      throw new Error('apps/web/dist 不存在，先跑 pnpm -C apps/web build');
    }

    const webPort = await freePort();
    const webBase = `http://127.0.0.1:${webPort}`;
    state.service = new FakeGitFabService();
    state.staticServer = await startStaticServer({
      port: webPort,
      distDir: DIST,
      handleRequest: (req, res, url) => state.service.handle(req, res, url),
    });
    state.service.attachWebSocket(state.staticServer);
    log(`· fake direct service + web on ${webBase}（临时端口）`);

    state.chrome = await startChrome();
    state.cdp = await connectCdp(state.chrome.wsUrl);
    log(`· chrome headless on :${state.chrome.port}`);

    const page = await openPage(state.cdp, 'about:blank');
    try {
      await scenario({ runner, page, service: state.service, webBase });
    } catch (error) {
      await captureFailure(state.cdp, page.sessionId);
      if (!(error instanceof Error && /step failed/.test(error.message))) {
        runner.check(
          '窄屏 git 浮球场景执行无异常',
          false,
          error instanceof Error ? error.message : String(error),
        );
      }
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

  const failed = runner.summary('E2E git 浮球 · 窄屏只在会话详情（T709）');
  process.exit(failed === 0 && runner.results.length > 0 ? 0 : 1);
}

void main();
