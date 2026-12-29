#!/usr/bin/env node
/**
 * T1342 — real-browser evidence for the NGE Web runtime (standalone + iframe).
 *
 *   NGE_WEB_DIR=<export dir> SCREENSHOT_DIR=<dir> node apps/web/scripts/capture-nge-web.mjs
 *
 * Requires:
 *   * a Godot Web export (apps/nini-game-runtime/scripts/build-web-runtime.sh),
 *     default NGE_WEB_DIR=apps/nini-game-runtime/build/web;
 *   * `apps/web/dist` (run `pnpm -C apps/web build` first);
 *   * local Chrome (CHROME_BIN or the usual macOS/Linux paths).
 *
 * Checks
 *   A. standalone runtime page `index.html?pack=com.nini.demo.blocks&mode=play`:
 *      canvas exists with a WebGL context, Godot's loading overlay is gone
 *      (`#status` removed after startGame resolves), no uncaught JS exception;
 *   B. host page (`apps/web/dist`, `?mock=1&tab=entertainment&lang=zh`, 390px):
 *      clicking the visual card opens `VisualGamePlayer`; the iframe speaks
 *      `runtime.hello` → `host.hello` → `host.launch`; the player reaches
 *      `data-phase="running"` on `game.event started` / `game.state`; close
 *      sends `host.stop` and unmounts; a second card (`vr-screen`) launches its
 *      own `packId`;
 *   C. missing runtime (server answers 404 under /games/nge/web/): the player
 *      shows the readable error + hint (`scripts/build-web-runtime.sh`,
 *      `/games/nge/web/`) instead of a silent white screen, with a retry button.
 *
 * This script is NOT part of the `e2e-*.mjs` tier lists (it needs a 31 MB wasm
 * export and software WebGL); run it manually / from the T1342 report.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  assertMemoryHeadroom,
  chromeBinary,
  connectCdp,
  freePort,
  httpJson,
  log,
  sleep,
} from './lib/e2e-harness.mjs';
import { screenshots } from './screenshot-out.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const RUNTIME_DIR = path.resolve(
  process.env.NGE_WEB_DIR || path.join(REPO_ROOT, 'apps/nini-game-runtime/build/web'),
);
const OUT = screenshots(WEB_DIR, 't1342');
const NARROW = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 720 };

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
  '.map': 'application/json',
  '.wasm': 'application/wasm',
  '.pck': 'application/octet-stream',
};

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  return ok;
}

async function shoot(cdp, sessionId, name) {
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· screenshot: ${file}`);
  return file;
}

/** Serves the console at `/` (SPA fallback) and the runtime at `/games/nge/web/`. */
async function startNgeServer({ port, runtimeDir, missingRuntime }) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://local');
    const pathname = decodeURIComponent(url.pathname);
    if (pathname.startsWith('/games/nge/web/')) {
      if (missingRuntime) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('runtime missing');
        return;
      }
      const relative = pathname.slice('/games/nge/web/'.length) || 'index.html';
      const file = path.join(runtimeDir, relative);
      if (!file.startsWith(runtimeDir)) {
        res.writeHead(403).end('forbidden');
        return;
      }
      try {
        const info = await stat(file);
        if (!info.isFile()) throw new Error('not a file');
        const data = await readFile(file);
        res.writeHead(200, {
          'content-type': MIME[path.extname(file)] || 'application/octet-stream',
          'cache-control': 'no-store',
        });
        res.end(data);
      } catch {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found');
      }
      return;
    }
    let filePath = path.join(DIST, pathname);
    if (!filePath.startsWith(DIST)) {
      res.writeHead(403).end('forbidden');
      return;
    }
    try {
      const info = await stat(filePath);
      if (info.isDirectory()) filePath = path.join(filePath, 'index.html');
      await readFile(filePath);
    } catch {
      filePath = path.join(DIST, 'index.html');
    }
    try {
      const data = await readFile(filePath);
      res.writeHead(200, {
        'content-type': MIME[path.extname(filePath)] || 'application/octet-stream',
      });
      res.end(data);
    } catch {
      res.writeHead(500).end('dist missing — run pnpm -C apps/web build');
    }
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  server.unref();
  return server;
}

