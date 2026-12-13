#!/usr/bin/env node
/**
 * T717 — the two rendering fixes, photographed in a real browser.
 *
 *   node apps/web/scripts/capture-t717.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/capture-t717.mjs
 *
 * `?mock=1` 里有两份为这一轮加的 fixture（`src/lib/mock.ts`）：
 *
 *   A. `ses_demo_prose_error` —— 「答到一半失败」：正文已经流出来了，provider 才断。
 *      断言：`kind=message`（不是 error 块）→ `.msg` 里既有正文又有 `.msg-failed` 行，
 *      页面上**没有** `.turn-error`（那会把正文顶掉）。
 *   B. `ses_demo_steer_break` —— steer 不占行但**断开 run**。断言：页面上有 **2 个**
 *      `[data-tool-run]`（不是 1 个合并段）、user 气泡**只有 1 个**（steer 行不占行）、
 *      芯片 1 枚且挂在开回合的那条 user 消息里。
 *
 * 输出（真实像素，`Page.captureScreenshot`，不拼不造）：
 *   apps/web/screenshots/t717/prose-error.png
 *   apps/web/screenshots/t717/steer-break-run.png
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWeb,
  clickExpression,
  connectCdp,
  createRunner,
  freePort,
  log,
  openPage,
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
const OUT = screenshots(WEB_DIR, 't717');

const PROSE_ERROR = 'ses_demo_prose_error';
const STEER_BREAK = 'ses_demo_steer_break';

const runner = createRunner();

async function shoot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}`);
  return file;
}

async function openSession(page, id) {
  const row = `[data-session-id="${id}"]`;
  const listed = await page.waitFor(`!!document.querySelector(${JSON.stringify(row)})`, 25000);
  if (!listed) throw new Error(`会话 ${id} 不在列表里`);
  await page.evaluate(clickExpression(`${row} .session-item`));
  const ok = await page.waitFor(
    `document.querySelector('.chat-scroll')?.dataset.loaded !== undefined`,
    25000,
  );
  if (!ok) throw new Error(`会话 ${id} 没有渲染出转录`);
  await sleep(400);
}

/**
 * Bring one row into view without `scrollIntoView` (that re-arms the sticky
 * "follow the tail" behaviour and a later WS tick yanks the page back).
 */
async function centre(page, selector) {
  return await page.evaluate(`(() => {
    const scroll = document.querySelector('.chat-scroll');
    const row = document.querySelector(${JSON.stringify(selector)});
    if (!scroll || !row) return null;
    const delta = row.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    scroll.scrollTop += delta - 40;
    scroll.dispatchEvent(new Event('scroll'));
    const rect = row.getBoundingClientRect();
    const port = scroll.getBoundingClientRect();
    return { inView: rect.top >= port.top - 8 && rect.top < port.bottom - 60 };
  })()`);
}

const main = async () => {
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
  await mkdir(OUT, { recursive: true });

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = await startStaticServer({ port, distDir: DIST });
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);

  try {
    const page = await openPage(cdp, `${base}/?mock=1`);
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await page.evaluate(`window.localStorage.setItem('nini.theme', 'dark')`);
    await page.send('Page.reload', {});
    await sleep(500);
    const listed = await page.waitFor(`!!document.querySelector('.session-item')`, 25000);
    runner.check('mock 会话列表渲染出来', listed === true);

    /* ------------------------------- A. 有正文 + 失败：正文还在，失败另起一行 */
    await openSession(page, PROSE_ERROR);
    const prose = await page.evaluate(`(() => {
      const row = [...document.querySelectorAll('.msg')].find(
        (el) => el.querySelector('.msg-failed') !== null,
      );
      if (!row) return null;
      const body = row.querySelector('.msg-body');
      return {
        kind: row.className,
        text: (body?.textContent ?? '').trim().slice(0, 120),
        failed: row.querySelector('.msg-failed-text')?.textContent?.trim() ?? '',
        turnErrors: document.querySelectorAll('.turn-error').length,
        messages: document.querySelectorAll('.msg').length,
      };
    })()`);
    runner.check(
      'A. 「答到一半失败」保留正文，失败另起一行（没有 error 块顶掉它）',
      Boolean(prose) &&
        prose.turnErrors === 0 &&
        prose.failed.includes('失败') &&
        prose.failed.includes('http_error') &&
        prose.text.includes('结论：把'),
      JSON.stringify(prose),
    );
    const centred = await centre(page, '.msg-failed');
    runner.check('A. 失败行滚进视口', centred?.inView === true, JSON.stringify(centred));
    await sleep(300);
    await shoot(page, 'prose-error.png');

    /* --------------------------------- B. steer 不占行，但把工具段切成两个 run */
    await openSession(page, STEER_BREAK);
    const steer = await page.evaluate(`(() => {
      const runs = [...document.querySelectorAll('[data-tool-run]')];
      return {
        runs: runs.length,
        runCalls: runs.map((el) => Number(el.dataset.toolRun)),
        userBubbles: document.querySelectorAll('.msg-user').length,
        chips: document.querySelectorAll('.steer-chip').length,
        chipState: document.querySelector('.steer-chip')?.dataset.steerState ?? null,
        chipParent: (() => {
          const chip = document.querySelector('.steer-chip');
          const row = chip?.closest('.msg');
          return row ? row.getAttribute('data-message-id') : null;
        })(),
        loaded: Number(document.querySelector('.chat-scroll')?.dataset.loaded ?? 0),
      };
    })()`);
    runner.check(
      'B. steer 前后是两个 run（不是合并成一个）',
      steer.runs === 2 && steer.runCalls.every((calls) => calls === 1),
      JSON.stringify(steer),
    );
    runner.check(
      'B. steer 不占行（user 气泡只有开回合那一条），芯片挂在它所属的消息里',
      steer.userBubbles === 1 && steer.chips === 1 && steer.chipParent !== null,
      JSON.stringify(steer),
    );
    await centre(page, '[data-tool-run]');
    await sleep(300);
    await shoot(page, 'steer-break-run.png');

    runner.summary('T717 web');

    const failed = runner.results.filter((item) => !item.ok).length;
    if (failed > 0) process.exitCode = 1;
  } finally {
    await stopChrome(chrome);
    await new Promise((resolve) => server.close(resolve));
  }
};

main().catch((error) => {
  log(`✖ ${error?.stack || error}`);
  process.exitCode = 1;
});
