#!/usr/bin/env node
/**
 * Composer screenshots (CDP against a real service).
 *
 *   NINI_CAPTURE_BASE=http://127.0.0.1:4321 \
 *   NINI_CAPTURE_TOKEN=$(cat /tmp/nini-mobile-shot/home/token) \
 *   node apps/web/scripts/capture-composer-menus.mjs
 *
 * Writes two 1360×900 @2x PNGs:
 *   apps/web/screenshots/composer-commands.png  — `/` panel
 *   apps/web/screenshots/composer-files.png     — `@` file completion
 *
 * Nothing is stubbed: the `@` rows come from `GET /api/files/search` on the
 * workspace the service was started with.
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
  sleep,
  startChrome,
  startStaticServer,
} from './lib/e2e-harness.mjs';
import { screenshots } from './screenshot-out.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const DIST = path.join(WEB_DIR, 'dist');
const OUT = screenshots(WEB_DIR);

const base = process.env.NINI_CAPTURE_BASE || 'http://127.0.0.1:4321';
const token = process.env.NINI_CAPTURE_TOKEN || '';
if (!token) {
  console.error('NINI_CAPTURE_TOKEN is required');
  process.exit(2);
}

const typeExpression = (value, caret) => `(() => {
  const el = document.querySelector('[data-composer-input]');
  if (!el) return false;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
  setter.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.focus();
  el.setSelectionRange(${caret === undefined ? value.length : caret}, ${caret === undefined ? value.length : caret});
  return true;
})()`;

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
    await must('进入控制台', `!!document.querySelector('[data-composer-input]')`, 30000);
    await must('有可用会话', `!!document.querySelector('.session-item')`, 15000);
    await page.evaluate(clickExpression('.session-item'));
    await sleep(800);

    // ---- `/` command panel -------------------------------------------------
    await page.evaluate(typeExpression('/'));
    await must(
      '命令面板打开',
      `!!document.querySelector('.composer-menu[data-kind="slash"]')`,
      5000,
    );
    await sleep(200);
    const first = await page.send('Page.captureScreenshot', { format: 'png' });
    await writeFile(path.join(OUT, 'composer-commands.png'), Buffer.from(first.data, 'base64'));
    log('· 截图：screenshots/composer-commands.png');

    // ---- `@` file completion ----------------------------------------------
    await page.evaluate(typeExpression('@com'));
    await must(
      '文件候选出现',
      `!!document.querySelector('.composer-menu[data-kind="at"] .composer-menu-item')`,
      8000,
    );
    await sleep(300);
    const second = await page.send('Page.captureScreenshot', { format: 'png' });
    await writeFile(path.join(OUT, 'composer-files.png'), Buffer.from(second.data, 'base64'));
    log('· 截图：screenshots/composer-files.png');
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
