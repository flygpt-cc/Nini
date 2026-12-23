#!/usr/bin/env node
/**
 * T1382: the header no longer shows a turn slogan — the live turn is only the
 * bottom-left floating badge. This script captures that new contract in a real
 * browser (CDP + `?mock=1`) and writes `screenshots/turn-status.png`:
 *
 *   A. `ses_demo_fanout` (status=running) → header has no `.turn-status` / no
 *      header Stop; the floating badge (`data-running="1"`) shows the running
 *      segment `.run-dot`;
 *   B. `ses_demo_single` (idle) after sending a prompt (mock streams tokens) →
 *      same: no header turn slogan, badge running segment lit.
 *
 *   node apps/web/scripts/capture-turn-status.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/capture-turn-status.mjs
 */

import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWeb,
  connectCdp,
  createRunner,
  freePort,
  log,
  openPage,
  setterExpression,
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

const RUNNING_SESSION = 'ses_demo_fanout';
const IDLE_SESSION = 'ses_demo_single';

const runner = createRunner();

const READ_STATE = `(() => {
  const badge = document.querySelector('[data-testid="running-badge"]');
  const dot = badge?.querySelector('.running-badge-seg.is-running .run-dot');
  const dotStyle = dot ? getComputedStyle(dot) : null;
  return {
    headTurnStatus: document.querySelector('.chat-head .turn-status') !== null,
    headStop: document.querySelector('.chat-head [data-chat-stop="1"]') !== null,
    badge: badge
      ? {
          running: badge.getAttribute('data-running'),
          subagents: badge.getAttribute('data-subagents'),
          jobs: badge.getAttribute('data-jobs'),
          hasTurnDot: Boolean(dot),
          animation: dotStyle?.animationName ?? null,
          color: dotStyle?.color ?? null,
        }
      : null,
    composerStop: document.querySelector('[data-composer-stop]') !== null,
  };
})()`;

async function openSession(page, id) {
  await page.evaluate(
    `document.querySelector('[data-session-id="${id}"] .session-item')?.click() ?? null`,
  );
  return await page.waitFor(`document.querySelectorAll('.chat-head').length === 1`, 10000);
}

/** Crop the bottom-left floating badge + header at 2× and save one PNG. */
async function captureHead(page, name) {
  const rect = await page.evaluate(`(() => {
    const head = document.querySelector('.chat-head');
    if (!head) return null;
    const r = head.getBoundingClientRect();
    return { x: r.left - 8, y: r.top - 6, width: Math.max(r.width, 420) + 16, height: r.height + 12 };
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

let server;
let chrome;
let cdp;
let page;

try {
  await mkdir(OUT, { recursive: true });
  if (process.env.E2E_SKIP_BUILD !== '1') buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  const port = await freePort();
  server = await startStaticServer({ port, distDir: DIST });
  const webBase = `http://127.0.0.1:${port}`;

  chrome = await startChrome();
  cdp = await connectCdp(chrome.wsUrl);
  page = await openPage(cdp, 'about:blank');
  await page.send('Network.enable');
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

  /* --------------------------------- A. 运行中会话：头部无标语，浮标运行分段亮 */
  await page.waitFor(
    `document.querySelector('[data-session-id="${RUNNING_SESSION}"]') !== null`,
    10000,
  );
  await openSession(page, RUNNING_SESSION);
  const runningSeen = await page.waitFor(
    `document.querySelector('[data-testid="running-badge"][data-running="1"] .run-dot') !== null`,
    10000,
  );
  const running = await page.evaluate(READ_STATE);
  runner.check(
    'A. 运行中会话：头部无回合标 / 无停止按钮；浮标运行分段带呼吸点',
    runningSeen === true &&
      running?.headTurnStatus === false &&
      running?.headStop === false &&
      running?.badge?.running === '1' &&
      running?.badge?.hasTurnDot === true &&
      running?.badge?.animation === 'run-breathe',
    JSON.stringify(running),
  );
  const runningShot = await captureHead(page, 'turn-status-running.png');

  /* --------------------------------- B. 流式中会话：同样只走悬浮标 */
  await openSession(page, IDLE_SESSION);
  await sleep(300);
  await page.evaluate(setterExpression('.composer textarea', '给我一句话的总结。'));
  await sleep(80);
  await page.evaluate(`(() => {
    const el = document.querySelector('.composer textarea');
    el.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', bubbles: true, cancelable: true,
    }));
    return true;
  })()`);
  const streamingSeen = await page.waitFor(
    `document.querySelector('[data-testid="running-badge"][data-running="1"] .run-dot') !== null`,
    15000,
  );
  const streaming = await page.evaluate(READ_STATE);
  runner.check(
    'B. 流式中会话：头部无回合标；浮标运行分段亮、Composer stop 可用',
    streamingSeen === true &&
      streaming?.headTurnStatus === false &&
      streaming?.headStop === false &&
      streaming?.badge?.running === '1' &&
      streaming?.badge?.hasTurnDot === true &&
      streaming?.composerStop === true,
    JSON.stringify(streaming),
  );
  const streamingShot = await captureHead(page, 'turn-status-streaming.png');

  /* --------------------------- C. 拼成一张（上 streaming / 下 running） */
  const target = path.join(OUT, 'turn-status.png');
  execFileSync('python3', [
    '-c',
    `
import sys
from PIL import Image, ImageDraw
top = Image.open(sys.argv[1]).convert('RGBA')
bottom = Image.open(sys.argv[2]).convert('RGBA')
pad, label_h = 16, 22
width = max(top.width, bottom.width) + pad * 2
height = top.height + bottom.height + pad * 3 + label_h * 2
canvas = Image.new('RGBA', (width, height), (10, 10, 12, 255))
draw = ImageDraw.Draw(canvas)
label_font = None
y = pad
for label, img in (('T1382 header (no turn slogan)', top), ('T1382 header (no turn slogan)', bottom)):
    draw.text((pad, y), label, fill=(200, 200, 210, 255), font=label_font)
    y += label_h
    canvas.alpha_composite(img, (pad, y))
    y += img.height + pad
canvas.convert('RGB').save(sys.argv[3])
`,
    streamingShot,
    runningShot,
    target,
  ]);
  log(`· 合成：${target}`);
  runner.check('C. turn-status.png 已生成', true);

  const failed = runner.summary('turn status screenshot');
  if (failed > 0) process.exitCode = 1;
} catch (error) {
  process.exitCode = 1;
  log(`ERROR ${error?.stack ?? error}`);
} finally {
  if (chrome) await stopChrome(chrome);
  if (server) await new Promise((resolve) => server.close(resolve));
}
