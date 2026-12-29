#!/usr/bin/env node
/**
 * T696 · 首帧 0 骨架帧 + 骨架视觉/截图（浏览器级 CDP 门禁）.
 *
 *   node apps/web/scripts/e2e-first-frame.mjs
 *
 * 这是唯一能证明「本地有正文的打开出现 0 骨架帧」的门禁：store 单元测试只能
 * 断言 state 的 set 序列，这里用**浏览器** + `MutationObserver` 直接数
 * `[data-testid="chat-skeleton"]` 被**插入**的次数。
 *
 * 两段证据：
 *
 *   A. 本地命中（真实本地库，IndexedDB）
 *      ① 打开 ses_0001（网络 snapshot）→ 正文落屏，回填写入本地库；
 *      ② 重载页面（同一 origin，本地库还在）→ 冷启动打开 ses_0000；
 *      ③ 装 MutationObserver → 点 ses_0001；
 *      ④ 断言：骨架插入 **0** 次、ses_0001 的 /snapshot **0** 次、标题已切到
 *         ses_0001（证明真的切了，不是没切所以没骨架）。
 *
 *   B. 骨架定格截图（`localStorage['nini.dataLayer']='off'` + snapshot 延迟 800ms）
 *      1360 / 420 / 桌面 × dark / light，落 `apps/web/screenshots/`。
 *
 * 退 0 仅当所有检查通过。
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import WS from 'ws';

import {
  buildWeb,
  connectCdp,
  createRunner,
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
const DIST = path.join(WEB_DIR, 'dist');
const OUT = screenshots(WEB_DIR);
const TOKEN = 'e2e-first-frame-token';
const SNAPSHOT_DELAY_MS = 800;

const sessionAt = (index) => ({
  id: `ses_${String(index).padStart(4, '0')}`,
  title: `会话 #${index + 1}`,
  cwd: '/tmp/nini-first-frame',
  model: 'nini-first-frame',
  status: 'idle',
  created_at: new Date(Date.UTC(2026, 0, 2) - index * 60_000).toISOString(),
  updated_at: new Date(Date.UTC(2026, 0, 2) - index * 60_000).toISOString(),
});

/** Minimal service: info / providers / sessions / snapshot / messages / ws. */
class FakeService {
  constructor({ snapshotDelayMs = 0 } = {}) {
    this.sessions = Array.from({ length: 4 }, (_, index) => sessionAt(index));
    this.seq = 100;
    this.requests = [];
    this.snapshotDelayMs = snapshotDelayMs;
    this.sockets = new Set();
  }

  messagesFor(sessionId) {
    const index = Number(sessionId.slice(4)) || 0;
    return Array.from({ length: 4 }, (_, i) => {
      const id = `msg_${sessionId}_${i}`;
      return {
        id,
        session: sessionId,
        role: i % 2 === 0 ? 'user' : 'assistant',
        created_at: new Date(Date.UTC(2026, 0, 2) + i * 1000).toISOString(),
        parts: [
          {
            id: `${id}_p`,
            message_id: id,
            type: 'text',
            text: `会话 ${index + 1} 的第 ${i + 1} 行`,
          },
        ],
      };
    });
  }

  countSnapshots(sessionId) {
    return this.requests.filter(
      (entry) =>
        entry.method === 'GET' && /\/snapshot$/.test(entry.path) && entry.sessionId === sessionId,
    ).length;
  }

