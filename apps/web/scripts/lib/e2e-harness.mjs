/**
 * Shared harness for the console's CDP end-to-end checks.
 *
 * No test runner, no Playwright: a static server for `dist`, headless Chrome
 * launched with `--remote-debugging-port`, and a ~40-line CDP client. Keeps both
 * e2e scripts (relay + direct/mock) on the same primitives.
 */

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import WS from 'ws';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function log(message) {
  process.stdout.write(`${message}\n`);
}

export async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

export async function httpJson(url, init) {
  const response = await fetch(url, init);
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) };
  } catch {
    return { status: response.status, body: text };
  }
}

export function createRunner() {
  const results = [];
  /**
   * T1181 — per-script assertion-count self-check.
   *
   * Each e2e script declares `const EXPECTED_CHECKS = N` and calls
   * `runner.expect(EXPECTED_CHECKS)`; `summary()` fails when the number of
   * assertions that actually ran differs from N. That is what catches a check
   * that was deleted / made conditional ("neither assert nor skip") — T1150's
   * `SKIP_ALLOW` only catches an explicit `runner.skip()`.
   *
   * `createRunner()` stays usable without `expect()` for capture scripts; the
   * suite sets NINI_E2E_EXPECT_CHECKS=1, which makes a missing declaration a
   * failure too.
   */
  let expectedChecks = null;
  const runner = {
    results,
    expect(expected) {
      expectedChecks = expected;
      return runner;
    },
    check(name, ok, detail) {
      results.push({ name, ok, detail });
      log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `  — ${detail}` : ''}`);
      return ok;
    },
    /**
     * A check that **cannot be observed on this browser** — never a "pass".
     *
     * Use it only when the platform genuinely lacks the capability the assertion
     * needs. Since T1118 that should be rare: `startChrome` launches with a
     * mouse-capable device (`MOUSE_CAPABLE_FLAGS`), so `(hover: hover)` is true
     * at desktop width on Linux too. A `SKIP` here now means the launch pin
     * stopped working — `e2e-suite.mjs` prints the per-script skip count for
     * exactly that reason, so it cannot be quiet. The line prints `SKIP` with the
     * reason, counts toward no pass, and never fails the run.
     */
    skip(name, reason) {
      results.push({ name, ok: true, skipped: true, detail: reason });
      log(`SKIP  ${name}${reason ? `  — ${reason}` : ''}`);
      return true;
    },
    summary(label) {
      const skipped = results.filter((item) => item.skipped).length;
      const passed = results.filter((item) => item.ok && !item.skipped).length;
      const resultFailures = results.length - passed - skipped;
      let countFailure = 0;
      let countDetail = '';
      if (expectedChecks !== null) {
        const declared =
          typeof expectedChecks === 'function' ? Number(expectedChecks(results)) : expectedChecks;
        const actual = results.length;
        if (actual !== declared) {
          countFailure = 1;
          countDetail = `assertion count mismatch: declared ${declared}, ran ${actual} — a check was removed/added without updating EXPECTED_CHECKS (T1181)`;
          log('');
          log(`FAIL  ${countDetail}`);
        } else {
          log('');
          log(`· assertion count: ${actual} (declared ${declared})`);
        }
      } else if (process.env.NINI_E2E_EXPECT_CHECKS === '1') {
        countFailure = 1;
        countDetail = `${label}: no EXPECTED_CHECKS declared (runner.expect) — T1181 requires every e2e script to declare its assertion count`;
        log('');
        log(`FAIL  ${countDetail}`);
      }
      const failed = resultFailures + countFailure;
      log('');
      log(
        `${label}: ${passed} passed, ${failed} failed, ${skipped} skipped, ${results.length} total`,
      );
      if (failed > 0) {
        for (const item of results.filter((entry) => !entry.ok)) {
          log(`  FAILED: ${item.name}${item.detail ? ` — ${item.detail}` : ''}`);
        }
        if (countFailure) log(`  FAILED: ${countDetail}`);
      }
      return failed;
    },
  };
  return runner;
}

export function buildWeb({ webDir, repoRoot }) {
  if (process.env.E2E_SKIP_BUILD === '1') {
    log('· skip build (E2E_SKIP_BUILD=1)');
    return;
  }
  log('· pnpm -C apps/web build');
  execFileSync(process.env.PNPM_BIN || 'pnpm', ['-C', webDir, 'build'], {
    stdio: ['ignore', 'ignore', 'inherit'],
    cwd: repoRoot,
  });
}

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
  // SQLite WASM (`apps/web/src/lib/sqliteWasm`) is fetched as a binary asset;
  // `WebAssembly.instantiateStreaming` rejects a wrong type outright.
  '.wasm': 'application/wasm',
};

/**
 * Serves `dist` with SPA fallback. `handleRequest(req,res,url)` may claim a
 * request (return `true`) — the direct-mode test mounts its fake REST API here
 * so the console talks to a same-origin service.
 */
export async function startStaticServer({ port, distDir, handleRequest }) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://local');
    if (handleRequest && (await handleRequest(req, res, url)) === true) return;
    let filePath = path.join(distDir, decodeURIComponent(url.pathname));
    if (!filePath.startsWith(distDir)) {
      res.writeHead(403).end('forbidden');
      return;
    }
    try {
      const info = await stat(filePath);
      if (info.isDirectory()) filePath = path.join(filePath, 'index.html');
      await readFile(filePath);
    } catch {
      // SPA fallback: BrowserRouter owns /connect, /, ...
      filePath = path.join(distDir, 'index.html');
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
  // T1102 — a script that throws between `listen()` and its `try/finally`
  // (e.g. `startChrome()` refusing to launch under memory pressure) used to
  // stay alive forever: `main().catch()` set `exitCode = 1`, but this listening
  // socket kept the event loop open until the suite's 180 s per-script timeout
  // SIGKILLed it. The request handler still keeps running while anything else
  // (Chrome, CDP socket, a timer) holds the loop; `unref()` only stops the
  // socket itself from being the thing that keeps a dead run alive.
  server.unref();
  return server;
}

export function chromeBinary() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error('找不到 Chrome：请设置 CHROME_BIN');
  return found;
}

function swapUsage() {
  try {
    const out = execFileSync('sysctl', ['-n', 'vm.swapusage'], { encoding: 'utf8' });
    const used = /used = ([\d.]+)M/.exec(out);
    const total = /total = ([\d.]+)M/.exec(out);
    if (!used || !total) return null;
    return { used: Number(used[1]), total: Number(total[1]) };
  } catch {
    return null;
  }
}

/** Used/free swap ratio at or above which headless Chrome is refused (T781). */
export const HIGH_SWAP_RATIO = 0.85;

// 机器内存吃紧时（swap 用满）再起 headless Chrome 会把用户自己的浏览器拖到被
// macOS 杀掉。默认拒绝启动，明确提示；确需跑用 NINI_E2E_ALLOW_HIGH_SWAP=1。
// T781：
//   · 默认行为保持拒绝，错误里给当前 swap、要释放多少、怎么释放；
//   · 无人值守/CI 可用环境变量显式放行，放行时**在日志里写明本次绕过及当时
//     swap**（不是悄悄跳过）；
//   · 纯判定可注入 swap 源，测试用桩（不依赖本机真实 swap，也不碰网络）。
export function assertMemoryHeadroom({
  swap = swapUsage(),
  env = process.env,
  write = (text) => process.stdout.write(`${text}\n`),
} = {}) {
  if (!swap || swap.total <= 0) return;
  const ratio = swap.used / swap.total;
  if (ratio < HIGH_SWAP_RATIO) return;
  const pct = (ratio * 100).toFixed(0);
  const used = swap.used.toFixed(0);
  const total = swap.total.toFixed(0);
  if (env.NINI_E2E_ALLOW_HIGH_SWAP === '1') {
    write(
      `· NINI_E2E_ALLOW_HIGH_SWAP=1：绕过内存闸门（当时 swap 已用 ${used}M / ${total}M，${pct}%）`,
    );
    return;
  }
  const releaseMb = Math.max(0, Math.ceil(swap.used - swap.total * HIGH_SWAP_RATIO));
  throw new Error(
    `swap 已用 ${used}M / ${total}M（${pct}%），` +
      '为避免把系统内存打满、连带杀掉用户自己的 Chrome，已拒绝启动 e2e。\n' +
      `需要把 swap 降到 ${Math.round(HIGH_SWAP_RATIO * 100)}% 以下（至少释放约 ${releaseMb}M）：` +
      '先关掉不用的模拟器/容器/其它浏览器，或显式设置 NINI_E2E_ALLOW_HIGH_SWAP=1' +
      '（会记录本次绕过与当时 swap）。',
  );
}

export async function stopChrome(chrome) {
  if (!chrome) return;
  try {
    chrome.proc.kill('SIGTERM');
  } catch {
    /* already gone */
  }
  await new Promise((resolve) => setTimeout(resolve, 800));
  if (chrome.proc.exitCode === null) {
    try {
      chrome.proc.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
  try {
    rmSync(chrome.userDataDir, { recursive: true, force: true });
  } catch {
    /* best effort: the temp dir may still be in use by the OS */
  }
}

/**
 * Give the headless browser a **mouse** at launch (T1118).
 *
 * Headless Chromium on Linux reports `(hover: none)` / `(pointer: none)` — the
 * machine has no pointing device — while macOS reports `(hover: hover)`. Every
 * `@media (hover: hover)` rule in the console (the session row's `⋯`, `⌫`, `✎`
 * reveal) is therefore dead on CI, and the mouse-hover assertions in
 * `e2e-drawer` used to `SKIP` there: green CI, 0 hover coverage.
 *
 * CDP cannot fix that. `Emulation.setEmulatedMedia` — both the `media` form and
 * the `features:{name:'hover'|'pointer'}` form — is a **measured no-op** on
 * Chromium 156 for these two features (probe: `matchMedia` and a real
 * `@media (hover: hover)` rule both stay `false`/`none` after the call), and
 * `setTouchEmulationEnabled` / `setDeviceMetricsOverride{mobile:false}` only
 * ever *remove* the pointer, never add one. Chromium 156 does not expose the
 * hover/pointer types through CDP at all.
 *
 * The device *capability* is a Blink setting, so the honest place to change it
 * is the launch: this is the browser being told it has a fine pointer that can
 * hover — exactly what `setDeviceMetricsOverride` does for the viewport.
 * `HoverType` 2 = hover, 1 = none; `PointerType` 4 = fine, 2 = coarse, 1 = none.
 * Measured on both macOS Chrome 156.0.8078.80 and Debian 12 Chromium
 * 156.0.8078.114: `matchMedia('(hover: hover)')` and the CSS rule agree at
 * boot, and `Emulation.setTouchEmulationEnabled{enabled:true}` still flips the
 * phone legs back to `(hover: none)` / `(pointer: coarse)` — so the touch
 * assertions keep their own modality.
 *
 * Do not delete this because "it looks like a hack": without it, 5 mouse-hover
 * assertions run zero times on CI (see T1118 / `e2e-suite.mjs` prints the SKIP
 * count per script, so a platform that loses this shows up as `SKIP 5`).
 */
export const MOUSE_CAPABLE_FLAGS = [
  '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4',
];

export async function startChrome() {
  assertMemoryHeadroom();
  const port = await freePort();
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'nini-e2e-chrome-'));
  const proc = spawn(
    chromeBinary(),
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-dev-shm-usage',
      '--window-size=1360,900',
      // The console follows navigator.language (default zh). Pin it so the
      // assertions do not depend on the machine's UI language; the English
      // screenshots use `?lang=en` instead.
      '--lang=zh-CN',
      '--accept-lang=zh-CN,zh',
      ...MOUSE_CAPABLE_FLAGS,
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const errors = [];
  proc.stderr.on('data', (chunk) => errors.push(chunk.toString()));
  const deadline = Date.now() + 20000;
  try {
    for (;;) {
      try {
        const { status, body } = await httpJson(`http://127.0.0.1:${port}/json/version`);
        if (status === 200 && body.webSocketDebuggerUrl) {
          return { proc, port, userDataDir, wsUrl: body.webSocketDebuggerUrl };
        }
      } catch {
        /* not up yet */
      }
      if (Date.now() > deadline) throw new Error(`Chrome 没起来：${errors.join('').slice(-400)}`);
      await sleep(200);
    }
  } catch (error) {
    // T1102: a Chrome that did not come up must not stay as an orphan child
    // holding the event loop open (the script's `main().catch()` only sets
    // exitCode; a live child process would hang until the suite timeout).
    try {
      proc.kill('SIGKILL');
    } catch {
      /* already gone */
    }
    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
    throw error;
  }
}

