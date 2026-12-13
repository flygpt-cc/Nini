#!/usr/bin/env node
/**
 * 悬浮输入坞截图（深 / 浅两张），用于设计评审与交付证据。
 *
 *   node apps/web/scripts/capture-dock.mjs
 *
 * 输出：
 *   apps/web/screenshots/dock-light.png
 *   apps/web/screenshots/dock-dark.png
 *
 * 为什么要一个假服务而不是 `?mock=1`：mock 的能力位里没有 `projects.list` /
 * `sessions.model`，项目 chip 会被降级隐藏，截出来只有两个 chip —— 不是要评审
 * 的那张卡。这里起一个最小同名服务（与 `e2e-context-bar.mjs` 同一份契约），
 * 会话带 project / path / agent / model，三项都在。
 *
 * 截图裁到视口底部 380px（×2 像素密度）：卡片的圆角、内分隔、阴影和高光在这
 * 个尺寸下才看得清，同时上下都还能看到一点页面背景 / 消息流。
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import WS from 'ws';

import {
  buildWeb,
  connectCdp,
  freePort,
  log,
  openPage,
  sleep,
  startChrome,
  startStaticServer,
  stopChrome,
} from './lib/e2e-harness.mjs';
import { screenshots } from './screenshot-out.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const OUT = screenshots(WEB_DIR);
const TOKEN = 'capture-dock-token';
const SESSION_ID = 'ses_dock_shot';

const SESSION = {
  id: SESSION_ID,
  title: '悬浮输入坞',
  cwd: '/w/nini/apps/web',
  model: 'alpha/alpha-1',
  status: 'idle',
  created_at: '2026-12-07T00:00:00.000Z',
  updated_at: '2026-12-07T00:00:00.000Z',
  project_id: 'prj_nini',
  path: 'apps/web',
  agent: 'claude',
};

const PROJECTS = [{ id: 'prj_nini', name: 'nini', path: '/w/nini', remote: null, sessions: 1 }];

/** 背景里放几行消息，截图才能看出「卡片浮在消息流上」。 */
const MESSAGES = [
  ['user', '把输入区和选择器合成一张悬浮卡片，和手机端同构。'],
  ['assistant', '好。卡片内边距 14 / 14 / 10，圆角 22，上下文行用一条 1px 内分隔。'],
  ['user', '底部要预留安全距离，别贴边。'],
  ['assistant', '底部留白 = max(16px, safe-area + 8px)，滚动区让出整块底栏 + 12px。'],
].map(([role, text], index) => ({
  id: `msg_dock_${index}`,
  session: SESSION_ID,
  role,
  created_at: new Date(Date.UTC(2026, 11, 7, 0, 0, index * 10)).toISOString(),
  seq: index + 1,
  parts: [{ id: `msg_dock_${index}_p0`, message_id: `msg_dock_${index}`, type: 'text', text }],
}));

class FakeService {
  constructor() {
    this.seq = 10;
    this.sockets = new Set();
    this.wss = null;
  }

