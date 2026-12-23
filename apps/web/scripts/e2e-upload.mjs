#!/usr/bin/env node
/**
 * Image upload end-to-end (direct mode, fake service on the same origin).
 *
 *   node apps/web/scripts/e2e-upload.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-upload.mjs
 *
 * The console runs its real store/transport against a same-origin fake
 * `nini-service` that implements `POST/GET /api/uploads` from the frozen
 * contract. Pinned:
 *
 *   A. attach → pick 2 PNGs → 2 chips → send → prompt body carries 2
 *      attachments with `id` and **no** base64;
 *   B. paste an image from the clipboard → a chip appears; remove it → gone;
 *   C. a `file` part in history renders `<img>`, clicking opens the lightbox,
 *      Esc closes it;
 *   D. 5 images → readable error (4 kept), 11 MiB → too large, SVG → rejected;
 *   E. lazy page: scrolling to the top loads an older page whose image renders.
 *
 * Screenshots: `apps/web/screenshots/upload-{composer,chat,lightbox}.png`.
 */

import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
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
const SHOTS = screenshots(WEB_DIR);

const TOKEN = 'e2e-upload-token';
const SESSION_ID = 'ses_upload_e2e';

/* ---- a real 320×240 RGB PNG (gradient) so the lightbox shows a full image ---- */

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
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolour RGB
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    raw[row] = 0; // filter: none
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

const PNG = makePng(320, 240);
const PNG_B64 = PNG.toString('base64');
const PNG_WIDTH = 320;
const PNG_HEIGHT = 240;

/** Snapshot's oldest seq: leaves room for several distinct older-page URLs. */
const SNAPSHOT_OLDEST_SEQ = 8;

const SESSION = {
  id: SESSION_ID,
  title: 'Upload demo session',
  cwd: '/tmp/nini-upload',
  model: 'nini-upload',
  status: 'idle',
  created_at: '2026-12-03T00:00:00.000Z',
  updated_at: '2026-12-03T00:00:00.000Z',
};

/** History: one user message with an image `file` part (snapshot path). */
const SEED_MESSAGE = {
  id: 'msg_seed',
  session: SESSION_ID,
  role: 'user',
  created_at: '2026-12-03T00:01:00.000Z',
  status: 'completed',
  parts: [
    { id: 'prt_seed_text', message_id: 'msg_seed', type: 'text', text: '看看这张截图' },
    {
      id: 'prt_seed_img',
      message_id: 'msg_seed',
      type: 'file',
      state: {
        type: 'image',
        id: 'up_seed',
        name: 'seed.png',
        mime: 'image/png',
        size: PNG.length,
        sha256: 'seedhash',
        width: PNG_WIDTH,
        height: PNG_HEIGHT,
      },
    },
  ],
};

/** An older page (lazy load) with another image at seq 1. */
const OLDER_MESSAGE = {
  id: 'msg_old',
  session: SESSION_ID,
  role: 'user',
  created_at: '2026-12-03T00:00:30.000Z',
  status: 'completed',
  parts: [
    {
      id: 'prt_old_img',
      message_id: 'msg_old',
      type: 'file',
      state: {
        type: 'image',
        id: 'up_old',
        name: 'older.png',
        mime: 'image/png',
        size: PNG.length,
        sha256: 'oldhash',
        width: PNG_WIDTH,
        height: PNG_HEIGHT,
      },
    },
  ],
};

/**
 * Every older page carries its own image. A transient scroll-to-0 while the
 * transcript re-renders after send can fire the product's near-top auto-page
 * before step E, so the lazy-page step cannot assume the first `messages` read
 * is its own: the fake service serves the chain one page at a time, each with
 * a fresh image, and keeps `has_more: true`. Whichever scroll (auto-page or
 * step E) fetches the next page, the image count grows; page 1 (`up_old`) is
 * always fetched first and its upload is recorded for the byte-route assertion.
 */
