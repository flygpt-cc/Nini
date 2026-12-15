#!/usr/bin/env node
/**
 * Contract §23 approval scopes against the **real service** (no fake backend).
 *
 *   node apps/web/scripts/e2e-permission-scope-real.mjs
 *
 * One user prompt drives a real `nini_core` agent turn that calls the real
 * `bash` tool three times in a row. Only the first call needs approval; the
 * approval answers `{scope:"turn", tool:"bash"}` and the other two must be
 * served from the scope table, broadcast as `permission.resolved{by:"policy"}`.
 *
 * The only fake part is the model: a deterministic OpenAI-compatible SSE
 * endpoint that emits three bash tool calls, one per model round.
 *
 * Checks:
 *  1. exactly ONE `permission.requested` for the turn;
 *  2. exactly TWO `permission.resolved{by:"policy", scope:"turn", tool:"bash"}`;
 *  3. three `tool.result`s (the commands really ran);
 *  4. the REST answer echoes `{scope:"turn", tool:"bash"}`.
 *
 * Prints the permission events so the run can be pasted as evidence.
 *
 * Exit code 0 only when every check passes.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import WS from 'ws';

import { createRunner, freePort, httpJson, log, sleep } from './lib/e2e-harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const PYTHON = path.join(REPO_ROOT, '.venv', 'bin', 'python');

const CALLS = 3;

function chunk(delta, finish = null) {
  return {
    id: 'chatcmpl-scope-e2e',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'nini-e2e',
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

function textChunks(text, size = 6) {
  const pieces = [];
  for (let index = 0; index < text.length; index += size)
    pieces.push(text.slice(index, index + size));
  return (pieces.length ? pieces : ['']).map((piece) => chunk({ content: piece }));
}

class FakeModel {
  constructor() {
    this.server = null;
    this.baseUrl = '';
    this.rounds = 0;
  }

  /** One model round: a bash call until `CALLS` have been made, then text. */
  turn(payload) {
    const messages = payload?.messages ?? [];
    const made = messages.filter(
      (item) =>
        item?.role === 'assistant' && Array.isArray(item.tool_calls) && item.tool_calls.length,
    ).length;
    this.rounds += 1;
    if (made >= CALLS) return textChunks('三个 bash 都跑完了。');
    const index = made + 1;
    return [
      chunk({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: `call_bash_${index}`,
            type: 'function',
            function: { name: 'bash', arguments: '' },
          },
        ],
      }),
      chunk({
        tool_calls: [
          {
            index: 0,
            function: { arguments: JSON.stringify({ command: `echo scope-step-${index}` }) },
          },
        ],
      }),
      chunk({}, 'tool_calls'),
    ];
  }

  async start() {
    this.server = createServer(async (req, res) => {
      if (req.method !== 'POST' || !req.url?.startsWith('/v1/chat/completions')) {
        res.writeHead(404).end();
        return;
      }
      const buffers = [];
      for await (const part of req) buffers.push(part);
      let payload;
      try {
        payload = JSON.parse(Buffer.concat(buffers).toString('utf8'));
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

async function startService({ home, workspace, port, modelUrl }) {
  if (!existsSync(PYTHON)) throw new Error(`找不到 ${PYTHON}：先 uv sync`);
  const output = [];
  const proc = spawn(
    PYTHON,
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
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        NINI_RUNTIME: 'core',
        NINI_HOME: home,
        NINI_BASE_URL: modelUrl,
        NINI_MODEL: 'nini-e2e',
        NINI_API_KEY: 'e2e',
        NO_PROXY: '127.0.0.1,localhost',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  proc.stdout.on('data', (part) => output.push(part.toString()));
  proc.stderr.on('data', (part) => output.push(part.toString()));
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60000;
  for (;;) {
    if (proc.exitCode !== null) {
      throw new Error(`service 启动失败：\n${output.join('').slice(-2000)}`);
    }
    try {
      const { status } = await httpJson(`${base}/health`);
      if (status === 200) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline)
      throw new Error(`service 60s 没起来：\n${output.join('').slice(-2000)}`);
    await sleep(150);
  }
  const token = (await readFile(path.join(home, 'token'), 'utf8')).trim();
  return { proc, base, token, output };
}

async function waitUntil(check, timeout = 30000, interval = 100) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await Promise.resolve()
      .then(check)
      .catch(() => undefined);
    if (value) return value;
    if (Date.now() > deadline) return undefined;
    await sleep(interval);
  }
}

async function main() {
  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 5;
  const runner = createRunner().expect(EXPECTED_CHECKS);
  const home = await mkdtemp(path.join(os.tmpdir(), 'nini-scope-home-'));
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'nini-scope-ws-'));
  const model = await new FakeModel().start();
  const port = await freePort();
  let service = null;
  let socket = null;

  try {
    service = await startService({ home, workspace, port, modelUrl: model.baseUrl });
    log(`· real service ${service.base} · model ${model.baseUrl}`);

    const headers = {
      authorization: `Bearer ${service.token}`,
      'content-type': 'application/json',
    };
    const created = await httpJson(`${service.base}/api/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'scope e2e' }),
    });
    const sessionId = created.body?.session?.id ?? created.body?.id;
    if (!sessionId) throw new Error(`创建会话失败：${JSON.stringify(created)}`);

    /** Every event the service broadcasts for the session. */
    const events = [];
    const wsUrl = `ws://127.0.0.1:${port}/ws?since=0&token=${encodeURIComponent(service.token)}`;
    socket = new WS(wsUrl);
    socket.on('message', (raw) => {
      try {
        const event = JSON.parse(raw.toString());
        if (event.session && event.session !== sessionId) return;
        events.push(event);
      } catch {
        /* ignore */
      }
    });
    await new Promise((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });

    const prompted = await httpJson(`${service.base}/api/sessions/${sessionId}/prompt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: '连续跑三段 bash' }),
    });
    if (prompted.status !== 200) throw new Error(`prompt 失败：${JSON.stringify(prompted)}`);

    // First bash: the only request a human ever sees.
    const first = await waitUntil(
      () => events.find((event) => event.type === 'permission.requested'),
      30000,
    );
    if (!first) throw new Error('30s 内没有收到 permission.requested');
    runner.check(
      '真实 service 为第一个 bash 发出审批请求',
      first.data?.request?.tool === 'bash',
      JSON.stringify(first.data),
    );

    const resolved = await httpJson(
      `${service.base}/api/permissions/${encodeURIComponent(first.data.request.id)}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'allow', by: 'web', scope: 'turn', tool: 'bash' }),
      },
    );
    runner.check(
      'REST 回执回显 {scope:"turn", tool:"bash"}',
      resolved.body?.scope === 'turn' && resolved.body?.tool === 'bash',
      JSON.stringify(resolved.body),
    );

    // Wait for the turn to finish (3 tool results + idle session).
    await waitUntil(
      () =>
        events.filter((event) => event.type === 'tool.result').length >= CALLS &&
        events.some((event) => event.type === 'message.completed'),
      60000,
    );

    const requested = events.filter((event) => event.type === 'permission.requested');
    const policy = events.filter(
      (event) => event.type === 'permission.resolved' && event.data?.by === 'policy',
    );
    const results = events.filter((event) => event.type === 'tool.result');

    runner.check(
      '整个回合只有 1 次审批弹窗（后两次静默）',
      requested.length === 1,
      `requested=${requested.length}`,
    );
    runner.check(
      '后两次由 policy 放行（2 次，scope=turn, tool=bash）',
      policy.length === 2 &&
        policy.every(
          (event) =>
            event.data?.scope === 'turn' &&
            event.data?.tool === 'bash' &&
            event.data?.decision === 'allow',
        ),
      JSON.stringify(policy.map((event) => event.data)),
    );
    runner.check(
      '三段 bash 都真的执行了',
      results.length === CALLS &&
        results.every((event) => ['done', 'completed', 'ok'].includes(event.data?.status)),
      `results=${results.length} statuses=${JSON.stringify(results.map((event) => event.data?.status))}`,
    );

    log('');
    log('permission events:');
    for (const event of events.filter((item) => item.type.startsWith('permission.'))) {
      log(`  seq=${event.seq} ${event.type} ${JSON.stringify(event.data)}`);
    }

    const failed = runner.summary('permission-scope real service');
    process.exit(failed === 0 ? 0 : 1);
  } catch (error) {
    log(`FATAL: ${error?.stack || error}`);
    log(`service log:\n${(service?.output ?? []).join('').slice(-3000)}`);
    process.exit(1);
  } finally {
    try {
      socket?.close();
    } catch {
      /* ignore */
    }
    if (service?.proc && service.proc.exitCode === null) service.proc.kill('SIGTERM');
    await model.stop();
    await rm(home, { recursive: true, force: true }).catch(() => {});
    await rm(workspace, { recursive: true, force: true }).catch(() => {});
  }
}

await main();
