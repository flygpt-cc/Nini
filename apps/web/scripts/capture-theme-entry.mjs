#!/usr/bin/env node
/**
 * 主题入口截图（CDP，mock，无需后端）。
 *
 *   node apps/web/scripts/capture-theme-entry.mjs
 *
 * 输出到 `apps/web/screenshots/`：
 *   theme-entry-1360.png      ≥1024 顶栏：图标 + 当前状态文字
 *   theme-entry-390.png       <1024 顶栏：44px 纯图标
 *   theme-command-theme.png   命令面板输入「主题」搜到 /theme
 *   theme-appearance.png      执行 /theme 后的「外观」三选一菜单
 *
 * 深色「档案馆」基准来自真实切换（写 localStorage 再 reload），不是脚本临时改样式。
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

const shoot = async (page, name) => {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}`);
};

const waitConsole = async (page) => {
  await page.waitFor(`!!document.querySelector('.topbar .theme-toggle')`, 20000);
  await page.waitFor(`!!document.querySelector('.composer textarea')`, 15000);
  await page.waitFor(`!!document.querySelector('.session-item')`, 15000);
};

const setViewport = async (page, width, height, mobile) => {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 2,
    mobile,
  });
  await page.send('Page.reload', {});
  await waitConsole(page);
  await sleep(500);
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
    await setViewport(page, 1360, 900, false);
    // 档案馆深色基准：写 localStorage 后 reload，由页面自己解析 data-theme。
    await page.evaluate(`localStorage.setItem('nini.theme', 'dark')`);
    await page.send('Page.reload', {});
    await waitConsole(page);

    const wide = await page.evaluate(`(() => {
      const label = document.querySelector('.theme-toggle-label');
      const btn = document.querySelector('.theme-toggle').getBoundingClientRect();
      return { display: getComputedStyle(label).display, label: label.textContent, w: btn.width };
    })()`);
    if (wide.display === 'none' || wide.w < 60) {
      throw new Error(`1360 宽没有显示文字标签：${JSON.stringify(wide)}`);
    }
    await shoot(page, 'theme-entry-1360.png');

    // 浅色「纸」也确认一次：按钮 / 菜单只消费 token，不能出现只有深色能看的描边。
    await page.evaluate(`localStorage.setItem('nini.theme', 'light')`);
    await page.send('Page.reload', {});
    await waitConsole(page);
    await sleep(400);
    await shoot(page, 'theme-entry-1360-light.png');

    await page.evaluate(`localStorage.setItem('nini.theme', 'dark')`);
    await setViewport(page, 390, 844, true);
    const small = await page.evaluate(`(() => {
      const label = document.querySelector('.theme-toggle-label');
      const btn = document.querySelector('.theme-toggle').getBoundingClientRect();
      return { display: getComputedStyle(label).display, w: btn.width, h: btn.height };
    })()`);
    if (small.display !== 'none' || small.w < 43.5 || small.h < 43.5) {
      throw new Error(`390 宽不是 44px 纯图标：${JSON.stringify(small)}`);
    }
    await shoot(page, 'theme-entry-390.png');

    // 命令面板：用中文「主题」搜索到 /theme
    await setViewport(page, 1360, 900, false);
    await page.evaluate(`localStorage.setItem('nini.theme', 'dark')`);
    await page.send('Page.reload', {});
    await waitConsole(page);
    await page.evaluate(clickExpression('.composer textarea'));
    await page.evaluate(setterExpression('.composer textarea', '/主题'));
    const hit = await page.waitFor(
      `!!document.querySelector('.composer-menu [data-id="cmd:theme"]')`,
      5000,
    );
    if (!hit) throw new Error('命令面板没有搜到 /theme');
    await sleep(250);
    await shoot(page, 'theme-command-theme.png');

    await page.evaluate(clickExpression('.composer-menu [data-id="cmd:theme"]'));
    const opened = await page.waitFor(`!!document.querySelector('.theme-menu')`, 5000);
    if (!opened) throw new Error('执行 /theme 后外观菜单没有出现');
    await sleep(250);
    await shoot(page, 'theme-appearance.png');

    // 浅色下的外观菜单：同样只消费 token，避免深色专用描边 / 选中底。
    await page.evaluate(`localStorage.setItem('nini.theme', 'light')`);
    await page.send('Page.reload', {});
    await waitConsole(page);
    await page.evaluate(clickExpression('.composer textarea'));
    await page.evaluate(setterExpression('.composer textarea', '/主题'));
    await page.waitFor(`!!document.querySelector('.composer-menu [data-id="cmd:theme"]')`, 5000);
    await page.evaluate(clickExpression('.composer-menu [data-id="cmd:theme"]'));
    await page.waitFor(`!!document.querySelector('.theme-menu')`, 5000);
    await sleep(250);
    await shoot(page, 'theme-appearance-light.png');

    await page.send('Page.close');
    log(
      '· 完成：theme-entry-1360[-light].png / theme-entry-390.png / theme-command-theme.png / theme-appearance[-light].png',
    );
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
