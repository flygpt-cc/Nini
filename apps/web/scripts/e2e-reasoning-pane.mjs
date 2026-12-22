#!/usr/bin/env node
/**
 * 推理块（在消息里，可收起 / 展开）—— 真浏览器复核（CDP，同一来源的 fake service）。
 *
 *   node apps/web/scripts/e2e-reasoning-pane.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-reasoning-pane.mjs   # reuse dist/
 *
 * 用户原话（2026-12-07 第三版）：
 *   「消息下方，点击可收起 可展开。推理区内容还是挂在消息下连成一体，只是内容
 *     是自适应，高度是固定」
 *
 * 源码层规格由 `scripts/reasoning-inline.test.mjs` 钉住；这里证明**渲染结果**：
 *
 *   A. 消息里出现推理块：收起时只有一行 22px 标记，正文高度 0；
 *   B. 收起态继续流式 5 段 → `.chat-scroll` 的 scrollHeight **不变**；
 *   C. 点击标记 → 展开：块高 = 22px + 固定 9.6em，正文内部可滚动；
 *   D. 展开态继续流式 → 块高与列表高度都不变，正文自动贴底；
 *   E. 再点收起 → 块高回到 22px，列表高度减少一个固定 body；
 *   F. `prefers-reduced-motion: reduce` → 高度过渡为 0s；
 *   G. 截图 `screenshots/reasoning-inline.png`。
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
} from './lib/e2e-harness.mjs';
import { screenshots } from './screenshot-out.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const OUT = screenshots(WEB_DIR);

const TOKEN = 'e2e-reasoning-inline-token';
const SESSION_ID = 'ses_reasoning_inline';

const SESSION = {
  id: SESSION_ID,
  title: '推理块（消息下方）',
  cwd: '/tmp/nini-reasoning-inline',
  model: 'nini-reasoning',
  status: 'running',
  created_at: '2026-12-07T00:00:00.000Z',
  updated_at: '2026-12-07T00:00:00.000Z',
};

const REASONING_1 = Array.from(
  { length: 14 },
  (_, index) => `第 ${index + 1} 步推理：先看 lint 的耗时分布，再决定要不要拆规则。`,
).join('\n');

/** The whole contract lives in these numbers. */
const BOX = `(() => {
  const scroll = document.querySelector('.chat-scroll');
  const blocks = [...document.querySelectorAll('.reasoning-block')];
  const last = blocks[blocks.length - 1];
  const mark = last ? last.querySelector('.reasoning-mark') : null;
  const shell = last ? last.querySelector('.reasoning-block-body') : null;
  const body = last ? last.querySelector('.reasoning-body') : null;
  const px = (el) => (el ? Math.round(el.getBoundingClientRect().height) : null);
  return {
    blocks: blocks.length,
    blockHeight: px(last),
    markHeight: px(mark),
    markText: mark ? (mark.textContent || '').trim() : null,
    ariaExpanded: mark ? mark.getAttribute('aria-expanded') : null,
    shellHeight: px(shell),
    bodyHeight: px(body),
    bodyClient: body ? body.clientHeight : null,
    bodyScrollHeight: body ? body.scrollHeight : null,
    bodyScrollTop: body ? Math.round(body.scrollTop) : null,
    bodyDistance: body ? Math.round(body.scrollHeight - body.scrollTop - body.clientHeight) : null,
    bodyOverflow: body ? getComputedStyle(body).overflowY : null,
    transition: shell ? getComputedStyle(shell).transitionDuration : null,
    scrollHeight: scroll ? scroll.scrollHeight : null,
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
          workspace: '/tmp/nini-reasoning-inline',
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
          workspace: '/tmp/nini-reasoning-inline',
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

  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 29;
  const runner = createRunner().expect(EXPECTED_CHECKS);
  const must = async (label, expression, timeout = 15000) => {
    const ok = await page.waitFor(expression, timeout);
    runner.check(label, Boolean(ok), ok ? undefined : 'timeout');
    if (!ok) throw new Error(`step failed: ${label}`);
  };

  await must('连接页渲染', `!!document.querySelector('input[name="token"]')`, 20000);
  await page.evaluate(setterExpression('input[name="baseUrl"]', ''));
  await page.evaluate(setterExpression('input[name="token"]', TOKEN));
  await page.evaluate(clickExpression('button[type="submit"]'));
  await must('进入控制台', `!!document.querySelector('.chat-scroll')`, 25000);
  await must('推理块出现', `!!document.querySelector('.reasoning-block')`, 10000);
  await sleep(400);

  /* A. 收起态：一行 22px，正文 0 */
  const a = await page.evaluate(BOX);
  runner.check('A1 消息里出现推理块', a.blocks >= 1, `blocks=${a.blocks}`);
  runner.check('A2 收起时标记是一行 22px', a.markHeight === 22, `markHeight=${a.markHeight}`);
  runner.check(
    'A3 标记文案显示「推理 1」（标明序号）',
    /^▸ ?推理 1$/.test(a.markText ?? ''),
    JSON.stringify(a.markText),
  );
  runner.check('A4 默认收起 aria-expanded=false', a.ariaExpanded === 'false', a.ariaExpanded);
  runner.check(
    'A5 收起时外层高度 0（正文被裁剪、不占位）',
    a.shellHeight === 0 && a.blockHeight === 22,
    JSON.stringify({ shell: a.shellHeight, block: a.blockHeight }),
  );
  runner.check('A6 收起时块高 = 22', a.blockHeight === 22, `blockHeight=${a.blockHeight}`);

  /* B. 收起态继续流式：列表高度不变 */
  const before = await page.evaluate(BOX);
  for (let index = 0; index < 5; index += 1) {
    service.reason(`\n追加推理段 ${index + 1}：${'推理内容'.repeat(40)}`);
    await sleep(120);
  }
  await sleep(400);
  const after = await page.evaluate(BOX);
  runner.check(
    'B1 收起态推理变长但列表 scrollHeight 不变',
    before.scrollHeight === after.scrollHeight,
    `${before.scrollHeight} → ${after.scrollHeight}`,
  );
  runner.check(
    'B2 正文确实变长了（内容在 DOM 里，只是被裁掉）',
    after.bodyScrollHeight > before.bodyScrollHeight,
    `${before.bodyScrollHeight} → ${after.bodyScrollHeight}`,
  );
  runner.check(
    'B3 收起态块高仍是 22',
    after.blockHeight === 22,
    `blockHeight=${after.blockHeight}`,
  );

  /* C. 点击展开：块高 = 22 + 固定 body */
  const clicked = await page.evaluate(`(() => {
    const marks = [...document.querySelectorAll('.reasoning-mark')];
    const last = marks[marks.length - 1];
    last?.click();
    return Boolean(last);
  })()`);
  runner.check('C1 标记可点击', Boolean(clicked), 'no mark');
  await sleep(300);
  const c = await page.evaluate(BOX);
  runner.check('C2 点击后 aria-expanded=true', c.ariaExpanded === 'true', c.ariaExpanded);
  runner.check(
    'C3 展开体是固定高度（≈6 行 130px）',
    c.bodyHeight >= 120 && c.bodyHeight <= 150,
    `bodyHeight=${c.bodyHeight}`,
  );
  runner.check(
    'C4 块高 = 22 + 展开体',
    c.blockHeight === 22 + c.bodyHeight,
    `block=${c.blockHeight} body=${c.bodyHeight}`,
  );
  runner.check('C5 展开体内部可滚动', c.bodyOverflow === 'auto', c.bodyOverflow);
  runner.check('C6 展开时正文贴底', c.bodyDistance <= 8, `distance=${c.bodyDistance}`);
  const shotOpen = await shot(page, 'reasoning-inline.png');
  runner.check('C7 截图：展开的推理块', Boolean(shotOpen), shotOpen ?? 'capture failed');

  /* D. 展开态继续流式：块高 / 列表高度不变，内部贴底 */
  const openBefore = await page.evaluate(BOX);
  for (let index = 0; index < 5; index += 1) {
    service.reason(`\n展开态追加 ${index + 1}：${'更多推理'.repeat(30)}`);
    await sleep(120);
  }
  await sleep(400);
  const d = await page.evaluate(BOX);
  runner.check(
    'D1 展开态推理变长但块高不变',
    d.blockHeight === openBefore.blockHeight,
    `${openBefore.blockHeight} → ${d.blockHeight}`,
  );
  runner.check(
    'D2 展开态推理变长但列表 scrollHeight 不变',
    d.scrollHeight === openBefore.scrollHeight,
    `${openBefore.scrollHeight} → ${d.scrollHeight}`,
  );
  runner.check('D3 展开态继续贴底', d.bodyDistance <= 8, `distance=${d.bodyDistance}`);

  /* E. 再点收起：块高回到 22 */
  await page.evaluate(`(() => {
    const marks = [...document.querySelectorAll('.reasoning-mark')];
    marks[marks.length - 1]?.click();
    return true;
  })()`);
  await sleep(300);
  const e = await page.evaluate(BOX);
  runner.check('E1 再次点击后 aria-expanded=false', e.ariaExpanded === 'false', e.ariaExpanded);
  runner.check('E2 收起后块高回到 22', e.blockHeight === 22, `blockHeight=${e.blockHeight}`);
  runner.check(
    'E3 收起后展开体不再占位（外层回到 0）',
    e.shellHeight === 0 && e.blockHeight === 22,
    `shell=${e.shellHeight} block=${e.blockHeight}`,
  );

  /* F. 新步骤：新消息里是新的收起块，步序递增 */
  service.nextStep('第 2 步：先确认规则集，再跑一次 lint。');
  await sleep(500);
  const f = await page.evaluate(BOX);
  runner.check('F1 新步骤产生第二个推理块', f.blocks >= 2, `blocks=${f.blocks}`);
  runner.check('F2 新块默认收起', f.ariaExpanded === 'false', f.ariaExpanded);
  runner.check(
    'F3 新块显示「推理 2」（同回合步序递增）',
    /^▸ ?推理 2$/.test(f.markText ?? ''),
    JSON.stringify(f.markText),
  );

  /* G. reduced motion：没有高度过渡 */
  await page.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  await sleep(150);
  const g = await page.evaluate(BOX);
  runner.check('G1 reduced-motion 下没有高度过渡', g.transition === '0s', g.transition);
  await page.send('Emulation.setEmulatedMedia', { features: [] });

  process.exitCode = runner.summary('E2E reasoning inline') === 0 ? 0 : 1;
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
