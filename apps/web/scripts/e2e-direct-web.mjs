#!/usr/bin/env node
/**
 * Direct-mode + mock regression for the web console.
 *
 * The relay work moved `Transport` into the seam `transport.ts` / `http.ts` /
 * `relay.ts` and changed how the store builds a connection, so the old paths
 * need proof that they still work:
 *
 *   A. direct mode — a fake `nini-service` served on the **same origin** as
 *      `dist` (REST + `/ws`, token auth) so `fetch`, `Authorization`,
 *      `?token=`, snapshot bootstrap and `?since=` replay are all exercised;
 *      a page reload must auto-reconnect from `localStorage`.
 *   B. mock mode — `?mock=1` still streams, asks for permission, and applies a
 *      decision, i.e. the zero-backend demo did not regress.
 *
 * Exit code 0 only when every check passes.
 *
 * Usage:
 *   node apps/web/scripts/e2e-direct-web.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-direct-web.mjs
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

const TOKEN = 'e2e-direct-token';
const SESSION_ID = 'ses_direct_e2e';

// ---------------------------------------------------------------------------
// fake direct service: REST + WS on the same origin as the console
// ---------------------------------------------------------------------------

const SESSION = {
  id: SESSION_ID,
  title: 'Direct demo session',
  cwd: '/tmp/nini-direct',
  // A nini-engine session (no `agent`, has a `model`) → the context bar shows
  // the picker; `shortName` is the last path segment, so the trigger reads
  // `deepseek-flash` (matches `/api/info.model`).
  model: 'deepseek-mainland/deepseek-flash',
  status: 'idle',
  created_at: '2026-12-02T00:00:00.000Z',
  updated_at: '2026-12-02T00:00:00.000Z',
};

const MODEL_CATALOGUE = [
  {
    id: 'deepseek-mainland',
    name: 'DeepSeek (mainland)',
    base_url: 'https://example.invalid/deepseek/v1',
    models: [
      {
        id: 'deepseek-flash',
        name: 'DeepSeek Flash',
        context: 1000000,
        output: 384000,
        reasoning: true,
      },
      { id: 'deepseek-pro', name: 'DeepSeek Pro', context: 128000, output: 8192 },
    ],
    has_key: true,
    source: 'manual',
  },
  {
    id: 'glm-mainland',
    name: 'GLM (mainland)',
    base_url: 'https://example.invalid/glm/v1',
    models: [{ id: 'glm-5.3', name: 'GLM 5.3', context: 200000, output: 64000 }],
    has_key: true,
    source: 'opencode',
  },
];

class FakeDirectService {
  constructor() {
    this.seq = 0;
    this.events = [];
    this.requests = [];
    this.wsRequests = [];
    this.sockets = new Set();
    this.modelRef = 'deepseek-mainland/deepseek-flash';
  }

  /** Called by the static server; return true when the request is ours. */
  async handle(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== '/health' && !pathname.startsWith('/api/')) return false;

    const auth = req.headers.authorization || '';
    this.requests.push({ method: req.method, path: pathname, auth });

    if (pathname === '/health') {
      this.json(res, 200, { ok: true, name: 'nini-direct-e2e', version: '0.1.0-direct' });
      return true;
    }
    if (auth !== `Bearer ${TOKEN}`) {
      this.json(res, 401, { code: 'unauthorized', message: 'bad token' });
      return true;
    }

    const body = await this.readBody(req);
    if (req.method === 'GET' && pathname === '/api/info') {
      const [providerId, modelId] = this.modelRef.split('/');
      this.json(res, 200, {
        server_id: 'srv_direct_e2e',
        name: 'nini-direct-e2e',
        version: '0.1.0-direct',
        protocol: 1,
        workspace: '/tmp/nini-direct',
        // T1099: the model control moved out of the top bar into the context
        // bar (below the composer) and only mounts for a nini-engine session
        // that declares `sessions.model`; the project chip needs both
        // `projects.list` (the label) and `projects.select` (the chip). Without
        // these the console renders exactly as before but hides both controls.
        capabilities: [
          'files',
          'pty',
          'providers',
          'sessions.model',
          'projects.list',
          'projects.select',
        ],
        model: modelId,
        model_source: 'file',
        provider_id: providerId,
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/providers') {
      this.json(res, 200, { default: this.modelRef, providers: MODEL_CATALOGUE });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/models') {
      const items = MODEL_CATALOGUE.flatMap((provider) =>
        provider.models.map((model) => ({
          ref: `${provider.id}/${model.id}`,
          provider: provider.id,
          name: model.name,
          context: model.context ?? null,
          output: model.output ?? null,
          reasoning: Boolean(model.reasoning),
          current: `${provider.id}/${model.id}` === this.modelRef,
        })),
      );
      this.json(res, 200, items);
      return true;
    }
    if (req.method === 'PUT' && pathname === '/api/providers/default') {
      const ref = String(body?.model ?? '').trim();
      const provider = MODEL_CATALOGUE.find((item) => ref.startsWith(`${item.id}/`));
      const model = provider?.models.find((item) => `${provider.id}/${item.id}` === ref);
      if (!provider || !model) {
        this.json(res, 422, { code: 'provider_not_found', message: `no provider for ${ref}` });
        return true;
      }
      this.modelRef = ref;
      this.json(res, 200, {
        ok: true,
        default: ref,
        model: model.id,
        model_source: 'file',
        provider_id: provider.id,
      });
      return true;
    }
    // §35.5: the open conversation switches its model with
    // `PATCH /api/sessions/{id}`; the acknowledgement is the session dump.
    if (req.method === 'PATCH' && pathname === `/api/sessions/${SESSION_ID}`) {
      const ref = String(body?.model ?? '').trim();
      if (!MODEL_CATALOGUE.some((item) => ref.startsWith(`${item.id}/`))) {
        this.json(res, 422, { code: 'model_not_found', message: `no model for ${ref}` });
        return true;
      }
      this.modelRef = ref;
      SESSION.model = ref;
      this.json(res, 200, { session: { ...SESSION, updated_at: new Date().toISOString() } });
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
      this.json(res, 200, { message_id: 'msg_u' });
      setTimeout(() => this.runTurn(String(body?.text ?? '')), 20);
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/permissions/req_1') {
      this.json(res, 200, {});
      setTimeout(() => this.resolvePermission(body?.decision === 'deny' ? 'deny' : 'allow'), 20);
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/tree') {
      this.json(res, 200, {
        path: '.',
        children: [{ name: 'README.md', path: 'README.md', type: 'file', size: 12 }],
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/content') {
      this.json(res, 200, { path: 'README.md', content: '# direct demo\n', hash: 'hash_readme' });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/diff') {
      this.json(res, 200, { path: 'README.md', diff: '' });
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
      const token = url.searchParams.get('token') || '';
      this.wsRequests.push({ since, token });
      if (token !== TOKEN) {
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
        else if (message.type === 'pong') return;
      });
      this.send(
        socket,
        this.envelope(
          'server.hello',
          null,
          {
            server_id: 'srv_direct_e2e',
            name: 'nini-direct-e2e',
            version: '0.1.0-direct',
            protocol: 1,
            workspace: '/tmp/nini-direct',
          },
          0,
        ),
      );
      for (const event of this.events) {
        if (event.seq > since) this.send(socket, event);
      }
    });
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

  envelope(type, session, data, seq) {
    return { v: 1, seq, ts: new Date().toISOString(), type, session, data };
  }

  send(socket, message) {
    if (socket.readyState !== WS.OPEN) return;
    try {
      socket.send(JSON.stringify(message));
    } catch {
      /* ignore */
    }
  }

  emit(type, data) {
    this.seq += 1;
    const event = this.envelope(type, SESSION_ID, data, this.seq);
    this.events.push(event);
    for (const socket of this.sockets) this.send(socket, event);
    return event;
  }

  runTurn(text) {
    const now = new Date().toISOString();
    this.emit('session.updated', { session: { ...SESSION, status: 'running', updated_at: now } });
    this.emit('turn.started', { message_id: 'msg_u' });
    this.emit('message.created', {
      message: { id: 'msg_u', session: SESSION_ID, role: 'user', created_at: now },
    });
    this.emit('part.updated', {
      message_id: 'msg_u',
      part: { id: 'prt_u', message_id: 'msg_u', type: 'text', text },
    });
    this.emit('message.created', {
      message: {
        id: 'msg_a',
        session: SESSION_ID,
        role: 'assistant',
        created_at: now,
        status: 'streaming',
      },
    });
    this.emit('part.delta', {
      message_id: 'msg_a',
      part_id: 'prt_a',
      delta: '准备删除 3 个临时文件，需要你的批准。',
    });
    this.emit('permission.requested', {
      request: {
        id: 'req_1',
        session: SESSION_ID,
        message_id: 'msg_a',
        tool: 'bash',
        title: '删除 /tmp/nini-direct 下的临时文件？',
        payload: { command: 'rm -rf /tmp/nini-direct/*.tmp' },
        created_at: now,
      },
    });
  }

  resolvePermission(decision) {
    this.emit('permission.resolved', { request_id: 'req_1', decision, by: 'web' });
    this.emit('part.delta', {
      message_id: 'msg_a',
      part_id: 'prt_a',
      delta: '已按授权删除 3 个临时文件。',
    });
    this.emit('message.completed', {
      message_id: 'msg_a',
      usage: { input_tokens: 21, output_tokens: 13 },
    });
    this.emit('session.updated', {
      session: { ...SESSION, status: 'idle', updated_at: new Date().toISOString() },
    });
    // T1381 / §29: turn end is `turn.finished`, not `message.completed`.
    this.emit('turn.finished', { message_id: 'msg_a', reason: 'completed' });
  }

  /**
   * Contract §21: a request nobody answers is denied by the *system*, not by a
   * client. Drives the real reducer so the console's record wording is checked.
   */
  emitTimeoutPermission() {
    const now = new Date().toISOString();
    this.emit('permission.requested', {
      request: {
        id: 'req_timeout',
        session: SESSION_ID,
        message_id: 'msg_a',
        tool: 'bash',
        title: '清理 /tmp/nini-direct/cache',
        payload: { command: 'rm -rf /tmp/nini-direct/cache' },
        created_at: now,
      },
    });
    setTimeout(() => {
      this.emit('permission.resolved', {
        request_id: 'req_timeout',
        decision: 'deny',
        by: 'system',
        reason: 'timeout',
      });
    }, 400);
  }
}

// ---------------------------------------------------------------------------
// scenarios
// ---------------------------------------------------------------------------

async function runDirectScenario({ runner, page, service, webBase }) {
  const { evaluate, waitFor } = page;
  const must = makeMust(runner, waitFor);

  await must('连接页渲染', `!!document.querySelector('.mode-switch')`);
  runner.check(
    '默认是直连模式（有 Service 地址与 Token）',
    await evaluate(
      `!!document.querySelector('input[name="baseUrl"]') && !!document.querySelector('input[name="token"]')`,
    ),
  );

  // Same-origin: leave the URL empty so fetch('/api/…') hits this server.
  await evaluate(setterExpression('input[name="baseUrl"]', ''));
  await evaluate(setterExpression('input[name="token"]', TOKEN));
  await evaluate(clickExpression('button[type="submit"]'));

  await must('直连握手后进入控制台', `!!document.querySelector('.topbar')`, 20000);
  // The workspace is no longer echoed in the top bar: the open session names it
  // in the context bar's project chip (`nini-direct` = basename of the session
  // cwd, which the file panel uses as its tree root).
  const projectChip = await evaluate(
    `document.querySelector('[data-testid="context-project"]')?.textContent ?? ''`,
  );
  runner.check(
    '上下文栏项目 chip 显示服务端 workspace（nini-direct）',
    projectChip.includes('nini-direct'),
    JSON.stringify(projectChip),
  );
  const triggerLabel = await evaluate(`document.querySelector('.model-trigger-name')?.textContent`);
  runner.check('顶栏模型按钮显示当前模型', triggerLabel === 'deepseek-flash', String(triggerLabel));
  await evaluate(clickExpression('.model-trigger'));
  await must(
    '模型面板打开并按 provider 分组',
    `document.querySelectorAll('.model-pop .model-group').length === 2`,
  );
  const checked = await evaluate(
    `document.querySelector('.model-row.is-current .model-check')?.textContent ?? null`,
  );
  runner.check('当前模型打勾', checked === '✓', String(checked));
  await evaluate(setterExpression('.model-search', 'glm'));
  await must(
    '搜索过滤只剩 GLM',
    `document.querySelectorAll('.model-pop .model-row').length === 1 && document.querySelector('.model-row-id')?.textContent === 'glm-5.3'`,
  );
  await evaluate(clickExpression('.model-row'));
  await must(
    '选择后顶栏立即更新',
    `document.querySelector('.model-trigger-name')?.textContent === 'glm-5.3'`,
    10000,
  );
  runner.check(
    '切换走 PATCH /api/sessions/{id}（会话级，§35.5）',
    service.requests.some(
      (item) => item.method === 'PATCH' && item.path === `/api/sessions/${SESSION_ID}`,
    ),
  );
  await evaluate(clickExpression('.model-trigger'));
  await must('模型面板可再次打开', `!!document.querySelector('.model-pop')`);
  await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
  await must('Esc 关闭模型面板', `!document.querySelector('.model-pop')`);
  runner.check(
    '没有中继标记（直连模式）',
    (await evaluate(`!document.querySelector('.badge-relay')`)) === true,
  );
  await must('会话列表加载', `document.body.textContent.includes('Direct demo session')`);

  runner.check(
    'REST 请求都带了 Authorization: Bearer token',
    service.requests.filter((item) => item.path.startsWith('/api/')).length >= 3 &&
      service.requests
        .filter((item) => item.path.startsWith('/api/'))
        .every((item) => item.auth === `Bearer ${TOKEN}`),
    JSON.stringify(service.requests.slice(0, 6)),
  );
  runner.check(
    'WS 握手带 token 且首连 since=0',
    service.wsRequests[0]?.token === TOKEN && service.wsRequests[0]?.since === 0,
    JSON.stringify(service.wsRequests[0]),
  );

  await evaluate(setterExpression('.composer textarea', '请删除 /tmp/nini-direct 下的临时文件'));
  await must('发送按钮可用', `!document.querySelector('.composer-actions .btn.primary')?.disabled`);
  await evaluate(clickExpression('.composer-actions .btn.primary'));
  await must(
    'prompt 经 REST 发出并渲染用户消息',
    `document.body.textContent.includes('请删除 /tmp/nini-direct')`,
  );
  // The user row paints optimistically, so `requests` can lag the render by a
  // tick: converge (bounded) on the POST actually being on the wire, then assert
  // with the request log as evidence.
  let promptPosted = false;
  for (let attempt = 0; attempt < 80 && !promptPosted; attempt += 1) {
    promptPosted = service.requests.some(
      (item) => item.method === 'POST' && item.path === `/api/sessions/${SESSION_ID}/prompt`,
    );
    if (!promptPosted) await sleep(25);
  }
  runner.check(
    'prompt 以 REST POST 发出',
    promptPosted,
    JSON.stringify(service.requests.slice(-8).map((item) => `${item.method} ${item.path}`)),
  );

  await must('收到权限请求并弹窗', `!!document.querySelector('.modal-actions .btn.primary')`);
  runner.check(
    '权限弹窗内容正确',
    (await evaluate(`document.querySelector('.modal')?.textContent || ''`)).includes('删除'),
  );
  await evaluate(clickExpression('.modal-actions .btn.primary'));
  await must('允许后弹窗关闭', `!document.querySelector('.modal-backdrop')`);
  await must(
    '审批后继续流式输出',
    `document.body.textContent.includes('已按授权删除 3 个临时文件。')`,
  );

  // Contract §21: an unanswered request is denied by the system. The record must
  // read 「系统超时拒绝」 and must not pretend the cli approved it.
  service.emitTimeoutPermission();
  await must('超时请求弹窗出现', `!!document.querySelector('.modal-actions .btn.primary')`);
  await must('系统超时后弹窗自动关闭', `!document.querySelector('.modal-backdrop')`, 15000);
  runner.check(
    '超时记录显示「系统超时拒绝」',
    (await evaluate(`document.querySelector('.toasts')?.textContent || ''`)).includes(
      '系统超时拒绝',
    ),
  );
  runner.check(
    '超时不再记成 cli 审批',
    !(await evaluate(`document.querySelector('.toasts')?.textContent || ''`)).includes('已由 cli'),
  );

  const seqBefore = Number(
    (await evaluate(`document.querySelector('.pill-seq')?.textContent || '0'`)).replace(/\D+/g, ''),
  );
  runner.check('lastSeq 推进', seqBefore > 0, `seq=${seqBefore}`);

  // Reload: the saved direct config must auto-connect, and the new WS must
  // resume from the snapshot's last_seq.
  const wsCountBefore = service.wsRequests.length;
  await evaluate(`window.location.reload()`);
  await sleep(500);
  await must(
    '刷新后自动重连（localStorage 配置生效）',
    `!!document.querySelector('.topbar')`,
    20000,
  );
  const reloaded = await (async () => {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (service.wsRequests.length > wsCountBefore) return service.wsRequests.at(-1);
      await sleep(100);
    }
    return null;
  })();
  // Resume from the *durable* cursor, not from the applied seq: the local layer
  // flushes through a write-behind batch (`persisted_seq`), so a reload right
  // after the last frame may announce a `since` a batch behind `last_seq`. The
  // service replays everything after `since`, and the console dedupes by seq, so
  // `since <= lastSeq` is the correct contract — a gap (`since > lastSeq`) or a
  // blind full replay (`since === 0`) after a durable cursor exists are the bugs.
  runner.check(
    '重连 WS 以 durable cursor 补发（since ≤ last_seq，不跳事件）',
    Boolean(reloaded) && reloaded.since >= 0 && reloaded.since <= seqBefore,
    `ws=${JSON.stringify(reloaded)} lastSeq=${seqBefore}`,
  );
  // The replay that follows must be applied at most once: an event already in
  // the transcript cannot push the cursor past what the service actually sent.
  await sleep(800);
  const seqAfterReplay = Number(
    (await evaluate(`document.querySelector('.pill-seq')?.textContent || '0'`)).replace(/\D+/g, ''),
  );
  runner.check(
    '补发的事件不会二次应用（seq 不回退也不虚增）',
    seqAfterReplay === seqBefore,
    `seq=${seqAfterReplay} before=${seqBefore}`,
  );
  void webBase;
}