function olderPageMessage(n) {
  if (n === 1) return OLDER_MESSAGE;
  const seconds = String(30 - n).padStart(2, '0');
  const id = `msg_old_${n}`;
  return {
    id,
    session: SESSION_ID,
    role: 'user',
    created_at: `2026-12-03T00:00:${seconds}.000Z`,
    status: 'completed',
    parts: [
      {
        id: `prt_old_img_${n}`,
        message_id: id,
        type: 'file',
        state: {
          type: 'image',
          id: `up_old_${n}`,
          name: `older-${n}.png`,
          mime: 'image/png',
          size: PNG.length,
          sha256: `oldhash${n}`,
          width: PNG_WIDTH,
          height: PNG_HEIGHT,
        },
      },
    ],
  };
}

class FakeUploadService {
  constructor() {
    this.seq = 10;
    this.events = [];
    this.sockets = new Set();
    this.prompts = [];
    this.uploads = new Map([
      ['up_seed', { buffer: PNG, mime: 'image/png', name: 'seed.png' }],
      ['up_old', { buffer: PNG, mime: 'image/png', name: 'older.png' }],
    ]);
    // Every older-page image must have bytes, or ImageAttachment falls back to
    // the filename chip and `[data-message-image]` never counts it.
    for (let n = 2; n <= SNAPSHOT_OLDEST_SEQ; n += 1) {
      this.uploads.set(`up_old_${n}`, {
        buffer: PNG,
        mime: 'image/png',
        name: `older-${n}.png`,
      });
    }
    this.uploadCount = 0;
    this.uploadRequests = [];
    this.uploadGets = [];
  }

  async handle(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== '/health' && !pathname.startsWith('/api/')) return false;