export async function connectCdp(wsUrl, onEvent) {
  const socket = new WS(wsUrl);
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  let nextId = 0;
  const pending = new Map();
  socket.on('message', (data) => {
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (message.id === undefined) {
      // Protocol notifications (console API calls, exceptions, …) are handed to
      // the caller; requests we sent are resolved below.
      if (onEvent) {
        try {
          onEvent(message);
        } catch {
          /* a broken listener must not take the CDP client down */
        }
      }
      return;
    }
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(`${message.error.message} (${entry.method})`));
    else entry.resolve(message.result);
  });

  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = (nextId += 1);
      pending.set(id, { resolve, reject, method });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });

  return { send, close: () => socket.close() };
}

export async function openPage(cdp, url) {
  const { targetId } = await cdp.send('Target.createTarget', { url });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);

  const evaluate = async (expression) => {
    const result = await cdp.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true, userGesture: true },
      sessionId,
    );
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || 'evaluate 失败');
    }
    return result.result?.value;
  };

  const waitFor = async (expression, timeout = 10000) => {
    const deadline = Date.now() + timeout;
    for (;;) {
      const value = await evaluate(expression).catch(() => undefined);
      if (value) return value;
      if (Date.now() > deadline) return undefined;
      await sleep(100);
    }
  };

  /** Raw CDP call scoped to this page (e.g. `Input.insertText`, `Page.*`). */
  const send = (method, params = {}) => cdp.send(method, params, sessionId);

  const page = { targetId, sessionId, evaluate, waitFor, send };
  // `Target.createTarget` resolves on the new target's initial `about:blank`
  // document, whose `readyState` is already `complete` but whose origin is
  // opaque: a caller that touches `localStorage` (or the console's own
  // `readyState` gate) right away races against the real document and gets
  // `SecurityError: Failed to read the 'localStorage' property`. Wait for the
  // requested URL to actually commit before handing the page back.
  if (url && url !== 'about:blank' && !url.startsWith('about:')) {
    const committed = await waitFor(
      `location.href !== 'about:blank' && document.readyState !== 'loading'`,
      20000,
    );
    if (!committed) throw new Error(`openPage: 文档未加载完成 ${url}`);
  }
  return page;
}

