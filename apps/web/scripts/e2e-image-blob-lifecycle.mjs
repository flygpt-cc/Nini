#!/usr/bin/env node
/**
 * The `blob:` lifecycle of a transcript image (T1078).
 *
 *   NINI_E2E_ALLOW_HIGH_SWAP=1 node apps/web/scripts/e2e-image-blob-lifecycle.mjs
 *   E2E_SKIP_BUILD=1 NINI_E2E_ALLOW_HIGH_SWAP=1 node apps/web/scripts/e2e-image-blob-lifecycle.mjs
 *
 * T1056 made the transcript fetch attachment bytes with `Authorization` and
 * paint them from a `blob:` URL. A `blob:` URL pins a whole image in memory
 * until `URL.revokeObjectURL` — there is no GC, the string is the only handle —
 * so "one object URL per image for the lifetime of the page" leaks one image per
 * distinct upload. This run counts `createObjectURL` vs `revokeObjectURL` in the
 * real page (a wrapper installed before the app boots) and pins:
 *
 *   A. 100 distinct images render → 100 object URLs created, 0 revoked while
 *      they are on screen;
 *   B. three `<img>`s of the *same* upload → one request (in-flight dedupe);
 *   C. switching session releases them: live object URLs land on the 48-entry
 *      cache window, the rest are revoked (create 101 → revoke 53);
 *   D. switching back only re-downloads what fell out of the window;
 *   E. a 401 and a 500 render a visible filename chip, never a broken-image
 *      glyph and never a white row;
 *   F. the lightbox reuses the same `blob:` URL — opening it makes no request;
 *   G. a loaded `<img>` survives `revokeObjectURL`, a *new* one built from the
 *      revoked URL does not — which is why the refcount must outlive the URL.
 *
 * Screenshots: `nini-image-blob-{grid,failures,lightbox}.png` (temp dir unless
 * `--update-baseline`).
 */

import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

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

const TOKEN = 'e2e-blob-token';
const SESSION_A = 'ses_blob_a';
const SESSION_B = 'ses_blob_b';
const IMAGE_COUNT = 100;

/* ----------------------------------------------- a real PNG (one pixel source) */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