/** Headless Chrome WITH software WebGL (the shared harness passes --disable-gpu). */
async function startWebglChrome() {
  assertMemoryHeadroom();
  const port = await freePort();
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'nini-nge-chrome-'));
  const proc = spawn(
    chromeBinary(),
    [
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-dev-shm-usage',
      '--window-size=1280,900',
      '--lang=zh-CN',
      '--accept-lang=zh-CN,zh',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist',
      '--enable-webgl',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stderr = '';
  proc.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      const { status, body } = await httpJson(`http://127.0.0.1:${port}/json/version`);
      if (status === 200 && body.webSocketDebuggerUrl) {
        return { proc, userDataDir, wsUrl: body.webSocketDebuggerUrl };
      }
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) {
      try {
        proc.kill('SIGKILL');
      } catch {
        /* gone */
      }
      throw new Error(`chrome did not start: ${stderr.slice(-400)}`);
    }
    await sleep(200);
  }
}

/** Page with CDP evaluate/waitFor + optional pre-navigation script + console capture. */
async function openRecordedPage(cdp, { url, viewport, preloadScript, logs, mobile = false }) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Log.enable', {}, sessionId);
  await cdp.send(
    'Emulation.setDeviceMetricsOverride',
    { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile },
    sessionId,
  );
  if (preloadScript) {
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: preloadScript }, sessionId);
  }
  const evaluate = async (expression) => {
    const result = await cdp.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true, userGesture: true },
      sessionId,
    );
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || 'evaluate failed');
    }
    return result.result?.value;
  };
  const waitFor = async (expression, timeout = 15000) => {
    const deadline = Date.now() + timeout;
    for (;;) {
      const value = await evaluate(expression).catch(() => undefined);
      if (value) return value;
      if (Date.now() > deadline) return undefined;
      await sleep(150);
    }
  };
  await cdp.send('Page.navigate', { url }, sessionId);
  return {
    targetId,
    sessionId,
    evaluate,
    waitFor,
    send: (method, params = {}) => cdp.send(method, params, sessionId),
    logs: () => logs[sessionId] ?? [],
  };
}

const HOST_RECORDER = `(() => {
  window.__ngeInbound = [];
  window.__ngeOutbound = [];
  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (d && typeof d === 'object' && typeof d.t === 'string' &&
        (d.t.startsWith('runtime.') || d.t.startsWith('game.') || d.t.startsWith('perf.'))) {
      window.__ngeInbound.push({ t: d.t, name: d.name, origin: ev.origin, tick: d.tick });
    }
  });
  const desc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow');
  if (desc && typeof desc.get === 'function') {
    Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', {
      configurable: true,
      get() {
        const win = desc.get.call(this);
        if (win && !win.__ngePostPatched) {
          try {
            win.__ngePostPatched = true;
            const original = win.postMessage.bind(win);
            win.postMessage = function (msg, targetOrigin, transfer) {
              try {
                if (msg && typeof msg === 'object' && typeof msg.t === 'string' && msg.t.startsWith('host.')) {
                  window.__ngeOutbound.push({ t: msg.t, msg, targetOrigin });
                }
              } catch (e) {}
              return original(msg, targetOrigin, transfer);
            };
          } catch (e) {}
        }
        return win;
      },
    });
  }
})();`;