    // T1056: the bytes route takes `Authorization: Bearer` — the URL carries no
    // credential. `token` is still recorded so a regression back to `?token=`
    // shows up as a failed assertion instead of a silently-served request.
    const uploadGet = /^\/api\/uploads\/([^/]+)$/.exec(pathname);
    if (uploadGet && req.method === 'GET') {
      const auth = req.headers.authorization || '';
      this.uploadGets.push({
        id: uploadGet[1],
        token: url.searchParams.get('token'),
        auth,
      });
      if (auth !== `Bearer ${TOKEN}`) {
        this.text(res, 401, 'unauthorized');
        return true;
      }
      const entry = this.uploads.get(uploadGet[1]);
      if (!entry) {
        this.text(res, 404, 'missing');
        return true;
      }
      res.writeHead(200, { 'content-type': entry.mime, 'cache-control': 'no-store' });
      res.end(entry.buffer);
      return true;
    }

    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${TOKEN}`) {
      this.json(res, 401, { code: 'unauthorized', message: 'bad token' });
      return true;
    }

    if (pathname === '/health') {
      this.json(res, 200, { ok: true, name: 'nini-upload-e2e', version: '0.1.0-upload' });
      return true;
    }

    // Raw-byte upload: read the body as a Buffer, never JSON.
    if (pathname === '/api/uploads' && req.method === 'POST') {
      const bytes = await this.readRaw(req);
      const mime = String(req.headers['content-type'] || '');
      const name = url.searchParams.get('name') || 'image';
      this.uploadRequests.push({ name, mime, size: bytes.length });
      if (bytes.length > 10 * 1024 * 1024) {
        this.json(res, 413, { code: 'too_large' });
        return true;
      }
      if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mime)) {
        this.json(res, 400, { code: 'invalid_image' });
        return true;
      }
      this.uploadCount += 1;
      const id = `up_${this.uploadCount}`;
      this.uploads.set(id, { buffer: bytes, mime, name });
      this.json(res, 200, {
        id,
        name,
        mime,
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        width: PNG_WIDTH,
        height: PNG_HEIGHT,
      });
      return true;
    }

    const body = await this.readJson(req);

    if (req.method === 'GET' && pathname === '/api/info') {
      this.json(res, 200, {
        server_id: 'srv_upload_e2e',
        name: 'nini-upload-e2e',
        version: '0.1.0-upload',
        protocol: 1,
        workspace: '/tmp/nini-upload',
        capabilities: ['files', 'uploads'],
        model: 'nini-upload',
        model_source: 'file',
        provider_id: null,
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/providers') {
      this.json(res, 200, { default: null, providers: [] });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/sessions') {
      this.json(res, 200, { items: [SESSION] });
      return true;
    }
    if (req.method === 'GET' && pathname === `/api/sessions/${SESSION_ID}/snapshot`) {
      this.json(res, 200, {
        session: SESSION,
        messages: [SEED_MESSAGE],
        parts: [],
        last_seq: this.seq,
        has_more: true,
        oldest_seq: SNAPSHOT_OLDEST_SEQ,
      });
      return true;
    }
    if (req.method === 'GET' && pathname === `/api/sessions/${SESSION_ID}/messages`) {
      // A chain of distinct pages, keyed by `before` (the SDK request cache
      // keys GETs by URL, so every page must have its own cursor). A transient
      // auto-page (T1284 re-render timing) may consume the first page(s)
      // before step E; the chain keeps `has_more: true` and still hands step E
      // a fresh image page.
      const before = Number(url.searchParams.get('before') ?? SNAPSHOT_OLDEST_SEQ);
      if (!(before > 1)) {
        this.json(res, 200, { items: [], has_more: false, oldest_seq: 1 });
        return true;
      }
      const page = SNAPSHOT_OLDEST_SEQ - before + 1;
      this.json(res, 200, {
        items: [olderPageMessage(page)],
        has_more: true,
        oldest_seq: before - 1,
      });
      return true;
    }
    if (req.method === 'POST' && pathname === `/api/sessions/${SESSION_ID}/prompt`) {
      this.prompts.push(body ?? {});
      this.runTurn(body ?? {});
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/models') {
      this.json(res, 200, []);
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/tree') {
      this.json(res, 200, {
        path: '.',
        depth: 2,
        children: [{ name: 'README.md', path: 'README.md', type: 'file', size: 18 }],
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/content') {
      this.json(res, 200, {
        path: url.searchParams.get('path') ?? 'README.md',
        content: '# upload demo\n',
        hash: 'hash_upload_readme',
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/files/diff') {
      this.json(res, 200, { path: url.searchParams.get('path') ?? 'README.md', diff: '' });
      return true;
    }
    this.json(res, 404, { code: 'not_found', message: `no route for ${req.method} ${pathname}` });
    return true;
  }

  runTurn(body) {
    const index = this.prompts.length;
    const now = new Date().toISOString();
    const userId = `msg_user_${index}`;
    const assistantId = `msg_assistant_${index}`;
    this.emit('session.updated', { session: { ...SESSION, status: 'running', updated_at: now } });
    this.emit('turn.started', { message_id: userId });
    this.emit('message.created', {
      message: { id: userId, session: SESSION_ID, role: 'user', created_at: now },
    });
    this.emit('part.updated', {
      message_id: userId,
      part: {
        id: `prt_user_text_${index}`,
        message_id: userId,
        type: 'text',
        text: body.text || '',
      },
    });
    (Array.isArray(body.attachments) ? body.attachments : []).forEach((attachment, at) => {
      this.emit('part.updated', {
        message_id: userId,
        part: {
          id: `prt_user_img_${index}_${at}`,
          message_id: userId,
          type: 'file',
          state: attachment,
        },
      });
    });
    this.emit('message.created', {
      message: {
        id: assistantId,
        session: SESSION_ID,
        role: 'assistant',
        created_at: now,
        status: 'streaming',
      },
    });
    this.emit('part.delta', {
      message_id: assistantId,
      part_id: `prt_assistant_${index}`,
      delta: '收到图片了。',
    });
    this.emit('message.completed', {
      message_id: assistantId,
      usage: { input_tokens: 10, output_tokens: 4 },
    });
    this.emit('session.updated', { session: { ...SESSION, status: 'idle', updated_at: now } });
    this.emit('turn.finished', { message_id: assistantId, reason: 'completed' });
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
      socket.on('message', (data) => {
        let message;
        try {
          message = JSON.parse(data.toString());
        } catch {
          return;
        }
        if (message.type === 'ping') this.send(socket, { type: 'pong', seq: this.seq });
      });
      this.send(
        socket,
        this.envelope(
          'server.hello',
          null,
          {
            server_id: 'srv_upload_e2e',
            version: '0.1.0-upload',
            protocol: 1,
            workspace: '/tmp/nini-upload',
          },
          0,
        ),
      );
      for (const event of this.events) if (event.seq > since) this.send(socket, event);
    });
  }

  envelope(type, session, data, seq) {
    return { v: 1, seq, ts: new Date().toISOString(), type, session, data };
  }

  emit(type, data) {
    this.seq += 1;
    const event = this.envelope(type, SESSION_ID, data, this.seq);
    this.events.push(event);
    for (const socket of this.sockets) this.send(socket, event);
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
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(payload));
  }

  text(res, status, body) {
    res.writeHead(status, { 'content-type': 'text/plain' });
    res.end(body);
  }

  async readRaw(req) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    return Buffer.concat(chunks);
  }

  async readJson(req) {
    if (req.method === 'GET' || req.method === 'DELETE') return undefined;
    const raw = await this.readRaw(req);
    if (raw.length === 0) return undefined;
    try {
      return JSON.parse(raw.toString('utf8'));
    } catch {
      return undefined;
    }
  }
}

/* --------------------------------------------------------------- page helpers */

/** In-page expression: replace the file input's files and fire change. */
function pickFilesExpression(files) {
  const items = files
    .map((file) => {
      const type = JSON.stringify(file.type);
      const name = JSON.stringify(file.name);
      if (file.pngBase64) {
        return `dt.items.add(new File([Uint8Array.from(atob(${JSON.stringify(
          file.pngBase64,
        )}), (c) => c.charCodeAt(0))], ${name}, { type: ${type} }));`;
      }
      return `dt.items.add(new File([new Uint8Array(${file.size})], ${name}, { type: ${type} }));`;
    })
    .join('\n');
  return `(() => {
  const input = document.querySelector('input[data-composer-file-input]');
  if (!input) return false;
  const dt = new DataTransfer();
  ${items}
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return dt.files.length;
})()`;
}

function pasteImageExpression(name) {
  return `(() => {
  const textarea = document.querySelector('.composer textarea');
  if (!textarea) return false;
  const bytes = Uint8Array.from(atob(${JSON.stringify(PNG_B64)}), (c) => c.charCodeAt(0));
  const file = new File([bytes], ${JSON.stringify(name)}, { type: 'image/png' });
  const dt = new DataTransfer();
  dt.items.add(file);
  const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: dt });
  return textarea.dispatchEvent(event);
})()`;
}

async function capture(page, name) {
  await mkdir(SHOTS, { recursive: true });
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(SHOTS, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：apps/web/screenshots/${name}`);
}