function makePng(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const at = row + 1 + x * 3;
      raw[at] = Math.round((x / width) * 200 + 40);
      raw[at + 1] = Math.round((y / height) * 180 + 40);
      raw[at + 2] = 120;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const PNG = makePng(240, 180);

function imagePart(messageId, index, uploadId, name) {
  return {
    id: `prt_${messageId}_${index}`,
    message_id: messageId,
    type: 'file',
    state: {
      type: 'image',
      id: uploadId,
      name,
      mime: 'image/png',
      size: PNG.length,
      sha256: `${uploadId}hash`,
      width: 240,
      height: 180,
    },
  };
}

const SESSIONS = [
  {
    id: SESSION_A,
    title: 'Blob lifecycle: 100 images',
    cwd: '/tmp/nini-blob',
    model: 'nini-blob',
    status: 'idle',
    created_at: '2026-12-14T00:00:00.000Z',
    updated_at: '2026-12-14T00:10:00.000Z',
  },
  {
    id: SESSION_B,
    title: 'Another session',
    cwd: '/tmp/nini-blob',
    model: 'nini-blob',
    status: 'idle',
    created_at: '2026-12-14T00:00:00.000Z',
    updated_at: '2026-12-14T00:09:00.000Z',
  },
];

function message(id, parts, at) {
  return {
    id,
    session: SESSION_A,
    role: 'user',
    created_at: at,
    status: 'completed',
    parts,
  };
}

const GRID_MESSAGE = message(
  'msg_grid',
  Array.from({ length: IMAGE_COUNT }, (_, i) =>
    imagePart('msg_grid', i, `up_img_${i}`, `grid-${i}.png`),
  ),
  '2026-12-14T00:05:00.000Z',
);

const SHARED_MESSAGE = message(
  'msg_shared',
  [0, 1, 2].map((i) => imagePart('msg_shared', i, 'up_shared', 'shared.png')),
  '2026-12-14T00:06:00.000Z',
);

const FAILURE_MESSAGE = message(
  'msg_fail',
  [
    imagePart('msg_fail', 0, 'up_401', 'stale.png'),
    imagePart('msg_fail', 1, 'up_500', 'broken.png'),
  ],
  '2026-12-14T00:07:00.000Z',
);

/** Counts object URL traffic in the page — installed before the app boots. */
const COUNTER_SOURCE = `(() => {
  const create = URL.createObjectURL.bind(URL);
  const revoke = URL.revokeObjectURL.bind(URL);
  const counters = { created: [], revoked: [] };
  window.__blobLifecycle = counters;
  URL.createObjectURL = (blob) => {
    const url = create(blob);
    counters.created.push(url);
    return url;
  };
  URL.revokeObjectURL = (url) => {
    counters.revoked.push(url);
    revoke(url);
  };
})();`;

const STATS = `(() => {
  const c = window.__blobLifecycle || { created: [], revoked: [] };
  const revoked = new Set(c.revoked);
  const live = c.created.filter((url) => !revoked.has(url));
  return { created: c.created.length, revoked: c.revoked.length, live: live.length };
})()`;

class FakeBlobService {
  constructor() {
    this.seq = 0;
    this.events = [];
    this.sockets = new Set();
    /** id → how many times `GET /api/uploads/:id` was served (or refused). */
    this.uploadGets = new Map();
    this.queryTokens = [];
  }

  async handle(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== '/health' && !pathname.startsWith('/api/')) return false;

    const uploadGet = /^\/api\/uploads\/([^/]+)$/.exec(pathname);
    if (uploadGet && req.method === 'GET') {
      const id = uploadGet[1];
      this.uploadGets.set(id, (this.uploadGets.get(id) || 0) + 1);
      if (url.searchParams.has('token')) this.queryTokens.push(id);
      const auth = req.headers.authorization || '';
      if (id === 'up_401' || auth !== `Bearer ${TOKEN}`) {
        this.json(res, 401, { code: 'unauthorized', message: 'bad token' });
        return true;
      }
      if (id === 'up_500') {
        this.json(res, 500, { code: 'internal', message: 'boom' });
        return true;
      }
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      res.end(PNG);
      return true;
    }

    if (pathname === '/health') {
      this.json(res, 200, { ok: true, name: 'nini-blob-e2e', version: '0.1.0-blob' });
      return true;
    }

    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${TOKEN}`) {
      this.json(res, 401, { code: 'unauthorized', message: 'bad token' });
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/info') {
      this.json(res, 200, {
        server_id: 'srv_blob_e2e',
        name: 'nini-blob-e2e',
        version: '0.1.0-blob',
        protocol: 1,
        workspace: '/tmp/nini-blob',
        capabilities: ['files', 'uploads'],
        model: 'nini-blob',
        model_source: 'file',
        provider_id: null,
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/providers') {
      this.json(res, 200, { default: null, providers: [] });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/models') {
      this.json(res, 200, []);
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/sessions') {
      this.json(res, 200, { items: SESSIONS });
      return true;
    }
    const snapshot = /^\/api\/sessions\/([^/]+)\/snapshot$/.exec(pathname);
    if (req.method === 'GET' && snapshot) {
      const id = snapshot[1];
      const messages = id === SESSION_A ? [GRID_MESSAGE, SHARED_MESSAGE, FAILURE_MESSAGE] : [];
      this.json(res, 200, {
        session: SESSIONS.find((item) => item.id === id) ?? SESSIONS[0],
        messages,
        parts: [],
        last_seq: this.seq,
        has_more: false,
        oldest_seq: 1,
      });
      return true;
    }
    const older = /^\/api\/sessions\/([^/]+)\/messages$/.exec(pathname);
    if (req.method === 'GET' && older) {
      this.json(res, 200, { items: [], has_more: false, oldest_seq: 1 });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/tree') {
      this.json(res, 200, { path: '.', depth: 2, children: [] });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/content') {
      this.json(res, 200, {
        path: url.searchParams.get('path') ?? 'README.md',
        content: '# blob e2e\n',
        hash: 'hash_blob_readme',
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/diff') {
      this.json(res, 200, { path: url.searchParams.get('path') ?? 'README.md', diff: '' });
      return true;
    }
    this.json(res, 404, { code: 'not_found', message: `no route for ${pathname}` });
    return true;
  }

  attachWebSocket(server) {
    this.wss = new WS.Server({ server, path: '/ws' });
    this.wss.on('connection', (socket, req) => {
      const url = new URL(req.url || '/ws', 'http://local');
      if ((url.searchParams.get('token') || '') !== TOKEN) {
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
      });
      this.send(socket, {
        v: 1,
        seq: 0,
        ts: new Date().toISOString(),
        type: 'server.hello',
        session: null,
        data: {
          server_id: 'srv_blob_e2e',
          version: '0.1.0-blob',
          protocol: 1,
          workspace: '/tmp/nini-blob',
        },
      });
    });
  }

  send(socket, payload) {
    if (socket.readyState !== WS.OPEN) return;
    try {
      socket.send(JSON.stringify(payload));
    } catch {
      /* ignore */
    }
  }

  json(res, status, payload) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  }
}

async function capture(page, name) {
  await mkdir(OUT, { recursive: true });
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  await writeFile(path.join(OUT, name), Buffer.from(data, 'base64'));
  log(`· 截图：${path.join(OUT, name)}`);
}

const LOADED_IMAGES = `[...document.querySelectorAll('img.msg-image')].filter((img) => img.complete && img.naturalWidth > 0).length`;

/** Walk the whole transcript so `loading="lazy"` images actually load. */
async function loadEveryImage(page, expected) {
  await page.evaluate(`(() => {
    for (const img of document.querySelectorAll('img.msg-image')) img.loading = 'eager';
    return true;
  })()`);
  const deadline = Date.now() + 30000;
  let last = -1;
  while (Date.now() < deadline) {
    const loaded = Number(await page.evaluate(LOADED_IMAGES));
    if (loaded >= expected) return loaded;
    if (loaded === last) {
      await page.evaluate(`(() => {
        const el = document.querySelector('.chat-scroll');
        if (el) el.scrollTop = el.scrollTop < el.scrollHeight - el.clientHeight
          ? Math.min(el.scrollHeight, el.scrollTop + 600)
          : 0;
        return true;
      })()`);
    }
    last = loaded;
    await sleep(120);
  }
  return Number(await page.evaluate(LOADED_IMAGES));
}

async function main() {
  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 28;
  const runner = createRunner().expect(EXPECTED_CHECKS);
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  const service = new FakeBlobService();
  const port = await freePort();
  const server = await startStaticServer({
    port,
    distDir: DIST,
    handleRequest: (req, res, url) => service.handle(req, res, url),
  });
  service.attachWebSocket(server);
  const base = `http://127.0.0.1:${port}`;

  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);
  const page = await openPage(cdp, 'about:blank');
  const { evaluate } = page;
  const must = makeMust(runner, page.waitFor);

  try {
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: COUNTER_SOURCE });
    await page.send('Page.navigate', { url: `${base}/connect` });
    await must('连接页渲染', `!!document.querySelector('.mode-switch')`, 20000);
    runner.check(
      '对象 URL 计数器在应用启动前装好',
      (await evaluate(`!!window.__blobLifecycle`)) === true,
    );
    await evaluate(setterExpression('input[name="baseUrl"]', ''));
    await evaluate(setterExpression('input[name="token"]', TOKEN));
    await evaluate(clickExpression('button[type="submit"]'));
    await must('直连后进入控制台', `!!document.querySelector('.topbar')`, 20000);
    await must(
      `会话 A 的 ${IMAGE_COUNT} 张图进入 DOM`,
      `document.querySelectorAll('img.msg-image').length >= ${IMAGE_COUNT + 3}`,
      20000,
    );

    // ---- A. 100 images really load, and none of their URLs is revoked yet ----
    const loaded = await loadEveryImage(page, IMAGE_COUNT + 3);
    runner.check(
      `${IMAGE_COUNT + 3} 个 <img>（100 张不同 + 3 张同 id）加载完成`,
      loaded === IMAGE_COUNT + 3,
      `loaded=${loaded}`,
    );
    const afterGrid = /** @type {any} */ (await evaluate(STATS));
    runner.check(
      `A. 100+1 张图 → createObjectURL ${IMAGE_COUNT + 1} 次、revokeObjectURL 0 次`,
      afterGrid.created === IMAGE_COUNT + 1 && afterGrid.revoked === 0,
      JSON.stringify(afterGrid),
    );
    const requestTotal = [...service.uploadGets.values()].reduce((sum, n) => sum + n, 0);
    runner.check(
      `A. 请求数 = 不同 id 数（${IMAGE_COUNT + 1} 张图 + 2 个失败 id），每个 id 一次`,
      requestTotal === IMAGE_COUNT + 3 &&
        [...service.uploadGets.values()].every((count) => count === 1),
      `total=${requestTotal}`,
    );
    runner.check(
      'A. blob URL 本身不带 token（凭据只在请求头）',
      service.queryTokens.length === 0,
      JSON.stringify(service.queryTokens.slice(0, 5)),
    );

    // ---- B. three components, one upload id → one request ----
    runner.check(
      'B. 同一张图被 3 个组件渲染 → 1 次 GET',
      service.uploadGets.get('up_shared') === 1,
      `up_shared GET=${service.uploadGets.get('up_shared')}`,
    );
    runner.check(
      'B. 3 个组件共用同一个 blob URL',
      (await evaluate(`(() => {
        const imgs = [...document.querySelectorAll('img.msg-image')].filter((img) => /shared/.test(img.alt));
        return imgs.length === 3 && new Set(imgs.map((img) => img.src)).size === 1;
      })()`)) === true,
    );

    await evaluate(`(() => {
      const el = document.querySelector('.chat-scroll');
      if (el) el.scrollTop = 0;
      return true;
    })()`);
    await sleep(300);
    await capture(page, 'nini-image-blob-grid.png');

    // ---- E. failures are visible chips, never broken glyphs ----
    const failureState = /** @type {any} */ (
      await evaluate(`(() => {
      const rows = [...document.querySelectorAll('[data-message-id="msg_fail"]')];
      const row = rows[0];
      const text = row ? row.textContent || '' : '';
      return {
        rows: rows.length,
        imgs: row ? row.querySelectorAll('img.msg-image').length : -1,
        chips: row ? row.querySelectorAll('.file-part').length : -1,
        text,
      };
    })()`)
    );
    runner.check(
      'E. 401 / 500 两行各显示一个文件名 chip，且没有 <img>',
      failureState.rows === 1 && failureState.imgs === 0 && failureState.chips === 2,
      JSON.stringify(failureState),
    );
    runner.check(
      'E. 失败行有可见文案（不是白屏）',
      String(failureState.text).trim().length > 0,
      String(failureState.text).slice(0, 120),
    );
    runner.check(
      'E. 失败的两张图没有 createObjectURL',
      afterGrid.created === IMAGE_COUNT + 1,
      JSON.stringify(afterGrid),
    );
    await evaluate(`(() => {
      const row = document.querySelector('[data-message-id="msg_fail"]');
      if (row) row.scrollIntoView({ block: 'center' });
      return true;
    })()`);
    await sleep(200);
    await capture(page, 'nini-image-blob-failures.png');

    // ---- F. lightbox reuses the URL, no second request ----
    const beforeLightbox = [...service.uploadGets.values()].reduce((sum, n) => sum + n, 0);
    await evaluate(`(() => {
      const img = document.querySelector('img.msg-image');
      img.closest('button').click();
      return true;
    })()`);
    await must(
      'F. 点击缩略图打开灯箱',
      `!!document.querySelector('[data-lightbox] img.lightbox-img')`,
    );
    await must(
      'F. 灯箱图已解码',
      `(() => {
        const img = document.querySelector('[data-lightbox] img.lightbox-img');
        return !!img && img.complete && img.naturalWidth > 0;
      })()`,
      10000,
    );
    const afterLightbox = [...service.uploadGets.values()].reduce((sum, n) => sum + n, 0);
    const lightboxSrc = String(
      await evaluate(`document.querySelector('[data-lightbox] img.lightbox-img').src`),
    );
    runner.check(
      'F. 灯箱用的是同一个 blob: URL（不是重新请求）',
      lightboxSrc.startsWith('blob:') && afterLightbox === beforeLightbox,
      `${lightboxSrc.slice(0, 24)}… requests ${beforeLightbox}→${afterLightbox}`,
    );
    await capture(page, 'nini-image-blob-lightbox.png');
    await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
    await must('F. Esc 关闭灯箱', `!document.querySelector('[data-lightbox]')`);

    // ---- "save image" path: the blob URL really serves bytes ----
    const savePath = /** @type {any} */ (
      await evaluate(`(async () => {
      const img = document.querySelector('img.msg-image');
      const response = await fetch(img.src);
      const bytes = (await response.blob()).size;
      return { blob: img.src.startsWith('blob:'), draggable: img.draggable, bytes };
    })()`)
    );
    runner.check(
      '右键另存为：blob: URL 可被再次读取（同源字节可用）',
      savePath.blob === true && savePath.bytes > 0,
      JSON.stringify(savePath),
    );
    runner.check('拖拽：<img> 仍是浏览器默认 draggable', savePath.draggable === true);

    // ---- C. session switch releases; live URLs land on the cache window ----
    await evaluate(`(() => {
      const row = document.querySelector('[data-session-id="${SESSION_B}"] .session-item');
      if (row) row.click();
      return !!row;
    })()`);
    await must(
      'C. 切到会话 B（图片全部卸载）',
      `document.querySelectorAll('img.msg-image').length === 0`,
      20000,
    );
    await sleep(500);
    const afterSwitch = /** @type {any} */ (await evaluate(STATS));
    runner.check(
      'C. 切走后 revokeObjectURL 把存活对象 URL 收敛到 48（101 − 48 = 53）',
      afterSwitch.created === IMAGE_COUNT + 1 &&
        afterSwitch.revoked === IMAGE_COUNT + 1 - 48 &&
        afterSwitch.live === 48,
      JSON.stringify(afterSwitch),
    );
    runner.check(
      'C. 卸载后不再有 100+ 个存活 blob（T1056 形态是 0 次 revoke / 101 个存活）',
      afterSwitch.live <= 48,
      JSON.stringify(afterSwitch),
    );

    // ---- D. switching back re-downloads only what left the window ----
    await evaluate(`(() => {
      const row = document.querySelector('[data-session-id="${SESSION_A}"] .session-item');
      if (row) row.click();
      return !!row;
    })()`);
    await must(
      'D. 切回会话 A',
      `document.querySelectorAll('img.msg-image').length >= ${IMAGE_COUNT + 3}`,
      20000,
    );
    await loadEveryImage(page, IMAGE_COUNT + 3);
    const afterReturn = /** @type {any} */ (await evaluate(STATS));
    const perId = [...service.uploadGets.entries()];
    const oneGet = perId.filter(([, n]) => n === 1).length;
    const twoGets = perId.filter(([, n]) => n === 2).length;
    runner.check(
      'D. 切回来只重新下载跌出窗口的 53 张（create 101 → 154）',
      afterReturn.created === IMAGE_COUNT + 1 + 53,
      JSON.stringify(afterReturn),
    );
    runner.check(
      'D. 48 张命中缓存（GET=1）、53 张重新下载（GET=2）+ 2 个失败 id 也重试（GET=2）',
      oneGet === 48 && twoGets === 53 + 2,
      `one=${oneGet} two=${twoGets}`,
    );

    // ---- G. why the refcount must outlive the URL ----
    const statsBeforeG = /** @type {any} */ (await evaluate(STATS));
    const revokeOrder = /** @type {any} */ (
      await evaluate(`(async () => {
      // A real PNG through the same header-authenticated route.
      const response = await fetch('/api/uploads/up_img_0', {
        headers: { Authorization: 'Bearer ${TOKEN}' },
      });
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const first = new Image();
      first.src = url;
      await first.decode().catch(() => {});
      URL.revokeObjectURL(url);
      const survive = { complete: first.complete, width: first.naturalWidth };
      const second = new Image();
      second.src = url;
      const revived = await new Promise((resolve) => {
        second.onload = () => resolve('load');
        second.onerror = () => resolve('error');
        setTimeout(() => resolve('timeout'), 2000);
      });
      return { survive, revived };
    })()`)
    );
    const statsAfterG = /** @type {any} */ (await evaluate(STATS));
    runner.check(
      'G. 已加载的 <img> 在 revoke 后仍显示（revoke 不会把正在显示的图变破）',
      revokeOrder.survive.complete === true && revokeOrder.survive.width > 0,
      JSON.stringify(revokeOrder.survive),
    );
    runner.check(
      'G. 用同一个已 revoke 的 URL 新建 <img> 会失败 → 所以必须在卸载前持有引用',
      revokeOrder.revived === 'error',
      String(revokeOrder.revived),
    );
    runner.check(
      'G. 这一次实验里 create/revoke 各 +1（页面计数器跟着走）',
      statsAfterG.created === statsBeforeG.created + 1 &&
        statsAfterG.revoked === statsBeforeG.revoked + 1,
      `${JSON.stringify(statsBeforeG)} → ${JSON.stringify(statsAfterG)}`,
    );

    const failed = runner.summary('e2e-image-blob-lifecycle');
    if (failed > 0) process.exitCode = 1;
  } catch (error) {
    runner.check('scenario', false, error instanceof Error ? error.message : String(error));
    await captureFailure(cdp, page.sessionId);
    runner.summary('e2e-image-blob-lifecycle');
    process.exitCode = 1;
  } finally {
    cdp.close();
    chrome.proc.kill('SIGTERM');
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((error) => {
  log(`FAIL  ${error instanceof Error ? error.stack || error.message : String(error)}`);
  process.exitCode = 1;
});
