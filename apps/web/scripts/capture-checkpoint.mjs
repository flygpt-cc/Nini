#!/usr/bin/env node
/**
 * Turn checkpoints + auto-continue (contract §34) — real browser, real DOM.
 *
 *   node apps/web/scripts/capture-checkpoint.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/capture-checkpoint.mjs   # reuse dist/
 *
 * A checkpoint is **not** a turn boundary: the engine continues the same turn, so
 * the console must not add a message, a part or a request. This driver mounts the
 * console against a same-origin fake service that speaks the frozen §34 frames
 * and pins the whole client path:
 *
 *   A. 老服务 / 没有事件：转录里没有 checkpoint 行，也没有「继续」提示条；
 *   B. `turn.checkpoint` → 对应 message_id **之后**多出一行很轻的标记
 *      （`↳ 已自动继续 ×N`，11.5px、比正文淡），消息条数不变（不算一条消息）；
 *   C. 落在折叠工具段里的 checkpoint → 标记跟在工具段之后，段内不出现消息头；
 *   D. `turn.finished{reason:checkpoint_exhausted}` → 转录底部出现提示条
 *      `本回合已自动继续 3 次（共 96 步），达到上限。… · [继续]`，且没有自动发送；
 *      `0.3.1` 的 `budget_hit` 分支各自成句：token 预算（千分位）/ 单回合时间预算
 *      （整分钟），`attempt = 0` 绝不出现「已自动继续 0 次」；
 *   E. 点「继续」→ POST prompt（text=继续），body **不带** continuation
 *      （UI 标记不上线路），提示条立即收起；
 *   F. 快照 + 截图（低视觉重量可以直接看图）。
 *
 * Outputs `apps/web/screenshots/`:
 *   checkpoint-marker.png
 *   checkpoint-exhausted.png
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
const OUT = screenshots(WEB_DIR);

const TOKEN = 'e2e-checkpoint-token';
const SESSION_ID = 'ses_ckpt_demo';

const SESSION = {
  id: SESSION_ID,
  title: '分包图与构建缓存',
  cwd: '/Users/example/demo/nini-app',
  model: 'deepseek-mainland/deepseek-flash',
  status: 'idle',
  created_at: '2026-12-04T09:58:00.000Z',
  updated_at: '2026-12-04T10:00:00.000Z',
};

const at = (seconds) => new Date(Date.UTC(2026, 11, 4, 10, 0, seconds)).toISOString();

const MESSAGES = [
  {
    id: 'msg_user1',
    session: SESSION_ID,
    role: 'user',
    created_at: at(0),
    parts: [
      {
        id: 'prt_u1',
        type: 'text',
        text: '把 build 的分包图整出来，顺便看看缓存为什么一直失效；不要改依赖版本。',
      },
    ],
  },
  {
    id: 'msg_a1',
    session: SESSION_ID,
    role: 'assistant',
    created_at: at(2),
    status: 'completed',
    usage: { input_tokens: 812, output_tokens: 214 },
    parts: [
      {
        id: 'prt_a1',
        type: 'text',
        text: '先从 `vite.config.ts` 的 `manualChunks` 和 `rollupOptions` 入手，把分包现状读出来。',
      },
    ],
  },
  // 工具段：tool-only 消息，会被折叠成 `⚙ N 次工具调用`（checkpoint C 落在段内）。
  {
    id: 'msg_t1',
    session: SESSION_ID,
    role: 'assistant',
    created_at: at(20),
    status: 'completed',
    parts: [
      { id: 'prt_t1r', type: 'reasoning', text: '先跑一次 build，看产物目录。' },
      {
        id: 'prt_t1',
        type: 'tool',
        tool: 'shell',
        state: {
          status: 'done',
          input: { command: 'pnpm -C apps/web build' },
          output: 'dist/assets/app-8f21c4.js  412.31 kB',
          duration_ms: 8140,
        },
      },
    ],
  },
  {
    id: 'msg_t2',
    session: SESSION_ID,
    role: 'assistant',
    created_at: at(34),
    status: 'completed',
    parts: [
      {
        id: 'prt_t2',
        type: 'tool',
        tool: 'read_file',
        state: {
          status: 'done',
          input: { path: 'vite.config.ts' },
          output:
            'export default defineConfig({ build: { rollupOptions: { output: { manualChunks } } } })',
          duration_ms: 11,
        },
      },
    ],
  },
  {
    id: 'msg_a2',
    session: SESSION_ID,
    role: 'assistant',
    created_at: at(42),
    status: 'completed',
    usage: { input_tokens: 9_120, output_tokens: 412 },
    parts: [
      {
        id: 'prt_a2',
        type: 'text',
        text:
          '第一段结论：主包 412 kB 里 `markdown` 与 `xterm` 占了 61%，两者都可以按需加载；' +
          '缓存失效是 `manualChunks` 把文件 hash 依赖的模块打进了静态 chunk。',
      },
    ],
  },
];

/** Fake §34 service: REST + WS, same shapes the real engine uses. */
class FakeCheckpointService {
  constructor() {
    this.seq = 0;
    this.events = [];
    this.sockets = new Set();
    this.prompts = [];
    this.snapshotCalls = 0;
    this.messageCalls = 0;
  }