export async function captureFailure(cdp, sessionId) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nini-e2e-shot-'));
  const file = path.join(dir, 'failure.png');
  try {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    await writeFile(file, Buffer.from(shot.data, 'base64'));
    log(`· 失败截图：${file}`);
  } catch {
    /* best effort */
  }
}

/** React controls ignore `el.value = x`; go through the native setter. */
export function setterExpression(selector, value) {
  return `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return false;
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
  setter.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
})()`;
}

/**
 * T986 — true only when the narrow **chat** screen is actually showing its
 * `‹ 会话` back control. Existence alone is not a guard: the chat pane stays
 * mounted under the list screen (`visibility: hidden`), so an existence-only
 * `if (document.querySelector('[data-testid="chat-back"]')) click()` fires
 * on the list too — and `backToList()` is not a pure no-op (it also closes an
 * open panel). Use this expression whenever the click is conditional.
 */
export const ON_NARROW_CHAT_SCREEN = `(() => {
  const shell = document.querySelector('.shell');
  if (!shell || shell.getAttribute('data-narrow') !== 'chat') return false;
  const back = document.querySelector('[data-testid="chat-back"]');
  if (!back) return false;
  const style = getComputedStyle(back);
  if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0)
    return false;
  const rect = back.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
})()`;

export function clickExpression(selector) {
  return `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return false;
  el.click();
  return true;
})()`;
}

/** A `waitFor` + pass/fail recorder; throws so the scenario stops at the first broken step. */
export function makeMust(runner, waitFor) {
  return async (name, expression, timeout = 10000, detail) => {
    const value = await waitFor(expression, timeout);
    runner.check(name, Boolean(value), detail ?? (value ? undefined : `超时未满足：${expression}`));
    if (!value) throw new Error(`step failed: ${name}`);
    return value;
  };
}
