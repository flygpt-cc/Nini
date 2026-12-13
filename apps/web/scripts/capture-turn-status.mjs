#!/usr/bin/env node
/**
 * Screenshot for the two coarse turn states (2026-12-07 第四版).
 *
 *   node apps/web/scripts/capture-turn-status.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/capture-turn-status.mjs
 *
 * 真实浏览器（CDP + `?mock=1`）里各截一次会话头部，再拼成一张
 * `screenshots/turn-status.png`（上：模型输出中 / 下：回合进行中）：
 *
 *   A. `ses_demo_fanout`（mock 里 status=running、没有 streaming 消息）→
 *      `回合进行中` + 旋转环；
 *   B. 在 `ses_demo_single`（idle）里发一句话，mock 会真的流式吐 token →
 *      `模型输出中` + 呼吸双点。
 *
 * 两张原图分别留在 `screenshots/turn-status-streaming.png` /
 * `turn-status-running.png`（不伪造：都是 Page.captureScreenshot 的真实像素）。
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

const READ_STATUS = `(() => {
  const host = document.querySelector('.chat-head .turn-status');
  if (!host) return null;
  const text = host.querySelector('.turn-status-text')?.textContent?.trim() ?? '';
  const dots = [...host.querySelectorAll('.turn-status-dots i')].map((el) => {
    const style = getComputedStyle(el);
    return { animation: style.animationName, delay: style.animationDelay, size: style.width };
  });
  const ringEl = host.querySelector('.turn-status-ring');
  const ring = ringEl ? getComputedStyle(ringEl) : null;
  return {
    state: host.getAttribute('data-turn-status'),
    indicator: host.getAttribute('data-indicator'),
    text,
    dots,
    ring: ring && { animation: ring.animationName, duration: ring.animationDuration },
    color: getComputedStyle(host.querySelector('.turn-status-text')).color,
    weight: getComputedStyle(host.querySelector('.turn-status-text')).fontWeight,
    size: getComputedStyle(host.querySelector('.turn-status-text')).fontSize,
  };
})()`;

async function openSession(page, id) {
  await page.evaluate(
    `document.querySelector('[data-session-id="${id}"] .session-item')?.click() ?? null`,
  );
  return await page.waitFor(`document.querySelectorAll('.chat-head').length === 1`, 10000);
}

/** Crop the session header at 2× and save one PNG. */
async function captureHead(page, name) {
  const rect = await page.evaluate(`(() => {
    const head = document.querySelector('.chat-head');
    if (!head) return null;
    const body = document.querySelector('.chat-title');
    const r = body.getBoundingClientRect();
    // Include the whole title + status column, a little padding.
    return { x: r.left - 8, y: r.top - 6, width: Math.max(r.width, 420) + 16, height: r.height + 12 };
  })()`);
  const { data } = await page.send('Page.captureScreenshot', {
    format: 'png',
    clip: { ...rect, scale: 2 },
    captureBeyondViewport: true,
  });
  const file2 = path.join(OUT, name);
  await writeFile(file2, Buffer.from(data, 'base64'));
  log(`· 截图：${file2}`);
  return file2;
}

let server;
let chrome;
let cdp;
let page;

try {
  await mkdir(OUT, { recursive: true });
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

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

  /* ----------------------------- A. 回合进行中（running，无 streaming 消息） */
  await page.waitFor(
    `document.querySelector('[data-session-id="${RUNNING_SESSION}"]') !== null`,
    10000,
  );
  await openSession(page, RUNNING_SESSION);
  const runningSeen = await page.waitFor(
    `document.querySelector('.chat-head .turn-status[data-turn-status="running"]') !== null`,
    10000,
  );
  const running = await page.evaluate(READ_STATUS);
  runner.check(
    'A. 运行中会话显示「回合进行中」+ 旋转环',
    runningSeen === true &&
      running?.state === 'running' &&
      running.text === '回合进行中' &&
      running.indicator === 'ring' &&
      running.ring?.animation === 'spin',
    JSON.stringify(running),
  );
  const runningShot = await captureHead(page, 'turn-status-running.png');

  /* --------------------------------- B. 模型输出中（真的流式吐 token） */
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
    `document.querySelector('.chat-head .turn-status[data-turn-status="streaming"]') !== null`,
    15000,
  );
  const streaming = await page.evaluate(READ_STATUS);
  runner.check(
    'B. 流式中的会话显示「模型输出中」+ 呼吸双点（错开 0.3s）',
    streamingSeen === true &&
      streaming?.state === 'streaming' &&
      streaming.text === '模型输出中' &&
      streaming.indicator === 'dots' &&
      streaming.dots?.length === 2 &&
      streaming.dots[0]?.animation === 'turn-status-breathe' &&
      streaming.dots[1]?.delay === '0.3s',
    JSON.stringify(streaming),
  );
  const streamingShot = await captureHead(page, 'turn-status-streaming.png');

  runner.check(
    'C. 两态都是 12px / 600 / brand，不退回灰',
    running?.size === '12px' &&
      running.weight === '600' &&
      running.color === streaming?.color &&
      running.size === streaming?.size,
    JSON.stringify({ running: running?.color, streaming: streaming?.color }),
  );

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
for label, img in (('streaming (Model streaming)', top), ('running (Turn in progress)', bottom)):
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
  runner.check('D. turn-status.png 已生成', true);

  const failed = runner.summary('turn status screenshot');
  if (failed > 0) process.exitCode = 1;
} catch (error) {
  process.exitCode = 1;
  log(`ERROR ${error?.stack ?? error}`);
} finally {
  if (chrome) await stopChrome(chrome);
  if (server) await new Promise((resolve) => server.close(resolve));
}
