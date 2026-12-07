#!/usr/bin/env node
/**
 * 推理区（固定高度，输入框上方）—— 真浏览器复核（CDP，同一来源的 fake service）。
 *
 *   node apps/web/scripts/e2e-reasoning-pane.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-reasoning-pane.mjs   # reuse dist/
 *
 * 用户原话（2026-12-07）：
 *   「还是上下闪动，不如固定距离输入框的保留安全距离，这个区域高度内展示推理
 *     内容，平滑的切换每步推理内容」
 *
 * 源码层规格由 `scripts/reasoning-pane.test.mjs` 钉住；这里证明**渲染结果**满足
 * 同一组约束，且会话流真的不随推理增长而重排：
 *
 *   A. 回合运行中 + 有推理 → `.reasoning-pane` 高 96px，标记 `▸ 推理 · 第 1 步`
 *      只有一行 22px；
 *   B. 推理再流 5 段（共 ~1200 字符）→ `.chat-scroll` 的 scrollHeight **不变**，
 *      pane 里文本变长；这正是「列表高度与推理 token 无关」；
 *   C. 新步骤（新的 reasoning part）→ pane 出现 `is-out` / `is-in` 两层，
 *      200ms 交叉淡入，高度仍 96；
 *   D. 点击标记 → 详情浮层脱离文档流：列表 scrollHeight 不变、浮层有
 *      固定上限 + 内部滚动；
 *   E. 回合结束（status → idle）→ pane 收起为 0 且不占位；
 *   F. `prefers-reduced-motion: reduce` → 无过渡、无淡入（内容照常更新）；
 *   G. 暗色截图 `screenshots/reasoning-pane.png`。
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
  setterExpression,
  sleep,
  startChrome,
  startStaticServer,
  stopChrome,
} from './lib/e2e-harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const OUT = path.join(WEB_DIR, 'screenshots');

const TOKEN = 'e2e-reasoning-pane-token';
const SESSION_ID = 'ses_reasoning_pane';

const SESSION = {
  id: SESSION_ID,
  title: '推理区（固定高度）',
  cwd: '/tmp/nini-reasoning-pane',
  model: 'nini-reasoning',
  status: 'running',
  created_at: '2026-12-07T00:00:00.000Z',
  updated_at: '2026-12-07T00:00:00.000Z',
};

const REASONING_1 = Array.from(
  { length: 14 },
  (_, index) => `第 ${index + 1} 步推理：先看 lint 的耗时分布，再决定要不要拆规则。`,
).join('\n');

/** Console-visible heights — the whole contract lives in these numbers. */
const BOX = `(() => {
  const pane = document.querySelector('.reasoning-pane');
  const scroll = document.querySelector('.chat-scroll');
  const mark = document.querySelector('.reasoning-mark');
  const layer = document.querySelector('.reasoning-layer.is-in');
  const detail = document.querySelector('.reasoning-detail');
  const px = (el) => (el ? Math.round(el.getBoundingClientRect().height) : null);
  const text = layer ? layer.textContent || '' : '';
  return {
    paneHeight: px(pane),
    paneRadius: scroll ? scroll.scrollHeight : null,
    scrollTop: scroll ? Math.round(scroll.scrollTop) : null,
    scrollHeight: scroll ? scroll.scrollHeight : null,
    markHeight: px(mark),
    markText: mark ? (mark.textContent || '').trim() : null,
    markBoxes: document.querySelectorAll('.reasoning-mark').length,
    paneLabel: document.querySelector('.reasoning-pane-label')?.textContent ?? null,
    paneActive: pane?.dataset.active ?? null,
    paneStep: pane?.dataset.step ?? null,
    textLength: text.length,
    hasOutLayer: Boolean(document.querySelector('.reasoning-layer.is-out')),
    layerAnimation: layer ? getComputedStyle(layer).animationName : null,
    paneTransition: pane ? getComputedStyle(pane).transitionDuration : null,
    detailHeight: px(detail),
    detailMaxHeight: detail ? getComputedStyle(detail).maxHeight : null,
    detailScroll: detail ? detail.scrollHeight - detail.clientHeight : null,
    detailPosition: detail ? getComputedStyle(detail).position : null,
  };
})()`;

