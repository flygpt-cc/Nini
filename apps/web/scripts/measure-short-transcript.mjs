#!/usr/bin/env node
/**
 * 短转录贴底（2026-12-29 用户反馈）—— 真浏览器几何测量。
 *
 *   node apps/web/scripts/measure-short-transcript.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/measure-short-transcript.mjs
 *
 * 复现用户截图的会话形态：上下文压缩后的短转录（「加载更早的消息」分页按钮 +
 * 「上下文已压缩 · 更早的 18 条折叠为摘要」分隔线 + 3 条消息），内容高度远小于
 * 1360×900 视口。修复后应当：
 *
 *   · T1415（2026-12-30）：不足一屏且 `hasMore=true` → 自动向前补页一次（拉回
 *     第一页之外的 1 条），补完 `hasMore=false`、分页按钮退场，内容仍不足一屏
 *     → 继续贴底；只发一次 `/messages` 请求（一次一页，UI 串行驱动）；
 *   · `.chat-scroll-flow` 把内容压在底部：首个内容块在视口上半部之下
 *     （`margin-top: auto` 吸收了空白），最后一个 `.msg` 的底边停在 composer
 *     dock 上沿上方 12px（`.chat-scroll` 的 padding-bottom）+ 14px（`.msg` 的
 *     margin-bottom）附近；
 *   · 短内容不产生滚动：`scrollHeight <= clientHeight`，`scrollTop === 0`；
 *   · 压缩分隔线在 flow 里。
 *
 * 对照组：把 flow 临时改回 `display: block`（等价修复前的块布局），首个内容块
 * 落回 `padding-top`（18px）处 —— 证明贴底是 flow 带来的，不是别的因素。
 *
 * 长转录的滚动 / 回锚 / 分页回归由 `e2e-scroll.mjs` 负责（600 条 + 真实服务）。
 * 这个脚本是测量，不进 e2e-suite 的 pr/main 层（文件名不匹配 `e2e-*`）。
 */

import { existsSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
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

const TOKEN = 'e2e-short-token';
const SESSION_ID = 'ses_short_e2e';

const SESSION = {
  id: SESSION_ID,
  title: 'Dudu',
  cwd: '/tmp/nini-short',
  model: 'nini-short',
  status: 'idle',
  created_at: '2026-12-29T00:00:00.000Z',
  updated_at: '2026-12-29T00:00:00.000Z',
  // 上下文压缩：floor = 已加载窗口里第二条（assistant 回复），18 条折叠为
  // 摘要 —— 分隔线前后都是 `.msg`，正好量 flex 列里分隔线的真实间距。
  compaction: {
    count: 1,
    at: '2026-12-29T00:00:00.000Z',
    floor: 'msg_short_2',
    summary_chars: 180,
    dropped_messages: 18,
  },
};

function shortMessage(index, role, text) {
  const id = `msg_short_${index}`;
  return {
    id,
    session: SESSION_ID,
    role,
    created_at: new Date(Date.UTC(2026, 11, 29) + index * 1000).toISOString(),
    parts: [{ id: `${id}_p0`, message_id: id, type: 'text', text }],
  };
}

/** 4 条消息，snapshot 只给最后一页 3 条（has_more=true → 顶上出现分页按钮）。 */
const ALL_MESSAGES = [
  shortMessage(0, 'user', '更早的一条消息（第一页之外）。'),
  shortMessage(1, 'user', '继续'),
  shortMessage(2, 'assistant', '好的，我继续把剩下的两项处理完。'),
  shortMessage(3, 'assistant', '已处理完，没有更多待办了。'),
];

class FakeShortService {
  constructor() {
    this.seq = 10;
    this.sockets = new Set();
    this.wss = null;
    this.requests = [];
  }

  page(rawBefore) {
    // 第一页固定给最后 3 条；`before` 给了就只返回更早的 1 条。
    if (rawBefore) return { items: ALL_MESSAGES.slice(0, 1), hasMore: false, oldestSeq: 1 };
    return { items: ALL_MESSAGES.slice(1), hasMore: true, oldestSeq: 2 };
  }

  async handle(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== '/health' && !pathname.startsWith('/api/')) return false;
    this.requests.push(`${req.method} ${pathname}`);
    if (pathname === '/health') {
      this.json(res, 200, { ok: true, name: 'nini-short-e2e', version: '0.1.0' });
      return true;
    }
    if ((req.headers.authorization || '') !== `Bearer ${TOKEN}`) {
      this.json(res, 401, { code: 'unauthorized', message: 'bad token' });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/info') {
      this.json(res, 200, {
        server_id: 'srv_short_e2e',
        name: 'nini-short-e2e',
        version: '0.1.0',
        protocol: 1,
        workspace: '/tmp/nini-short',
        capabilities: ['messages.page', 'snapshot'],
        model: 'nini-short',
        model_source: 'file',
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/providers') {
      this.json(res, 200, { default: 'nini/nini-short', providers: [] });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/sessions') {
      this.json(res, 200, { items: [SESSION] });
      return true;
    }
    if (req.method === 'GET' && pathname === `/api/sessions/${SESSION_ID}/snapshot`) {
      const page = this.page(url.searchParams.get('before'));
      this.json(res, 200, {
        session: SESSION,
        messages: page.items,
        last_seq: this.seq,
        has_more: page.hasMore,
        oldest_seq: page.oldestSeq,
      });
      return true;
    }
    if (req.method === 'GET' && pathname === `/api/sessions/${SESSION_ID}/messages`) {
      const page = this.page(url.searchParams.get('before'));
      this.json(res, 200, {
        items: page.items,
        has_more: page.hasMore,
        oldest_seq: page.oldestSeq,
      });
      return true;
    }
    this.json(res, 404, { code: 'not_found', message: `${req.method} ${pathname}` });
    return true;
  }

  attachWebSocket(server) {
    this.wss = new WS.Server({ server, path: '/ws' });
    this.wss.on('connection', (socket, req) => {
      const url = new URL(req.url || '/ws', 'http://local');
      if ((url.searchParams.get('token') || '') !== TOKEN) {
        socket.close(4401, 'unauthorized');
        return;
      }
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      const send = (message) => {
        if (socket.readyState === WS.OPEN) socket.send(JSON.stringify(message));
      };
      send({
        v: 1,
        seq: this.seq,
        ts: new Date().toISOString(),
        type: 'server.hello',
        session: null,
        data: {
          server_id: 'srv_short_e2e',
          name: 'nini-short-e2e',
          version: '0.1.0',
          protocol: 1,
          workspace: '/tmp/nini-short',
          model: 'nini-short',
          model_source: 'file',
        },
      });
    });
  }

  json(res, status, payload) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  }
}

const GEOMETRY = `(() => {
  const scroller = document.querySelector('.chat-scroll');
  const flow = document.querySelector('.chat-scroll-flow');
  const dock = document.querySelector('.composer-dock');
  if (!scroller || !flow || !dock) return null;
  const sr = scroller.getBoundingClientRect();
  const dr = dock.getBoundingClientRect();
  const kids = [...flow.children];
  const first = kids[0];
  const last = kids[kids.length - 1];
  const msgs = [...flow.querySelectorAll('.msg')];
  const lastMsg = msgs[msgs.length - 1];
  const cs = getComputedStyle(scroller);
  const divider = flow.querySelector('[data-testid="compact-divider"]');
  const dividerPrev = divider?.previousElementSibling;
  const dividerNext = divider?.nextElementSibling;
  const gapBeforeDivider =
    divider && dividerPrev
      ? Math.round(divider.getBoundingClientRect().top - dividerPrev.getBoundingClientRect().bottom)
      : null;
  const gapAfterDivider =
    divider && dividerNext
      ? Math.round(dividerNext.getBoundingClientRect().top - divider.getBoundingClientRect().bottom)
      : null;
  return {
    scrollTop: Math.round(scroller.scrollTop),
    scrollHeight: scroller.scrollHeight,
    clientHeight: scroller.clientHeight,
    flowDisplay: getComputedStyle(flow).display,
    flowFirstChildMarginTop: first ? getComputedStyle(first).marginTop : null,
    firstChildTopFromScrollTop: first ? Math.round(first.getBoundingClientRect().top - sr.top) : null,
    lastChildBottomToDockTop: last ? Math.round(dr.top - last.getBoundingClientRect().bottom) : null,
    lastMsgBottomToDockTop: lastMsg
      ? Math.round(dr.top - lastMsg.getBoundingClientRect().bottom)
      : null,
    paddingTop: Math.round(parseFloat(cs.paddingTop)),
    paddingBottom: Math.round(parseFloat(cs.paddingBottom)),
    dockHeight: Math.round(dr.height),
    loadOlderInFlow: Boolean(flow.querySelector('[data-testid="chat-load-older"]')),
    compactDividerInFlow: Boolean(flow.querySelector('[data-testid="compact-divider"]')),
    hasMore: scroller.dataset.hasMore,
    msgs: msgs.length,
    gapBeforeDivider,
    gapAfterDivider,
    skeleton: Boolean(document.querySelector('.chat-skeleton')),
  };
})()`;

async function shot(page, name) {
  const result = await page.send('Page.captureScreenshot', { format: 'png' });
  if (!result?.data) return null;
  const file = screenshots(WEB_DIR, name);
  await writeFile(file, Buffer.from(result.data, 'base64'));
  log(`· 截图：${file}`);
  return file;
}

async function runScenario({ runner, page, service }) {
  const { evaluate, waitFor } = page;
  const must = makeMust(runner, waitFor);

  await must('连接页渲染', `!!document.querySelector('.mode-switch')`);
  await evaluate(setterExpression('input[name="baseUrl"]', ''));
  await evaluate(setterExpression('input[name="token"]', TOKEN));
  await evaluate(clickExpression('button[type="submit"]'));
  await must('进入控制台', `!!document.querySelector('.topbar')`, 25000);
  await must(
    '短转录自动补页后渲染 4 条',
    `document.querySelectorAll('.chat-scroll-flow .msg').length === 4`,
    15000,
  );
  await must(
    '压缩分隔线在 flow 里；hasMore=false 后分页按钮退场',
    `!!document.querySelector('.chat-scroll-flow [data-testid="compact-divider"]') &&
     !document.querySelector('.chat-scroll-flow [data-testid="chat-load-older"]') &&
     document.querySelector('.chat-scroll')?.dataset.hasMore === '0'`,
    5000,
  );
  await sleep(350); // 双 rAF 贴底 + ResizeObserver 发布 --composer-dock-h

  const after = await evaluate(GEOMETRY);
  log(`· 几何（修复后）：${JSON.stringify(after)}`);
  runner.check(
    'flow 渲染且只有 flow（没有骨架）',
    Boolean(after && after.msgs === 4 && !after.skeleton),
    JSON.stringify(after),
  );
  const olderRequests = service.requests.filter((line) =>
    line.endsWith(`/api/sessions/${SESSION_ID}/messages`),
  );
  runner.check(
    '自动补页只拉了一页更早消息（一次 /messages 请求），补完 hasMore=false',
    Boolean(olderRequests.length === 1 && after && after.hasMore === '0'),
    JSON.stringify({ olderRequests, hasMore: after?.hasMore }),
  );
  runner.check(
    '短内容不产生滚动：scrollTop=0 且 scrollHeight <= clientHeight',
    Boolean(after && after.scrollTop === 0 && after.scrollHeight <= after.clientHeight + 1),
    JSON.stringify(
      after && {
        scrollTop: after.scrollTop,
        scrollHeight: after.scrollHeight,
        clientHeight: after.clientHeight,
      },
    ),
  );
  runner.check(
    'flow 是 flex column 且首项被 margin-top:auto 撑开（computed marginTop > 0）',
    Boolean(
      after &&
      after.flowDisplay === 'flex' &&
      parseFloat(after.flowFirstChildMarginTop) > 0 &&
      after.firstChildTopFromScrollTop > after.paddingTop + 100,
    ),
    JSON.stringify(
      after && {
        display: after.flowDisplay,
        firstMargin: after.flowFirstChildMarginTop,
        firstTop: after.firstChildTopFromScrollTop,
      },
    ),
  );
  runner.check(
    '内容被压到下半部（首块距视口上沿 > 120px，不再贴顶 18px）',
    Boolean(after && after.firstChildTopFromScrollTop > 120),
    JSON.stringify(
      after && { firstTop: after.firstChildTopFromScrollTop, paddingTop: after.paddingTop },
    ),
  );
  runner.check(
    '末行停在 composer dock 上沿附近（12px 底留白 + 14px 消息段距，实测 10..40px）',
    Boolean(
      after &&
      after.lastMsgBottomToDockTop >= 10 &&
      after.lastMsgBottomToDockTop <= 40 &&
      after.lastChildBottomToDockTop >= 10 &&
      after.lastChildBottomToDockTop <= 40,
    ),
    JSON.stringify(
      after && { lastMsg: after.lastMsgBottomToDockTop, lastChild: after.lastChildBottomToDockTop },
    ),
  );

  runner.check(
    '逗号分隔线间距不被 flex 叠加：上一行到分隔线 ~14px、分隔线到下一行 ~6px（块布局同值）',
    Boolean(
      after &&
      after.gapBeforeDivider >= 10 &&
      after.gapBeforeDivider <= 18 &&
      after.gapAfterDivider >= 3 &&
      after.gapAfterDivider <= 10,
    ),
    JSON.stringify(after && { before: after.gapBeforeDivider, after: after.gapAfterDivider }),
  );

  const file = await shot(page, 'short-transcript-bottom.png');
  runner.check('截图已产出', Boolean(file), String(file));

  // 对照：把 flow 改回修复前的块布局（display:block），首块落回 padding-top 处。
  const before = await evaluate(`(() => {
    const flow = document.querySelector('.chat-scroll-flow');
    if (!flow) return null;
    flow.style.display = 'block';
    const scroller = document.querySelector('.chat-scroll');
    const sr = scroller.getBoundingClientRect();
    const first = flow.children[0];
    const dock = document.querySelector('.composer-dock');
    const out = {
      firstChildTopFromScrollTop: Math.round(first.getBoundingClientRect().top - sr.top),
      lastChildBottomToDockTop: Math.round(dock.getBoundingClientRect().top - flow.lastElementChild.getBoundingClientRect().bottom),
    };
    flow.style.display = '';
    return out;
  })()`);
  runner.check(
    '对照（块布局）：首块贴顶 ~18px、末行离 dock 很远 —— 贴底确实由 flow 带来',
    Boolean(
      before && before.firstChildTopFromScrollTop <= 30 && before.lastChildBottomToDockTop > 150,
    ),
    JSON.stringify(before),
  );

  log(`· 服务请求：${service.requests.join(', ')}`);
}

async function main() {
  const EXPECTED_CHECKS = 13;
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
    state.service = new FakeShortService();
    state.staticServer = await startStaticServer({
      port: webPort,
      distDir: DIST,
      handleRequest: (req, res, url) => state.service.handle(req, res, url),
    });
    state.service.attachWebSocket(state.staticServer);
    log(`· fake short-transcript service + web on ${webBase}`);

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

    const failed = runner.summary('short-transcript bottom');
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