async function runMockScenario({ runner, page }) {
  const { evaluate, waitFor } = page;
  const must = makeMust(runner, waitFor);

  await must('mock 模式进入控制台', `!!document.querySelector('.topbar')`, 20000);
  runner.check(
    '顶栏有 mock 标记',
    (await evaluate(`!!document.querySelector('.topbar .badge')`)) === true &&
      (await evaluate(`document.querySelector('.topbar .badge')?.textContent || ''`)).includes(
        'mock',
      ),
  );
  await must('mock 会话列表渲染', `document.body.textContent.includes('重构 app 路由分发')`);

  await evaluate(setterExpression('.composer textarea', '请删除 tmp/build.log'));
  await must(
    'mock 发送按钮可用',
    `!document.querySelector('.composer-actions .btn.primary')?.disabled`,
  );
  await evaluate(clickExpression('.composer-actions .btn.primary'));

  await must('mock 权限弹窗出现', `!!document.querySelector('.modal-actions .btn.primary')`, 15000);
  runner.check(
    'mock 权限弹窗展示删除工具',
    (await evaluate(`document.querySelector('.modal')?.textContent || ''`)).includes(
      '删除文件 tmp/build.log',
    ),
  );
  await evaluate(clickExpression('.modal-actions .btn.primary'));
  await must('mock 允许后弹窗关闭', `!document.querySelector('.modal-backdrop')`);
  await must(
    'mock 允许后继续输出（已按授权删除）',
    `document.body.textContent.includes('已按授权删除')`,
    15000,
  );
  runner.check(
    'mock 审批人记录可见',
    await evaluate(
      `document.querySelector('.toasts')?.textContent.includes('权限「删除文件 tmp/build.log」web 允许') === true`,
    ),
  );
}

