#!/usr/bin/env node
/**
 * Real-chain end-to-end check for the web console.
 *
 * Unlike `e2e-direct-web.mjs` / `e2e-relay-web.mjs` (which keep their fake
 * services exactly as they are), this script talks to the **real** stack:
 *
 *   A. direct  — real `nini_service` (nini_core runtime, sqlite) + real write
 *      tool + real permission handshake + real file API + real PTY.
 *   B. relay   — real `nini_relay` + the same real service dialling out; every
 *      REST call degrades to a WS `rpc` frame (contract v1.2 §15).
 *
 * The only fake part is the *model*: a local OpenAI-compatible SSE endpoint
 * returns deterministic turns, so a `write` tool call can be triggered on
 * demand without a network dependency.
 *
 * Covered: connect → create session → streamed reply → permission modal →
 * approve (by=web) → file written by the tool → file read/edit/save through the
 * UI → PTY echo (direct only) → relay badge + same flow through the relay.
 *
 * Exit code 0 only when every check passes.
 *
 *   node apps/web/scripts/e2e-real-service.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-real-service.mjs
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWeb,
  captureFailure,
  clickExpression,
  connectCdp,
  createRunner,
  freePort,
  httpJson,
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
const PYTHON = path.join(REPO_ROOT, '.venv', 'bin', 'python');

const WRITE_PATH = 'web-e2e-written.txt';
const WRITE_BODY = 'written by the real write tool through the web console\n';
const HELLO_BODY = 'hello from the web real-chain e2e\n';

// ---------------------------------------------------------------------------
// fake model: OpenAI-compatible SSE (deterministic turns)
// ---------------------------------------------------------------------------

function chunk(delta, finish = null) {
  return {
    id: 'chatcmpl-web-e2e',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'nini-e2e',
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

function textChunks(text, size = 4) {
  const pieces = [];
  for (let index = 0; index < text.length; index += size)
    pieces.push(text.slice(index, index + size));
  return (pieces.length ? pieces : ['']).map((piece) => chunk({ content: piece }));
}

function lastUser(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'user') return String(messages[index].content ?? '');
  }
  return '';
}

class FakeModel {
  constructor() {
    this.requests = 0;
    this.server = null;
    this.baseUrl = '';
  }

  /** One turn: text by default, a `write` tool call when the prompt says so. */
  turn(payload) {
    this.requests += 1;
    const messages = payload?.messages ?? [];
    if (messages.at(-1)?.role === 'tool') return textChunks('wrote the file, done.');
    const content = lastUser(messages);
    if (content.includes('write')) {
      return [
        chunk({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'call_web_write',
              type: 'function',
              function: { name: 'write', arguments: '' },
            },
          ],
        }),
        chunk({
          tool_calls: [
            {
              index: 0,
              function: { arguments: JSON.stringify({ path: WRITE_PATH, content: WRITE_BODY }) },
            },
          ],
        }),
        chunk({}, 'tool_calls'),
      ];
    }
    return textChunks(`nini e2e: ${content}`);
  }

  async start() {
    this.server = createServer(async (req, res) => {
      if (req.method !== 'POST' || !req.url?.startsWith('/v1/chat/completions')) {
        res.writeHead(404).end();
        return;
      }
      const chunks = [];
      for await (const part of req) chunks.push(part);
      let payload;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        res.writeHead(400).end();
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'close',
      });
      for (const item of this.turn(payload)) {
        res.write(`data: ${JSON.stringify(item)}\n\n`);
      }
      res.end('data: [DONE]\n\n');
    });
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.baseUrl = `http://127.0.0.1:${this.server.address().port}/v1`;
    return this;
  }

  async stop() {
    if (this.server) await new Promise((resolve) => this.server.close(resolve));
    this.server = null;
  }
}

// ---------------------------------------------------------------------------
// real processes
// ---------------------------------------------------------------------------

