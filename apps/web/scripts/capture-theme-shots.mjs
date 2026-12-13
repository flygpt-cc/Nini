#!/usr/bin/env node
/**
 * 双主题截图（CDP，mock，无需后端）：深色 / 浅色 × 会话页 / 审批弹窗。
 *
 *   node apps/web/scripts/capture-theme-shots.mjs
 *
 * 输出到 `apps/web/screenshots/theme-<theme>-<scene>.png`（2x、1360×900）。
 * 主题是真实切换的：先写 localStorage 再 reload，页面自己解析出 data-theme，
 * 所以截到的就是用户看到的颜色，而不是脚本临时改的样式。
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
const EXPECTED_BG = { dark: 'rgb(0, 0, 0)', light: 'rgb(244, 244, 240)' };

const shoot = async (page, name) => {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}`);
};

const main = async () => {
  await mkdir(OUT, { recursive: true });
  const port = await freePort();
  const server = await startStaticServer({ port, distDir: DIST });
  const base = `http://127.0.0.1:${port}`;
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);

  try {
    for (const theme of ['dark', 'light']) {
      const page = await openPage(cdp, `${base}/?mock=1`);
      await page.send('Emulation.setDeviceMetricsOverride', {
        width: WIDTH,
        height: HEIGHT,
        deviceScaleFactor: 2,
        mobile: false,
      });
      await page.waitFor(`!!document.querySelector('.topbar .theme-toggle')`, 20000);
      await page.evaluate(`localStorage.setItem('nini.theme', ${JSON.stringify(theme)})`);
      await page.send('Page.reload', {});
      await page.waitFor(`!!document.querySelector('.session-item')`, 20000);
      const applied = await page.evaluate(
        `({ theme: document.documentElement.getAttribute('data-theme'),
            bg: getComputedStyle(document.body).backgroundColor })`,
      );
      if (applied.theme !== theme || applied.bg !== EXPECTED_BG[theme]) {
        throw new Error(`主题没生效：${theme} → ${JSON.stringify(applied)}`);
      }
      await sleep(500);

      // 触发权限审批（mock 只对含「删除」的 prompt 弹窗）
      await page.evaluate(
        setterExpression('.composer textarea', '请删除 tmp/build.log，然后告诉我结果'),
      );
      await page.evaluate(clickExpression('.composer-actions .btn.primary'));
      const opened = await page.waitFor(
        `!!document.querySelector('.modal-actions .btn.primary')`,
        15000,
      );
      if (!opened) throw new Error(`审批弹窗没出现（${theme}）`);
      await sleep(400);
      await shoot(page, `theme-${theme}-approval.png`);

      // 允许后等这一轮落定，会话页才有真实的消息 / 工具卡
      await page.evaluate(clickExpression('.modal-actions .btn.primary'));
      await page.waitFor(`!document.querySelector('.modal-backdrop')`, 10000);
      const replied = await page.waitFor(
        `document.body.textContent.includes('已按授权删除')`,
        15000,
      );
      if (!replied) throw new Error(`mock 回复没出现（${theme}）`);
      const settled = await page.waitFor(`!document.querySelector('.stream-cursor')`, 15000);
      if (!settled) throw new Error(`流式输出没结束（${theme}）`);
      await sleep(600);
      await shoot(page, `theme-${theme}-session.png`);

      await page.send('Page.close');
    }

    log('· 完成：theme-{dark,light}-{session,approval}.png (1360×900 @2x)');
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
