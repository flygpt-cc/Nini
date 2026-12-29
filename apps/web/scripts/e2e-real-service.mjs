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

/**
 * A `write` inside the session's own tree is **auto-allowed by policy** since
 * 2026-12-09 (`apps/nini-service/tests/test_permission_scope.py`: "Writing
 * inside the session's own project tree is auto-allowed"), so there is no
 * dialog to approve any more. What the console must show is the quiet
 * auto-approval row, and the file must really land — both are asserted.
 */
async function expectPolicyAutoApprove(runner, page, tool) {
  const { evaluate, waitFor } = page;
  await waitFor(
    `!!document.querySelector('.policy-summary [data-policy-notice][data-tool="${tool}"]')`,
    25000,
  );
  const notice = await evaluate(`(() => {
    const el = document.querySelector('.policy-summary [data-policy-notice][data-tool="${tool}"]');
    return el ? { tool: el.getAttribute('data-tool'), scope: el.getAttribute('data-scope'), count: el.getAttribute('data-count'), text: el.textContent } : null;
  })()`);
  runner.check(
    `「${tool}」按策略自动放行并记在回合摘要里（无弹窗）`,
    Boolean(notice) && notice.count === '1' && /自动放行|Auto-allowed/.test(notice.text),
    JSON.stringify(notice),
  );
  runner.check(
    '没有任何审批弹窗出现（工作区内写不再询问）',
    (await evaluate(`!document.querySelector('.modal-backdrop')`)) === true,
  );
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
  // T818 + 5ea13c31: the model control left the top bar for the bar under the
  // composer. T1113: the echo demo keeps the picker — it is the only entry into
  // ProviderDialog, so the demo can configure a first real provider. Its label
  // carries no "echo" literal (T844 masks model/model_source).
  const echoModelChip = await evaluate(`(() => {
    const el = document.querySelector('[data-context="model"]');
    const trigger = el?.querySelector('.model-trigger');
    const text = (el?.textContent || '').trim();
    return Boolean(trigger && text.length > 0 && !/echo/i.test(text));
  })()`);
  runner.check(
    'echo 演示会话保留模型入口（T1113：Provider 配置可达，文案不出现 echo）',
    echoModelChip === true,
    String(echoModelChip),
  );
  runner.check(
    '直连模式没有中继标记',
    (await evaluate(`!document.querySelector('.badge-relay')`)) === true,
  );

  // -- create session + streamed reply ------------------------------------
  await createSession(runner, page, 'web real e2e');

  // The console shows the daemon's workspace: the file panel's root row is the
  // workspace directory (the full path is not printed anywhere any more — the
  // top bar carries the session title, not the path).
  const wsName = path.basename(workspace);
  runner.check(
    `文件面板的根就是 service 的 workspace（${wsName}）`,
    (await evaluate(`document.body.textContent.includes(${JSON.stringify(wsName)})`)) === true,
  );
  runner.check(
    'workspace 里的真实文件出现在文件面板',
    (await waitFor(`document.body.textContent.includes('hello.txt')`, 15000)) === true,
  );

  // A nini-engine conversation is what mounts the model picker (T818); it is
  // the only path to the provider panel, so it is exercised here.
  await must(
    '新建会话的模型 chip 显示 service 报告的模型（nini-e2e）',
    `document.querySelector('.model-trigger-name')?.textContent === 'nini-e2e'`,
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
  await expectPolicyAutoApprove(runner, page, 'write');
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
  // Clicking a tree row opens the read-only **preview dialog**
  // (`FilePreviewDialog`, `data-testid="file-preview"`); the `.file-preview`
  // <pre> inside the side panel is the in-panel preview tab, which the dialog's
  // 编辑 button switches to.
  await must(
    '预览对话框加载真实内容',
    `document.querySelector('[data-testid="file-preview"] pre')?.textContent.includes('hello from the web real-chain e2e') === true`,
    15000,
  );
  await evaluate(`document.querySelector('[data-testid="file-preview-edit"]')?.click()`);
  // The dialog's 编辑 closes it and selects the file **in the side panel**; the
  // panel then opens on its 预览 tab, so the edit tab is one click away.
  await evaluate(`(() => {
    const tab = [...document.querySelectorAll('.file-tabs .tab')].find((el) => el.textContent.trim() === '编辑');
    if (!tab) return false;
    tab.click();
    return true;
  })()`);
  await must('点「编辑」后进入面板编辑页', `!!document.querySelector('.file-textarea')`, 15000);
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
  // The 文件/终端 tabs moved into the conversation head (`ChatView`, the global
  // top bar no longer offers them); `.seg-btn` is the host/client switch now.
  await evaluate(`(() => {
    const btn = document.querySelector('.chat-panel-tab[data-panel-tab="terminal"]');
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

async function runRelayScenario({ runner, page, service, relayWorkspace }) {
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
  // A guest-created conversation lands in the shared echo bucket (§43/T803),
  // so its `cwd` — not the host's workspace — is where a guest's tools run.
  const guestSession = (sessions.body?.items ?? []).find((item) => item.title === 'web relay e2e');
  const guestCwd = guestSession?.cwd ?? '';

  await sendPrompt(runner, page, 'say hello through the relay');
  await must(
    '中继：assistant 回复经 RPC + 事件流渲染',
    `document.body.textContent.includes('nini e2e: say hello through the relay')`,
    30000,
  );

  await sendPrompt(runner, page, 'please write the relay file');
  await expectPolicyAutoApprove(runner, page, 'write');
  const written = await waitUntil(async () => {
    if (!guestCwd) return false;
    const text = await readFile(path.join(guestCwd, WRITE_PATH), 'utf8').catch(() => null);
    return text === WRITE_BODY;
  }, 20000);
  runner.check(
    '中继：按策略放行的 write 真的写了文件（落在访客会话自己的目录）',
    Boolean(written),
    `cwd=${guestCwd}`,
  );

  // The other half of §43: a guest's write must **not** reach the host's tree.
  const hostCopy = await readFile(path.join(relayWorkspace, WRITE_PATH), 'utf8').catch(() => null);
  runner.check(
    '访客的 write 没有落到主机工作区（同一文件仍是原来那句）',
    hostCopy !== WRITE_BODY,
    `host=${JSON.stringify(hostCopy)}`,
  );

  const files = await httpJson(`${service.base}/api/files/tree?path=.&depth=1`, {
    headers: { Authorization: `Bearer ${service.token}` },
  });
  runner.check(
    'service 的文件树（主机视角）仍只列主机工作区',
    Array.isArray(files.body?.children) &&
      !files.body.children.some((node) => node.name === WRITE_PATH),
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
  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 51;
  const runner = createRunner().expect(EXPECTED_CHECKS);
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

    // §43 guest policy: a paired visitor may **read** by default but not create
    // a conversation (`sessions.create` is deny in `guest_policy.DEFAULT_ALLOW`),
    // and since T1141 a prompt that may drive the session's tools also needs
    // `agents.tools` (deny by default; the built-in `nini` engine asks for it).
    // The console's own refusal says what to do — 「请主机在访客权限里开启」 — so
    // this is the host doing exactly that: two template bits on the person who
    // holds this pairing code. Without them the relay leg can only read.
    const codes = await httpJson(`${state.relayService.base}/api/guest/codes`, {
      headers: { Authorization: `Bearer ${state.relayService.token}` },
    });
    const codeRow =
      (codes.body?.items ?? []).find((row) => row.id === pairing.body?.id) ??
      (codes.body?.items ?? []).at(-1);
    const granted = codeRow
      ? await httpJson(`${state.relayService.base}/api/guest/users/${codeRow.user_id}/template`, {
          method: 'PUT',
          headers: {
            'content-type': 'application/json',
            Authorization: `Bearer ${state.relayService.token}`,
          },
          body: JSON.stringify({ 'sessions.create': 'allow', 'agents.tools': 'allow' }),
        })
      : { status: 0, body: null };
    runner.check(
      '主机给配对的访客开了 sessions.create + agents.tools（§43 / T1141 默认 deny）',
      granted.status === 200 &&
        granted.body?.effective?.['sessions.create'] === 'allow' &&
        granted.body?.effective?.['agents.tools'] === 'allow',
      JSON.stringify({ status: granted.status, body: granted.body, codes: codes.body }),
    );

    const relayPage = await openPage(state.cdp, `${webBase}/connect`);
    try {
      await connectRelay(runner, relayPage, relayWs, String(pairing.body?.code ?? ''));
      await runRelayScenario({
        runner,
        page: relayPage,
        service: state.relayService,
        relayWorkspace: relayWsDir,
      });
    } catch (error) {
      const dump = [
        '=== service(relay) output ===',
        (state.relayService.output ?? []).join('').slice(-6000),
        '=== relay output ===',
        (state.relay.output ?? []).join('').slice(-4000),
        '=== body text ===',
        String(await relayPage.evaluate('document.body.textContent').catch(() => '?')).slice(-3000),
      ].join('\n');
      const auth = { headers: { Authorization: `Bearer ${state.relayService.token}` } };
      const list = await httpJson(`${state.relayService.base}/api/sessions?limit=50`, auth).catch(
        (error) => ({ status: -1, body: String(error) }),
      );
      const target = (list.body?.items ?? []).find((item) => item.title === 'web relay e2e');
      const detail = target
        ? await httpJson(
            `${state.relayService.base}/api/sessions/${target.id}/messages?limit=30`,
            auth,
          ).catch((error) => ({ status: -1, body: String(error) }))
        : { status: 0, body: 'no session row' };
      const denied = await httpJson(
        `${state.relayService.base}/api/policy/guest/denied?limit=20`,
        auth,
      ).catch((error) => ({ status: -1, body: String(error) }));
      const extra = [
        '=== sessions ===',
        JSON.stringify(list.body).slice(0, 3000),
        '=== messages ===',
        JSON.stringify(detail.body).slice(0, 4000),
        '=== denied ===',
        JSON.stringify(denied.body).slice(0, 2000),
      ].join('\n');
      await writeFile('/tmp/probe-relay-dump.txt', `${dump}\n${extra}`, 'utf8').catch(() => {});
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
