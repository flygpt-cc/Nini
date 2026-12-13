#!/usr/bin/env node
/**
 * Model-picker screenshot (CDP against a real service).
 *
 *   NINI_CAPTURE_BASE=http://127.0.0.1:4097 \
 *   NINI_CAPTURE_TOKEN=$(cat ~/.nini/token) \
 *   node apps/web/scripts/capture-model-picker.mjs
 *
 * Writes `apps/web/screenshots/model-picker.png` (1360×900 @2x). The panel is
 * opened through the same button a user clicks; nothing is stubbed.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  clickExpression,
  connectCdp,
  freePort,
  log,
  makeMust,
  openPage,
  setterExpression,
  startChrome,
  startStaticServer,
} from './lib/e2e-harness.mjs';
import { screenshots } from './screenshot-out.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const DIST = path.join(WEB_DIR, 'dist');
const OUT = screenshots(WEB_DIR);

const base = process.env.NINI_CAPTURE_BASE || 'http://127.0.0.1:4097';
const token = process.env.NINI_CAPTURE_TOKEN || '';
if (!token) {
  console.error('NINI_CAPTURE_TOKEN is required');
  process.exit(2);
}

const main = async () => {
  await mkdir(OUT, { recursive: true });
  const port = await freePort();
  const server = await startStaticServer({ port, distDir: DIST });
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);

  try {
    const page = await openPage(cdp, `http://127.0.0.1:${port}/connect`);
    const must = makeMust({ check: () => true }, page.waitFor);
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1360,
      height: 900,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await must('连接页渲染', `!!document.querySelector('.mode-switch')`, 20000);
    await page.evaluate(setterExpression('input[name="baseUrl"]', base));
    await page.evaluate(setterExpression('input[name="token"]', token));
    await page.evaluate(clickExpression('button[type="submit"]'));
    await must('进入控制台', `!!document.querySelector('.topbar')`, 30000);
    await must(
      '模型按钮有值',
      `document.querySelector('.model-trigger-name')?.textContent?.length > 1`,
      15000,
    );
    await page.evaluate(clickExpression('.model-trigger'));
    await must(
      '模型面板列出 provider',
      `document.querySelectorAll('.model-pop .model-group').length > 0`,
      15000,
    );
    const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(OUT, 'model-picker.png');
    await writeFile(file, Buffer.from(data, 'base64'));
    log(`· 截图：${path.relative(WEB_DIR, file)}`);
  } finally {
    cdp.close?.();
    chrome.proc?.kill('SIGTERM');
    server.close();
  }
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
