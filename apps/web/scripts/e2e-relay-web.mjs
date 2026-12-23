#!/usr/bin/env node
/**
 * Relay-mode end-to-end check for the web console.
 *
 * What actually runs:
 *   1. the **real** relay (`uv run nini-relay`), so frame/route/open/close and
 *      pairing semantics are the production ones;
 *   2. a **fake service** that dials the relay as a machine and speaks the
 *      service protocol inside bridged frames: `server.hello`, event pushes and
 *      `rpc` / `rpc.result` (contract v1.2 §15). It has no HTTP listener at all,
 *      so a passing run proves the console used RPC rather than REST;
 *   3. headless Chrome driven over CDP, exercising the real UI:
 *      pair → list sessions → send prompt → permission modal → allow →
 *      channel drop + reconnect (with `since`) → machine offline (fatal banner).
 *
 * Exit code 0 only when every check passes.
 *
 * Usage:
 *   node apps/web/scripts/e2e-relay-web.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-relay-web.mjs   # reuse dist/
 *   CHROME_BIN=/path/to/chrome node apps/web/scripts/e2e-relay-web.mjs
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import WS from 'ws';

import { FakeE2EServer } from '../../../packages/nini-sdk-ts/scripts/fake-e2e.mjs';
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

const MACHINE = 'mac-e2e';
const MACHINE_KEY = 'e2e-machine-key';
// Contract v1.3 §16: 10 Crockford chars, shown as XXXXX-XXXXX.
const PAIRING_CODE = 'ABCDE-FGHJK';
const SESSION_ID = 'ses_relay_e2e';

// ---------------------------------------------------------------------------
// fake service: a relay machine that speaks the service protocol
// ---------------------------------------------------------------------------

class FakeService {
  constructor({ relayHttp, machine, key, code }) {
    this.relayHttp = relayHttp;
    this.relayWsUrl = relayHttp.replace(/^http/, 'ws');
    this.machine = machine;
    this.key = key;
    this.code = code;
    this.session = {
      id: SESSION_ID,
      title: 'Relay demo session',
      cwd: '/tmp/nini-e2e',
      model: 'nini-e2e',
      status: 'idle',
      created_at: '2026-12-02T00:00:00.000Z',
      updated_at: '2026-12-02T00:00:00.000Z',
    };
    this.seq = 0;
    this.events = [];
    this.channels = new Map();
    this.rpcCalls = [];
    // Contract §18: PTY control frames seen on the sealed bridge.
    this.ptyOpens = [];
    this.ptyInputs = [];
    this.ptyResizes = [];
    this.ptyCloses = [];
    this.ptyIds = new Map();
    this.frameTypes = [];
    this.resumeSeen = [];
    this.openedAt = new Map();
    this.pingCount = 0;
    this.openCount = 0;
    this.relayErrors = [];
    this.ws = null;
  }

  get agentUrl() {
    return `${this.relayWsUrl}/v1/agent?machine=${encodeURIComponent(this.machine)}&key=${encodeURIComponent(this.key)}`;
  }

  async start() {
    this.ws = new WS(this.agentUrl);
    let resolveReady;
    let rejectReady;
    const ready = new Promise((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const timer = setTimeout(() => rejectReady(new Error('relay did not send `ready`')), 8000);
    this.ws.on('message', (data) => this.onMessage(data.toString(), resolveReady));
    this.ws.on('error', (error) => rejectReady(error));
    await new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
    await ready.finally(() => clearTimeout(timer));

    // Contract v1.3 §16: the service owns the code and only the relay sees its
    // hash. `single_use:false` keeps the code valid for the whole TTL, which is
    // what the console's automatic reconnect (and multi-client pairing) needs.
    const canonical = this.code.replace(/[\s-]/g, '').toUpperCase();
    const codeHash = createHash('sha256').update(canonical, 'utf8').digest('base64url');
    const pairing = await httpJson(`${this.relayHttp}/v1/pairing/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        machine: this.machine,
        key: this.key,
        code_hash: codeHash,
        single_use: false,
        ttl: 300,
      }),
    });
    if (pairing.status !== 200) {
      throw new Error(`pairing failed: ${pairing.status} ${JSON.stringify(pairing.body)}`);
    }
    return this;
  }

  /** Ask the relay to hang up every client channel (simulates a bridge drop). */
  hangUp() {
    for (const ch of [...this.channels.keys()]) this.sendControl({ t: 'close', ch });
    this.channels.clear();
  }

  stop() {
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
  }

  onMessage(raw, resolveReady) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.t === 'ready') {
      resolveReady();
      return;
    }
    if (msg.t === 'open') {
      this.openCount += 1;
      this.openedAt.set(msg.ch, Date.now());
      // Contract v1.3 §17: the service speaks first with `e2e.hello`; nothing
      // else is served (not even server.hello) until the client proves the key.
      const e2e = new FakeE2EServer(this.code);
      this.channels.set(msg.ch, { since: 0, e2e, sealed: false });
      this.sendPlain(msg.ch, e2e.hello());
      return;
    }
    if (msg.t === 'close') {
      this.channels.delete(msg.ch);
      return;
    }
    if (msg.t === 'error') {
      this.relayErrors.push(msg);
      return;
    }
    if (msg.t === 'ping') {
      this.sendControl({ t: 'pong' });
      return;
    }
    if (msg.t === 'frame') this.onFrame(msg.ch, msg.payload);
  }

  onFrame(ch, payloadBase64) {
    if (typeof payloadBase64 !== 'string') return;
    const channel = this.channels.get(ch);
    if (!channel) return;
    const buffer = Buffer.from(payloadBase64, 'base64');
    if (!channel.sealed) {
      let control;
      try {
        control = JSON.parse(buffer.toString('utf8'));
      } catch {
        return;
      }
      const reply = channel.e2e.control(JSON.stringify(control));
      if (!reply) return;
      channel.sealed = true;
      this.sendPlain(ch, reply);
      this.sendHello(ch);
      return;
    }
    const message = channel.e2e.openJson(buffer, ch);
    if (message === null) {
      this.frameTypes.push('<undecryptable>');
      return;
    }
    this.frameTypes.push(message.type);
    if (message.type === 'ping') {
      this.pingCount += 1;
      this.sendBusiness(ch, { type: 'pong', seq: this.seq });
      return;
    }
    if (message.type === 'pong') return;
    if (message.type === 'resume') {
      // Convention: right after `open` the client sends `resume` with its last
      // seq; the service must then replay only `> since` instead of everything
      // from 0. The assertion below allows 150ms of scheduler jitter.
      const openedAt = this.openedAt.get(ch);
      this.resumeSeen.push({
        ch,
        since: message.since,
        latencyMs: openedAt === undefined ? null : Date.now() - openedAt,
      });
      const channel = this.channels.get(ch);
      if (channel) channel.since = Number(message.since) || 0;
      this.sendHello(ch);
      this.replay(ch, Number(message.since) || 0);
      return;
    }
    if (message.type === 'pty.open') {
      this.ptyOpens.push(message);
      const ptyId = `pty_e2e_${this.ptyOpens.length}`;
      this.ptyIds.set(message.id, ptyId);
      this.sendBusiness(ch, { type: 'pty.opened', id: message.id, pty_id: ptyId });
      // A real shell greets the viewer; the panel must render it.
      setTimeout(() => this.emitPtyData(ptyId, 'nini-e2e$ '), 20);
      return;
    }
    if (message.type === 'pty.input') {
      this.ptyInputs.push(message);
      const ptyId = this.ptyIds.get(message.id);
      if (ptyId) {
        const typed = String(message.data ?? '').replace(/[\r\n]+$/, '');
        setTimeout(() => this.emitPtyData(ptyId, `\r\n${typed}\r\nnini-e2e$ `), 15);
      }
      return;
    }
    if (message.type === 'pty.resize') {
      this.ptyResizes.push(message);
      return;
    }
    if (message.type === 'pty.close') {
      this.ptyCloses.push(message);
      const ptyId = this.ptyIds.get(message.id);
      if (ptyId) {
        this.emit('pty.exit', { pty_id: ptyId, code: 0 }, null);
        this.ptyIds.delete(message.id);
      }
      return;
    }
    if (message.type === 'rpc') {
      this.handleRpc(ch, message);
      return;
    }
    this.sendBusiness(ch, {
      type: 'error',
      data: { code: 'unsupported', message: `unknown frame type ${String(message.type)}` },
    });
  }

  handleRpc(ch, message) {
    const method = String(message.method || 'GET');
    const url = new URL(String(message.path || ''), 'http://fake.local');
    this.rpcCalls.push({ method, path: url.pathname, query: url.search, body: message.body });
    const { status, body, effect } = this.route(method, url, message.body);
    this.sendBusiness(ch, { type: 'rpc.result', id: message.id, status, body });
    if (effect) setTimeout(effect, 20);
  }

  route(method, url, body) {
    const pathname = url.pathname;
    const ok = (payload, effect) => ({ status: 200, body: payload, effect });
    if (method === 'GET' && pathname === '/api/info') {
      return ok({
        server_id: 'srv_relay_e2e',
        name: 'nini-e2e',
        version: '0.1.0-e2e',
        protocol: 1,
        workspace: '/tmp/nini-e2e',
        capabilities: ['relay', 'rpc'],
      });
    }
    if (method === 'GET' && pathname === '/api/sessions') return ok({ items: [this.session] });
    if (method === 'GET' && pathname === `/api/sessions/${SESSION_ID}/snapshot`) {
      return ok({ session: this.session, messages: [], parts: [], last_seq: this.seq });
    }
    if (method === 'GET' && pathname === `/api/sessions/${SESSION_ID}/messages`)
      return ok({ items: [] });
    if (method === 'POST' && pathname === `/api/sessions/${SESSION_ID}/prompt`) {
      return ok({ message_id: 'msg_u' }, () => this.runTurn(String(body?.text ?? '')));
    }
    if (method === 'POST' && pathname === '/api/permissions/req_1') {
      const decision = body?.decision === 'deny' ? 'deny' : 'allow';
      return ok({}, () => this.resolvePermission(decision));
    }
    if (method === 'GET' && pathname === '/api/files/tree') {
      return ok({
        path: '.',
        children: [
          { name: 'README.md', path: 'README.md', type: 'file', size: 12 },
          { name: 'big.txt', path: 'big.txt', type: 'file', size: 3 * 1024 * 1024 },
        ],
      });
    }
    if (method === 'GET' && pathname === '/api/files/content') {
      if (url.searchParams.get('path') === 'big.txt') {
        // 3 MiB > the console's 2 MiB file guard, < the 8 MiB relay frame cap.
        return ok({ path: 'big.txt', content: 'x'.repeat(3 * 1024 * 1024), hash: 'hash_big' });
      }
      return ok({ path: 'README.md', content: '# relay demo\n', hash: 'hash_readme' });
    }
    if (method === 'GET' && pathname === '/api/files/diff') {
      return ok({ path: 'README.md', diff: '' });
    }
    return {
      status: 404,
      body: { code: 'not_found', message: `no route for ${method} ${pathname}` },
    };
  }

  runTurn(text) {
    const now = new Date().toISOString();
    this.emit('session.updated', {
      session: { ...this.session, status: 'running', updated_at: now },
    });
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
        title: '删除 /tmp/nini-e2e 下的临时文件？',
        payload: { command: 'rm -rf /tmp/nini-e2e/*.tmp' },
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
      session: { ...this.session, status: 'idle', updated_at: new Date().toISOString() },
    });
    // T1381 / §29: turn end is `turn.finished`, not `message.completed`.
    this.emit('turn.finished', { message_id: 'msg_a', reason: 'completed' });
  }

  emitPtyData(ptyId, text) {
    // §18: output/exit ride the event stream and are keyed by `pty_id`.
    this.emit(
      'pty.data',
      { pty_id: ptyId, data: Buffer.from(text, 'utf8').toString('base64') },
      null,
    );
  }

  emit(type, data, session = SESSION_ID) {
    this.seq += 1;
    const event = {
      v: 1,
      seq: this.seq,
      ts: new Date().toISOString(),
      type,
      session,
      data,
    };
    this.events.push(event);
    for (const ch of this.channels.keys()) this.sendBusiness(ch, event);
    return event;
  }

  replay(ch, since) {
    for (const event of this.events) {
      if (event.seq > since) this.sendBusiness(ch, event);
    }
  }

  sendHello(ch) {
    this.sendBusiness(ch, {
      v: 1,
      seq: 0,
      ts: new Date().toISOString(),
      type: 'server.hello',
      session: null,
      data: {
        server_id: 'srv_relay_e2e',
        name: 'nini-e2e',
        version: '0.1.0-e2e',
        protocol: 1,
        workspace: '/tmp/nini-e2e',
      },
    });
  }

  sendPlain(ch, text) {
    const payload = Buffer.from(text, 'utf8').toString('base64');
    this.sendControl({ t: 'frame', ch, payload });
  }

  sendBusiness(ch, message) {
    const channel = this.channels.get(ch);
    if (!channel || !channel.sealed) return;
    // Everything after `e2e.ok` is `nonce || AES-256-GCM(key, json, aad=ch)`.
    const sealed = channel.e2e.sealJson(message, ch);
    this.sendControl({ t: 'frame', ch, payload: Buffer.from(sealed).toString('base64') });
  }

  sendControl(frame) {
    if (!this.ws || this.ws.readyState !== WS.OPEN) return;
    try {
      this.ws.send(JSON.stringify(frame));
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------------------
// scenario
// ---------------------------------------------------------------------------

async function runScenario({ runner, page, service }) {
  const { evaluate, waitFor } = page;

  const must = makeMust(runner, waitFor);

  // -- connect page -------------------------------------------------------
  await must('连接页渲染（模式选择出现）', `!!document.querySelector('.mode-switch')`);
  runner.check(
    '连接页有「直连 / 中继」两个模式',
    (await evaluate(`document.querySelectorAll('.mode-switch .mode-btn').length`)) === 2,
  );

  await evaluate(`document.querySelectorAll('.mode-switch .mode-btn')[1].click()`);
  await must(
    '切到中继后出现 relay 地址与配对码输入',
    `!!document.querySelector('input[name="relayUrl"]') && !!document.querySelector('input[name="code"]')`,
  );
  runner.check(
    '中继模式不再显示直连 token 输入',
    (await evaluate(`!document.querySelector('input[name="token"]')`)) === true,
  );

  await evaluate(setterExpression('input[name="relayUrl"]', service.relayWsUrl));
  await evaluate(setterExpression('input[name="code"]', PAIRING_CODE));
  runner.check(
    '表单已填入 relay 地址与 10 位配对码',
    (await evaluate(`document.querySelector('input[name="code"]').value`)) === PAIRING_CODE,
  );

  await evaluate(clickExpression('button[type="submit"]'));

  // -- relay handshake + bootstrap over RPC -------------------------------
  await must('中继握手后进入控制台（顶栏出现）', `!!document.querySelector('.topbar')`, 25000);
  const badge = await evaluate(`document.querySelector('.badge-relay')?.textContent || ''`);
  runner.check('顶栏显示「中继 · 机器名」', /中继/.test(badge) && badge.includes(MACHINE), badge);

  await must(
    '会话列表来自 RPC 列出会话',
    `document.body.textContent.includes('Relay demo session')`,
  );
  runner.check(
    '状态条显示已连接',
    (await evaluate(`document.querySelector('.pill-label')?.textContent || ''`)) === '已连接',
    await evaluate(`document.querySelector('.pill-label')?.textContent || ''`),
  );
  runner.check(
    'bootstrap 全部走 RPC（info/sessions/snapshot）',
    ['/api/info', '/api/sessions', `/api/sessions/${SESSION_ID}/snapshot`].every((item) =>
      service.rpcCalls.some((call) => call.path === item),
    ),
    JSON.stringify(service.rpcCalls.map((call) => `${call.method} ${call.path}`)),
  );
  runner.check(
    '客户端发出了应用层 ping（中继心跳）',
    service.pingCount >= 1,
    `pings=${service.pingCount}`,
  );
  runner.check(
    '首次连接不发 resume（没有本地 lastSeq，走全量补发）',
    service.resumeSeen.length === 0,
    `resumes=${JSON.stringify(service.resumeSeen)}`,
  );

  // -- prompt + permission over RPC --------------------------------------
  await evaluate(setterExpression('.composer textarea', '请删除 /tmp/nini-e2e 下的临时文件'));
  await must(
    '发送按钮可用（会话已就绪）',
    `!document.querySelector('.composer-actions .btn.primary')?.disabled`,
  );
  await evaluate(clickExpression('.composer-actions .btn.primary'));

  await must(
    '发送 prompt 走 RPC 并立即回执（用户消息渲染）',
    `document.body.textContent.includes('请删除 /tmp/nini-e2e 下的临时文件')`,
  );
  runner.check(
    'prompt 以 RPC POST 发出',
    service.rpcCalls.some(
      (call) => call.method === 'POST' && call.path === `/api/sessions/${SESSION_ID}/prompt`,
    ),
  );

  await must(
    '收到 permission.requested 并弹窗',
    `!!document.querySelector('.modal-actions .btn.primary')`,
  );
  const modalText = await evaluate(`document.querySelector('.modal')?.textContent || ''`);
  runner.check(
    '权限弹窗展示工具与标题',
    modalText.includes('bash') && modalText.includes('删除'),
    modalText.slice(0, 120),
  );
  runner.check(
    'assistant 流式文本已渲染',
    await evaluate(`document.body.textContent.includes('准备删除 3 个临时文件')`),
  );

  await evaluate(clickExpression('.modal-actions .btn.primary'));
  await must('点「允许」后弹窗关闭', `!document.querySelector('.modal-backdrop')`, 10000);
  runner.check(
    '审批以 RPC POST 发出',
    service.rpcCalls.some(
      (call) => call.method === 'POST' && call.path === '/api/permissions/req_1',
    ),
  );
  await must(
    'permission.resolved 到达并继续流式输出',
    `document.body.textContent.includes('已按授权删除 3 个临时文件。')`,
  );
  runner.check(
    'toast 标注审批人 web',
    await evaluate(`document.querySelector('.toasts')?.textContent.includes('web 允许') === true`),
  );
  const seqBefore = Number(
    (await evaluate(`document.querySelector('.pill-seq')?.textContent || '0'`)).replace(/\D+/g, ''),
  );
  runner.check('lastSeq 已推进（事件被应用）', seqBefore > 0, `seq=${seqBefore}`);

  // -- terminal works through the relay (§18), opened on demand ----------
  // No prefetch: the console must not allocate a shell for a panel nobody
  // opened. The PTY appears only after the user clicks 终端.
  runner.check(
    '未打开终端面板时不预取 PTY（0 次 pty.open）',
    service.ptyOpens.length === 0,
    `opens=${JSON.stringify(service.ptyOpens)}`,
  );

  // The 文件 / 终端 tabs live in the conversation head (`ChatView`); the top bar
  // keeps only the host/client switch, whose `.seg-btn` never mentions 终端.
  await evaluate(`(() => {
    const btn = document.querySelector('.chat-panel-tab[data-panel-tab="terminal"]');
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  await must(
    '终端面板在中继模式下连接到 shell',
    `document.querySelector('.term-status')?.textContent === '终端已连接'`,
    15000,
  );
  runner.check(
    '打开终端面板后在中继上开 PTY',
    service.ptyOpens.length >= 1,
    `opens=${JSON.stringify(service.ptyOpens)}`,
  );
  const firstPty = service.ptyOpens[0];
  runner.check(
    'pty.open 携带 cols/rows（终端尺寸来自 xterm）',
    firstPty && firstPty.cols > 0 && firstPty.rows > 0,
    JSON.stringify(firstPty),
  );
  await must(
    '终端渲染了 shell 输出的提示符',
    `(document.querySelector('.xterm-rows')?.textContent || '').includes('nini-e2e$')`,
    15000,
  );

  // Type into the real xterm textarea: keydown must turn into `pty.input`.
  await evaluate(`(() => {
    const el = document.querySelector('.xterm-helper-textarea');
    if (!el) return false;
    el.focus();
    return true;
  })()`);
  await page.send('Input.insertText', { text: 'echo relay-pty' });
  await page.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
    text: '\r',
  });
  await page.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
  });
  const ptyTyped = await (async () => {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (service.ptyInputs.some((frame) => String(frame.data ?? '').includes('echo relay-pty'))) {
        return true;
      }
      await sleep(100);
    }
    return false;
  })();
  runner.check(
    'xterm 键盘输入变成 pty.input 控制帧',
    ptyTyped,
    `inputs=${JSON.stringify(service.ptyInputs)}`,
  );
  await must(
    'pty.data 输出回显到终端（命令+输出）',
    `(document.querySelector('.xterm-rows')?.textContent || '').includes('echo relay-pty')`,
    15000,
  );
  runner.check(
    '终端 resize 通过 pty.resize 下发',
    service.ptyResizes.length >= 1,
    `resizes=${JSON.stringify(service.ptyResizes)}`,
  );

  // back to the file panel for the oversized-file check below
  await evaluate(`(() => {
    const btn = document.querySelector('.chat-panel-tab[data-panel-tab="files"]');
    if (!btn) return false;
    btn.click();
    return true;
  })()`);

  // -- oversized file is refused with a CLI hint (2 MiB guard) ------------
  // Clicking a tree row opens the read-only **preview dialog** now (2026-12-09,
  // centered modal); the 2 MiB guard (`MAX_FILE_BYTES`) lives in the panel's
  // editor, which is what 编辑 switches to. The guard is asserted where it is.
  await evaluate(`(() => {
    const row = [...document.querySelectorAll('.tree-row.is-file')].find((el) => el.textContent.includes('big.txt'));
    if (!row) return false;
    row.click();
    return true;
  })()`);
  await must(
    '3 MiB 文件的预览对话框打开（弹窗只读预览）',
    `!!document.querySelector('[data-testid="file-preview"]')`,
    15000,
  );
  await evaluate(`document.querySelector('[data-testid="file-preview-edit"]')?.click()`);
  await must(
    '3 MiB 文件在编辑页被 2 MiB 上限拒绝，并提示「文件过大，请用 CLI 查看」',
    `[...document.querySelectorAll('.banner.is-error')].some((el) => el.textContent.includes('文件过大，请用 CLI 查看'))`,
    15000,
  );

  // -- bridge drop → reconnect with since --------------------------------
  const openBefore = service.openCount;
  const resumeBefore = service.resumeSeen.length;
  // Read the cursor again: terminal output (§18) pushes `lastSeq` forward too.
  const seqAtDrop = Number(
    (await evaluate(`document.querySelector('.pill-seq')?.textContent || '0'`)).replace(/\D+/g, ''),
  );
  service.hangUp();
  const channelBack = await (async () => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (service.openCount > openBefore) return true;
      await sleep(100);
    }
    return false;
  })();
  runner.check(
    '中继断开后客户端自动重连（relay 重新 open 新通道）',
    channelBack,
    `opens=${service.openCount}`,
  );

  const resume = await (async () => {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (service.resumeSeen.length > resumeBefore) return service.resumeSeen.at(-1);
      await sleep(50);
    }
    return null;
  })();
  runner.check(
    '重连后发 resume 带 since（从 lastSeq 增量补发）',
    Boolean(resume) && resume.since === seqAtDrop && resume.since > 0,
    `resume=${JSON.stringify(resume)} lastSeq=${seqAtDrop}`,
  );
  // The relay measures open→resume latency with Date.now(); a loaded machine can
  // add a scheduler slice or two, so a 100ms bar reports 101ms/130ms as failures
  // even though the client behaved correctly. 150ms keeps the "resume rides the
  // open, not a later ping" contract while tolerating that jitter. Always print
  // the measured value so a real regression (e.g. resume after a heartbeat) is
  // still visible in the log.
  log(`· resume latency=${resume?.latencyMs}ms (open→resume)`);
  runner.check(
    'resume 在 open 后 150ms 内到达',
    Boolean(resume) && resume.latencyMs !== null && resume.latencyMs <= 150,
    `latency=${resume?.latencyMs}ms`,
  );
  await must(
    '重连后状态条回到已连接',
    `document.querySelector('.pill-label')?.textContent === '已连接'`,
    10000,
  );
  const messageCount = await evaluate(`document.querySelectorAll('.msg').length`);
  runner.check('重连没有重复渲染消息', messageCount === 2, `messages=${messageCount}`);

  // -- machine goes offline → explicit, honest state; no silent hang ------
  // 2026-12-08 (`342ab4d0`, "a daemon restart must not kill the client's relay
  // reconnect"): a machine-offline close (4403/4411) is **not fatal** any more —
  // the transport keeps reconnecting on a capped backoff instead of freezing the
  // console behind a `.relay-alert` banner. `.relay-alert` is left for the fatal
  // closes (a revoked token), which is a different scenario. What must still hold
  // is that the user is *told*: the pill says 重连中, the detail names the reason,
  // the composer says so, and nothing is silently wiped.
  service.stop();
  await must(
    'service 掉线时状态条切到「重连中」（不是静默卡住）',
    `document.querySelector('.pill-label')?.textContent === '重连中'`,
    20000,
  );
  const pillTitle = await evaluate(`document.querySelector('.pill')?.getAttribute('title') || ''`);
  runner.check(
    '状态说明原因（机器离线 / 断开）',
    /机器离线|离线|断开/.test(pillTitle),
    pillTitle.slice(0, 200),
  );
  const composerOffline = await evaluate(
    `document.querySelector('.composer textarea')?.getAttribute('placeholder') || ''`,
  );
  runner.check(
    '输入区写明「连接已断开，恢复后再发送」',
    composerOffline.includes('连接已断开'),
    composerOffline,
  );
  runner.check(
    '掉线前已渲染的消息没有被清空（不静默丢内容）',
    (await evaluate(`document.querySelectorAll('.msg').length`)) === 2,
    String(await evaluate(`document.querySelectorAll('.msg').length`)),
  );
}

/**
 * Failure path: a wrong code must be reported on the connect form (not a blank
 * console, not an infinite spinner), with the relay's error mapped to Chinese.
 */
async function runInvalidCodeScenario({ runner, page, relayWsUrl }) {
  const { evaluate, waitFor } = page;
  const must = makeMust(runner, waitFor);

  await must('错误配对码：连接页渲染', `!!document.querySelector('.mode-switch')`);
  await evaluate(`document.querySelectorAll('.mode-switch .mode-btn')[1].click()`);
  await evaluate(setterExpression('input[name="relayUrl"]', relayWsUrl));
  await evaluate(setterExpression('input[name="code"]', '000000'));
  await evaluate(clickExpression('button[type="submit"]'));

  await must(
    '未知配对码时给出可读错误（invalid_code）',
    `document.querySelector('.connect-error')?.textContent.includes('配对码无效或已过期') === true`,
    20000,
  );
  runner.check(
    '错误码场景不会进入控制台',
    (await evaluate(`!document.querySelector('.topbar')`)) === true,
  );
}

// ---------------------------------------------------------------------------
// orchestration
// ---------------------------------------------------------------------------

async function startRelay(port) {
  const output = [];
  const proc = spawn(
    'uv',
    ['run', 'nini-relay', '--host', '127.0.0.1', '--port', String(port), '--text-logs'],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        NINI_RELAY_RATE_LIMIT_PER_MIN: '600',
        NINI_RELAY_LOG_LEVEL: 'warning',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  proc.stdout.on('data', (chunk) => output.push(chunk.toString()));
  proc.stderr.on('data', (chunk) => output.push(chunk.toString()));
  const deadline = Date.now() + 60000;
  for (;;) {
    if (proc.exitCode !== null)
      throw new Error(`relay 启动失败：\n${output.join('').slice(-1500)}`);
    try {
      const { status, body } = await httpJson(`http://127.0.0.1:${port}/health`);
      if (status === 200 && body.ok === true) return { proc, output };
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline)
      throw new Error(`relay 60s 内没起来：\n${output.join('').slice(-1500)}`);
    await sleep(250);
  }
}

async function main() {
  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 45;
  const runner = createRunner().expect(EXPECTED_CHECKS);
  const state = { relay: null, service: null, staticServer: null, chrome: null, cdp: null };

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
    state.service?.stop();
    if (state.relay) {
      state.relay.proc.kill('SIGTERM');
      await sleep(300);
      if (state.relay.proc.exitCode === null) state.relay.proc.kill('SIGKILL');
    }
    if (state.staticServer) await new Promise((resolve) => state.staticServer.close(resolve));
  };

  try {
    buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
    if (!existsSync(path.join(DIST, 'index.html'))) {
      throw new Error('apps/web/dist 不存在，先跑 pnpm -C apps/web build');
    }

    const relayPort = await freePort();
    const webPort = await freePort();
    const relayHttp = `http://127.0.0.1:${relayPort}`;
    const webBase = `http://127.0.0.1:${webPort}`;
    log(`· relay ${relayHttp}`);
    log(`· web   ${webBase}`);

    state.relay = await startRelay(relayPort);
    state.service = new FakeService({
      relayHttp,
      machine: MACHINE,
      key: MACHINE_KEY,
      code: PAIRING_CODE,
    });
    await state.service.start();
    log(`· fake service 已上线（machine=${MACHINE}, code=${PAIRING_CODE}）`);

    state.staticServer = await startStaticServer({ port: webPort, distDir: DIST });
    state.chrome = await startChrome();
    state.cdp = await connectCdp(state.chrome.wsUrl);
    log(`· chrome headless on :${state.chrome.port}`);

    const page = await openPage(state.cdp, `${webBase}/connect`);
    try {
      await runScenario({ runner, page, service: state.service });
    } catch (error) {
      await captureFailure(state.cdp, page.sessionId);
      if (!(error instanceof Error && /step failed/.test(error.message))) {
        runner.check(
          '场景执行无异常',
          false,
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    const invalidPage = await openPage(state.cdp, `${webBase}/connect`);
    try {
      await runInvalidCodeScenario({
        runner,
        page: invalidPage,
        relayWsUrl: `ws://127.0.0.1:${relayPort}`,
      });
    } catch (error) {
      await captureFailure(state.cdp, invalidPage.sessionId);
      if (!(error instanceof Error && /step failed/.test(error.message))) {
        runner.check(
          '错误码场景执行无异常',
          false,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  } catch (error) {
    runner.check(
      '环境准备（relay/service/chrome）',
      false,
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    await cleanup();
  }

  const failed = runner.summary('E2E relay web');
  process.exit(failed === 0 && runner.results.length > 0 ? 0 : 1);
}

void main();
