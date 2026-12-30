#!/usr/bin/env node
/**
 * Tail 汇总左侧 gutter —— real build, real browser, `?mock=1`.
 *
 *   node apps/web/scripts/capture-tail-gutter.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/capture-tail-gutter.mjs   # reuse dist/
 *
 * 2026-12-30 用户反馈：「左下角的文字太丑了，可以在左侧边上吗」→「放在左侧空白
 * 区域，但是和对话区域不共行」。静态规格由 `tail-summary-gutter.test.mjs` 钉住；
 * 这里证明真实渲染出来的几何：
 *
 *   A. 2560×1200（有左侧空白）：`.chat-tail-rail` 是 `.chat` 的子元素、在
 *      `.chat-scroll` 之外；子代理 + 后台任务两个 tail 块在栏内（flow 里没有）；
 *   B. rail 在左侧空白：`left = chat.left + 18`，右边缘在 880px 内容列左侧，
 *      宽度 168–220；底边在 `--composer-dock-h` 之上 54px，不压输入卡 / 队列条 /
 *      左下角 RunningTasks 浮标，也不顶到头部；
 *   C. 展开 rail 里的子代理列表：子项可见、栏内不横向溢出、不遮输入卡；
 *   D. 1360×900（没有左侧空白）：rail 不渲染，两个 tail 块回退到
 *      `.chat-scroll-flow` 末尾（居中 880 列），不重叠 dock；
 *   E. 回到 2560：ResizeObserver 自动切回 rail（没有被缓存成窄屏形态）。
 *
 * 退出码 0 只在全部 check 通过时返回。截图落在 `screenshots()` 目录（默认系统
 * 临时目录，`SCREENSHOT_DIR` 可指定）。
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
const OUT = screenshots(WEB_DIR);

const SESSION = 'ses_demo_fanout';
const RAIL = '[data-testid="chat-tail-rail"]';

const EXPECTED_CHECKS = 12;
const runner = createRunner().expect(EXPECTED_CHECKS);

async function shoot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${file}`);
}

const GEOMETRY = `(() => {
  const rect = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      left: Math.round(r.left),
      top: Math.round(r.top),
      right: Math.round(r.right),
      bottom: Math.round(r.bottom),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
  };
  const chat = document.querySelector('.chat');
  const rail = document.querySelector('${RAIL}');
  const msg = document.querySelector('.chat-scroll-flow .msg');
  const dock = document.querySelector('.composer-dock');
  const composer = document.querySelector('.composer');
  const badge = document.querySelector('[data-testid="running-badge"]');
  const header = document.querySelector('.chat-head');
  const scroller = document.querySelector('.chat-scroll');
  const overlap = (a, b) =>
    Boolean(a && b && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top);
  const railRect = rect(rail);
  const msgRect = rect(msg);
  const dockRect = rect(dock);
  const composerRect = rect(composer);
  const badgeRect = rect(badge);
  return {
    rail: railRect,
    chat: rect(chat),
    msg: msgRect,
    dock: dockRect,
    composer: composerRect,
    badge: badgeRect,
    header: rect(header),
    scroller: rect(scroller),
    railInChat: Boolean(rail && rail.parentElement === chat),
    railInsideScroll: Boolean(rail && rail.closest('.chat-scroll')),
    railBlocks: rail ? rail.querySelectorAll('.tail-block').length : 0,
    flowBlocks: document.querySelectorAll('.chat-scroll-flow .tail-block').length,
    subagentRows: [...document.querySelectorAll('.tail-subagent')].map((el) =>
      el.getAttribute('data-subagent-row'),
    ),
    backgroundRows: [...document.querySelectorAll('.tail-background')].map((el) =>
      el.getAttribute('data-background-row'),
    ),
    overlapDock: overlap(railRect, dockRect),
    overlapComposer: overlap(railRect, composerRect),
    overlapBadge: overlap(railRect, badgeRect),
    overlapMsg: overlap(railRect, msgRect),
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
})()`;

const NARROW_GEOMETRY = `(() => {
  const rect = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      left: Math.round(r.left),
      top: Math.round(r.top),
      right: Math.round(r.right),
      bottom: Math.round(r.bottom),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
  };
  const scroller = document.querySelector('.chat-scroll');
  if (scroller) scroller.scrollTop = scroller.scrollHeight;
  const blocks = [...document.querySelectorAll('.chat-scroll-flow .tail-block')];
  const msg = document.querySelector('.chat-scroll-flow .msg');
  const dock = document.querySelector('.composer-dock');
  const badge = document.querySelector('[data-testid="running-badge"]');
  const dockRect = rect(dock);
  const badgeRect = rect(badge);
  const msgRect = rect(msg);
  const blockRects = blocks.map(rect);
  return {
    rail: Boolean(document.querySelector('${RAIL}')),
    blocks: blocks.length,
    blockRects,
    msg: msgRect,
    dock: dockRect,
    badge: badgeRect,
    flow: Boolean(document.querySelector('.chat-scroll-flow')),
    centered:
      blocks.length > 0 &&
      msgRect !== null &&
      blockRects.every((b) => Math.abs(b.left - msgRect.left) <= 3 && Math.abs(b.right - msgRect.right) <= 3),
    belowDock:
      dockRect !== null &&
      blockRects.every((b) => b.bottom <= dockRect.top + 1),
    belowBadge:
      badgeRect === null ||
      blockRects.every((b) => b.bottom <= badgeRect.top - 6 || b.right <= badgeRect.left),
    maxWidth: Math.max(...blockRects.map((b) => b.width)),
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
})()`;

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
      width: 2560,
      height: 1200,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await page.waitFor(`!!document.querySelector('.session-item')`, 25000);
    await page.evaluate(`localStorage.setItem('nini.theme', 'dark')`);
    await page.send('Page.reload', {});
    await page.waitFor(`!!document.querySelector('.session-item')`, 25000);

    await page.evaluate(
      `document.querySelector('[data-session-id="${SESSION}"] .session-item')?.click() ?? null`,
    );
    await page.waitFor(
      `document.querySelector('.chat-title-row h2')?.textContent?.length > 0`,
      10000,
    );
    const railReady = await page.waitFor(
      `(() => {
        const rail = document.querySelector('${RAIL}');
        return Boolean(rail && rail.querySelectorAll('.tail-block').length === 2);
      })()`,
      15000,
    );
    runner.check(
      'A. 2560 宽：`.chat-tail-rail` 渲染两个 tail 块（子代理 + 后台任务）',
      Boolean(railReady),
      'rail 未出现或 tail 块数量不对',
    );

    const wide = await page.evaluate(GEOMETRY);
    log(`· 宽屏几何：${JSON.stringify(wide)}`);
    runner.check(
      'A2. rail 是 `.chat` 子元素、在 `.chat-scroll` 之外，flow 里没有 tail 块',
      wide.railInChat &&
        !wide.railInsideScroll &&
        wide.railBlocks === 2 &&
        wide.flowBlocks === 0 &&
        wide.overlapMsg === false &&
        wide.subagentRows.includes('3') &&
        wide.backgroundRows.includes('3'),
      JSON.stringify({
        railInChat: wide.railInChat,
        railInsideScroll: wide.railInsideScroll,
        railBlocks: wide.railBlocks,
        flowBlocks: wide.flowBlocks,
        subagentRows: wide.subagentRows,
        backgroundRows: wide.backgroundRows,
      }),
    );

    runner.check(
      'B. rail 贴左侧 18px、宽度 168–220，右边缘在 880 内容列左侧（不共行）',
      wide.rail !== null &&
        wide.chat !== null &&
        wide.msg !== null &&
        Math.abs(wide.rail.left - (wide.chat.left + 18)) <= 1 &&
        wide.rail.width >= 160 &&
        wide.rail.width <= 220 &&
        wide.rail.right <= wide.msg.left - 6,
      JSON.stringify({ rail: wide.rail, chat: wide.chat, msg: wide.msg }),
    );

    runner.check(
      'B2. rail 底边避让 dock / 输入卡 / 队列条，并排在 RunningTasks 浮标上方',
      wide.rail !== null &&
        wide.dock !== null &&
        wide.composer !== null &&
        !wide.overlapDock &&
        !wide.overlapComposer &&
        !wide.overlapBadge &&
        (wide.badge === null || wide.rail.bottom <= wide.badge.top - 10) &&
        wide.rail.bottom <= wide.dock.top - 50,
      JSON.stringify({
        railBottom: wide.rail?.bottom,
        dockTop: wide.dock?.top,
        composerTop: wide.composer?.top,
        badgeTop: wide.badge?.top,
      }),
    );

    runner.check(
      'B3. rail 不顶到头部、不横向溢出',
      wide.rail !== null &&
        wide.header !== null &&
        wide.rail.top >= wide.header.bottom &&
        wide.docOverflow <= 0,
      JSON.stringify({
        railTop: wide.rail?.top,
        headerBottom: wide.header?.bottom,
        overflow: wide.docOverflow,
      }),
    );

    await sleep(200);
    await shoot(page, 'tail-gutter-wide.png');

    /* ------------------------------------------- C. expanded list inside rail */
    await page.evaluate(clickExpression(`${RAIL} .tail-subagent .tail-row`));
    const expanded = await page.waitFor(
      `(() => {
        const details = document.querySelector('${RAIL} .tail-subagent');
        return Boolean(details && details.open && details.querySelectorAll('.tail-item').length === 3);
      })()`,
      5000,
    );
    runner.check(
      'C. 点 rail 里的子代理行 → 展开 3 个子项',
      Boolean(expanded),
      '未展开或子项数不对',
    );

    const expandGeometry = await page.evaluate(`(() => {
      const rail = document.querySelector('${RAIL}');
      const list = rail?.querySelector('.tail-subagent .tail-list');
      const railRect = rail?.getBoundingClientRect();
      const listRect = list?.getBoundingClientRect();
      const dock = document.querySelector('.composer-dock')?.getBoundingClientRect();
      const header = document.querySelector('.chat-head')?.getBoundingClientRect();
      return {
        items: list ? list.querySelectorAll('.tail-item').length : 0,
        railBottom: railRect ? Math.round(railRect.bottom) : null,
        railTop: railRect ? Math.round(railRect.top) : null,
        railRight: railRect ? Math.round(railRect.right) : null,
        listRight: listRect ? Math.round(listRect.right) : null,
        railOverflowX: rail ? rail.scrollWidth - rail.clientWidth : null,
        listOverflowX: list ? list.scrollWidth - list.clientWidth : null,
        dockTop: dock ? Math.round(dock.top) : null,
        headerBottom: header ? Math.round(header.bottom) : null,
      };
    })()`);
    log(`· 展开几何：${JSON.stringify(expandGeometry)}`);
    runner.check(
      'C2. 展开后列表在栏内（不横向溢出、不遮输入卡、不顶到头部）',
      expandGeometry.items === 3 &&
        expandGeometry.railOverflowX <= 1 &&
        expandGeometry.listOverflowX <= 1 &&
        expandGeometry.listRight <= expandGeometry.railRight + 1 &&
        expandGeometry.railBottom <= expandGeometry.dockTop - 50 &&
        expandGeometry.railTop >= expandGeometry.headerBottom,
      JSON.stringify(expandGeometry),
    );
    await sleep(200);
    await shoot(page, 'tail-gutter-expanded.png');

    /* --------------------------------------------------- D. narrow fallback */
    await page.evaluate(clickExpression(`${RAIL} .tail-subagent .tail-row`));
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1360,
      height: 900,
      deviceScaleFactor: 2,
      mobile: false,
    });
    const narrowReady = await page.waitFor(
      `(() => {
        const rail = document.querySelector('${RAIL}');
        const blocks = document.querySelectorAll('.chat-scroll-flow .tail-block');
        return !rail && blocks.length === 2;
      })()`,
      8000,
    );
    runner.check(
      'D. 1360 宽（没有左侧空白）→ rail 卸载，tail 块回退到 flow 末尾',
      Boolean(narrowReady),
      '窄屏回退未触发',
    );

    const narrow = await page.evaluate(NARROW_GEOMETRY);
    log(`· 窄屏回退几何：${JSON.stringify(narrow)}`);
    runner.check(
      'D2. 回退后是居中的 880 列一行，不横向溢出',
      narrow.rail === false &&
        narrow.flow === true &&
        narrow.blocks === 2 &&
        narrow.centered &&
        narrow.maxWidth <= 884 &&
        narrow.docOverflow <= 0,
      JSON.stringify(narrow),
    );
    runner.check(
      'D3. 回退后 tail 块在 dock 与左下角 RunningTasks 浮标上方（不重叠）',
      narrow.belowDock === true && narrow.belowBadge === true,
      JSON.stringify({ dock: narrow.dock, badge: narrow.badge, rects: narrow.blockRects }),
    );
    await sleep(250);
    await shoot(page, 'tail-gutter-narrow.png');

    /* -------------------------------------------- E. back to wide → rail returns */
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 2560,
      height: 1200,
      deviceScaleFactor: 2,
      mobile: false,
    });
    const backToRail = await page.waitFor(
      `(() => {
        const rail = document.querySelector('${RAIL}');
        const flow = document.querySelectorAll('.chat-scroll-flow .tail-block').length;
        return Boolean(rail && rail.querySelectorAll('.tail-block').length === 2) && flow === 0;
      })()`,
      8000,
    );
    runner.check(
      'E. ResizeObserver 跟着 .chat 宽度切回 rail（不靠 window 宽度缓存）',
      Boolean(backToRail),
      '放大后没有回到 rail',
    );

    // Light theme screenshot of the gutter rail.
    await page.evaluate(
      `window.localStorage.setItem('nini.theme', 'light'); window.location.reload(); true`,
    );
    await page.waitFor(`document.documentElement.dataset.theme === 'light'`, 10000);
    await page.waitFor(`!!document.querySelector('.session-item')`, 20000);
    await page.evaluate(
      `document.querySelector('[data-session-id="${SESSION}"] .session-item')?.click() ?? null`,
    );
    const lightRail = await page.waitFor(
      `(() => {
        const rail = document.querySelector('${RAIL}');
        return Boolean(rail && rail.querySelectorAll('.tail-block').length === 2);
      })()`,
      15000,
    );
    runner.check(
      'F. 浅色主题下 rail 同样渲染（token 双主题）',
      Boolean(lightRail),
      '浅色下 rail 没出现',
    );
    await sleep(250);
    await shoot(page, 'tail-gutter-light.png');

    await page.send('Page.close');
    const failed = runner.summary('tail-gutter');
    process.exitCode = failed === 0 ? 0 : 1;
  } finally {
    cdp.close?.();
    await stopChrome(chrome);
    server.close();
  }
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