  async handle(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== '/health' && !pathname.startsWith('/api/')) return false;
    if (pathname === '/health') {
      this.json(res, 200, { ok: true, name: 'nini-dock-shot', version: '0.1.0' });
      return true;
    }
    if ((req.headers.authorization || '') !== `Bearer ${TOKEN}`) {
      this.json(res, 401, { code: 'unauthorized', message: 'bad token' });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/info') {
      this.json(res, 200, {
        server_id: 'srv_dock_shot',
        name: 'nini-dock-shot',
        version: '0.1.0',
        protocol: 1,
        workspace: '/w/nini',
        capabilities: ['files', 'providers', 'sessions.model', 'projects.list', 'agents.multi'],
        model: 'alpha/alpha-1',
        model_source: 'file',
        provider_id: 'alpha',
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/projects') {
      this.json(res, 200, { items: PROJECTS });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/agents') {
      this.json(res, 200, {
        items: [
          {
            id: 'claude',
            name: 'Claude Code',
            transport: 'stdio',
            default: true,
            running: true,
            capabilities: [],
            error: null,
          },
        ],
        default: 'claude',
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/providers') {
      this.json(res, 200, {
        default: 'alpha/alpha-1',
        providers: [
          {
            id: 'alpha',
            name: 'Alpha',
            base_url: 'https://example.invalid/v1',
            models: [{ id: 'alpha-1', name: 'Alpha One' }],
            has_key: true,
            source: 'manual',
          },
        ],
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/sessions') {
      this.json(res, 200, { items: [SESSION], has_more: false, next_before: null });
      return true;
    }
    const snapshot = /^\/api\/sessions\/([^/]+)\/snapshot$/.exec(pathname);
    if (req.method === 'GET' && snapshot) {
      this.json(res, 200, {
        session: SESSION,
        messages: MESSAGES,
        parts: [],
        last_seq: this.seq,
        has_more: false,
        oldest_seq: 1,
      });
      return true;
    }
    if (/^\/api\/sessions\/[^/]+\/(messages|queue|children)$/.test(pathname)) {
      this.json(res, 200, { items: [], has_more: false, oldest_seq: null });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/tree') {
      this.json(res, 200, { path: '.', children: [] });
      return true;
    }
    this.json(res, 404, { code: 'not_found', message: `${req.method} ${pathname}` });
    return true;
  }

  attachWebSocket(server) {
    this.wss = new WS.Server({ server, path: '/ws' });
    this.wss.on('connection', (socket) => {
      this.sockets.add(socket);
      this.send(socket, {
        v: 1,
        seq: this.seq,
        ts: new Date().toISOString(),
        type: 'server.hello',
        data: { seq: this.seq, server_id: 'srv_dock_shot' },
      });
      socket.on('close', () => this.sockets.delete(socket));
    });
  }

  close() {
    for (const socket of this.sockets) {
      try {
        socket.close();
      } catch {
        /* ignore */
      }
    }
    this.wss?.close();
  }

  send(socket, message) {
    try {
      socket.send(JSON.stringify(message));
    } catch {
      /* ignore */
    }
  }

  json(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
    });
    res.end(body);
  }
}

async function main() {
  const service = new FakeService();
  const port = await freePort();
  const server = await startStaticServer({
    port,
    distDir: path.join(WEB_DIR, 'dist'),
    handleRequest: (req, res, url) => service.handle(req, res, url),
  });
  service.attachWebSocket(server);
  const base = `http://127.0.0.1:${port}`;

  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);
  await mkdir(OUT, { recursive: true });

  try {
    for (const theme of ['light', 'dark']) {
      const page = await openPage(cdp, 'about:blank');
      await page.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `window.__NINI_DESKTOP__ = { shell: 'tauri', mode: 'host', port: 47821,
          workspace: 'default', project: '/w/nini', projectSelected: true };`,
      });
      await page.send('Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 900,
        deviceScaleFactor: 2,
        mobile: false,
      });
      await page.send('Page.navigate', { url: `${base}/connect` });
      await page.waitFor(`!!document.querySelector('.mode-switch')`, 20000);
      await page.evaluate(`(() => {
        localStorage.setItem('nini.theme', ${JSON.stringify(theme)});
        localStorage.setItem('nini.web.connection', JSON.stringify({
          mode: 'direct',
          baseUrl: location.origin,
          token: ${JSON.stringify(TOKEN)},
        }));
        return true;
      })()`);
      await page.send('Page.navigate', { url: `${base}/` });
      await page.waitFor(
        `!!document.querySelector('.session-item') && !!document.querySelector('.composer')`,
        25000,
      );
      await page.evaluate(`document.querySelector('.session-item')?.click()`);
      await page.waitFor(`!!document.querySelector('.context-bar')`, 15000);
      // 让最后一条消息、坞高度、阴影都落定。
      await sleep(600);

      const row = await page.evaluate(`(() => {
        const bar = document.querySelector('.context-bar');
        return [...bar.children].map((el) => {
          const r = el.getBoundingClientRect();
          return {
            cls: el.className,
            text: el.textContent.trim(),
            x: Math.round(r.left),
            y: Math.round(r.top),
            w: Math.round(r.width),
            h: Math.round(r.height),
          };
        });
      })()`);
      log(`· 1280 ${theme} 上下文行：${JSON.stringify(row)}`);

      const clip = { x: 0, y: 520, width: 1280, height: 380, scale: 1 };
      const { data } = await page.send('Page.captureScreenshot', {
        format: 'png',
        clip,
        captureBeyondViewport: false,
      });
      const file = path.join(OUT, `dock-${theme}.png`);
      await writeFile(file, Buffer.from(data, 'base64'));
      log(`· 截图：screenshots/dock-${theme}.png`);
      await page.send('Page.close');
    }

    // Phone sanity shot (not a deliverable): 390px, same fake service.
    {
      const page = await openPage(cdp, 'about:blank');
      await page.send('Emulation.setDeviceMetricsOverride', {
        width: 390,
        height: 844,
        deviceScaleFactor: 2,
        mobile: true,
      });
      await page.send('Page.navigate', { url: `${base}/connect` });
      await page.waitFor(`!!document.querySelector('.mode-switch')`, 20000);
      await page.evaluate(`(() => {
        localStorage.setItem('nini.theme', 'light');
        localStorage.setItem('nini.web.connection', JSON.stringify({
          mode: 'direct',
          baseUrl: location.origin,
          token: ${JSON.stringify(TOKEN)},
        }));
        return true;
      })()`);
      await page.send('Page.navigate', { url: `${base}/` });
      await page.waitFor(
        `!!document.querySelector('.session-item') && !!document.querySelector('.composer')`,
        25000,
      );
      await page.evaluate(`document.querySelector('.session-item')?.click()`);
      await page.waitFor(`!!document.querySelector('.context-bar')`, 15000);
      await sleep(600);
      const row = await page.evaluate(`(() => {
        const bar = document.querySelector('.context-bar');
        return [...bar.children].map((el) => {
          const r = el.getBoundingClientRect();
          return {
            cls: el.className,
            text: el.textContent.trim(),
            x: Math.round(r.left), y: Math.round(r.top),
            w: Math.round(r.width), h: Math.round(r.height),
          };
        });
      })()`);
      log(`· 390 上下文行：${JSON.stringify(row)}`);
      const dbg = await page.evaluate(`(() => {
        const q = (s) => document.querySelector(s);
        const pick = (el) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          const s = getComputedStyle(el);
          return { w: Math.round(r.width), h: Math.round(r.height), display: s.display,
            minW: s.minWidth, maxW: s.maxWidth, flex: s.flex, pos: s.position,
            overflow: s.overflow, fontSize: s.fontSize, color: s.color, opacity: s.opacity,
            visibility: s.visibility };
        };
        return {
          bar: pick(q('.context-bar')),
          modelItem: pick(q('.context-model')),
          picker: pick(q('.context-model .model-picker')),
          trigger: pick(q('.context-model .model-trigger')),
          triggerText: q('.context-model .model-trigger')?.textContent,
        };
      })()`);
      log(`· 390 model debug：${JSON.stringify(dbg)}`);
      const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
      await writeFile(path.join(OUT, 'dock-390.png'), Buffer.from(data, 'base64'));
      log('· 截图：screenshots/dock-390.png');
      await page.send('Page.close');
    }
  } finally {
    cdp.close?.();
    await stopChrome(chrome);
    service.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
await main();