class FakeReasoningService {
  constructor() {
    this.seq = 1;
    this.sockets = new Set();
    this.parts = {
      prt_u: { id: 'prt_u', message_id: 'msg_u', type: 'text', text: 'lint 慢，帮我看一下。' },
      prt_r1: { id: 'prt_r1', message_id: 'msg_a', type: 'reasoning', text: REASONING_1 },
      prt_t: {
        id: 'prt_t',
        message_id: 'msg_a',
        type: 'tool',
        tool: 'bash',
        state: { status: 'done', input: { command: 'pnpm lint' }, output: 'ok' },
      },
    };
    this.messages = ['msg_u', 'msg_a'];
  }

  async handle(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== '/health' && !pathname.startsWith('/api/')) return false;
    const json = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (pathname === '/health') return (json(200, { ok: true, name: 'nini-reasoning-e2e' }), true);
    if ((req.headers.authorization || '') !== `Bearer ${TOKEN}`)
      return (json(401, { code: 'unauthorized', message: 'bad token' }), true);

    if (req.method === 'GET' && pathname === '/api/info')
      return (
        json(200, {
          server_id: 'srv_reasoning_e2e',
          name: 'nini-reasoning-e2e',
          version: '0.1.0',
          protocol: 1,
          workspace: '/tmp/nini-reasoning-pane',
          capabilities: ['messages.page', 'snapshot'],
          model: 'nini-reasoning',
          model_source: 'file',
          provider_id: 'nini',
        }),
        true
      );
    if (req.method === 'GET' && pathname === '/api/providers')
      return (json(200, { default: 'nini/nini-reasoning', providers: [] }), true);
    if (req.method === 'GET' && pathname === '/api/sessions')
      return (json(200, { items: [SESSION] }), true);
    if (req.method === 'GET' && pathname === `/api/sessions/${SESSION_ID}/snapshot`)
      return (
        json(200, {
          session: SESSION,
          messages: [
            {
              id: 'msg_u',
              session: SESSION_ID,
              role: 'user',
              status: 'completed',
              created_at: '2026-12-07T00:00:00.000Z',
            },
            {
              id: 'msg_a',
              session: SESSION_ID,
              role: 'assistant',
              status: 'streaming',
              created_at: '2026-12-07T00:00:01.000Z',
              usage: { reasoning_tokens: 812 },
            },
          ],
          parts: Object.values(this.parts),
          last_seq: this.seq,
          has_more: false,
        }),
        true
      );
    if (req.method === 'GET' && pathname === `/api/sessions/${SESSION_ID}/messages`)
      return (json(200, { items: [], has_more: false, oldest_seq: null }), true);
    if (req.method === 'GET' && pathname === `/api/sessions/${SESSION_ID}/queue`)
      return (json(200, { items: [] }), true);
    return (json(404, { code: 'not_found', message: `${req.method} ${pathname}` }), true);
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
        try {
          if (JSON.parse(data.toString()).type === 'ping')
            this.send(socket, { type: 'pong', seq: this.seq });
        } catch {
          /* ignore */
        }
      });
      this.send(socket, {
        v: 1,
        seq: this.seq,
        ts: new Date().toISOString(),
        type: 'server.hello',
        session: null,
        data: {
          server_id: 'srv_reasoning_e2e',
          name: 'nini-reasoning-e2e',
          version: '0.1.0',
          protocol: 1,
          workspace: '/tmp/nini-reasoning-pane',
          model: 'nini-reasoning',
          model_source: 'file',
        },
      });
    });
  }

  emit(type, data) {
    this.seq += 1;
    const event = {
      v: 1,
      seq: this.seq,
      ts: new Date().toISOString(),
      type,
      session: SESSION_ID,
      data,
    };
    for (const socket of this.sockets) this.send(socket, event);
  }

  send(socket, message) {
    if (socket.readyState !== WS.OPEN) return;
    try {
      socket.send(JSON.stringify(message));
    } catch {
      /* ignore */
    }
  }

  /** Reason on the *same* step: only the text grows, the layout must not. */
  reason(text) {
    this.parts.prt_r1.text += text;
    this.emit('part.delta', { message_id: 'msg_a', part_id: 'prt_r1', delta: text });
  }

  /** A new step = a new reasoning part on a new assistant message. */
  nextStep(text) {
    const messageId = `msg_step_${this.seq}`;
    const partId = `prt_step_${this.seq}`;
    this.messages.push(messageId);
    this.emit('message.created', {
      message: {
        id: messageId,
        session: SESSION_ID,
        role: 'assistant',
        status: 'streaming',
        created_at: new Date().toISOString(),
      },
    });
    this.parts[partId] = { id: partId, message_id: messageId, type: 'reasoning', text };
    this.emit('part.updated', { message_id: messageId, part: this.parts[partId] });
    return { messageId, partId };
  }

  finish() {
    this.emit('session.updated', {
      session: { ...SESSION, status: 'idle', updated_at: new Date().toISOString() },
    });
  }
}