  envelope(type, data, seq = undefined) {
    this.seq = seq ?? this.seq + 1;
    return {
      v: 1,
      seq: this.seq,
      ts: new Date().toISOString(),
      type,
      session: SESSION_ID,
      data,
    };
  }

  emit(type, data) {
    const event = this.envelope(type, data);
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
          { server_id: 'srv_ckpt', name: 'nini-ckpt', protocol: 1, workspace: SESSION.cwd },
          0,
        ),
      );
      for (const event of this.events) if (event.seq > since) this.send(socket, event);
    });
  }

  async readJson(req) {
    const raw = await new Promise((resolve) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => resolve(Buffer.concat(chunks)));
    });
    if (!raw || raw.length === 0) return {};
    try {
      return JSON.parse(raw.toString('utf8'));
    } catch {
      return {};
    }
  }

  json(res, status, payload) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  }

  async handle(req, res, url) {
    if (!url.pathname.startsWith('/api/')) return false;
    const pathname = url.pathname;

    if (req.method === 'GET' && pathname === '/api/info') {
      this.json(res, 200, {
        server_id: 'srv_ckpt',
        name: 'nini-ckpt',
        version: '0.1.0-ckpt',
        protocol: 1,
        workspace: SESSION.cwd,
        capabilities: ['files'],
        model: SESSION.model,
        model_source: 'file',
        provider_id: 'deepseek-mainland',
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/providers') {
      this.json(res, 200, { default: SESSION.model, providers: {} });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/providers/presets') {
      this.json(res, 200, { presets: [] });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/models') {
      this.json(res, 200, []);
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/sessions') {
      this.json(res, 200, { items: [SESSION] });
      return true;
    }
    if (req.method === 'GET' && pathname === `/api/sessions/${SESSION_ID}/snapshot`) {
      this.snapshotCalls += 1;
      this.json(res, 200, {
        session: SESSION,
        messages: MESSAGES,
        parts: MESSAGES.flatMap((message) =>
          (message.parts ?? []).map((part) => ({ ...part, message_id: message.id })),
        ),
        last_seq: this.seq,
        has_more: false,
        oldest_seq: null,
      });
      return true;
    }
    if (req.method === 'GET' && pathname === `/api/sessions/${SESSION_ID}/messages`) {
      this.messageCalls += 1;
      this.json(res, 200, { items: [], has_more: false, oldest_seq: null });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/tree') {
      this.json(res, 200, { path: '.', depth: 2, children: [] });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/activity') {
      this.json(res, 200, { ptys: [] });
      return true;
    }
    if (req.method === 'POST' && pathname === `/api/sessions/${SESSION_ID}/prompt`) {
      const body = await this.readJson(req);
      this.prompts.push(body);
      // The real engine answers 200 + a turn; the console clears the banner on
      // `turn.started` (and optimistically on the click).
      const user = {
        id: 'msg_continue',
        session: SESSION_ID,
        role: 'user',
        created_at: new Date().toISOString(),
      };
      this.emit('message.created', { message: user });
      this.emit('part.updated', {
        message_id: user.id,
        part: { id: 'prt_continue', message_id: user.id, type: 'text', text: String(body.text) },
      });
      this.emit('turn.started', { message_id: user.id, started_at: user.created_at });
      this.json(res, 200, { message_id: user.id });
      return true;
    }

    this.json(res, 404, { code: 'not_found', message: `no route ${req.method} ${pathname}` });
    return true;
  }
}

async function shoot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  await mkdir(OUT, { recursive: true });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}`);
  return file;
}

const MARK = `document.querySelectorAll('.checkpoint-mark')`;
const BANNER = `document.querySelector('.checkpoint-turn')`;
const MSG_ROWS = `document.querySelectorAll('.msg').length`;

const main = async () => {
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
  await mkdir(OUT, { recursive: true });

  const service = new FakeCheckpointService();
  const runner = createRunner();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = await startStaticServer({
    port,
    distDir: DIST,
    handleRequest: (req, res, url) => service.handle(req, res, url),
  });
  service.attachWebSocket(server);
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);
  let page;

  try {
    /* ------------------------------------------------- connect, dark frame */
    page = await openPage(cdp, `${base}/connect`);
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await page.evaluate(`localStorage.setItem('nini.theme', 'dark')`);
    await page.send('Page.reload');
    await sleep(300);

    const { evaluate, waitFor } = page;
    const must = makeMust(runner, waitFor);

    await must('连接页渲染', `!!document.querySelector('.mode-switch')`, 15000);
    await evaluate(setterExpression('input[name="baseUrl"]', ''));
    await evaluate(setterExpression('input[name="token"]', TOKEN));
    await evaluate(clickExpression('button[type="submit"]'));
    await must('进入控制台', `!!document.querySelector('.topbar')`, 25000);
    await must(
      '快照加载出转录',
      `document.querySelectorAll('.msg').length >= 3 && document.body.textContent.includes('分包图')`,
      25000,
    );
    // Full-width transcript: close the session-scoped 文件 panel (starts open).
    await evaluate(`document.querySelector('[data-panel-tab].is-active')?.click() ?? null`);
    await sleep(300);

    /* ------------------------------------- A. old service: nothing renders */
    const rowsBefore = await evaluate(MSG_ROWS);
    runner.check('A1 没有 §34 事件时没有标记行', (await evaluate(`${MARK}.length`)) === 0);
    runner.check('A2 没有 §34 事件时没有提示条', (await evaluate(`!${BANNER}`)) === true);

    /* ----------------------- B. checkpoint after a message row, no new row */
    service.emit('turn.checkpoint', {
      message_id: 'msg_a2',
      step: 32,
      attempt: 1,
      max_auto_continues: 3,
      auto: true,
      tokens_used: 82_000,
      elapsed_ms: 540_000,
    });
    await must('B1 标记行出现', `${MARK}.length === 1`, 10000);

    const marker = await evaluate(`(() => {
      const el = document.querySelector('.checkpoint-mark');
      const host = el.parentElement;
      const previous = el.previousElementSibling;
      const text = el.textContent;
      const style = getComputedStyle(el);
      const body = document.querySelector('.msg-assistant .msg-body > *');
      return {
        text,
        previousId: previous?.dataset?.messageId ?? null,
        previousClass: previous?.className ?? null,
        previousHasHead: Boolean(previous?.classList?.contains('msg')),
        fontSize: style.fontSize,
        color: style.color,
        nextIsPolicy: Boolean(el.nextElementSibling?.classList?.contains('policy-summary')),
        hostClass: host?.className ?? null,
        bodyColor: body ? getComputedStyle(body).color : null,
        attempts: el.dataset.checkpointAttempt,
        marks: el.dataset.checkpointMark,
      };
    })()`);

    // The gap between `↳` and the copy is CSS (`gap: 5px`), not a text node.
    runner.check(
      'B2 标记文案「↳ 已自动继续 ×1」',
      marker.text.startsWith('↳') && marker.text.includes('已自动继续 ×1'),
      marker.text,
    );
    runner.check(
      'B3 标记紧跟在对应消息之后',
      marker.previousId === 'msg_a2',
      JSON.stringify(marker),
    );
    runner.check(
      'B4 标记不是一条消息（行数不变）',
      (await evaluate(MSG_ROWS)) === rowsBefore,
      `before=${rowsBefore}`,
    );
    runner.check(
      'B5 标记很轻：11.5px 且比正文淡',
      marker.fontSize === '11.5px' && marker.color !== marker.bodyColor,
      JSON.stringify({ fontSize: marker.fontSize, color: marker.color, body: marker.bodyColor }),
    );
    runner.check(
      'B6 标记挂在滚动容器里，不是 msg 内',
      marker.hostClass === 'chat-scroll-flow',
      marker.hostClass,
    );
    runner.check(
      'B7 data 属性能回查次数',
      marker.attempts === '1' && marker.marks === '1',
      JSON.stringify(marker),
    );

    /* ----------------- C. a checkpoint inside a folded tool run, ^2 total */
    service.emit('turn.checkpoint', {
      message_id: 'msg_t1',
      step: 64,
      attempt: 2,
      max_auto_continues: 3,
      auto: true,
      tokens_used: 164_000,
      elapsed_ms: 900_000,
    });
    await must('C1 工具段后的标记出现', `${MARK}.length === 2`, 10000);

    const runMark = await evaluate(`(() => {
      const marks = [...document.querySelectorAll('.checkpoint-mark')];
      const toolMark = marks.find((el) => el.dataset.checkpointAttempt === '2');
      const previous = toolMark?.previousElementSibling;
      return {
        text: toolMark?.textContent?.trim(),
        previousClass: previous?.className ?? null,
        previousIsRun: Boolean(previous?.hasAttribute?.('data-tool-run')),
        headsInsideRun: document.querySelectorAll('.tool-run .msg-head').length,
        runLabel: previous?.querySelector?.('.tool-run-label')?.textContent ?? null,
      };
    })()`);
    runner.check(
      'C2 段内 checkpoint 的标记跟在工具段之后',
      runMark.previousIsRun,
      JSON.stringify(runMark),
    );
    runner.check(
      'C3 文案累计到 ×2',
      Boolean(runMark.text?.startsWith('↳')) && Boolean(runMark.text?.includes('已自动继续 ×2')),
      String(runMark.text),
    );
    runner.check(
      'C4 工具段里仍然没有消息头（R1/R2 不回归）',
      runMark.headsInsideRun === 0,
      JSON.stringify(runMark),
    );

    await shoot(page, 'checkpoint-marker.png');

    /* --------------------------- D. checkpoint_exhausted → banner, no send */
    service.emit('turn.finished', {
      message_id: 'msg_a2',
      reason: 'checkpoint_exhausted',
      duration_ms: 1_140_000,
      steps: 96,
      checkpoints: 3,
    });
    await must('D1 提示条出现', `!!${BANNER}`, 10000);

    const banner = await evaluate(`(() => {
      const el = document.querySelector('.checkpoint-turn');
      const text = el?.textContent ?? '';
      const button = el?.querySelector('[data-checkpoint-continue]');
      const scroll = document.querySelector('.chat-scroll');
      return {
        text,
        buttonText: button?.textContent ?? null,
        disabled: button?.disabled ?? null,
        afterScroll: el?.previousElementSibling === scroll,
        beforeComposer: Boolean(el?.nextElementSibling?.className?.includes('queue') || el?.nextElementSibling?.className?.includes('composer')),
      };
    })()`);

    runner.check(
      'D2 文案「本回合已自动继续 3 次（共 96 步），达到上限」',
      banner.text.includes('本回合已自动继续 3 次（共 96 步），达到上限'),
      banner.text,
    );
    runner.check('D3 动作是「继续」', banner.buttonText === '继续', String(banner.buttonText));
    runner.check(
      'D4 提示条在转录底部（滚动区之后、输入框之前）',
      banner.afterScroll && banner.beforeComposer,
      JSON.stringify(banner),
    );
    runner.check('D5 没有自动发送', service.prompts.length === 0, JSON.stringify(service.prompts));
    runner.check(
      'D6 回合结束时按钮可用（会话已 idle）',
      banner.disabled === false,
      String(banner.disabled),
    );

    await shoot(page, 'checkpoint-exhausted.png');

    /* ---------------- D-budget. 0.3.1: the bar names the budget that fired */
    service.emit('turn.finished', {
      message_id: 'msg_a2',
      reason: 'checkpoint_exhausted',
      steps: 18,
      iterations: 32,
      checkpoints: 0,
      budget_hit: 'tokens',
      tokens_used: 402113,
      budget: 400000,
    });
    await must(
      'D7 token 预算提示条出现',
      `(${BANNER}?.textContent ?? '').includes('token 预算（402,113/400,000）')`,
      10000,
    );
    const tokenBanner = await evaluate(`${BANNER}?.textContent ?? ''`);
    runner.check(
      'D8 token 预算：千分位 + 不说「已自动继续 0 次」',
      tokenBanner.includes('本回合共 18 步，达到 token 预算（402,113/400,000）') &&
        !tokenBanner.includes('自动继续 0 次'),
      String(tokenBanner),
    );
    await shoot(page, 'checkpoint-budget-token.png');

    service.emit('turn.finished', {
      message_id: 'msg_a2',
      reason: 'checkpoint_exhausted',
      steps: 18,
      checkpoints: 0,
      budget_hit: 'seconds',
      budget: 1800,
    });
    await must(
      'D9 时间预算提示条出现',
      `(${BANNER}?.textContent ?? '').includes('单回合时间预算（30 分钟）')`,
      10000,
    );
    const secondsBanner = await evaluate(`${BANNER}?.textContent ?? ''`);
    runner.check(
      'D10 时间预算：1800 s → 30 分钟',
      secondsBanner.includes('达到单回合时间预算（30 分钟）'),
      String(secondsBanner),
    );
    await shoot(page, 'checkpoint-budget-seconds.png');

    /* ------------------------------- E. click 继续 → prompt, banner closes */
    await evaluate(clickExpression('[data-checkpoint-continue]'));
    await must('E1 提示条立即收起', `!${BANNER}`, 10000);

    {
      const deadline = Date.now() + 8000;
      while (service.prompts.length === 0 && Date.now() < deadline) await sleep(100);
    }
    runner.check(
      'E2 prompt 打到服务端',
      service.prompts.length === 1,
      JSON.stringify(service.prompts),
    );
    const body = service.prompts[0];
    runner.check(
      'E3 只发了一条「继续」',
      service.prompts.length === 1 && body?.text === '继续',
      JSON.stringify(service.prompts),
    );
    runner.check(
      'E4 continuation 只是 UI 标记，不上线路',
      body !== undefined && !('continuation' in body),
      JSON.stringify(body),
    );
    runner.check(
      'E5 body 仍是冻结的 prompt 形状（queue:true + client_request_id）',
      body?.queue === true && typeof body?.client_request_id === 'string',
      JSON.stringify(body),
    );
    runner.check(
      'E6 标记在续跑后保留（不是消息，不会被重绘掉）',
      (await evaluate(`${MARK}.length`)) === 2,
    );
    runner.check(
      'E7 新回合的用户消息进来了',
      (await evaluate(`document.body.textContent.includes('继续')`)) === true,
    );

    /* ------------------------------------------------------- report + exit */
    await sleep(200);
    const failed = runner.summary('checkpoint §34');
    if (failed > 0) {
      await captureFailure(cdp, page.sessionId);
      process.exitCode = 1;
    }
  } finally {
    await stopChrome(chrome).catch(() => {});
    await new Promise((resolve) => server.close(resolve));
  }
};

main().catch(async (error) => {
  log(`FAIL  驱动异常：${error.message}`);
  process.exitCode = 1;
});