const CHIP_COUNT = `document.querySelectorAll('[data-upload-chip]').length`;
const READY_CHIPS = `document.querySelectorAll('[data-upload-chip][data-status="ready"]').length`;
const IMAGE_COUNT = `document.querySelectorAll('[data-message-image]').length`;
const TOAST_TEXT = `document.querySelector('.toasts')?.textContent || ''`;

/* --------------------------------------------------------------------- run */

async function main() {
  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 37;
  const runner = createRunner().expect(EXPECTED_CHECKS);
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  const service = new FakeUploadService();
  const port = await freePort();
  let server;
  let chrome;
  let cdp;
  let page;
  try {
    server = await startStaticServer({
      port,
      distDir: DIST,
      handleRequest: (req, res, url) => service.handle(req, res, url),
    });
    service.attachWebSocket(server);
    const base = `http://127.0.0.1:${port}`;

    chrome = await startChrome();
    cdp = await connectCdp(chrome.wsUrl);
    page = await openPage(cdp, `${base}/connect`);
    const must = makeMust(runner, page.waitFor);
    const { evaluate } = page;

    await must('连接页渲染', `!!document.querySelector('.mode-switch')`);
    await evaluate(setterExpression('input[name="baseUrl"]', ''));
    await evaluate(setterExpression('input[name="token"]', TOKEN));
    await evaluate(clickExpression('button[type="submit"]'));
    await must('直连后进入控制台', `!!document.querySelector('.topbar')`, 20000);

    // A. history file part renders as an image (snapshot path).
    await must('历史里的图片渲染成缩略图', `${IMAGE_COUNT} === 1`, 10000);
    await must(
      '缩略图真的加载了字节（走 /api/uploads/:id + Authorization 头）',
      `(() => {
        const img = document.querySelector('[data-message-image] img');
        return !!img && img.complete && img.naturalWidth > 0;
      })()`,
      10000,
    );
    runner.check(
      '图片请求带 Authorization 头，URL 里没有 token（T1056 / T1078）',
      service.uploadGets.some((item) => item.id === 'up_seed' && item.auth === `Bearer ${TOKEN}`) &&
        service.uploadGets.every((item) => item.token === null),
      JSON.stringify(service.uploadGets),
    );
    runner.check(
      '图片的 <img src> 是 blob:（字节由调用方取）',
      (await evaluate(
        `(() => {
          const img = document.querySelector('[data-message-image] img');
          return !!img && img.src.startsWith('blob:');
        })()`,
      )) === true,
    );

    // Lightbox: click → open, Esc → close.
    await evaluate(clickExpression('[data-message-image]'));
    await must('点击缩略图打开灯箱', `!!document.querySelector('[data-lightbox]')`);
    runner.check(
      '灯箱里是全图 <img>',
      (await evaluate(
        `(() => {
          const img = document.querySelector('[data-lightbox] img.lightbox-img');
          return !!img && img.complete && img.naturalWidth > 0;
        })()`,
      )) === true,
    );
    await capture(page, 'upload-lightbox.png');
    await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
    await must('Esc 关闭灯箱', `!document.querySelector('[data-lightbox]')`);

    // B. attach button → pick 2 images → 2 chips.
    await must(
      '附件按钮存在且可用',
      `(() => {
      const b = document.querySelector('[data-composer-attach]');
      return !!b && !b.disabled && !!b.getAttribute('aria-label');
    })()`,
    );
    await evaluate(
      pickFilesExpression([
        { name: 'shot-a.png', type: 'image/png', pngBase64: PNG_B64 },
        { name: 'shot-b.png', type: 'image/png', pngBase64: PNG_B64 },
      ]),
    );
    await must('选择 2 张后出现 2 个已上传 chip', `${READY_CHIPS} === 2`, 15000);
    runner.check(
      '两次上传都走 POST /api/uploads（携带正确 mime）',
      service.uploadRequests.length === 2 &&
        service.uploadRequests.every(
          (item) => item.mime === 'image/png' && item.name.endsWith('.png'),
        ),
      JSON.stringify(service.uploadRequests),
    );
    await capture(page, 'upload-composer.png');

    // C. send → prompt body carries ids, never base64; chips are cleared.
    await must(
      '发送按钮可用（有附件）',
      `!document.querySelector('.composer-actions .btn.primary')?.disabled`,
    );
    await evaluate(clickExpression('.composer-actions .btn.primary'));
    await must('发送后 chip 清空', `${CHIP_COUNT} === 0`, 10000);
    // Wait for the recorded prompt through the service object (polled below).
    const deadline = Date.now() + 10000;
    while (service.prompts.length === 0 && Date.now() < deadline) await sleep(100);

    const prompt = service.prompts[0] ?? {};
    const attachments = Array.isArray(prompt.attachments) ? prompt.attachments : [];
    runner.check('prompt 带 2 个附件', attachments.length === 2, JSON.stringify(prompt));
    runner.check(
      '直连附件带 id 且不回传 base64',
      attachments.length === 2 &&
        attachments.every((item) => typeof item.id === 'string' && item.type === 'image') &&
        !attachments.some((item) => typeof item.data === 'string' && item.data.length > 0),
      JSON.stringify(attachments),
    );
    runner.check(
      'prompt body 没有内联 base64',
      !JSON.stringify(prompt).includes('base64') && !JSON.stringify(prompt).includes('data:image'),
      JSON.stringify(prompt).slice(0, 400),
    );

    // The live path (part.updated from the fake service) shows both images.
    await must('实时事件的图片也渲染出来', `${IMAGE_COUNT} >= 3`, 10000);
    await capture(page, 'upload-chat.png');

    // D. paste → chip; remove → gone.
    await evaluate(pasteImageExpression('pasted.png'));
    await must('粘贴图片出现 chip', `${CHIP_COUNT} === 1`, 10000);
    await must('粘贴的图片上传完成', `${READY_CHIPS} === 1`, 15000);
    await evaluate(clickExpression('[data-upload-chip] .attach-remove'));
    await must('移除后 chip 消失', `${CHIP_COUNT} === 0`, 10000);

    // E. lazy page: scroll to the top loads an older image.
    const before = Number(await evaluate(IMAGE_COUNT));
    await evaluate(`(() => {
      const el = document.querySelector('.chat-scroll');
      if (!el) return false;
      el.scrollTop = 0;
      el.dispatchEvent(new Event('scroll', { bubbles: true }));
      return true;
    })()`);
    await must('加载更早一页后出现旧图片', `${IMAGE_COUNT} > ${before}`, 10000);
    // The <img> is in the DOM before its network read finishes; wait for the
    // route hit instead of racing the request.
    const lazyDeadline = Date.now() + 10000;
    while (!service.uploadGets.some((item) => item.id === 'up_old') && Date.now() < lazyDeadline) {
      await sleep(100);
    }
    runner.check(
      '懒加载图片同样走 /api/uploads/:id + Authorization 头',
      service.uploadGets.some((item) => item.id === 'up_old' && item.auth === `Bearer ${TOKEN}`),
      JSON.stringify(service.uploadGets.map((item) => item.id)),
    );

    // F. limits: 5 images → 4 kept + one readable error.
    await evaluate(
      pickFilesExpression(
        [1, 2, 3, 4, 5].map((n) => ({
          name: `five-${n}.png`,
          type: 'image/png',
          pngBase64: PNG_B64,
        })),
      ),
    );
    await must('5 张只保留 4 个 chip', `${CHIP_COUNT} === 4`, 15000);
    await must('5 张给出「最多」提示', `${TOAST_TEXT}.includes('最多')`, 10000);
    // Clear the four accepted chips for the next case.
    for (let n = 0; n < 4; n += 1) {
      await evaluate(clickExpression('[data-upload-chip] .attach-remove'));
      await sleep(60);
    }
    await must('清空 chips', `${CHIP_COUNT} === 0`, 5000);

    // 11 MiB → too large.
    await evaluate(
      pickFilesExpression([{ name: 'huge.png', type: 'image/png', size: 11 * 1024 * 1024 }]),
    );
    await must('11 MiB 被拒并提示超过上限', `${TOAST_TEXT}.includes('10 MiB')`, 10000);
    runner.check('11 MiB 没有产生 chip', (await evaluate(CHIP_COUNT)) === 0);

    // SVG → rejected.
    await evaluate(pickFilesExpression([{ name: 'icon.svg', type: 'image/svg+xml', size: 128 }]));
    await must('SVG 被拒并提示支持的类型', `${TOAST_TEXT}.includes('PNG')`, 10000);
    runner.check('SVG 没有产生 chip', (await evaluate(CHIP_COUNT)) === 0);

    // G. dark theme: the archive palette must keep images + chips readable.
    await evaluate(`(() => {
      localStorage.setItem('nini.theme', 'dark');
      return true;
    })()`);
    await evaluate(`window.location.reload()`);
    await sleep(400);
    await must('深色主题重载后自动重连', `!!document.querySelector('.topbar')`, 20000);
    await must('深色主题下历史图片仍在', `${IMAGE_COUNT} >= 1`, 10000);
    const darkBg = String(await evaluate(`getComputedStyle(document.body).backgroundColor`));
    runner.check(
      '深色主题背景确实变深',
      (() => {
        const match = /rgba?\(([^)]+)\)/.exec(darkBg);
        if (!match) return false;
        const [r, g, b] = match[1].split(',').map((part) => Number(part.trim()));
        return (r + g + b) / 3 < 40;
      })(),
      darkBg,
    );
    await capture(page, 'upload-chat-dark.png');
    await evaluate(pasteImageExpression('dark-paste.png'));
    await must('深色主题下粘贴出 chip', `${READY_CHIPS} === 1`, 15000);
    await capture(page, 'upload-composer-dark.png');

    // H. 390 px: chips and the composer must not push a horizontal scrollbar.
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await sleep(300);
    // At 390 the right panel turns into a sheet; close it so the composer
    // (the subject of this shot) is visible.
    await evaluate(`(() => {
      const close = document.querySelector('.sheet-close');
      if (close) close.click();
      return true;
    })()`);
    await sleep(300);
    runner.check(
      '390 宽：带 chip 的输入区不横向溢出',
      (await evaluate(`document.documentElement.scrollWidth <= window.innerWidth + 1`)) === true,
      String(await evaluate(`document.documentElement.scrollWidth + '/' + window.innerWidth`)),
    );
    await capture(page, 'upload-composer-390.png');

    // I. demo mode: no service to upload to, so the attach button is disabled.
    const mockPage = await openPage(cdp, `${base}/?mock=1`);
    await mockPage.waitFor(`!!document.querySelector('.composer textarea')`, 20000);
    runner.check(
      'mock 模式禁用附件按钮',
      (await mockPage.evaluate(`(() => {
        const button = document.querySelector('[data-composer-attach]');
        return !!button && button.disabled;
      })()`)) === true,
    );
    // The copy lives on the disabled button's `title` (a tooltip), not in the
    // page text — the old `document.body.textContent` probe could never pass.
    runner.check(
      'mock 模式提示「演示模式不支持上传」',
      String(
        await mockPage.evaluate(
          `document.querySelector('[data-composer-attach]')?.getAttribute('title') || ''`,
        ),
      ).includes('演示模式不支持上传'),
    );

    const failed = runner.summary('e2e-upload');
    if (failed > 0) process.exitCode = 1;
  } catch (error) {
    runner.check('scenario', false, error instanceof Error ? error.message : String(error));
    if (cdp && page) await captureFailure(cdp, page.sessionId);
    runner.summary('e2e-upload');
    process.exitCode = 1;
  } finally {
    // T1102：try/finally 前移到 listen() 之前 —— 起 Chrome / 连 CDP 失败也要
    // 收掉监听中的 server 与 Chrome 子进程，否则 main().catch() 只设了
    // exitCode，事件循环被 server 永远占着（本机实测挂满 per-script 180s）。
    if (cdp) cdp.close();
    if (chrome) chrome.proc.kill('SIGTERM');
    if (server) await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((error) => {
  log(`FAIL  ${error instanceof Error ? error.stack || error.message : String(error)}`);
  process.exitCode = 1;
});
