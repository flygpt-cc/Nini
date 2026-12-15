#!/usr/bin/env node
/**
 * A text-only model refusing an image — real DOM, fake service.
 *
 *   node apps/web/scripts/e2e-image-error.mjs
 *
 * The provider really answers like this (measured against user models):
 *
 *   · gateway: `Unsupported Image`
 *   · GLM-5.3: `400 invalid_parameter_error: The current model only supports
 *     text modality and does not support image input. Please remove the image…`
 *
 * The console must turn that into an actionable banner —
 * 「当前模型不支持图片输入。请切换到视觉模型…」 + `provider · model` — and must
 * never print the raw provider payload. A non-image error keeps the generic
 * toast path (the banner is not a catch-all).
 *
 * Screenshot: `apps/web/screenshots/image-unsupported.png`.
 * Exit code 0 only when every check passed.
 *
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-image-error.mjs
 */

import { existsSync } from 'node:fs';
import { rm, writeFile, mkdir } from 'node:fs/promises';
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
const OUT = screenshots(WEB_DIR);

const TOKEN = 'e2e-image-error-token';
const SESSION_ID = 'ses_image_e2e';

const SESSION = {
  id: SESSION_ID,
  title: 'Image session',
  cwd: '/tmp/nini-image',
  model: 'glm-mainland/glm-5.3',
  status: 'idle',
  created_at: '2026-12-03T00:00:00.000Z',
  updated_at: '2026-12-03T00:00:00.000Z',
};

/** The exact provider wording we measured (GLM-5.3 / DeepSeek-style). */
const IMAGE_400 =
  '400 invalid_parameter_error: The current model only supports text modality and does not support image input. Please remove the image content and retry.';

class FakeImageService {
  constructor() {
    this.seq = 0;
    this.events = [];
    this.sockets = new Set();
    /** `'image'` | `'generic'` — what the next accepted prompt answers with. */
    this.nextFailure = 'image';
    this.calls = [];
    this.turn = 0;
  }