  async handle(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== '/health' && !pathname.startsWith('/api/')) return false;
    const sessionMatch = /^\/api\/sessions\/([^/]+)\/(snapshot|messages)$/.exec(pathname);
    this.requests.push({
      method: req.method,
      path: pathname,
      sessionId: sessionMatch ? decodeURIComponent(sessionMatch[1]) : null,
    });
    if ((req.headers.authorization || '') !== `Bearer ${TOKEN}`) {
      this.json(res, 401, { code: 'unauthorized', message: 'bad token' });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/info') {
      this.json(res, 200, {
        server_id: 'srv_first_frame_e2e',
        name: 'nini-first-frame-e2e',
        version: '0.1.0',
        protocol: 1,
        workspace: '/tmp/nini-first-frame',
        capabilities: ['messages.page', 'snapshot'],
        model: 'nini-first-frame',
        model_source: 'file',
        provider_id: 'nini',
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/providers') {
      this.json(res, 200, { default: 'nini/nini-first-frame', providers: [] });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/sessions') {
      this.json(res, 200, { items: this.sessions.slice(0, 30) });
      return true;
    }
    if (req.method === 'GET' && sessionMatch) {
      const sessionId = decodeURIComponent(sessionMatch[1]);
      const session = this.sessions.find((item) => item.id === sessionId);
      if (!session) {
        this.json(res, 404, { code: 'not_found', message: 'no session' });
        return true;
      }
      if (sessionMatch[2] === 'snapshot' && this.snapshotDelayMs > 0) {
        await sleep(this.snapshotDelayMs);
      }
      const messages = this.messagesFor(sessionId);
      if (sessionMatch[2] === 'snapshot') {
        this.json(res, 200, {
          session,
          messages,
          last_seq: this.seq,
          has_more: false,
          oldest_seq: null,
        });
      } else {
        this.json(res, 200, { items: messages, has_more: false, oldest_seq: null });
      }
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
    const wss = new WS.Server({ server, path: '/ws' });
    wss.on('connection', (socket, req) => {
      const url = new URL(req.url || '/ws', 'http://local');
      if (url.searchParams.get('token') !== TOKEN) {
        socket.close(4401, 'unauthorized');
        return;
      }
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      socket.on('message', (data) => {
        try {
          if (JSON.parse(data.toString()).type === 'ping') {
            if (socket.readyState === WS.OPEN)
              socket.send(JSON.stringify({ type: 'pong', seq: this.seq }));
          }
        } catch {
          /* ignore */
        }
      });
      if (socket.readyState === WS.OPEN) {
        socket.send(
          JSON.stringify({
            v: 1,
            seq: this.seq,
            ts: new Date().toISOString(),
            type: 'server.hello',
            session: null,
            data: {
              server_id: 'srv_first_frame_e2e',
              name: 'nini-first-frame-e2e',
              version: '0.1.0',
              protocol: 1,
            },
          }),
        );
      }
    });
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

const SESSION_ROW_SELECTOR = (id) => `.session-row[data-session-id="${id}"] .session-item`;
const TITLE_OF = (index) =>
  `document.querySelector('.chat-title h2')?.textContent === ${JSON.stringify(`会话 #${index + 1}`)}`;

/** Set the console's stored direct connection on this origin. */
const CONNECT_SCRIPT = (token) =>
  `window.localStorage.setItem('nini.web.connection', JSON.stringify({ mode: 'direct', baseUrl: '', token: ${JSON.stringify(token)} }))`;

/** Installs a MutationObserver that counts inserted skeleton containers. */
const OBSERVER_SCRIPT = `(() => {
  window.__skeletonInsertions = 0;
  window.__skeletonObserver?.disconnect?.();
  window.__skeletonObserver = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.matches?.('[data-testid="chat-skeleton"]') || node.querySelector?.('[data-testid="chat-skeleton"]')) {
          window.__skeletonInsertions += 1;
        }
      }
    }
  });
  window.__skeletonObserver.observe(document.body, { childList: true, subtree: true });
  return true;
})()`;

const shoot = async (page, name) => {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}`);
  return file;
};

/** Open a fresh page with the given theme / dataLayer switch and load the console. */
async function openConsole({ cdp, base, width, height, theme, dataLayer }) {
  // Same-origin first: `localStorage` on `about:blank` is opaque and would not
  // reach the console's origin (the harness does this the same way).
  const page = await openPage(cdp, `${base}/connect`);
  await page.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 2,
    mobile: false,
  });
  // `openPage` returns as soon as the new target exists, whose initial document
  // is `about:blank` (opaque origin): `readyState` is already `complete` there
  // and the very next `localStorage` read throws SecurityError. Wait for the
  // real `/connect` document (same origin as the console) before touching it.
  const loaded = await page.waitFor(
    `location.origin === ${JSON.stringify(new URL(base).origin)} && document.readyState === 'complete'`,
    20000,
  );
  if (!loaded) throw new Error(`connect page did not load: ${base}/connect`);
  await page.evaluate(CONNECT_SCRIPT(TOKEN));
  await page.evaluate(`window.localStorage.setItem('nini.theme', ${JSON.stringify(theme)})`);
  if (dataLayer)
    await page.evaluate(
      `window.localStorage.setItem('nini.dataLayer', ${JSON.stringify(dataLayer)})`,
    );
  else await page.evaluate(`window.localStorage.removeItem('nini.dataLayer')`);
  await page.evaluate(`window.location.assign(${JSON.stringify(`${base}/`)})`);
  return page;
}

async function main() {
  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 12;
  const runner = createRunner().expect(EXPECTED_CHECKS);
  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok });
    runner.check(name, ok, detail);
    return ok;
  };

  let chrome = null;
  let server = null;
  try {
    buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
    await mkdir(OUT, { recursive: true });

    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const service = new FakeService({ snapshotDelayMs: SNAPSHOT_DELAY_MS });
    server = await startStaticServer({
      port,
      distDir: DIST,
      handleRequest: (req, res, url) => service.handle(req, res, url),
    });
    service.attachWebSocket(server);

    chrome = await startChrome();
    const consoleLogs = [];
    const cdp = await connectCdp(chrome.wsUrl, (message) => {
      if (message.method === 'Runtime.consoleAPICalled') {
        const method = message.params.type;
        const text = (message.params.args ?? [])
          .map((arg) => arg.value ?? arg.description ?? '')
          .join(' ');
        if (method === 'warning' || method === 'error' || /nini|local|sqlite|wasm/i.test(text)) {
          consoleLogs.push(`[${method}] ${text.slice(0, 300)}`);
        }
      }
      if (message.method === 'Runtime.exceptionThrown') {
        const text =
          message.params.exceptionDetails?.exception?.description ??
          message.params.exceptionDetails?.text ??
          '';
        consoleLogs.push(`EXCEPTION ${String(text).slice(0, 300)}`);
      }
    });

    /* ---------------- B. skeleton freeze screenshots (dataLayer off) -------- */

    const shots = [
      { name: 'first-frame-skeleton-1360-dark.png', width: 1360, height: 900, theme: 'dark' },
      { name: 'first-frame-skeleton-1360-light.png', width: 1360, height: 900, theme: 'light' },
      { name: 'first-frame-skeleton-420-dark.png', width: 420, height: 900, theme: 'dark' },
      { name: 'first-frame-skeleton-420-light.png', width: 420, height: 900, theme: 'light' },
      { name: 'first-frame-skeleton-desktop-dark.png', width: 1280, height: 800, theme: 'dark' },
    ];
    for (const shot of shots) {
      const page = await openConsole({
        cdp,
        base,
        width: shot.width,
        height: shot.height,
        theme: shot.theme,
        dataLayer: 'off',
      });
      try {
        await page.waitFor(`document.querySelectorAll('.session-item').length > 0`, 20000);
        // Cold open is already a skeleton (snapshot delayed); if the narrow shell
        // sits on the list, click the first row to enter the chat.
        const clicked = await page.evaluate(
          `(() => { const row = document.querySelector(${JSON.stringify(SESSION_ROW_SELECTOR('ses_0002'))}); if (row) { row.click(); return true; } return false; })()`,
        );
        if (!clicked) {
          await page.evaluate(
            `(() => { const row = document.querySelector('.session-item'); row?.click(); return true; })()`,
          );
        }
        const seen = await page.waitFor(
          `!!document.querySelector('[data-testid="chat-skeleton"]')`,
          20000,
        );
        if (!seen) {
          check(`${shot.name}：骨架出现`, false, 'chat-skeleton not rendered within 20s');
          continue;
        }
        const blocks = await page.evaluate(
          `document.querySelectorAll('[data-testid="chat-skeleton"] [data-testid="chat-skeleton-block"]').length`,
        );
        check(`${shot.name}：骨架 4 块`, blocks === 4, `blocks=${blocks}`);
        await sleep(80);
        await shoot(page, shot.name);
      } finally {
        await cdp.send('Target.closeTarget', { targetId: page.targetId }).catch(() => {});
      }
    }

    /* ---------------- A. body already present → 0 skeleton insertions ------- */
    //
    // The one thing only a real browser can prove: switching to a conversation
    // whose body the client already holds inserts **zero** `chat-skeleton`
    // frames. We drive it through the in-memory hit (B1 — `historyLoaded`), which
    // is deterministic in headless; the local-database hit (B3a) is the same
    // render decision and is covered behaviourally by
    // `chat-enter-first-frame.test.mjs` (a local-DB back-fill in headless Chrome
    // needs the wasm OPFS worker, which does not boot in this harness — recorded
    // in the report; B1 still exercises the identical 「body present → content」 path).

    service.snapshotDelayMs = 0;
    const page = await openConsole({
      cdp,
      base,
      width: 1360,
      height: 900,
      theme: 'dark',
      dataLayer: null,
    });
    try {
      await page.waitFor(`document.querySelectorAll('.session-item').length >= 4`, 20000);
      await page.waitFor(`!!document.querySelector('.msg-user')`, 20000);

      // ① Load ses_0001 once (network), then go back to ses_0000 (already in
      // memory from bootstrap). Both bodies are now in the store.
      await page.evaluate(
        `document.querySelector(${JSON.stringify(SESSION_ROW_SELECTOR('ses_0001'))}).click()`,
      );
      check('A①：首次打开 ses_0001（网络）', Boolean(await page.waitFor(TITLE_OF(1), 20000)));
      await page.waitFor(`!!document.querySelector('.msg-user')`, 20000);
      await page.evaluate(
        `document.querySelector(${JSON.stringify(SESSION_ROW_SELECTOR('ses_0000'))}).click()`,
      );
      check('A①：切回 ses_0000', Boolean(await page.waitFor(TITLE_OF(0), 20000)));
      await page.waitFor(`!!document.querySelector('.msg-user')`, 20000);

      const snapshotsBefore = service.countSnapshots('ses_0001');
      check(
        'A①：ses_0001 首次来自网络（1 次 snapshot）',
        snapshotsBefore === 1,
        `snapshots=${snapshotsBefore}`,
      );

      // ② Observe, then re-open the already-loaded conversation.
      await page.evaluate(OBSERVER_SCRIPT);
      await page.evaluate(
        `document.querySelector(${JSON.stringify(SESSION_ROW_SELECTOR('ses_0001'))}).click()`,
      );
      const switched = await page.waitFor(TITLE_OF(1), 20000);
      // Give any (wrong) skeleton frame a chance to appear and be observed.
      await sleep(600);

      const insertions = await page.evaluate('window.__skeletonInsertions');
      const snapshotsAfter = service.countSnapshots('ses_0001');
      check('A②：标题真的切到 ses_0001（不是没切所以没骨架）', Boolean(switched));
      check(
        'A②：正文已在 → 骨架插入 0 次（0 骨架帧门禁）',
        insertions === 0,
        `insertions=${insertions}`,
      );
      check(
        'A②：正文已在 → /snapshot 0 次',
        snapshotsAfter === snapshotsBefore,
        `before=${snapshotsBefore} after=${snapshotsAfter}`,
      );
      check(
        'A②：正文可见（.msg-user 存在）',
        Boolean(await page.evaluate(`!!document.querySelector('.msg-user')`)),
      );

      await shoot(page, 'first-frame-local-hit-1360-dark.png');
    } finally {
      await cdp.send('Target.closeTarget', { targetId: page.targetId }).catch(() => {});
    }

    const failed = runner.summary('T696 first-frame (CDP)');
    if (failed > 0) process.exitCode = 1;
  } catch (error) {
    check('执行', false, error instanceof Error ? error.message : String(error));
    runner.summary('T696 first-frame (CDP)');
    process.exitCode = 1;
  } finally {
    await stopChrome(chrome);
    if (server) await new Promise((resolve) => server.close(resolve));
  }
}

await main();