async function startProcess(name, args, env, healthUrl) {
  if (!existsSync(PYTHON)) throw new Error(`找不到 ${PYTHON}：先 uv sync`);
  const output = [];
  const proc = spawn(PYTHON, args, {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (part) => output.push(part.toString()));
  proc.stderr.on('data', (part) => output.push(part.toString()));
  const deadline = Date.now() + 60000;
  for (;;) {
    if (proc.exitCode !== null) {
      throw new Error(`${name} 启动失败：\n${output.join('').slice(-2000)}`);
    }
    try {
      const { status } = await httpJson(healthUrl);
      if (status === 200) return { proc, output };
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) {
      throw new Error(`${name} 60s 内没起来：\n${output.join('').slice(-2000)}`);
    }
    await sleep(150);
  }
}

function stopProcess(state) {
  if (!state?.proc || state.proc.exitCode !== null) return;
  state.proc.kill('SIGTERM');
}

async function startService({ home, workspace, port, relayUrl, modelUrl }) {
  const env = {
    NINI_RUNTIME: 'core',
    // Keep the daemon hermetic: its provider catalogue must not leak the
    // developer's ~/.nini/providers.json into the assertions.
    NINI_HOME: home,
    NINI_BASE_URL: modelUrl,
    NINI_MODEL: 'nini-e2e',
    NINI_API_KEY: 'e2e',
    NO_PROXY: '127.0.0.1,localhost',
  };
  if (relayUrl) {
    env.NINI_RELAY_URL = relayUrl;
    env.NINI_MACHINE_ID = 'web-real-e2e';
    env.NINI_MACHINE_KEY = 'web-real-e2e-key';
  }
  const state = await startProcess(
    'nini-service',
    [
      '-m',
      'nini_service',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--home',
      home,
      '--workspace',
      workspace,
      '--no-watch',
      '--log-level',
      'warning',
    ],
    env,
    `http://127.0.0.1:${port}/health`,
  );
  const token = (await readFile(path.join(home, 'token'), 'utf8')).trim();
  return { ...state, base: `http://127.0.0.1:${port}`, token };
}

/** Node-side polling (distinct from `page.waitFor`, which evaluates DOM expressions). */
async function waitUntil(check, timeout = 20000, interval = 100) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check().catch(() => undefined);
    if (value) return value;
    if (Date.now() > deadline) return undefined;
    await sleep(interval);
  }
}

// ---------------------------------------------------------------------------
// UI helpers
// ---------------------------------------------------------------------------

async function connectDirect(runner, page, base, token) {
  const { evaluate, waitFor } = page;
  const must = makeMust(runner, waitFor);
  await must('直连：连接页渲染', `!!document.querySelector('.mode-switch')`);
  await evaluate(setterExpression('input[name="baseUrl"]', base));
  await evaluate(setterExpression('input[name="token"]', token));
  await evaluate(clickExpression('button[type="submit"]'));
  await must('直连：进入控制台', `!!document.querySelector('.topbar')`, 25000);
}

async function connectRelay(runner, page, relayUrl, code) {
  const { evaluate, waitFor } = page;
  const must = makeMust(runner, waitFor);
  await must('中继：连接页渲染', `!!document.querySelector('.mode-switch')`);
  await evaluate(`document.querySelectorAll('.mode-switch .mode-btn')[1].click()`);
  await must(
    '中继：出现 relay 地址与配对码',
    `!!document.querySelector('input[name="relayUrl"]') && !!document.querySelector('input[name="code"]')`,
  );
  await evaluate(setterExpression('input[name="relayUrl"]', relayUrl));
  await evaluate(setterExpression('input[name="code"]', code));
  await evaluate(clickExpression('button[type="submit"]'));
  await must('中继：进入控制台', `!!document.querySelector('.topbar')`, 30000);
}