  async handle(req, res, url) {
    if (!url.pathname.startsWith('/api/')) return false;
    const pathname = url.pathname;
    this.calls.push(`${req.method} ${pathname}`);

    if (req.method === 'GET' && pathname === '/api/info') {
      this.json(res, 200, {
        server_id: 'srv_image_e2e',
        name: 'nini-image-e2e',
        version: '0.1.0-image',
        protocol: 1,
        workspace: '/tmp/nini-image',
        capabilities: ['files'],
        model: 'glm-5.3',
        model_source: 'file',
        provider_id: 'glm-mainland',
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/providers') {
      this.json(res, 200, { default: 'glm-mainland/glm-5.3', providers: {} });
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
      this.json(res, 200, { session: SESSION_ID, message_id: `msg_u${this.seq + 1}` });
      void this.driveTurn(this.nextFailure);
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/tree') {
      this.json(res, 200, { path: '.', children: [] });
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
          { server_id: 'srv_image_e2e', name: 'nini-image-e2e', protocol: 1 },
          0,
        ),
      );
      for (const event of this.events) if (event.seq > since) this.send(socket, event);
    });
  }

  /**
   * One turn: the user prompt lands, then the provider refuses. The refusal is
   * a protocol `error` event carrying the real gateway/GLM wording.
   */
  async driveTurn(kind) {
    this.turn += 1;
    const now = new Date().toISOString();
    this.emit('session.updated', { session: { ...SESSION, status: 'running', updated_at: now } });
    this.emit('message.created', {
      message: { id: 'msg_u1', session: SESSION_ID, role: 'user', created_at: now },
    });
    this.emit('part.updated', {
      message_id: 'msg_u1',
      part: { id: 'prt_u1', message_id: 'msg_u1', type: 'text', text: '看看这张图' },
    });
    await sleep(40);
    if (kind === 'image') {
      this.emit('error', {
        code: 'http_400',
        message: IMAGE_400,
        provider_id: 'glm-mainland',
        model: 'glm-5.3',
      });
    } else {
      this.emit('error', {
        code: 'http_503',
        message: '503 model_overloaded',
        provider_id: 'glm-mainland',
        model: 'glm-5.3',
      });
    }
    this.emit('session.updated', { session: { ...SESSION, status: 'idle', updated_at: now } });
  }

  envelope(type, data, seq) {
    return { v: 1, seq, ts: new Date().toISOString(), type, session: SESSION_ID, data };
  }

  emit(type, data) {
    this.seq += 1;
    const event = this.envelope(type, data, this.seq);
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

  json(res, status, payload) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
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

async function sendDraft(page, text) {
  const { evaluate } = page;
  await evaluate(setterExpression('.composer textarea', text));
  await evaluate(clickExpression('.composer-actions .btn.primary'));
}

async function runScenario({ runner, page, service }) {
  const { evaluate, waitFor } = page;
  const must = makeMust(runner, waitFor);

  await must('连接页渲染', `!!document.querySelector('.mode-switch')`);
  await evaluate(setterExpression('input[name="baseUrl"]', ''));
  await evaluate(setterExpression('input[name="token"]', TOKEN));
  await evaluate(clickExpression('button[type="submit"]'));
  await must('进入控制台', `!!document.querySelector('.topbar')`, 20000);
  await must('会话列表加载', `document.body.textContent.includes('Image session')`);

  // --- 1. the provider refuses the image → readable banner ----------------
  await sendDraft(page, '看看这张图，描述一下');
  await must('出现「模型不支持图片」提示条', `!!document.querySelector('.image-turn')`, 20000);

  const banner = String(await evaluate(`document.querySelector('.image-turn')?.textContent || ''`));
  runner.check('提示条写明不支持图片输入', banner.includes('当前模型不支持图片输入'), banner);
  runner.check(
    '提示条建议切换视觉模型',
    banner.includes('GLM-4.6V') && banner.includes('Qwen-VL'),
    banner,
  );
  runner.check('提示条建议移除图片重发', banner.includes('移除图片'), banner);
  runner.check('提示条带 provider · model', banner.includes('glm-mainland · glm-5.3'), banner);
  runner.check('提示条不展示原始 400 JSON', !banner.includes('invalid_parameter_error'), banner);

  const bodyText = String(await evaluate(`document.body.textContent || ''`));
  runner.check('页面没有原始 provider 错误', !bodyText.includes('invalid_parameter_error'));
  runner.check('页面没有裸的 400 状态码', !bodyText.includes('400 invalid_parameter_error'));
  const toastText = String(await evaluate(`document.querySelector('.toasts')?.textContent || ''`));
  runner.check(
    'toast 里也没有原始 JSON',
    !toastText.includes('invalid_parameter_error'),
    toastText,
  );
  await shoot(page, 'image-unsupported.png');

  // --- 1b. the same banner in the dark archive theme ---------------------
  await evaluate(`document.documentElement.setAttribute('data-theme', 'dark')`);
  await sleep(200);
  const darkBg = String(
    await evaluate(`getComputedStyle(document.querySelector('.image-turn')).backgroundColor`),
  );
  runner.check('深色主题下提示条不是浅色底', !/255,\s*255,\s*255/.test(darkBg), darkBg);
  await shoot(page, 'image-unsupported-dark.png');
  await evaluate(`document.documentElement.setAttribute('data-theme', 'light')`);
  await sleep(120);

  // --- 2. dismiss clears the banner --------------------------------------
  await evaluate(clickExpression('.image-turn .btn'));
  await must('关闭后提示条消失', `!document.querySelector('.image-turn')`, 5000);

  // --- 3. a non-image error keeps the generic toast path ------------------
  service.nextFailure = 'generic';
  await sendDraft(page, '再问一句');
  await must('普通错误仍以 toast 呈现', `!!document.querySelector('.toast-error')`, 20000);
  const genericToast = String(
    await evaluate(`document.querySelector('.toasts')?.textContent || ''`),
  );
  runner.check(
    '普通错误 toast 带 provider · model',
    genericToast.includes('glm-mainland · glm-5.3'),
    genericToast,
  );
  runner.check('普通错误不会误报成图片不支持', !genericToast.includes('不支持图片'));
  runner.check(
    '普通错误不弹出图片提示条',
    !String(await evaluate(`document.body.textContent || ''`)).includes('当前模型不支持图片'),
  );
}

async function main() {
  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 18;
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
    state.service = new FakeImageService();
    state.staticServer = await startStaticServer({
      port: webPort,
      distDir: DIST,
      handleRequest: (req, res, url) => state.service.handle(req, res, url),
    });
    state.service.attachWebSocket(state.staticServer);
    log(`· fake image service + web on ${webBase}`);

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

    const failed = runner.summary('image-error e2e');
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