// ---------------------------------------------------------------------------
// orchestration
// ---------------------------------------------------------------------------

async function main() {
  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 40;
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
    state.service = new FakeDirectService();
    state.staticServer = await startStaticServer({
      port: webPort,
      distDir: DIST,
      handleRequest: (req, res, url) => state.service.handle(req, res, url),
    });
    state.service.attachWebSocket(state.staticServer);
    log(`· fake direct service + web on ${webBase}`);

    state.chrome = await startChrome();
    state.cdp = await connectCdp(state.chrome.wsUrl);
    log(`· chrome headless on :${state.chrome.port}`);

    const directPage = await openPage(state.cdp, `${webBase}/connect`);
    try {
      await runDirectScenario({ runner, page: directPage, service: state.service, webBase });
    } catch (error) {
      await captureFailure(state.cdp, directPage.sessionId);
      if (!(error instanceof Error && /step failed/.test(error.message))) {
        runner.check(
          '直连场景执行无异常',
          false,
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    const mockPage = await openPage(state.cdp, `${webBase}/?mock=1`);
    try {
      await runMockScenario({ runner, page: mockPage });
    } catch (error) {
      await captureFailure(state.cdp, mockPage.sessionId);
      if (!(error instanceof Error && /step failed/.test(error.message))) {
        runner.check(
          'mock 场景执行无异常',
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

  const failed = runner.summary('E2E direct + mock web');
  process.exit(failed === 0 && runner.results.length > 0 ? 0 : 1);
}

void main();