async function createSession(runner, page, title) {
  const { evaluate, waitFor } = page;
  const must = makeMust(runner, waitFor);
  await evaluate(clickExpression('.session-list-head .icon-btn'));
  await must('新建会话表单出现', `!!document.querySelector('.session-create input')`);
  await evaluate(setterExpression('.session-create input', title));
  await evaluate(clickExpression('.session-create button.btn.primary'));
  await must(
    `会话「${title}」创建并被选中`,
    `document.querySelector('.chat-head h2')?.textContent === ${JSON.stringify(title)}`,
    20000,
  );
}

async function sendPrompt(runner, page, text) {
  const { evaluate, waitFor } = page;
  const must = makeMust(runner, waitFor);
  await evaluate(setterExpression('.composer textarea', text));
  await must('发送按钮可用', `!document.querySelector('.composer-actions .btn.primary')?.disabled`);
  await evaluate(clickExpression('.composer-actions .btn.primary'));
}

async function approveWrite(runner, page, expectedFile) {
  const { evaluate, waitFor } = page;
  const must = makeMust(runner, waitFor);
  await must(
    '收到 write 权限请求并弹窗',
    `!!document.querySelector('.modal-actions .btn.primary')`,
    25000,
  );
  const modal = await evaluate(`document.querySelector('.modal')?.textContent || ''`);
  runner.check('权限弹窗展示 write 工具', modal.includes('write'), modal.slice(0, 160));
  await evaluate(clickExpression('.modal-actions .btn.primary'));
  await must('点「允许」后弹窗关闭', `!document.querySelector('.modal-backdrop')`, 15000);
  await must(
    'toast 标注审批人 web（by=web 来自真实 service）',
    `document.querySelector('.toasts')?.textContent.includes('web 允许') === true`,
    15000,
  );
  await must(
    '工具卡片渲染为已执行',
    `document.querySelector('.tool .tool-status')?.textContent.match(/完成|已执行|completed/) !== null`,
    20000,
  );
  runner.check('权限请求针对的是 write 工具', modal.includes('write'), expectedFile);
}

// ---------------------------------------------------------------------------
// scenarios
// ---------------------------------------------------------------------------