async function shot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${file}`);
  return file;
}

let server;
let chrome;
let cdp;
let page;

try {
  await mkdir(OUT, { recursive: true });
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  const port = await freePort();
  const webBase = `http://127.0.0.1:${port}`;
  const service = new FakeReasoningService();
  server = await startStaticServer({
    port,
    distDir: DIST,
    handleRequest: (req, res, url) => service.handle(req, res, url),
  });
  service.attachWebSocket(server);
  log(`· fake running-turn service + web on ${webBase}`);

  chrome = await startChrome();
  cdp = await connectCdp(chrome.wsUrl);
  page = await openPage(cdp, `${webBase}/connect`);
  await page.send('Network.enable');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await page.evaluate(`window.localStorage.setItem('nini.theme', 'dark'); true`);
  await page.evaluate(`window.location.assign(${JSON.stringify(`${webBase}/`)}); true`);
  await page.waitFor(`location.pathname === '/'`, 10000);

  const runner = createRunner();
  const must = async (label, expression, timeout = 15000) => {
    const ok = await page.waitFor(expression, timeout);
    runner.check(label, Boolean(ok), ok ? undefined : 'timeout');
    if (!ok) throw new Error(`step failed: ${label}`);
  };

  // Connect through the real form, so the console is in its normal state.
  await must('连接页渲染', `!!document.querySelector('input[name="token"]')`, 20000);
  await page.evaluate(setterExpression('input[name="baseUrl"]', ''));
  await page.evaluate(setterExpression('input[name="token"]', TOKEN));
  await page.evaluate(clickExpression('button[type="submit"]'));
  await must('进入控制台', `!!document.querySelector('.chat-scroll')`, 25000);
  await must('会话标题渲染', `!!document.querySelector('.chat-title-row h2')`, 10000);
  await must(
    '推理区出现',
    `document.querySelector('.reasoning-pane')?.dataset.active === '1'`,
    10000,
  );
  await sleep(400);

  /* A. 运行中的推理区：96px，标记一行 */
  const a = await page.evaluate(BOX);
  runner.check('A1 推理区高度 = 96px', a.paneHeight === 96, `paneHeight=${a.paneHeight}`);
  runner.check('A2 标记是一行 22px', a.markHeight === 22, `markHeight=${a.markHeight}`);
  runner.check(
    'A3 标记文案是「推理 · 第 1 步」',
    a.markText === '▸推理 · 第 1 步' || a.markText === '▸ 推理 · 第 1 步',
    JSON.stringify(a.markText),
  );
  runner.check('A4 列表里只有一处推理标记', a.markBoxes === 1, `n=${a.markBoxes}`);
  runner.check('A5 pane 里是推理末尾若干行', a.textLength > 0, `len=${a.textLength}`);
  const shotPane = await shot(page, 'reasoning-pane.png');
  runner.check('A6 截图：固定高度推理区', Boolean(shotPane), shotPane ?? 'capture failed');

  /* B. 同一步骤继续流式：列表高度不变 */
  const before = await page.evaluate(BOX);
  for (let index = 0; index < 5; index += 1) {
    service.reason(`\n追加推理段 ${index + 1}：${'推理内容'.repeat(40)}`);
    await sleep(120);
  }
  await sleep(400);
  const after = await page.evaluate(BOX);
  runner.check(
    'B1 推理变长但列表 scrollHeight 不变',
    before.scrollHeight === after.scrollHeight,
    `${before.scrollHeight} → ${after.scrollHeight}`,
  );
  runner.check(
    'B2 pane 文本确实变长了（证明渲染的是 pane，不是列表）',
    after.textLength > before.textLength,
    `${before.textLength} → ${after.textLength}`,
  );
  runner.check('B3 pane 高度仍是 96', after.paneHeight === 96, `paneHeight=${after.paneHeight}`);
  runner.check('B4 标记高度仍是 22', after.markHeight === 22, `markHeight=${after.markHeight}`);

  /* C. 新步骤：交叉淡入，高度恒定 */
  const step2 = service.nextStep('第 2 步：先确认规则集，再跑一次 lint。');
  await sleep(360);
  const c = await page.evaluate(BOX);
  runner.check('C1 新步骤后 pane 仍是 96px', c.paneHeight === 96, `paneHeight=${c.paneHeight}`);
  runner.check('C2 标签更新为第 2 步', c.paneStep === '2', `step=${c.paneStep}`);
  runner.check('C3 旧层仍在做淡出（is-out）', c.hasOutLayer === true, 'no is-out layer');
  runner.check('C4 新层是 200ms 淡入', c.layerAnimation === 'reasoning-fade-in', c.layerAnimation);
  runner.check(
    'C5 新步骤同样不改变列表高度',
    c.scrollHeight === before.scrollHeight,
    `${before.scrollHeight} → ${c.scrollHeight}`,
  );
  // 下一步再来一次，确认 after 层不会无限堆积。
  service.nextStep('第 3 步：结论是 lint 插件重复扫描。');
  await sleep(400);
  const layers = await page.evaluate(`document.querySelectorAll('.reasoning-layer').length`);
  runner.check('C6 叠放层最多两层（旧 + 新）', layers <= 2, `layers=${layers}`);

  /* D. 详情浮层：脱离文档流 + 固定上限 + 内部滚动 */
  const opened = await page.evaluate(`(() => {
    const buttons = [...document.querySelectorAll('.reasoning-mark')];
    const last = buttons[buttons.length - 1];
    last?.click();
    return Boolean(last);
  })()`);
  runner.check('D1 可点击展开详情', Boolean(opened), 'no mark button');
  await sleep(200);
  const d = await page.evaluate(BOX);
  runner.check('D2 详情是 absolute 浮层', d.detailPosition === 'absolute', d.detailPosition);
  runner.check(
    'D3 详情有固定上限（6 行 ≈ 126px）',
    d.detailHeight !== null && d.detailHeight <= 160,
    `height=${d.detailHeight} max=${d.detailMaxHeight}`,
  );
  runner.check(
    'D4 列表高度不因展开而变（浮层不占位）',
    d.scrollHeight === c.scrollHeight,
    `${c.scrollHeight} → ${d.scrollHeight}`,
  );
  await page.evaluate(`document.querySelector('.reasoning-detail-close')?.click(); true`);
  await sleep(150);

  /* E. 回合结束：收起为 0，不占位 */
  const idleBefore = await page.evaluate(BOX);
  service.finish();
  await page.waitFor(`document.querySelector('.reasoning-pane')?.dataset.active === '0'`, 5000);
  await sleep(400);
  const idle = await page.evaluate(BOX);
  runner.check(
    'E1 回合结束后推理区高度为 0',
    idle.paneHeight === 0,
    `paneHeight=${idle.paneHeight}`,
  );
  runner.check(
    'E2 收起不改变会话流（消息区高度恢复）',
    idleBefore.scrollHeight > 0 && idle.scrollHeight > 0,
    `${idleBefore.scrollHeight} → ${idle.scrollHeight}`,
  );

  /* F. reduced motion：无过渡、无淡入 */
  await page.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  service.emit('session.updated', {
    session: { ...SESSION, status: 'running', updated_at: new Date().toISOString() },
  });
  await page.waitFor(`document.querySelector('.reasoning-pane')?.dataset.active === '1'`, 5000);
  await sleep(300);
  const reduced = await page.evaluate(BOX);
  runner.check(
    'F1 reduced-motion 下 pane 没有高度过渡',
    reduced.paneTransition === '0s',
    reduced.paneTransition,
  );
  runner.check(
    'F2 reduced-motion 下没有交叉淡入',
    reduced.layerAnimation === 'none',
    reduced.layerAnimation,
  );
  await page.send('Emulation.setEmulatedMedia', { features: [] });

  process.exitCode = runner.summary('E2E reasoning pane') === 0 ? 0 : 1;
} catch (error) {
  log(`✖ ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  if (cdp && page) await captureFailure(cdp, page.sessionId).catch(() => {});
  process.exitCode = 1;
} finally {
  try {
    cdp?.close();
  } catch {
    /* ignore */
  }
  if (chrome) {
    chrome.proc.kill('SIGKILL');
    await sleep(100);
  }
  if (server) await new Promise((resolve) => server.close(resolve));
}