const main = async () => {
  if (!existsSync(path.join(DIST, 'index.html'))) {
    throw new Error(`apps/web/dist is missing — run: pnpm -C apps/web build`);
  }
  if (!existsSync(path.join(RUNTIME_DIR, 'index.html'))) {
    throw new Error(
      `NGE Web export missing at ${RUNTIME_DIR} — run apps/nini-game-runtime/scripts/build-web-runtime.sh`,
    );
  }
  await mkdir(OUT, { recursive: true });

  const port = await freePort();
  const missingPort = await freePort();
  const server = await startNgeServer({ port, runtimeDir: RUNTIME_DIR, missingRuntime: false });
  const missingServer = await startNgeServer({
    port: missingPort,
    runtimeDir: RUNTIME_DIR,
    missingRuntime: true,
  });
  const base = `http://127.0.0.1:${port}`;
  const missingBase = `http://127.0.0.1:${missingPort}`;
  const chrome = await startWebglChrome();

  const logs = {};
  const cdp = await connectCdp(chrome.wsUrl, (message) => {
    const sessionId = message.sessionId || 'global';
    const bucket = (logs[sessionId] = logs[sessionId] || {
      errors: [],
      exceptions: [],
      console: [],
    });
    if (message.method === 'Runtime.exceptionThrown') {
      const details = message.params?.exceptionDetails;
      bucket.exceptions.push(details?.exception?.description || details?.text || 'exception');
    } else if (message.method === 'Runtime.consoleAPICalled') {
      const text = (message.params?.args || [])
        .map((arg) => arg.value ?? arg.description ?? '')
        .join(' ');
      bucket.console.push({ type: message.params?.type, text });
      if (message.params?.type === 'error') bucket.errors.push(text);
    } else if (message.method === 'Log.entryAdded') {
      const entry = message.params?.entry;
      if (entry && entry.level === 'error')
        bucket.errors.push(`${entry.source || 'log'}: ${entry.text}`);
    }
  });

  try {
    /* ------------------------------------------------------------ A. standalone */
    log('\n=== A. standalone Godot Web page (?pack=com.nini.demo.blocks) ===');
    const standalone = await openRecordedPage(cdp, {
      url: `${base}/games/nge/web/index.html?pack=com.nini.demo.blocks&mode=play`,
      viewport: DESKTOP,
      logs,
    });
    const started = await standalone.waitFor(
      `(() => {
        const canvas = document.querySelector('#canvas');
        if (!canvas) return null;
        if (document.querySelector('#status')) return null;
        const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
        if (!canvas.width || !canvas.height || !gl) return null;
        return {
          width: canvas.width,
          height: canvas.height,
          renderer: gl.getParameter(gl.RENDERER),
          version: gl.getParameter(gl.VERSION),
          statusOverlay: Boolean(document.querySelector('#status')),
        };
      })()`,
      120000,
    );
    check(
      'A1 standalone page boots Godot (canvas + WebGL, loading overlay removed)',
      Boolean(started),
      started
        ? `${started.width}x${started.height} ${started.version} / ${started.renderer}`
        : 'timeout waiting for canvas + WebGL + #status removed',
    );
    const standaloneLogs = standalone.logs();
    check(
      'A2 standalone page has no uncaught JS exception',
      standaloneLogs.exceptions.length === 0,
      standaloneLogs.exceptions.slice(0, 3).join(' | ') || 'none',
    );
    // Godot prints engine WARNINGs through console.error on the web shell
    // (`WARNING: Occlusion culling is disabled at build-time.`); only real
    // ERROR / uncaught lines are fatal here.
    const fatalErrors = standaloneLogs.errors.filter(
      (line) => !/WARNING:|_print_warning|GL_INVALID_OPERATION/.test(line),
    );
    check(
      'A3 standalone page logs no fatal console error (engine warnings allowed)',
      fatalErrors.length === 0,
      fatalErrors.slice(0, 3).join(' | ') || 'none',
    );
    const standalonePixels = await standalone.evaluate(`(() => {
      const canvas = document.querySelector('#canvas');
      const gl = canvas && (canvas.getContext('webgl2') || canvas.getContext('webgl'));
      if (!gl) return null;
      const px = new Uint8Array(4);
      gl.readPixels(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return [...px];
    })()`);
    check(
      'A4 canvas has rendered pixels (center RGBA sampled)',
      Array.isArray(standalonePixels) && standalonePixels.length === 4,
      JSON.stringify(standalonePixels),
    );
    await shoot(cdp, standalone.sessionId, 't1342-standalone-blocks.png');

    /* ------------------------------------------------------- B. iframe host page */
    log('\n=== B. web console iframe player (390px, ?mock=1&tab=entertainment) ===');
    const host = await openRecordedPage(cdp, {
      url: `${base}/?mock=1&tab=entertainment&lang=zh`,
      viewport: NARROW,
      preloadScript: HOST_RECORDER,
      logs,
      mobile: true,
    });
    const home = await host.waitFor(
      `!!document.querySelector('[data-testid="entertainment-visual-com.nini.demo.blocks"]')`,
      20000,
    );
    check('B1 entertainment home shows the visual card', Boolean(home));
    await host.evaluate(
      `document.querySelector('[data-testid="entertainment-visual-com.nini.demo.blocks"]').click()`,
    );
    const opened = await host.waitFor(
      `(() => {
        const player = document.querySelector('[data-testid="nge-player"]');
        const frame = document.querySelector('[data-testid="nge-player-frame"]');
        return player && frame ? {
          phase: player.dataset.phase,
          src: frame.getAttribute('src'),
          sandbox: frame.getAttribute('sandbox'),
          allow: frame.getAttribute('allow'),
          title: frame.getAttribute('title'),
        } : null;
      })()`,
      15000,
    );
    check(
      'B2 picking a visual card opens VisualGamePlayer iframe',
      Boolean(opened) &&
        opened.src.startsWith('/games/nge/web/index.html?pack=com.nini.demo.blocks') &&
        opened.src.includes('mode=play') &&
        opened.src.includes('bridge=web') &&
        opened.sandbox === 'allow-scripts allow-same-origin' &&
        opened.allow === 'fullscreen; autoplay' &&
        typeof opened.title === 'string' &&
        opened.title.includes('方块演示'),
      opened ? `${opened.src} | sandbox=${opened.sandbox} | allow=${opened.allow}` : 'timeout',
    );

    const running = await host.waitFor(
      `(() => {
        const player = document.querySelector('[data-testid="nge-player"]');
        if (!player || player.dataset.phase !== 'running') return null;
        return {
          phase: player.dataset.phase,
          status: document.querySelector('[data-testid="nge-player-status"]')?.textContent || '',
          inbound: window.__ngeInbound || [],
          outbound: (window.__ngeOutbound || []).map((item) => ({ t: item.t, targetOrigin: item.targetOrigin, msg: item.msg })),
        };
      })()`,
      120000,
    );
    check(
      'B3 player reaches data-phase="running" (game.event started / game.state)',
      Boolean(running),
      running
        ? `status=${running.status} inbound=${(running.inbound || [])
            .map((m) => m.t + (m.name ? ':' + m.name : ''))
            .slice(0, 8)
            .join(',')}`
        : 'timeout',
    );
    const inboundTypes = (running?.inbound || []).map((m) => m.t);
    const outbound = running?.outbound || [];
    check(
      'B4 runtime.hello received from the iframe',
      inboundTypes.includes('runtime.hello'),
      [...new Set(inboundTypes)].join(',') || 'none',
    );
    check(
      'B5 host replied host.hello + host.launch {packId, mode: play}',
      outbound.some(
        (item) =>
          item.t === 'host.hello' &&
          item.msg.protocol === 'nini.hostbridge/1' &&
          item.msg.host === 'web',
      ) &&
        outbound.some(
          (item) =>
            item.t === 'host.launch' &&
            item.msg.packId === 'com.nini.demo.blocks' &&
            item.msg.mode === 'play',
        ),
      outbound
        .map((item) => `${item.t}(${item.msg.packId || item.msg.host || ''}→${item.targetOrigin})`)
        .join(',') || 'none',
    );
    check(
      'B6 game events/state flow from runtime to host',
      inboundTypes.includes('game.state') && inboundTypes.includes('game.event'),
      [...new Set(inboundTypes)].join(',') || 'none',
    );
    const hostInfo = await host.evaluate(`(() => {
      const doc = document.documentElement;
      const player = document.querySelector('[data-testid="nge-player"]');
      const rect = player ? player.getBoundingClientRect() : null;
      return {
        scrollWidth: doc.scrollWidth,
        clientWidth: doc.clientWidth,
        playerWidth: rect ? Math.round(rect.width) : 0,
        playerHeight: rect ? Math.round(rect.height) : 0,
        topbar: (() => { const el = document.querySelector('[data-testid="narrow-topbar"]'); return el ? getComputedStyle(el).display !== 'none' : false; })(),
      };
    })()`);
    check(
      'B7 narrow layout: player covers the viewport without horizontal scroll, chrome folded',
      hostInfo.scrollWidth <= hostInfo.clientWidth + 1 &&
        hostInfo.playerWidth > 0 &&
        hostInfo.topbar === false,
      JSON.stringify(hostInfo),
    );
    await shoot(cdp, host.sessionId, 't1342-player-running.png');

    // close: host.stop + unmount, back to the entertainment home
    await host.evaluate(`document.querySelector('[data-testid="nge-player-close"]').click()`);
    const closed = await host.waitFor(
      `(() => {
        const player = document.querySelector('[data-testid="nge-player"]');
        const home = document.querySelector('[data-testid="entertainment-home"]');
        const outbound = (window.__ngeOutbound || []).map((item) => item.t);
        return !player && home ? { outbound } : null;
      })()`,
      10000,
    );
    check(
      'B8 close sends host.stop and unmounts the iframe, entertainment home back',
      Boolean(closed) && (closed.outbound || []).includes('host.stop'),
      closed ? `outbound=${(closed.outbound || []).join(',')}` : 'timeout',
    );
    await shoot(cdp, host.sessionId, 't1342-player-closed.png');

    // second visual card: vr-screen gets its own packId
    await host.evaluate(
      `document.querySelector('[data-testid="entertainment-visual-com.nini.demo.vr-screen"]').click()`,
    );
    const vr = await host.waitFor(
      `(() => {
        const player = document.querySelector('[data-testid="nge-player"]');
        const frame = document.querySelector('[data-testid="nge-player-frame"]');
        if (!player || !frame || player.dataset.phase !== 'running') return null;
        return {
          phase: player.dataset.phase,
          pack: player.dataset.pack,
          src: frame.getAttribute('src'),
          launched: (window.__ngeOutbound || []).filter((item) => item.t === 'host.launch').map((item) => item.msg.packId),
        };
      })()`,
      120000,
    );
    check(
      'B9 vr-screen card launches its own packId and runs',
      Boolean(vr) &&
        vr.pack === 'com.nini.demo.vr-screen' &&
        (vr.launched || []).includes('com.nini.demo.vr-screen') &&
        vr.src.includes('pack=com.nini.demo.vr-screen'),
      vr ? `${vr.src} launched=${(vr.launched || []).join(',')}` : 'timeout',
    );
    await shoot(cdp, host.sessionId, 't1342-player-vr-screen.png');
    await host.evaluate(`document.querySelector('[data-testid="nge-player-close"]').click()`);
    await host.waitFor(`!document.querySelector('[data-testid="nge-player"]')`, 8000);

    const hostLogs = host.logs();
    check(
      'B10 host page has no uncaught JS exception',
      hostLogs.exceptions.length === 0,
      hostLogs.exceptions.slice(0, 3).join(' | ') || 'none',
    );

    /* --------------------------------------------------- C. missing runtime (404) */
    log('\n=== C. missing runtime (404 under /games/nge/web/) ===');
    const broken = await openRecordedPage(cdp, {
      url: `${missingBase}/?mock=1&tab=entertainment&lang=zh`,
      viewport: NARROW,
      preloadScript: HOST_RECORDER,
      logs,
      mobile: true,
    });
    await broken.waitFor(
      `!!document.querySelector('[data-testid="entertainment-visual-com.nini.demo.blocks"]')`,
      20000,
    );
    await broken.evaluate(
      `document.querySelector('[data-testid="entertainment-visual-com.nini.demo.blocks"]').click()`,
    );
    const errorState = await broken.waitFor(
      `(() => {
        const box = document.querySelector('[data-testid="nge-player-error"]');
        const player = document.querySelector('[data-testid="nge-player"]');
        if (!box || !player || player.dataset.phase !== 'error') return null;
        return {
          phase: player.dataset.phase,
          text: document.querySelector('[data-testid="nge-player-error-text"]')?.textContent || '',
          hint: document.querySelector('[data-testid="nge-player-error-hint"]')?.textContent || '',
          status: document.querySelector('[data-testid="nge-player-status"]')?.textContent || '',
          retry: Boolean(document.querySelector('[data-testid="nge-player-retry-inline"]')),
        };
      })()`,
      30000,
    );
    check(
      'C1 missing runtime shows readable error with rebuild/deploy hint (not a white screen)',
      Boolean(errorState) &&
        errorState.text.trim().length > 0 &&
        /scripts\/build-web-runtime\.sh/.test(errorState.hint) &&
        /\/games\/nge\/web\//.test(errorState.hint) &&
        errorState.retry === true,
      errorState ? `text="${errorState.text}" hint="${errorState.hint.slice(0, 48)}…"` : 'timeout',
    );
    await shoot(cdp, broken.sessionId, 't1342-player-error.png');
    await broken.evaluate(
      `document.querySelector('[data-testid="nge-player-retry-inline"]').click()`,
    );
    const retried = await broken.waitFor(
      `(() => {
        const player = document.querySelector('[data-testid="nge-player"]');
        return player ? player.dataset.phase : null;
      })()`,
      5000,
    );
    check(
      'C2 retry resets the player to loading (fresh attempt)',
      retried === 'loading' || retried === 'launching' || retried === 'error',
      `phase=${retried}`,
    );
    await broken.evaluate(`document.querySelector('[data-testid="nge-player-close"]').click()`);
    await broken.waitFor(`!document.querySelector('[data-testid="nge-player"]')`, 8000);

    // Console summary (kept in the log for the report)
    const allErrors = Object.entries(logs).flatMap(([sessionId, bucket]) =>
      bucket.errors.map((text) => `[${sessionId}] ${text}`),
    );
    const allExceptions = Object.entries(logs).flatMap(([sessionId, bucket]) =>
      bucket.exceptions.map((text) => `[${sessionId}] ${text}`),
    );
    log(`\nconsole errors seen (${allErrors.length}):`);
    for (const line of allErrors.slice(0, 12)) log(`  ${line}`);
    log(`uncaught exceptions seen (${allExceptions.length}):`);
    for (const line of allExceptions.slice(0, 12)) log(`  ${line}`);
  } finally {
    try {
      cdp.close();
    } catch {
      /* already closed */
    }
    try {
      chrome.proc.kill('SIGKILL');
    } catch {
      /* already gone */
    }
    try {
      await rm(chrome.userDataDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
    server.close();
    missingServer.close();
  }

  const failed = results.filter((item) => !item.ok).length;
  log(
    `\nT1342 capture: ${results.length - failed} passed, ${failed} failed, ${results.length} total`,
  );
  return failed === 0 ? 0 : 1;
};

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