async function runDirectScenario({ runner, cdp, page, service, workspace }) {
  const { evaluate, waitFor } = page;
  const must = makeMust(runner, waitFor);
  await connectDirect(runner, page, service.base, service.token);

  const info = await httpJson(`${service.base}/api/info`, {
    headers: { Authorization: `Bearer ${service.token}` },
  });
  runner.check(
    '直连连的是真实 service',
    info.status === 200 && info.body?.name === 'nini-service',
    info.body,
  );
  runner.check(
    'service 跑的是真实 nini_core 运行时',
    info.body?.runtime === 'nini_core',
    info.body?.runtime,
  );
  runner.check(
    '顶栏模型按钮显示 service 报告的模型',
    (await evaluate(`document.querySelector('.model-trigger-name')?.textContent`)) === 'nini-e2e',
  );
  await evaluate(clickExpression('.model-trigger'));
  await must('模型面板打开', `!!document.querySelector('.model-pop')`);
  await must(
    '未配置真实 provider 时给出导入指引',
    `document.querySelector('.model-pop')?.textContent.includes('nini provider import opencode')`,
  );
  runner.check(
    '环境变量覆盖在面板中说明（不假装有 provider）',
    (await evaluate(
      `document.querySelector('.model-pop')?.textContent.includes('NINI_BASE_URL')`,
    )) === true,
  );
  await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
  await must('Esc 关闭模型面板', `!document.querySelector('.model-pop')`);
  runner.check(
    '顶栏显示真实 workspace',
    (await evaluate(`document.body.textContent.includes(${JSON.stringify(workspace)})`)) === true,
  );
  runner.check(
    '直连模式没有中继标记',
    (await evaluate(`!document.querySelector('.badge-relay')`)) === true,
  );

  // -- create session + streamed reply ------------------------------------
  await createSession(runner, page, 'web real e2e');
  const sessions = await httpJson(`${service.base}/api/sessions?limit=50`, {
    headers: { Authorization: `Bearer ${service.token}` },
  });
  runner.check(
    '会话真的落到了 service（REST 可查）',
    sessions.body?.items?.some((item) => item.title === 'web real e2e'),
    sessions.body,
  );

  await sendPrompt(runner, page, 'say hello from the real web console');
  await must(
    'assistant 流式回复渲染（同一事件流）',
    `document.body.textContent.includes('nini e2e: say hello from the real web console')`,
    30000,
  );

  // -- permission + write tool -------------------------------------------
  await sendPrompt(runner, page, 'please write the web e2e file');
  await approveWrite(runner, page, WRITE_PATH);
  const written = path.join(workspace, WRITE_PATH);
  const writtenOk = await waitUntil(async () => {
    const text = await readFile(written, 'utf8').catch(() => null);
    return text === WRITE_BODY;
  }, 20000);
  if (!writtenOk) {
    const dbgFiles = await readdir(workspace).catch(() => []);
    const dbgApi = await httpJson(`${service.base}/api/files/content?path=${WRITE_PATH}`, {
      headers: { Authorization: `Bearer ${service.token}` },
    });
    const dbgDisk = await readFile(written, 'utf8').catch(() => null);
    const dbgInfo = await httpJson(`${service.base}/api/info`, {
      headers: { Authorization: `Bearer ${service.token}` },
    });
    log(
      `· DEBUG dir=${JSON.stringify(dbgFiles)} disk=${JSON.stringify(dbgDisk)} api=${JSON.stringify(dbgApi.body)} ws=${dbgInfo.body?.workspace}`,
    );
  }
  runner.check('write 工具真的把文件写到 workspace', Boolean(writtenOk), written);

  // -- file read / edit / save through the UI -----------------------------
  const opened = await evaluate(`(() => {
    const row = [...document.querySelectorAll('.tree-row.is-file')].find((el) => el.textContent.includes('hello.txt'));
    if (!row) return false;
    row.click();
    return true;
  })()`);
  runner.check('文件树可以打开 hello.txt', Boolean(opened));
  await must(
    '文件预览加载真实内容',
    `document.querySelector('.file-preview')?.textContent.includes('hello from the web real-chain e2e') === true`,
    15000,
  );
  await evaluate(`(() => {
    const tab = [...document.querySelectorAll('.file-tabs .tab')].find((el) => el.textContent.trim() === '编辑');
    if (!tab) return false;
    tab.click();
    return true;
  })()`);
  await must('编辑页可输入', `!!document.querySelector('.file-textarea')`);
  await evaluate(setterExpression('.file-textarea', 'edited by the real web e2e\n'));
  await must(
    '保存按钮在改动后启用',
    `!document.querySelector('.file-tabs .btn.primary')?.disabled`,
  );
  await evaluate(clickExpression('.file-tabs .btn.primary'));
  await must('保存成功横幅出现', `!!document.querySelector('.banner.is-ok')`, 15000);
  const saved = await waitUntil(async () => {
    const text = await readFile(path.join(workspace, 'hello.txt'), 'utf8').catch(() => null);
    return text === 'edited by the real web e2e\n';
  }, 15000);
  runner.check('编辑内容真的写回磁盘（PUT /api/files/content）', Boolean(saved));

  // -- terminal (real PTY over /api/pty/{id}) ------------------------------
  await evaluate(`(() => {
    const btn = [...document.querySelectorAll('.seg-btn')].find((el) => el.textContent.includes('终端'));
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  await must('终端面板连接真实 PTY', `!!document.querySelector('.term-status.is-ready')`, 30000);
  await evaluate(`(() => {
    const el = document.querySelector('.xterm-helper-textarea');
    if (!el) return false;
    el.focus();
    return true;
  })()`);
  await cdp.send('Input.insertText', { text: 'echo nini-web-pty' }, page.sessionId);
  await cdp.send(
    'Input.dispatchKeyEvent',
    {
      type: 'keyDown',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    },
    page.sessionId,
  );
  await cdp.send(
    'Input.dispatchKeyEvent',
    {
      type: 'keyUp',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    },
    page.sessionId,
  );
  const echoed = await waitUntil(async () => {
    const text = await evaluate(`document.querySelector('.xterm-rows')?.textContent || ''`);
    return /nini-web-pty/.test(String(text));
  }, 20000);
  runner.check('PTY 执行命令并把回显送回浏览器', Boolean(echoed));

  const lastSeq = await evaluate(`document.querySelector('.pill-seq')?.textContent || ''`);
  runner.check('lastSeq 已推进', /\d/.test(String(lastSeq)), String(lastSeq));
}

async function runRelayScenario({ runner, page, service }) {
  const { evaluate, waitFor } = page;
  const must = makeMust(runner, waitFor);

  runner.check(
    '中继：顶部显示「中继 · machine」',
    /中继/.test(
      String(await evaluate(`document.querySelector('.badge-relay')?.textContent || ''`)),
    ) &&
      String(await evaluate(`document.querySelector('.badge-relay')?.textContent || ''`)).includes(
        'web-real-e2e',
      ),
  );

  await createSession(runner, page, 'web relay e2e');
  const sessions = await httpJson(`${service.base}/api/sessions?limit=50`, {
    headers: { Authorization: `Bearer ${service.token}` },
  });
  runner.check(
    '中继模式下会话同样真的落到 service',
    sessions.body?.items?.some((item) => item.title === 'web relay e2e'),
    sessions.body,
  );

  await sendPrompt(runner, page, 'say hello through the relay');
  await must(
    '中继：assistant 回复经 RPC + 事件流渲染',
    `document.body.textContent.includes('nini e2e: say hello through the relay')`,
    30000,
  );

  await sendPrompt(runner, page, 'please write the relay file');
  await approveWrite(runner, page, WRITE_PATH);
  const written = await waitUntil(async () => {
    const response = await httpJson(`${service.base}/api/files/content?path=${WRITE_PATH}`, {
      headers: { Authorization: `Bearer ${service.token}` },
    });
    return response.status === 200 && response.body?.content === WRITE_BODY;
  }, 20000);
  runner.check('中继审批通过后工具真的写了文件', Boolean(written));

  const files = await httpJson(`${service.base}/api/files/tree?path=.&depth=1`, {
    headers: { Authorization: `Bearer ${service.token}` },
  });
  runner.check(
    'service 的文件树能看到新文件',
    Boolean(files.body?.children?.some((node) => node.name === WRITE_PATH)),
    files.body,
  );

  const status = await httpJson(`${service.base}/api/relay/status`, {
    headers: { Authorization: `Bearer ${service.token}` },
  });
  runner.check(
    'service 侧 relay 状态显示 1 个已配对客户端',
    status.body?.connected === true && status.body?.paired_clients >= 1,
    status.body,
  );
}

// ---------------------------------------------------------------------------
// orchestration
// ---------------------------------------------------------------------------

async function main() {
  const runner = createRunner();
  const state = {
    model: null,
    direct: null,
    relay: null,
    relayService: null,
    staticServer: null,
    chrome: null,
    cdp: null,
  };
  const tempDirs = [];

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
    stopProcess(state.relayService);
    stopProcess(state.direct);
    stopProcess(state.relay);
    await state.model?.stop();
    if (state.staticServer) await new Promise((resolve) => state.staticServer.close(resolve));
    for (const dir of tempDirs) await rm(dir, { recursive: true, force: true }).catch(() => {});
  };

  try {
    buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
    if (!existsSync(path.join(DIST, 'index.html'))) {
      throw new Error('apps/web/dist 不存在，先跑 pnpm -C apps/web build');
    }

    state.model = await new FakeModel().start();
    log(`· fake model  ${state.model.baseUrl}`);

    // -- direct ----------------------------------------------------------
    const directHome = await mkdtemp(path.join(os.tmpdir(), 'nini-web-home-'));
    const directWs = await mkdtemp(path.join(os.tmpdir(), 'nini-web-ws-'));
    tempDirs.push(directHome, directWs);
    await writeFile(path.join(directWs, 'hello.txt'), HELLO_BODY, 'utf8');
    const directPort = await freePort();
    state.direct = await startService({
      home: directHome,
      workspace: directWs,
      port: directPort,
      modelUrl: state.model.baseUrl,
    });
    log(`· real service (direct) ${state.direct.base}`);

    const webPort = await freePort();
    const webBase = `http://127.0.0.1:${webPort}`;
    state.staticServer = await startStaticServer({ port: webPort, distDir: DIST });
    state.chrome = await startChrome();
    state.cdp = await connectCdp(state.chrome.wsUrl);
    log(`· web ${webBase} · chrome headless :${state.chrome.port}`);

    const directPage = await openPage(state.cdp, `${webBase}/connect`);
    try {
      await runDirectScenario({
        runner,
        cdp: state.cdp,
        page: directPage,
        service: state.direct,
        workspace: directWs,
      });
    } catch (error) {
      await captureFailure(state.cdp, directPage.sessionId);
      if (!(error instanceof Error && /step failed/.test(error.message))) {
        runner.check(
          '直连真实链路执行无异常',
          false,
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    // -- relay -----------------------------------------------------------
    const relayPort = await freePort();
    state.relay = await startProcess(
      'nini-relay',
      ['-m', 'nini_relay', '--host', '127.0.0.1', '--port', String(relayPort), '--text-logs'],
      { NINI_RELAY_LOG_LEVEL: 'warning', NINI_RELAY_RATE_LIMIT_PER_MIN: '600' },
      `http://127.0.0.1:${relayPort}/health`,
    );
    const relayWs = `ws://127.0.0.1:${relayPort}`;
    log(`· real relay ${relayWs}`);

    const relayHome = await mkdtemp(path.join(os.tmpdir(), 'nini-web-rhome-'));
    const relayWsDir = await mkdtemp(path.join(os.tmpdir(), 'nini-web-rws-'));
    tempDirs.push(relayHome, relayWsDir);
    await writeFile(path.join(relayWsDir, 'hello.txt'), HELLO_BODY, 'utf8');
    const relaySvcPort = await freePort();
    state.relayService = await startService({
      home: relayHome,
      workspace: relayWsDir,
      port: relaySvcPort,
      relayUrl: relayWs,
      modelUrl: state.model.baseUrl,
    });
    log(`· real service (relay) ${state.relayService.base}`);

    const connected = await waitUntil(async () => {
      const status = await httpJson(`${state.relayService.base}/api/relay/status`, {
        headers: { Authorization: `Bearer ${state.relayService.token}` },
      });
      return status.status === 200 && status.body?.connected === true;
    }, 30000);
    runner.check('service 已连上 relay（machine 上线）', Boolean(connected));

    const pairing = await httpJson(`${state.relayService.base}/api/relay/pair`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${state.relayService.token}`,
      },
      body: '{}',
    });
    runner.check(
      '取到 10 位 Crockford 配对码',
      pairing.status === 200 && /^[0-9A-Z]{5}-[0-9A-Z]{5}$/.test(String(pairing.body?.code)),
      pairing.body,
    );

    const relayPage = await openPage(state.cdp, `${webBase}/connect`);
    try {
      await connectRelay(runner, relayPage, relayWs, String(pairing.body?.code ?? ''));
      await runRelayScenario({ runner, page: relayPage, service: state.relayService });
    } catch (error) {
      await captureFailure(state.cdp, relayPage.sessionId);
      if (!(error instanceof Error && /step failed/.test(error.message))) {
        runner.check(
          '中继真实链路执行无异常',
          false,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  } catch (error) {
    runner.check(
      '环境准备（service/relay/chrome）',
      false,
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    await cleanup();
  }

  const failed = runner.summary('E2E real service (direct + relay) web');
  process.exit(failed === 0 && runner.results.length > 0 ? 0 : 1);
}

void main();
