#!/usr/bin/env node
/**
 * 品牌视觉验收截图（CDP，无需后端）：连接页 / 控制台 / 权限弹窗。
 *
 *   node apps/web/scripts/capture-brand-shots.mjs
 *
 * 输出到 `apps/web/screenshots/brand-*.png`（2x、1360×900 视口），
 * 用同一份 `dist`，所以颜色就是用户看到的颜色。
 *
 * 品牌基准是深色（纯黑 + 冷白），而主题默认跟随系统、无头 Chrome 是浅色，
 * 所以截图前显式写入 `localStorage['nini.theme'] = 'dark'` 再刷新。
 * 浅色版见 `capture-theme-shots.mjs`。
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  clickExpression,
  connectCdp,
  freePort,
  log,
  openPage,
  setterExpression,
  sleep,
  startChrome,
  startStaticServer,
} from './lib/e2e-harness.mjs';
import { screenshots } from './screenshot-out.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const DIST = path.join(WEB_DIR, 'dist');
const OUT = screenshots(WEB_DIR);

const WIDTH = 1360;
const HEIGHT = 900;

const shoot = async (page, name) => {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}`);
  return file;
};

/** 固定成深色品牌基准（写 localStorage 再 reload，走真实的主题解析）。 */
const forceDark = async (page, readySelector) => {
  await page.evaluate(`localStorage.setItem('nini.theme', 'dark')`);
  await page.send('Page.reload', {});
  await page.waitFor(readySelector, 20000);
};

const main = async () => {
  await mkdir(OUT, { recursive: true });
  const port = await freePort();
  const server = await startStaticServer({ port, distDir: DIST });
  const base = `http://127.0.0.1:${port}`;
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);

  try {
    const viewport = (page) =>
      page.send('Emulation.setDeviceMetricsOverride', {
        width: WIDTH,
        height: HEIGHT,
        deviceScaleFactor: 2,
        mobile: false,
      });

    // 1. 连接页
    const connect = await openPage(cdp, `${base}/connect`);
    await viewport(connect);
    await connect.waitFor(`!!document.querySelector('.connect-card')`, 15000);
    await forceDark(connect, `!!document.querySelector('.connect-card')`);
    await sleep(600);
    await shoot(connect, 'brand-connect.png');

    // 2. 控制台（mock）+ 3. 权限弹窗
    const consolePage = await openPage(cdp, `${base}/?mock=1`);
    await viewport(consolePage);
    await consolePage.waitFor(`!!document.querySelector('.topbar')`, 20000);
    await forceDark(consolePage, `!!document.querySelector('.session-item')`);
    await sleep(600);

    await consolePage.evaluate(
      setterExpression('.composer textarea', '请删除 tmp/build.log，然后告诉我结果'),
    );
    await consolePage.evaluate(clickExpression('.composer-actions .btn.primary'));
    const opened = await consolePage.waitFor(
      `!!document.querySelector('.modal-actions .btn.primary')`,
      15000,
    );
    if (!opened) throw new Error('权限弹窗没出现（mock 需要 prompt 含「删除」）');
    await sleep(400);
    await shoot(consolePage, 'brand-permission.png');

    await consolePage.evaluate(clickExpression('.modal-actions .btn.primary'));
    await consolePage.waitFor(`!document.querySelector('.modal-backdrop')`, 10000);
    const done = await consolePage.waitFor(
      `document.body.textContent.includes('已按授权删除')`,
      15000,
    );
    if (!done) throw new Error('mock 允许后没有继续输出');
    await sleep(250);
    await shoot(consolePage, 'brand-console-running.png');

    const settled = await consolePage.waitFor(`!document.querySelector('.stream-cursor')`, 15000);
    if (!settled) throw new Error('mock 流式输出没有结束');
    await sleep(500);
    await shoot(consolePage, 'brand-console.png');

    log('· 完成 (1360×900 @2x)');
  } finally {
    cdp.close();
    chrome.proc.kill();
    server.close();
  }
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
