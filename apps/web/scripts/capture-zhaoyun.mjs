#!/usr/bin/env node
/**
 * T1343/T1377 — real-browser evidence for 《常山赵子龙·单骑救主》 (landscape side-scroller action pack
 * + hard-techno audio) in the Web console and on the standalone Godot page.
 *
 *   NGE_WEB_DIR=<export dir> SCREENSHOT_DIR=<dir> \
 *     NINI_E2E_ALLOW_HIGH_SWAP=1 node apps/web/scripts/capture-zhaoyun.mjs
 *
 * Requires:
 *   * a Godot Web export (apps/nini-game-runtime/scripts/build-web-runtime.sh),
 *     default NGE_WEB_DIR=apps/nini-game-runtime/build/web;
 *   * `apps/web/dist` (run `pnpm -C apps/web build` first);
 *   * local Chrome (CHROME_BIN or the usual macOS/Linux paths).
 *
 * Checks
 *   A. standalone page `index.html?pack=com.nini.game.zhaoyun-rescue&mode=play`
 *      in a 390x844 viewport: WebGL canvas boots and fills the whole viewport
 *      edge-to-edge (T1354: no top/bottom letterbox bands — sky/ground reach
 *      y=0 and y=844, viewport meta carries viewport-fit=cover + fullscreen CSS),
 *      screenshot;
 *   B. host page (`apps/web/dist`, `?mock=1&tab=entertainment&lang=zh`, 390x844):
 *      the third visual card「常山赵子龙·单骑救主」opens a landscape player
 *      (`data-orientation="landscape"`, `.nge-player`, iframe fills
 *      the whole 390x844 player body — no 9:16 letterbox), runtime.hello →
 *      host.launch → running, game.state
 *      exposes the action fields (phase/hp/progress/kills/player/hasBaby/bossHp/
 *      fontLoaded); a real mouse click unlocks Web audio (`audioUnlocked` +
 *      `bgmPlaying`, `audio_unlocked` event); W/A/S/D + Space/Shift/P/M keyboard
 *      input moves the player (D/Right advances along world +x, W/S move across
 *      the lane), kills wave-1 enemies, dodges, pauses and mutes;
 *      CDP touch events drive the virtual joystick and the 刺 attack button;
 *      closing sends host.stop; no uncaught exception / fatal console error
 *      (engine WARNINGs allowed, audio errors fatal);
 *      T1344 WebAudio signal proof: the preload taps the real AudioContext
 *      output (post-gain analyser) and records every AudioBufferSourceNode;
 *      after the first gesture the BGM source (loop=true, buffer ===
 *      __ngeAudio.bgmBuffer, 267,968 frames @44.1 kHz) must drive analyser
 *      peak > 0.05 / rms > 0.01, a Space attack must start a one-shot SFX
 *      source (buffer rms > 0.02, live peak > 0.02), pause/mute must silence
 *      the output (< 0.001) and resume/unmute must restore it;
 *   C. screenshots land in SCREENSHOT_DIR (defaults to the tmp screenshot dir).
 *
 * This script is NOT part of the `e2e-*.mjs` tier lists (it needs the 31 MB
 * wasm export and software WebGL); run it manually / from the T1343 report.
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
const OUT = screenshots(WEB_DIR);
const PACK_ID = 'com.nini.game.zhaoyun-rescue';
const NARROW = { width: 390, height: 844 };
const LOGICAL = { width: 1280, height: 720 };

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
async function startNgeServer({ port, runtimeDir }) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://local');
    const pathname = decodeURIComponent(url.pathname);
    if (pathname.startsWith('/games/nge/web/')) {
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
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'nini-zhaoyun-chrome-'));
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
      '--autoplay-policy=document-user-activation-required',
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
  if (mobile) {
    await cdp.send(
      'Emulation.setTouchEmulationEnabled',
      { enabled: true, maxTouchPoints: 5 },
      sessionId,
    );
  }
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
  window.__zh = { inbound: [], states: [], events: [], outbound: [] };
  // Track AudioContext instances created by the Godot web shell (incl. the
  // iframe) so we can prove the browser context actually resumes on gesture.
  try {
    const Orig = window.AudioContext || window.webkitAudioContext;
    if (Orig && !window.__zhAudioWrapped) {
      window.__zhAudioWrapped = true;
      window.__zhAudioCtxs = [];
      const Wrapped = function (...args) {
        const ctx = new Orig(...args);
        window.__zhAudioCtxs.push(ctx);
        return ctx;
      };
      Wrapped.prototype = Orig.prototype;
      Object.setPrototypeOf(Wrapped, Orig);
      window.AudioContext = Wrapped;
      if (window.webkitAudioContext) window.webkitAudioContext = Wrapped;
    }
  } catch (e) {}
  // T1344 — tap the real AudioContext output (after the gain graph) and record
  // every AudioBufferSourceNode a WebAudio helper starts, so the capture can
  // prove a non-zero browser audio signal (not just audioUnlocked/bgmPlaying).
  try {
    if (typeof AudioNode !== 'undefined' && !window.__zhAudioTapPatched) {
      window.__zhAudioTapPatched = true;
      window.__zhAudioSources = [];
      const origConnect = AudioNode.prototype.connect;
      AudioNode.prototype.connect = function (dest, ...rest) {
        try {
          if (dest && this.context && dest === this.context.destination) {
            let tap = this.context.__zhTap;
            if (!tap) {
              tap = this.context.createAnalyser();
              tap.fftSize = 2048;
              this.context.__zhTap = tap;
              origConnect.call(tap, dest);
            }
            return origConnect.call(this, tap, ...rest);
          }
        } catch (e) {}
        return origConnect.call(this, dest, ...rest);
      };
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC && AC.prototype && !window.__zhSourcePatched) {
        window.__zhSourcePatched = true;
        const origCreateBufferSource = AC.prototype.createBufferSource;
        AC.prototype.createBufferSource = function () {
          const ctx = this;
          const src = origCreateBufferSource.apply(this, arguments);
          try {
            const origStart = src.start.bind(src);
            src.start = function () {
              try {
                const an = ctx.createAnalyser();
                an.fftSize = 2048;
                const zero = ctx.createGain();
                zero.gain.value = 0;
                src.connect(an);
                an.connect(zero);
                zero.connect(ctx.destination);
                let duration = 0;
                let bufferPeak = 0;
                let bufferRms = 0;
                let length = 0;
                let sampleRate = 0;
                if (src.buffer) {
                  duration = src.buffer.duration;
                  length = src.buffer.length;
                  sampleRate = src.buffer.sampleRate;
                  const data = src.buffer.getChannelData(0);
                  let sum = 0;
                  for (let i = 0; i < data.length; i += 1) {
                    const v = data[i];
                    const a = v < 0 ? -v : v;
                    if (a > bufferPeak) bufferPeak = a;
                    sum += v * v;
                  }
                  bufferRms = Math.sqrt(sum / Math.max(1, data.length));
                }
                window.__zhAudioSources.push({
                  ctx, an, loop: !!src.loop, duration, bufferPeak, bufferRms, length, sampleRate, buffer: src.buffer,
                });
              } catch (e) {}
              return origStart.apply(src, arguments);
            };
          } catch (e) {}
          return src;
        };
      }
      const measureTap = (c) => {
        const item = { state: c.state, sampleRate: c.sampleRate, currentTime: Math.round(c.currentTime * 100) / 100, hasTap: false, peak: 0, rms: 0 };
        try {
          if (c.__zhTap) {
            item.hasTap = true;
            const arr = new Float32Array(c.__zhTap.fftSize);
            c.__zhTap.getFloatTimeDomainData(arr);
            let peak = 0;
            let sum = 0;
            for (let i = 0; i < arr.length; i += 1) {
              const v = arr[i];
              const a = v < 0 ? -v : v;
              if (a > peak) peak = a;
              sum += v * v;
            }
            item.peak = Math.round(peak * 10000) / 10000;
            item.rms = Math.round(Math.sqrt(sum / arr.length) * 10000) / 10000;
          }
        } catch (e) {}
        return item;
      };
      window.__zhAudioProbe = function () {
        const out = { helper: null, helperCtx: null, engineCtxs: [], sources: [] };
        const A = window.__ngeAudio;
        try {
          if (A) {
            out.helper = {
              installed: !!A.installed,
              state: A.state ? Object.assign({}, A.state) : null,
              sampleRate: A.sampleRate,
              bgmPlaying: !!A.bgmPlaying,
              bgmStarts: A.bgmStarts || 0,
              sfxPlays: A.sfxPlays || 0,
              bgmFrames: A.bgmBuffer ? A.bgmBuffer.length : 0,
              bgmDuration: A.bgmBuffer ? A.bgmBuffer.duration : 0,
              bgmBufferSampleRate: A.bgmBuffer ? A.bgmBuffer.sampleRate : 0,
              sfxKeys: Object.keys(A.sfxBuffers || {}),
              ctxState: A.ctx ? A.ctx.state : null,
            };
          }
        } catch (e) {}
        try {
          for (const c of window.__zhAudioCtxs || []) {
            const item = measureTap(c);
            if (A && A.ctx && c === A.ctx) out.helperCtx = item;
            else out.engineCtxs.push(item);
          }
        } catch (e) {}
        try {
          for (const rec of window.__zhAudioSources || []) {
            let peak = 0;
            let rms = 0;
            try {
              const arr = new Float32Array(rec.an.fftSize);
              rec.an.getFloatTimeDomainData(arr);
              let sum = 0;
              for (let i = 0; i < arr.length; i += 1) {
                const v = arr[i];
                const a = v < 0 ? -v : v;
                if (a > peak) peak = a;
                sum += v * v;
              }
              rms = Math.sqrt(sum / arr.length);
            } catch (e) {}
            let sfxKey = null;
            if (A && A.sfxBuffers) {
              for (const k of Object.keys(A.sfxBuffers)) {
                if (A.sfxBuffers[k] === rec.buffer) sfxKey = k;
              }
            }
            out.sources.push({
              loop: rec.loop,
              duration: Math.round(rec.duration * 1000) / 1000,
              bufferPeak: Math.round(rec.bufferPeak * 1000) / 1000,
              bufferRms: Math.round(rec.bufferRms * 1000) / 1000,
              length: rec.length,
              sampleRate: rec.sampleRate,
              peak: Math.round(peak * 10000) / 10000,
              rms: Math.round(rms * 10000) / 10000,
              isBgmBuffer: !!(A && A.bgmBuffer && rec.buffer === A.bgmBuffer),
              sfxKey,
            });
          }
        } catch (e) {}
        return out;
      };
    }
  } catch (e) {}
  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (!d || typeof d !== 'object' || typeof d.t !== 'string') return;
    if (!(d.t.startsWith('runtime.') || d.t.startsWith('game.') || d.t.startsWith('perf.'))) return;
    window.__zh.inbound.push({ t: d.t, name: d.name, origin: ev.origin });
    if (d.t === 'game.state' && d.state) {
      window.__zh.states.push(d.state);
      if (window.__zh.states.length > 600) window.__zh.states.shift();
    }
    if (d.t === 'game.event') window.__zh.events.push({ name: d.name, payload: d.payload });
  });
  const desc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow');
  if (desc && typeof desc.get === 'function') {
    Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', {
      configurable: true,
      get() {
        const win = desc.get.call(this);
        if (win && !win.__zhPostPatched) {
          try {
            win.__zhPostPatched = true;
            const original = win.postMessage.bind(win);
            win.postMessage = function (msg, targetOrigin, transfer) {
              try {
                if (msg && typeof msg === 'object' && typeof msg.t === 'string' && msg.t.startsWith('host.')) {
                  window.__zh.outbound.push({ t: msg.t, msg, targetOrigin });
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

const latestStateExpr = `(() => {
  const states = window.__zh && window.__zh.states;
  if (!states || !states.length) return null;
  return states[states.length - 1];
})()`;

// T1344 — read the iframe's WebAudio probe (real output analyser + sources).
const AUDIO_PROBE_EXPR = `(() => {
  const frame = document.querySelector('[data-testid="nge-player-frame"]');
  const win = frame && frame.contentWindow;
  if (!win || typeof win.__zhAudioProbe !== 'function') return null;
  return win.__zhAudioProbe();
})()`;

const main = async () => {
  if (!existsSync(path.join(DIST, 'index.html'))) {
    throw new Error('apps/web/dist is missing — run: pnpm -C apps/web build');
  }
  if (!existsSync(path.join(RUNTIME_DIR, 'index.html'))) {
    throw new Error(
      `NGE Web export missing at ${RUNTIME_DIR} — run apps/nini-game-runtime/scripts/build-web-runtime.sh`,
    );
  }
  await mkdir(OUT, { recursive: true });

  const port = await freePort();
  const server = await startNgeServer({ port, runtimeDir: RUNTIME_DIR });
  const base = `http://127.0.0.1:${port}`;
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
      if (entry && entry.level === 'error') {
        const where = entry.url ? ` (${entry.url})` : '';
        bucket.errors.push(`${entry.source || 'log'}: ${entry.text}${where}`);
      }
    }
  });

  const keyEvent = async (page, type, { code, key, vk }) => {
    await page.send('Input.dispatchKeyEvent', {
      type,
      code,
      key,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
    });
  };
  const tapKey = async (page, info, holdMs = 60) => {
    await keyEvent(page, 'keyDown', info);
    await sleep(holdMs);
    await keyEvent(page, 'keyUp', info);
  };
  const KEYS = {
    w: { code: 'KeyW', key: 'w', vk: 87 },
    a: { code: 'KeyA', key: 'a', vk: 65 },
    s: { code: 'KeyS', key: 's', vk: 83 },
    d: { code: 'KeyD', key: 'd', vk: 68 },
    space: { code: 'Space', key: ' ', vk: 32 },
    shift: { code: 'ShiftLeft', key: 'Shift', vk: 16 },
    p: { code: 'KeyP', key: 'p', vk: 80 },
    m: { code: 'KeyM', key: 'm', vk: 77 },
  };

  /** T1344 — repeated WebAudio probe samples (analyser window ≈ 42 ms @ 48 kHz). */
  const sampleAudio = async (page, samples = 4, gapMs = 80) => {
    const runs = [];
    for (let i = 0; i < samples; i += 1) {
      const probe = await page.evaluate(AUDIO_PROBE_EXPR);
      if (probe) runs.push(probe);
      if (i < samples - 1) await sleep(gapMs);
    }
    return runs;
  };
  const maxTapPeak = (runs) => Math.max(0, ...runs.map((run) => run.helperCtx?.peak ?? 0));
  const maxTapRms = (runs) => Math.max(0, ...runs.map((run) => run.helperCtx?.rms ?? 0));
  const tapSummary = (runs) =>
    JSON.stringify(
      runs.map((run) => ({
        state: run.helperCtx?.state,
        peak: run.helperCtx?.peak,
        rms: run.helperCtx?.rms,
      })),
    );

  try {
    /* ------------------------------------------------------------ A. standalone */
    log('\n=== A. standalone landscape page (?pack=com.nini.game.zhaoyun-rescue, 390x844) ===');
    const standalone = await openRecordedPage(cdp, {
      url: `${base}/games/nge/web/index.html?pack=${PACK_ID}&mode=play`,
      viewport: NARROW,
      logs,
      mobile: true,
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
          cssWidth: Math.round(canvas.getBoundingClientRect().width),
          cssHeight: Math.round(canvas.getBoundingClientRect().height),
          renderer: gl.getParameter(gl.RENDERER),
          version: gl.getParameter(gl.VERSION),
        };
      })()`,
      120000,
    );
    check(
      'A1 standalone landscape page boots Godot (canvas + WebGL, loading overlay removed)',
      Boolean(started) && started.width === 390 && started.height === 844,
      started
        ? `${started.width}x${started.height} (css ${started.cssWidth}x${started.cssHeight}) ${started.version} / ${started.renderer}`
        : 'timeout waiting for canvas + WebGL + #status removed',
    );
    await sleep(1200);
    const fill = await standalone.evaluate(`(() => {
      const canvas = document.querySelector('#canvas');
      const gl = canvas && (canvas.getContext('webgl2') || canvas.getContext('webgl'));
      if (!canvas || !gl) return null;
      const rect = canvas.getBoundingClientRect();
      const w = canvas.width;
      const h = canvas.height;
      const sample = (x, y) => {
        const px = new Uint8Array(4);
        gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
        return [px[0], px[1], px[2]];
      };
      const avg = (pts) => {
        const sum = [0, 0, 0];
        for (const px of pts) {
          sum[0] += px[0];
          sum[1] += px[1];
          sum[2] += px[2];
        }
        return sum.map((v) => Math.round(v / pts.length));
      };
      const band = (y0, y1) => {
        const pts = [];
        const dir = y1 >= y0 ? 1 : -1;
        const stepY = Math.max(1, Math.floor(Math.abs(y1 - y0) / 12));
        for (let y = y0; dir > 0 ? y <= y1 : y >= y1; y += stepY * dir) {
          for (let i = 0; i < 8; i += 1) {
            pts.push(sample(Math.floor(w * (0.12 + 0.1 * i)), y));
          }
        }
        return avg(pts);
      };
      // GL origin is bottom-left: screen top row = h - 1, screen bottom = 0.
      // A letterboxed stage has clear-colour (~4,4,6) rows at the top/bottom.
      const topBand = band(h - 1, h - 72);
      const bottomBand = band(0, 71);
      const center = sample(Math.floor(w / 2), Math.floor(h / 2));
      const content = [];
      for (let i = 0; i < 24; i += 1) {
        content.push(sample(Math.floor(w * (0.15 + 0.03 * i)), Math.floor(h * 0.5)));
      }
      const meta = document.querySelector('meta[name="viewport"]');
      const canvasCss = window.getComputedStyle(canvas);
      return {
        w,
        h,
        rect: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        topBand,
        bottomBand,
        center,
        contentAvg: avg(content),
        meta: meta ? meta.content : '',
        cssWidth: canvasCss.width,
        cssHeight: canvasCss.height,
        bodyOverflow: window.getComputedStyle(document.body).overflow,
        scrollHeight: document.documentElement.scrollHeight,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
      };
    })()`);
    const fillRect = fill?.rect || {};
    const visibleBand = (band) => Boolean(band) && Math.max(band[0], band[1], band[2]) > 12;
    const fillOk =
      Boolean(fill) &&
      fill.w === NARROW.width &&
      fill.h === NARROW.height &&
      fillRect.x === 0 &&
      fillRect.y === 0 &&
      fillRect.width === NARROW.width &&
      fillRect.height === NARROW.height &&
      fill.innerWidth === NARROW.width &&
      fill.innerHeight === NARROW.height &&
      fill.meta.includes('viewport-fit=cover') &&
      fill.bodyOverflow === 'hidden' &&
      fill.scrollHeight <= NARROW.height + 1 &&
      visibleBand(fill.topBand) &&
      visibleBand(fill.bottomBand);
    const contentVisible = fill && fill.contentAvg.some((v) => v > 12);
    check(
      'A2 standalone fills the whole 390x844 viewport edge-to-edge (no top/bottom letterbox bands, sky + ground visible, viewport-fit=cover)',
      fillOk && contentVisible,
      fill
        ? `canvas=${fillRect.width}x${fillRect.height}@${fillRect.x},${fillRect.y} buffer=${fill.w}x${fill.h} viewport=${fill.innerWidth}x${fill.innerHeight} topBand=${JSON.stringify(fill.topBand)} bottomBand=${JSON.stringify(fill.bottomBand)} center=${JSON.stringify(fill.center)} contentAvg=${JSON.stringify(fill.contentAvg)} meta="${fill.meta}" overflow=${fill.bodyOverflow} scrollH=${fill.scrollHeight}`
        : 'readPixels failed',
    );
    const standaloneLogs = standalone.logs();
    check(
      'A3 standalone page has no uncaught JS exception',
      standaloneLogs.exceptions.length === 0,
      standaloneLogs.exceptions.slice(0, 3).join(' | ') || 'none',
    );
    // Third-party analytics (Cloudflare beacon) is blocked by CORS from a
    // local 127.0.0.1 origin; it is not the game — do not count it as fatal.
    const IGNORED_CONSOLE =
      /WARNING:|_print_warning|GL_INVALID_OPERATION|cloudflareinsights\.com|cdn-cgi\/rum/;
    const standaloneFatal = standaloneLogs.errors.filter((line) => !IGNORED_CONSOLE.test(line));
    check(
      'A4 standalone page logs no fatal console error',
      standaloneFatal.length === 0,
      standaloneFatal.slice(0, 3).join(' | ') || 'none',
    );
    await shoot(cdp, standalone.sessionId, 't1343-standalone-landscape.png');
    await cdp.send('Target.closeTarget', { targetId: standalone.targetId });

    /* ------------------------------------------------------- B. iframe host page */
    log('\n=== B. web console landscape player (390x844, ?mock=1&tab=entertainment) ===');
    const host = await openRecordedPage(cdp, {
      url: `${base}/?mock=1&tab=entertainment&lang=zh`,
      viewport: NARROW,
      preloadScript: HOST_RECORDER,
      logs,
      mobile: true,
    });
    const card = await host.waitFor(
      `(() => {
        const el = document.querySelector('[data-testid="entertainment-visual-${PACK_ID}"]');
        if (!el) return null;
        return { text: el.textContent || '', cards: document.querySelectorAll('[data-testid="entertainment-visual-list"] > li > button').length };
      })()`,
      20000,
    );
    check(
      'B1 entertainment home shows the landscape card「常山赵子龙·单骑救主」',
      Boolean(card) &&
        card.text.includes('常山赵子龙') &&
        card.text.includes('单骑救主') &&
        card.cards >= 3,
      card ? `cards=${card.cards} text="${card.text.slice(0, 40)}"` : 'timeout',
    );
    await host.evaluate(
      `document.querySelector('[data-testid="entertainment-visual-${PACK_ID}"]').click()`,
    );
    const opened = await host.waitFor(
      `(() => {
        const player = document.querySelector('[data-testid="nge-player"]');
        const frame = document.querySelector('[data-testid="nge-player-frame"]');
        if (!player || !frame) return null;
        const r = frame.getBoundingClientRect();
        const bodyEl = document.querySelector('.nge-player-body');
        const br = bodyEl ? bodyEl.getBoundingClientRect() : null;
        const doc = document.documentElement;
        return {
          phase: player.dataset.phase,
          orientation: player.dataset.orientation,
          frameOrientation: frame.dataset.orientation,
          className: player.className,
          src: frame.getAttribute('src'),
          sandbox: frame.getAttribute('sandbox'),
          allow: frame.getAttribute('allow'),
          title: frame.getAttribute('title'),
          rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
          body: br ? { x: Math.round(br.x), y: Math.round(br.y), width: Math.round(br.width), height: Math.round(br.height) } : null,
          scrollWidth: doc.scrollWidth,
          clientWidth: doc.clientWidth,
          viewportHeight: window.innerHeight,
        };
      })()`,
      15000,
    );
    const rect = opened?.rect || {};
    const bodyRect = opened?.body || null;
    const bandTop = bodyRect ? rect.y - bodyRect.y : 0;
    const bandBottom = bodyRect ? bodyRect.y + bodyRect.height - (rect.y + rect.height) : 0;
    check(
      'B2 landscape card opens VisualGamePlayer (data-orientation=landscape, .nge-player, pack iframe)',
      Boolean(opened) &&
        opened.orientation === 'landscape' &&
        opened.frameOrientation === 'landscape' &&
        opened.className === 'nge-player' &&
        opened.src.startsWith(`/games/nge/web/index.html?pack=${PACK_ID}`) &&
        opened.src.includes('mode=play') &&
        opened.src.includes('bridge=web') &&
        opened.sandbox === 'allow-scripts allow-same-origin' &&
        opened.allow === 'fullscreen; autoplay' &&
        typeof opened.title === 'string' &&
        opened.title.includes('常山赵子龙·单骑救主'),
      opened ? `${opened.src} | class=${opened.className} | title=${opened.title}` : 'timeout',
    );
    check(
      'B3 iframe fills the whole player body (390x844, no top/bottom letterbox bands, no horizontal scroll)',
      Boolean(opened) &&
        Boolean(bodyRect) &&
        rect.width >= 388 &&
        Math.abs(rect.width - 390) <= 2 &&
        rect.height >= 840 &&
        Math.abs(rect.height - 844) <= 2 &&
        Math.abs(bandTop) <= 2 &&
        Math.abs(bandBottom) <= 2 &&
        Math.abs(rect.x - bodyRect.x) <= 2 &&
        Math.abs(bodyRect.width - 390) <= 2 &&
        Math.abs(bodyRect.height - 844) <= 2 &&
        opened.scrollWidth <= opened.clientWidth + 1,
      opened
        ? `rect=${JSON.stringify(rect)} body=${JSON.stringify(bodyRect)} bands=${bandTop}/${bandBottom} scroll=${opened.scrollWidth}/${opened.clientWidth}`
        : 'timeout',
    );

    const running = await host.waitFor(
      `(() => {
        const player = document.querySelector('[data-testid="nge-player"]');
        const states = window.__zh && window.__zh.states;
        if (!player || player.dataset.phase !== 'running' || !states || !states.length) return null;
        const state = states[states.length - 1];
        return {
          phase: player.dataset.phase,
          orientation: player.dataset.orientation,
          inbound: window.__zh.inbound,
          outbound: window.__zh.outbound.map((item) => ({ t: item.t, msg: item.msg, targetOrigin: item.targetOrigin })),
          events: window.__zh.events.map((item) => item.name),
          state,
        };
      })()`,
      120000,
    );
    const inboundTypes = new Set((running?.inbound || []).map((m) => m.t));
    const outbound = running?.outbound || [];
    check(
      'B4 player reaches data-phase="running" (runtime.hello → host.launch → started/game.state)',
      Boolean(running) &&
        inboundTypes.has('runtime.hello') &&
        inboundTypes.has('game.state') &&
        inboundTypes.has('game.event') &&
        (running.events || []).includes('started'),
      running
        ? `inbound=${[...inboundTypes].join(',')} events=${[...new Set(running.events || [])].slice(0, 10).join(',')}`
        : 'timeout',
    );
    check(
      'B5 host replied host.hello (web) + host.launch {packId: zhaoyun-rescue, mode: play}',
      outbound.some(
        (item) =>
          item.t === 'host.hello' &&
          item.msg.protocol === 'nini.hostbridge/1' &&
          item.msg.host === 'web',
      ) &&
        outbound.some(
          (item) =>
            item.t === 'host.launch' && item.msg.packId === PACK_ID && item.msg.mode === 'play',
        ),
      outbound.map((item) => `${item.t}(${item.msg.packId || item.msg.host || ''})`).join(',') ||
        'none',
    );
    const s0 = running?.state || {};
    check(
      'B6 game.state exposes action fields (phase/hp/maxHp/progress/kills/player/hasBaby/bossHp/boss/result/font/audio)',
      s0.phase === 'playing' &&
        s0.hp === 120 &&
        s0.maxHp === 120 &&
        typeof s0.progress === 'number' &&
        s0.progress > 0.01 &&
        s0.kills === 0 &&
        Array.isArray(s0.player) &&
        s0.player.length === 3 &&
        s0.hasBaby === false &&
        s0.hasSword === false &&
        s0.bossHp === 0 &&
        s0.result === '' &&
        s0.orientation === 'landscape' &&
        s0.logicalWidth === 1280 &&
        s0.logicalHeight === 720 &&
        s0.fontLoaded === true,
      JSON.stringify({
        phase: s0.phase,
        hp: s0.hp,
        maxHp: s0.maxHp,
        progress: s0.progress,
        kills: s0.kills,
        player: s0.player,
        hasBaby: s0.hasBaby,
        hasSword: s0.hasSword,
        bossHp: s0.bossHp,
        result: s0.result,
        orientation: s0.orientation,
        fontLoaded: s0.fontLoaded,
        audioUnlocked: s0.audioUnlocked,
        bgmPlaying: s0.bgmPlaying,
      }),
    );

    // Real mouse click inside the iframe: first gesture unlocks Web audio.
    const frameRect = await host.evaluate(`(() => {
      const r = document.querySelector('[data-testid="nge-player-frame"]').getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    })()`);
    const clickX = frameRect.x + frameRect.width / 2;
    const clickY = frameRect.y + frameRect.height * 0.45;
    await host.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: clickX,
      y: clickY,
      button: 'left',
      clickCount: 1,
    });
    await host.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: clickX,
      y: clickY,
      button: 'left',
      clickCount: 1,
    });
    const audioOn = await host.waitFor(
      `(() => {
        const states = window.__zh.states;
        if (!states.length) return null;
        const s = states[states.length - 1];
        const src = document.querySelector('[data-testid="nge-player-frame"]');
        let ctxStates = null;
        try {
          const win = src && src.contentWindow;
          const ctxs = (win && win.__zhAudioCtxs) || [];
          ctxStates = ctxs.map((ctx) => ({ state: ctx.state, sampleRate: ctx.sampleRate, currentTime: Math.round(ctx.currentTime * 100) / 100 }));
        } catch (e) { ctxStates = ['err:' + e.message]; }
        if (!s.audioUnlocked) return null;
        return {
          audioUnlocked: s.audioUnlocked,
          bgmPlaying: s.bgmPlaying,
          muted: s.muted,
          ctxStates,
          events: window.__zh.events.map((item) => item.name),
          sfxPlays: s.sfxPlays,
          bpm: s.bpm,
        };
      })()`,
      15000,
    );
    const ctxRunning =
      Array.isArray(audioOn?.ctxStates) &&
      audioOn.ctxStates.some((ctx) => typeof ctx === 'object' && ctx.state === 'running');
    check(
      'B7 first user gesture unlocks Web audio (AudioContext running, audioUnlocked + bgmPlaying, event audio_unlocked)',
      Boolean(audioOn) &&
        audioOn.audioUnlocked === true &&
        audioOn.bgmPlaying === true &&
        audioOn.muted === false &&
        ctxRunning &&
        (audioOn.events || []).includes('audio_unlocked') &&
        audioOn.bpm === 158,
      audioOn
        ? `audioCtx=${JSON.stringify(audioOn.ctxStates)} bpm=${audioOn.bpm} sfxPlays=${audioOn.sfxPlays} events=${[...new Set(audioOn.events || [])].join(',')}`
        : 'timeout',
    );

    // T1344 — the gesture must have started a real browser audio signal:
    // WebAudio helper holds decoded buffers + a looping BGM source, and the
    // post-gain output analyser must see a non-zero waveform (not just state).
    const audioRuns = await sampleAudio(host, 5, 90);
    const probe0 = audioRuns.find((run) => run.helper) || null;
    const bgmSources = (probe0?.sources || []).filter((item) => item.loop);
    const enginePeak = Math.max(
      0,
      ...audioRuns.flatMap((run) => (run.engineCtxs || []).map((ctx) => ctx.peak ?? 0)),
    );
    check(
      'B7a WebAudio helper decodes 44.1 kHz BGM + 14 SFX AudioBuffers and starts a looping BGM AudioBufferSourceNode',
      Boolean(probe0?.helper) &&
        probe0.helper.installed === true &&
        probe0.helper.bgmFrames === 267968 &&
        Math.abs(probe0.helper.bgmDuration - 267968 / 44100) < 0.01 &&
        probe0.helper.bgmBufferSampleRate === 44100 &&
        probe0.helper.sfxKeys.length === 14 &&
        bgmSources.length >= 1 &&
        bgmSources.every(
          (item) =>
            item.isBgmBuffer === true &&
            item.loop === true &&
            item.length === 267968 &&
            item.sampleRate === 44100 &&
            item.bufferRms > 0.08 &&
            item.bufferPeak <= 0.95 &&
            item.duration > 6 &&
            item.duration < 6.2,
        ),
      probe0?.helper
        ? `installed=${probe0.helper.installed} bgmFrames=${probe0.helper.bgmFrames} dur=${Number(probe0.helper.bgmDuration).toFixed(3)}s sr=${probe0.helper.bgmBufferSampleRate} sfxBuffers=${probe0.helper.sfxKeys.length} bgmSources=${JSON.stringify(bgmSources)}`
        : 'no window.__ngeAudio helper in iframe',
    );
    const bgmPeak = maxTapPeak(audioRuns);
    const bgmRms = maxTapRms(audioRuns);
    check(
      'B7b BGM AudioBufferSourceNode drives a non-zero browser output signal (analyser peak > 0.05, rms > 0.01)',
      Boolean(probe0?.helperCtx) &&
        probe0.helperCtx.state === 'running' &&
        probe0.helperCtx.hasTap === true &&
        bgmPeak > 0.05 &&
        bgmRms > 0.01 &&
        audioRuns.filter((run) => (run.helperCtx?.peak ?? 0) > 0.05).length >= 2,
      `helperCtx=${tapSummary(audioRuns)} maxPeak=${bgmPeak} maxRms=${bgmRms} engineTapMaxPeak=${enginePeak} (Godot worklet stays silent)`,
    );
    await host.evaluate(`(() => {
      try {
        const doc = document.querySelector('[data-testid="nge-player-frame"]').contentDocument;
        const canvas = doc && doc.getElementById('canvas');
        if (canvas && canvas.focus) canvas.focus();
      } catch (e) {}
      return true;
    })()`);

    // Keyboard D: landscape side-scroller — D/Right advances along world +x
    // (W/S only move across the lane) and crosses wave 1 triggerX (420).
    const beforeMove = await host.evaluate(latestStateExpr);
    await keyEvent(host, 'keyDown', KEYS.d);
    await sleep(1200);
    await keyEvent(host, 'keyUp', KEYS.d);
    const afterMove = await host.waitFor(
      `(() => {
        const s = window.__zh.states[window.__zh.states.length - 1];
        if (!s || !Array.isArray(s.player)) return null;
        if (s.player[0] <= ${Number(beforeMove?.player?.[0] ?? 140)} + 180) return null;
        return { state: s, events: window.__zh.events.map((item) => item.name) };
      })()`,
      6000,
    );
    check(
      'B8 keyboard D moves the player right along +x (game.state player[0] + progress + wave_started)',
      Boolean(afterMove) &&
        afterMove.state.progress > (beforeMove?.progress ?? 0) + 0.03 &&
        afterMove.events.includes('wave_started'),
      afterMove
        ? `player=${JSON.stringify(afterMove.state.player)} progress=${afterMove.state.progress} wave=${afterMove.state.waveIndex} enemies=${afterMove.state.enemies} events=${[...new Set(afterMove.events)].slice(-6).join(',')}`
        : `timeout (before=${JSON.stringify(beforeMove?.player)})`,
    );

    // Space attacks while wave-1 soldiers walk into the spear: expect kills.
    const killsBefore = afterMove?.state?.kills ?? 0;
    let killed = false;
    for (let i = 0; i < 10 && !killed; i += 1) {
      await tapKey(host, KEYS.space, 70);
      await sleep(280);
      const s = await host.evaluate(latestStateExpr);
      if (s && typeof s.kills === 'number' && s.kills > killsBefore) killed = true;
    }
    const afterKills = await host.evaluate(`(() => {
      const s = window.__zh.states[window.__zh.states.length - 1];
      return { state: s, events: window.__zh.events.map((item) => item.name) };
    })()`);
    check(
      'B9 Space attack kills wave-1 enemies (kills/score increase, attack/hit/enemy_killed events)',
      Boolean(afterKills) &&
        afterKills.state.kills > killsBefore &&
        afterKills.state.score > 0 &&
        afterKills.events.includes('attack') &&
        afterKills.events.includes('hit') &&
        afterKills.events.includes('enemy_killed'),
      afterKills
        ? `kills=${afterKills.state.kills} score=${afterKills.state.score} hp=${afterKills.state.hp} events=${[...new Set(afterKills.events)].slice(-10).join(',')}`
        : 'timeout',
    );

    // T1344 — a Space attack must start a one-shot SFX AudioBufferSourceNode
    // with a real non-zero buffer and a live analyser signal (sampled 65 ms
    // after keyDown while the 0.22 s attack SFX is still playing).
    await sleep(350);
    const sfxProbeBefore = await host.evaluate(AUDIO_PROBE_EXPR);
    const sfxSourcesBefore = sfxProbeBefore?.sources?.length ?? 0;
    const sfxPlaysBefore = sfxProbeBefore?.helper?.sfxPlays ?? 0;
    await keyEvent(host, 'keyDown', KEYS.space);
    await sleep(65);
    const sfxProbeDuring = await host.evaluate(AUDIO_PROBE_EXPR);
    await keyEvent(host, 'keyUp', KEYS.space);
    const newSfx = (sfxProbeDuring?.sources || [])
      .slice(sfxSourcesBefore)
      .filter((item) => !item.loop);
    const attackSfx = newSfx.find((item) => item.sfxKey === 'attack') || newSfx[0] || null;
    const sfxPlaysAfter = sfxProbeDuring?.helper?.sfxPlays ?? 0;
    check(
      'B9a Space attack starts a one-shot SFX AudioBufferSourceNode (buffer RMS > 0.02, live analyser peak > 0.02)',
      Boolean(attackSfx) &&
        attackSfx.loop === false &&
        attackSfx.isBgmBuffer === false &&
        typeof attackSfx.sfxKey === 'string' &&
        attackSfx.bufferRms > 0.02 &&
        attackSfx.bufferPeak > 0.05 &&
        attackSfx.duration > 0.05 &&
        attackSfx.duration < 1.5 &&
        attackSfx.peak > 0.02 &&
        sfxPlaysAfter > sfxPlaysBefore,
      attackSfx
        ? `sfx=${attackSfx.sfxKey} dur=${attackSfx.duration}s bufferPeak=${attackSfx.bufferPeak} bufferRms=${attackSfx.bufferRms} livePeak=${attackSfx.peak} liveRms=${attackSfx.rms} sfxPlays=${sfxPlaysBefore}→${sfxPlaysAfter}`
        : `no new SFX source (sources before=${sfxSourcesBefore} during=${sfxProbeDuring?.sources?.length})`,
    );
    const sfxState = await host.evaluate(latestStateExpr);
    check(
      'B9b game.state audio fields stay self-consistent (audioUnlocked, bgmPlaying, sfxPlays > 0, bpm 158)',
      Boolean(sfxState) &&
        sfxState.audioUnlocked === true &&
        sfxState.bgmPlaying === true &&
        typeof sfxState.sfxPlays === 'number' &&
        sfxState.sfxPlays >= 1 &&
        sfxState.bpm === 158,
      sfxState
        ? JSON.stringify({
            audioUnlocked: sfxState.audioUnlocked,
            bgmPlaying: sfxState.bgmPlaying,
            sfxPlays: sfxState.sfxPlays,
            bpm: sfxState.bpm,
          })
        : 'no state',
    );

    // Shift dodge → dodge event.
    await tapKey(host, KEYS.shift, 70);
    const dodged = await host.waitFor(
      `window.__zh.events.some((item) => item.name === 'dodge')`,
      5000,
    );
    check(
      'B10 Shift dodge dispatches a dodge event',
      Boolean(dodged),
      dodged ? 'dodge event seen' : 'timeout',
    );

    // P pause / resume, M mute / unmute (state + events).
    await tapKey(host, KEYS.p, 70);
    const paused = await host.waitFor(
      `(() => {
        const s = window.__zh.states[window.__zh.states.length - 1];
        return s && s.phase === 'paused' && s.paused === true
          ? { hp: s.hp, progress: s.progress, events: window.__zh.events.map((e) => e.name) }
          : null;
      })()`,
      5000,
    );
    const frozen = await sleep(500).then(() => host.evaluate(latestStateExpr));
    check(
      'B11 P pauses the simulation (phase paused, progress frozen, paused event)',
      Boolean(paused) &&
        frozen &&
        Math.abs(frozen.progress - paused.progress) < 0.001 &&
        paused.events.includes('paused'),
      paused
        ? `progress=${paused.progress} later=${frozen?.progress} events=${paused.events.slice(-4).join(',')}`
        : 'timeout',
    );
    // T1344 — pause must silence the browser output (bgmGain -> 0, source kept
    // for resume); wait for the 2048-sample analyser window to flush first.
    await sleep(150);
    const pausedAudio = await sampleAudio(host, 4, 80);
    const pausedPeak = maxTapPeak(pausedAudio);
    check(
      'B11a pause silences the BGM output (analyser peak < 0.001, bgmPlaying false)',
      pausedPeak < 0.001 &&
        pausedAudio.length >= 3 &&
        pausedAudio.every(
          (run) =>
            run.helperCtx &&
            run.helperCtx.hasTap &&
            run.helperCtx.peak < 0.001 &&
            run.helperCtx.rms < 0.001,
        ),
      `helperCtx=${tapSummary(pausedAudio)} bgmPlaying=${pausedAudio[0]?.helper?.bgmPlaying}`,
    );
    await tapKey(host, KEYS.p, 70);
    const resumed = await host.waitFor(
      `(() => {
        const s = window.__zh.states[window.__zh.states.length - 1];
        return s && s.phase === 'playing' && s.paused === false && window.__zh.events.some((e) => e.name === 'resumed')
          ? { hp: s.hp }
          : null;
      })()`,
      5000,
    );
    check(
      'B12 P resumes (phase playing, resumed event)',
      Boolean(resumed),
      resumed ? 'playing' : 'timeout',
    );
    const resumedAudio = await sampleAudio(host, 5, 90);
    const resumedPeak = maxTapPeak(resumedAudio);
    const resumedRms = maxTapRms(resumedAudio);
    check(
      'B12a resume restores the BGM output signal (analyser peak > 0.05, rms > 0.01, bgmPlaying true)',
      resumedPeak > 0.05 &&
        resumedRms > 0.01 &&
        resumedAudio.filter((run) => (run.helperCtx?.peak ?? 0) > 0.05).length >= 2 &&
        resumedAudio.some((run) => run.helper?.bgmPlaying === true),
      `helperCtx=${tapSummary(resumedAudio)} bgmPlaying=${resumedAudio[0]?.helper?.bgmPlaying}`,
    );
    await tapKey(host, KEYS.m, 70);
    const muted = await host.waitFor(
      `(() => {
        const s = window.__zh.states[window.__zh.states.length - 1];
        return s && s.muted === true && s.bgmPlaying === false && window.__zh.events.some((e) => e.name === 'muted')
          ? { muted: s.muted, bgmPlaying: s.bgmPlaying }
          : null;
      })()`,
      5000,
    );
    await sleep(150);
    const mutedAudio = await sampleAudio(host, 4, 80);
    const mutedPeak = maxTapPeak(mutedAudio);
    await tapKey(host, KEYS.m, 70);
    const unmuted = await host.waitFor(
      `(() => {
        const s = window.__zh.states[window.__zh.states.length - 1];
        return s && s.muted === false && s.bgmPlaying === true && window.__zh.events.some((e) => e.name === 'unmuted')
          ? { muted: s.muted, bgmPlaying: s.bgmPlaying }
          : null;
      })()`,
      5000,
    );
    const unmutedAudio = await sampleAudio(host, 5, 90);
    const unmutedPeak = maxTapPeak(unmutedAudio);
    const unmutedRms = maxTapRms(unmutedAudio);
    check(
      'B13 M mutes (bgmPlaying false) and unmutes again (muted/unmuted events)',
      Boolean(muted) && Boolean(unmuted),
      muted ? `muted:${JSON.stringify(muted)} → unmuted:${JSON.stringify(unmuted)}` : 'timeout',
    );
    check(
      'B13a mute silences the browser output (analyser peak < 0.001 while muted, bgmPlaying false)',
      Boolean(muted) &&
        mutedPeak < 0.001 &&
        mutedAudio.length >= 3 &&
        mutedAudio.every(
          (run) =>
            run.helperCtx &&
            run.helperCtx.hasTap &&
            run.helperCtx.peak < 0.001 &&
            run.helperCtx.rms < 0.001,
        ) &&
        mutedAudio.every((run) => run.helper?.bgmPlaying === false),
      `helperCtx=${tapSummary(mutedAudio)} bgmPlaying=${mutedAudio[0]?.helper?.bgmPlaying}`,
    );
    check(
      'B13b unmute restores the BGM output signal (analyser peak > 0.05, rms > 0.01, bgmPlaying true)',
      Boolean(unmuted) &&
        unmutedPeak > 0.05 &&
        unmutedRms > 0.01 &&
        unmutedAudio.filter((run) => (run.helperCtx?.peak ?? 0) > 0.05).length >= 2 &&
        unmutedAudio.some((run) => run.helper?.bgmPlaying === true),
      `helperCtx=${tapSummary(unmutedAudio)} bgmPlaying=${unmutedAudio[0]?.helper?.bgmPlaying}`,
    );

    // Touch: drag the virtual joystick right (world +x), then tap the 刺 button.
    const touchPoint = async (lx, ly) => {
      const r = await host.evaluate(`(() => {
        const r = document.querySelector('[data-testid="nge-player-frame"]').getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      })()`);
      // T1377 landscape 1280x720 logical canvas: narrower/taller iframes (e.g.
      // 390x844 phone in the web console) letterbox the 16:9 game vertically —
      // uniform fit scale + centred offset, matching action_game.gd
      // `_view_metrics_for()` (viewport canvas units map 1:1 to CSS × scale).
      const scale = Math.min(r.width / LOGICAL.width, r.height / LOGICAL.height);
      const offsetX = (r.width - LOGICAL.width * scale) / 2;
      const offsetY = (r.height - LOGICAL.height * scale) / 2;
      return { x: r.x + offsetX + lx * scale, y: r.y + offsetY + ly * scale };
    };
    const beforeTouch = await host.evaluate(latestStateExpr);
    // JOY_CENTER=(170,540), JOY_RADIUS=96 — drag right to advance (+x).
    const joyStart = await touchPoint(170, 540);
    const joyRight = await touchPoint(260, 540);
    await host.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: Math.round(joyStart.x), y: Math.round(joyStart.y), id: 1 }],
    });
    await sleep(80);
    await host.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: Math.round(joyRight.x), y: Math.round(joyRight.y), id: 1 }],
    });
    await sleep(1000);
    const duringTouch = await host.evaluate(latestStateExpr);
    await host.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    check(
      'B14 touch joystick drag right moves the player forward (+x)',
      Boolean(duringTouch) &&
        Array.isArray(duringTouch.player) &&
        duringTouch.player[0] > (beforeTouch?.player?.[0] ?? 0) + 100,
      duringTouch && beforeTouch
        ? `player ${JSON.stringify(beforeTouch.player)} → ${JSON.stringify(duringTouch.player)} progress=${duringTouch.progress}`
        : 'no state',
    );
    const attacksBefore = await host.evaluate(
      `window.__zh.events.filter((e) => e.name === 'attack').length`,
    );
    // ATTACK_CENTER=(1108,540), ATTACK_RADIUS=78 (landscape).
    const atkPt = await touchPoint(1108, 540);
    await host.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: Math.round(atkPt.x), y: Math.round(atkPt.y), id: 2 }],
    });
    await sleep(90);
    await host.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    const touchAttack = await host.waitFor(
      `window.__zh.events.filter((e) => e.name === 'attack').length > ${attacksBefore}`,
      5000,
    );
    check(
      'B15 touch 刺 attack button dispatches an attack event',
      Boolean(touchAttack),
      touchAttack
        ? `attack events ${attacksBefore} → ${await host.evaluate(`window.__zh.events.filter((e) => e.name === 'attack').length`)}`
        : 'timeout',
    );
    await shoot(cdp, host.sessionId, 't1343-player-landscape-running.png');

    // Close: host.stop + unmount, back to the entertainment home. T1352: the
    // floating bar auto-hides, so reveal it via the top-centre hotspot first.
    const closeReady = await host.evaluate(`(() => {
      if (document.querySelector('[data-testid="nge-player-close"]')) return true;
      const reveal = document.querySelector('[data-testid="nge-player-bar-reveal"]');
      if (reveal) reveal.click();
      return Boolean(document.querySelector('[data-testid="nge-player-close"]'));
    })()`);
    if (!closeReady)
      await host.waitFor(`!!document.querySelector('[data-testid="nge-player-close"]')`, 3000);
    await host.evaluate(`document.querySelector('[data-testid="nge-player-close"]').click()`);
    const closed = await host.waitFor(
      `(() => {
        const player = document.querySelector('[data-testid="nge-player"]');
        const home = document.querySelector('[data-testid="entertainment-home"]');
        const outbound = (window.__zh.outbound || []).map((item) => item.t);
        return !player && home ? { outbound } : null;
      })()`,
      10000,
    );
    check(
      'B16 close sends host.stop and unmounts the iframe (entertainment home back)',
      Boolean(closed) && (closed.outbound || []).includes('host.stop'),
      closed ? `outbound=${(closed.outbound || []).join(',')}` : 'timeout',
    );
    await shoot(cdp, host.sessionId, 't1343-player-closed.png');

    const hostLogs = host.logs();
    check(
      'B17 host page has no uncaught JS exception',
      hostLogs.exceptions.length === 0,
      hostLogs.exceptions.slice(0, 3).join(' | ') || 'none',
    );
    const fatalErrors = [
      ...standaloneFatal,
      ...hostLogs.errors.filter((line) => !IGNORED_CONSOLE.test(line)),
    ];
    const audioErrors = fatalErrors.filter((line) =>
      /audio|audiocontext|notallowed|play\(\)/i.test(line),
    );
    check(
      'B18 no fatal console error and no audio error in host/iframe',
      fatalErrors.length === 0 && audioErrors.length === 0,
      fatalErrors.length ? fatalErrors.slice(0, 4).join(' | ') : 'none',
    );

    // Console summary (kept in the log for the report).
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
  }

  const failed = results.filter((item) => !item.ok).length;
  log(
    `\nT1343 capture: ${results.length - failed} passed, ${failed} failed, ${results.length} total`,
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
