#!/usr/bin/env node
/**
 * 审批三档的视觉证据（CDP，无需后端）。
 *
 *   node apps/web/scripts/capture-permission-scope.mjs
 *
 * 用 `?mock=1` 的演示服务把真实的权限弹窗拉起来，截两张图：
 *   permission-scope-web.png       三档按钮（允许 / 本轮都允许 / 更多）
 *   permission-scope-web-more.png  「更多」展开后的 wildcard / session 两档
 *
 * 输出到 `apps/web/screenshots/`（2x、1360×900 视口），用的就是 `dist`。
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

const main = async () => {
  await mkdir(OUT, { recursive: true });
  const port = await freePort();
  const server = await startStaticServer({ port, distDir: DIST });
  const base = `http://127.0.0.1:${port}`;
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);

  try {
    const page = await openPage(cdp, `${base}/?mock=1`);
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: WIDTH,
      height: HEIGHT,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await page.waitFor(`!!document.querySelector('.topbar')`, 20000);
    await page.waitFor(`!!document.querySelector('.session-item')`, 15000);
    await sleep(500);

    await page.evaluate(
      setterExpression('.composer textarea', '请删除 tmp/build.log，然后告诉我结果'),
    );
    await page.evaluate(clickExpression('.composer-actions .btn.primary'));
    const opened = await page.waitFor(
      `!!document.querySelector('.modal-scope-row .scope-turn')`,
      15000,
    );
    if (!opened) throw new Error('权限弹窗没出现（mock 需要 prompt 含「删除」）');
    await sleep(350);
    await shoot(page, 'permission-scope-web.png');

    await page.evaluate(clickExpression('.modal-scope-row .scope-more'));
    await page.waitFor(`!!document.querySelector('.modal-menu')`, 5000);
    await sleep(250);
    await shoot(page, 'permission-scope-web-more.png');

    // Leave the mock turn in a clean state (the screenshot is already taken).
    await page.evaluate(clickExpression('.modal-actions .btn.primary'));
    await page.waitFor(`!document.querySelector('.modal-backdrop')`, 10000);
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
