#!/usr/bin/env node
/**
 * 真实浏览器：T1382 后回合运行态只出现在左下角悬浮标（`RunningTasks`），
 * 会话列表行无圆点、头部无回合标 / 无头部 Stop 按钮，Composer stop 仍可用。
 *
 *   node apps/web/scripts/e2e-head-turn-status.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-head-turn-status.mjs
 *   SHOT_PREFIX=before-head-turn-status node apps/web/scripts/e2e-head-turn-status.mjs
 *
 * 场景（`?mock=1`，`ses_demo_single` 的 status 一直是 idle）：
 *
 *   A. 空闲 —— 头部没有 `.turn-status` / 头部停止按钮，列表行无 `.dot`，
 *      没有悬浮标（counts=0 且 turn 未运行）；
 *   B. 回合窗口 —— 直接把 store 的 `pendingTurn[session] = true`（等价于「已提交、
 *      服务的 `turn.started` 还没到」），`session.status` 仍是 idle 时：
 *      悬浮标出现（`data-running="1"` + 运行分段 `.run-dot`），Composer stop 可用；
 *      头部仍然没有回合标语 / 停止按钮；
 *   C. 回合结束 —— 撤掉 `pendingTurn`，悬浮标消失、Composer stop 回到发送，
 *      列表行依旧无圆点。
 *
 * 用 vite dev server（`import.meta.env.DEV` 才挂 `window.__nini.store`），所以直接
 * 摆 store 状态而不是伪造 DOM。截图都是 Page.captureScreenshot 的真实像素：
 *   screenshots/<SHOT_PREFIX>-pending.png / -idle.png
 */

import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  connectCdp,
  createRunner,
  freePort,
  log,
  openPage,
  sleep,
  startChrome,
  stopChrome,
} from './lib/e2e-harness.mjs';
import { screenshots } from './screenshot-out.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const OUT = screenshots(WEB_DIR);
const PREFIX = process.env.SHOT_PREFIX || 'head-turn-status';

const SESSION = 'ses_demo_single';

const READ_HEAD = `(() => {
  const row = document.querySelector('[data-session-id="${SESSION}"]');
  const badge = document.querySelector('[data-testid="running-badge"]');
  return {
    headTurnStatus: document.querySelector('.chat-head .turn-status') !== null,
    headStop:
      document.querySelector('.chat-head [data-chat-stop="1"]') !== null ||
      document.querySelector('.chat-stop-turn') !== null,
    rowDots: row ? row.querySelectorAll('.dot').length : -1,
    badge: badge
      ? {
          running: badge.getAttribute('data-running'),
          turnSegment: badge.querySelector('.running-badge-seg.is-running .run-dot') !== null,
        }
      : null,
    composerStop: document.querySelector('[data-composer-stop]') !== null,
    sessionStatus: window.__nini?.store.getState().sessions['${SESSION}']?.status ?? null,
    pendingTurn: window.__nini?.store.getState().pendingTurn?.['${SESSION}'] === true,
  };
})()`;

/** 摆 store：`pendingTurn[session]` 置 true/false（不改 session.status）。 */
const setPending = (flag) => `(() => {
  const store = window.__nini?.store;
  if (!store) return false;
  store.setState((state) => ({ pendingTurn: { ...state.pendingTurn, '${SESSION}': ${flag} } }));
  return true;
})()`;

/** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
const EXPECTED_CHECKS = 6;
const runner = createRunner().expect(EXPECTED_CHECKS);

async function captureHead(page, name) {
  const rect = await page.evaluate(`(() => {
    const head = document.querySelector('.chat-head');
    if (!head) return null;
    const r = head.getBoundingClientRect();
    // 整个头部 + 左下角悬浮标可见区域。
    return { x: r.left - 6, y: r.top - 6, width: r.width + 12, height: r.height + 12 };
  })()`);
  const { data } = await page.send('Page.captureScreenshot', {
    format: 'png',
    clip: { ...rect, scale: 2 },
    captureBeyondViewport: true,
  });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${file}`);
  return file;
}

let vite;
let chrome;

/** Dev server：`window.__nini.store` 只在 `import.meta.env.DEV` 下挂载。 */
async function startDevServer(port) {
  const proc = spawn(
    path.join(REPO_ROOT, 'node_modules', '.bin', 'vite'),
    ['--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    { cwd: WEB_DIR, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let output = '';
  proc.stdout.on('data', (chunk) => {
    output += String(chunk);
  });
  proc.stderr.on('data', (chunk) => {
    output += String(chunk);
  });
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`);
      if (response.ok) return proc;
    } catch {
      /* not listening yet */
    }
    if (Date.now() > deadline) {
      throw new Error(`vite dev server 没起来：\n${output}`);
    }
    await sleep(200);
  }
}

try {
  await mkdir(OUT, { recursive: true });
  const port = await freePort();
  vite = await startDevServer(port);
  const webBase = `http://127.0.0.1:${port}`;
  log(`· vite dev server：${webBase}`);

  chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);
  const page = await openPage(cdp, 'about:blank');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 2,
    mobile: false,
  });

  await page.evaluate(`window.location.assign(${JSON.stringify(`${webBase}/connect`)}); true`);
  await page.waitFor(`location.origin === ${JSON.stringify(webBase)}`, 10000);
  await page.evaluate(`window.localStorage.setItem('nini.theme', 'dark'); true`);
  await page.evaluate(`window.location.assign(${JSON.stringify(`${webBase}/?mock=1`)}); true`);
  const connected = await page.waitFor(`document.querySelector('.pill-connected') !== null`, 15000);
  runner.check('mock 控制台连上', connected === true);

  const hasStore = await page.waitFor(`window.__nini?.store !== undefined`, 5000);
  runner.check('DEV 构建暴露 window.__nini.store（驱动 pendingTurn 用）', hasStore === true);

  await page.waitFor(`document.querySelector('[data-session-id="${SESSION}"]') !== null`, 10000);
  await page.evaluate(
    `document.querySelector('[data-session-id="${SESSION}"] .session-item')?.click() ?? null`,
  );
  await page.waitFor(`document.querySelectorAll('.chat-head').length === 1`, 10000);
  await sleep(300);
  await page.evaluate(`window.__nini.store.setState({ activeSessionId: '${SESSION}' }); true`);
  await sleep(200);

  /* ------------------------------ A. 空闲：无圆点 / 无回合标 / 无浮标 */
  const idle = await page.evaluate(READ_HEAD);
  runner.check(
    'A. 空闲会话：头部无回合标 / 无停止按钮，列表行无圆点，无悬浮标',
    idle?.headTurnStatus === false &&
      idle?.headStop === false &&
      idle?.rowDots === 0 &&
      idle?.badge === null &&
      idle?.composerStop === false,
    JSON.stringify(idle),
  );
  const idleShot = await captureHead(page, `${PREFIX}-idle.png`);

  /* -------------- B. 回合窗口：status 仍 idle，但 pendingTurn=true */
  await page.evaluate(setPending(true));
  const runningSeen = await page.waitFor(
    `document.querySelector('[data-testid="running-badge"][data-running="1"]') !== null`,
    3000,
  );
  await sleep(200);
  const pending = await page.evaluate(READ_HEAD);
  runner.check(
    'B. 已提交、turn.started 未到（status 仍 idle）：悬浮标亮起 + 运行分段，头部无回合标语',
    runningSeen === true &&
      pending?.pendingTurn === true &&
      pending?.sessionStatus === 'idle' &&
      pending?.headTurnStatus === false &&
      pending?.headStop === false &&
      pending?.badge?.running === '1' &&
      pending?.badge?.turnSegment === true,
    JSON.stringify(pending),
  );
  runner.check(
    'B2. 同一时刻 Composer 的 stop 方形按钮可用',
    pending?.composerStop === true,
    JSON.stringify(pending),
  );
  const pendingShot = await captureHead(page, `${PREFIX}-pending.png`);

  /* ------------------------- C. 回合结束：撤回 pendingTurn → 空闲 */
  await page.evaluate(setPending(false));
  const backToIdle = await page.waitFor(
    `document.querySelector('[data-testid="running-badge"]') === null`,
    3000,
  );
  await sleep(200);
  const ended = await page.evaluate(READ_HEAD);
  runner.check(
    'C. 回合结束后：悬浮标消失、Composer 回到发送，列表行仍无圆点',
    backToIdle === true &&
      ended?.badge === null &&
      ended?.composerStop === false &&
      ended?.headTurnStatus === false &&
      ended?.headStop === false &&
      ended?.rowDots === 0,
    JSON.stringify(ended),
  );

  const failed = runner.summary('head turn status');
  log(`· 截图：${idleShot} / ${pendingShot}`);
  if (failed > 0) process.exitCode = 1;
} catch (error) {
  process.exitCode = 1;
  log(`ERROR ${error?.stack ?? error}`);
} finally {
  if (chrome) await stopChrome(chrome);
  if (vite) vite.kill('SIGTERM');
}
