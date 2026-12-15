#!/usr/bin/env node
/**
 * 窄屏外壳（T661）的浏览器验收：整屏 screen 栈 + 与 App 一致的顶栏。
 *
 *   node apps/web/scripts/narrow-shell.e2e.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/narrow-shell.e2e.mjs        # 复用 dist/
 *   E2E_DIST=/tmp/base/apps/web/dist node …                            # 量别的构建（基线对比）
 *   E2E_FINGERPRINT_JSON=/tmp/x.json node …                            # 把桌面盒子测量写成 JSON
 *
 * 断点与 `lib/narrow-shell.ts` / `index.css` 同一个：≤900 窄屏外壳，≥901 桌面。
 *
 * 窄屏（390×844）断言：
 *   · 外壳（顶栏 + 底部三 tab）只在**列表页**出现：对话 / 娱乐 / 创作；
 *     2026-12-13 产品口径变更：窄屏落地是**列表页**（外壳在）；点一行进对话页
 *     （详情），顶栏与底栏都**不渲染**，返回靠会话头部的 `‹ 会话`；
 *   · 列表页：`.sessions` 整宽（= 视口宽），`.chat-col` 仍在 DOM 里但不可见
 *     （隐藏而非卸载 —— 这是「返回后滚动位置还在」的实现方式）；
 *   · 点一行 → 对话页：`.chat-col` 整宽（= 视口宽，不是半屏），`.sessions` 被藏起来，
 *     顶栏 / 底栏再次消失；
 *   · 列表页顶栏只有 ● + 连接名 + ⋯ + ⚙（没有主题/语言/模型/品牌）；
 *   · 列表滚到 140px → 进对话 → 返回：同一个滚动节点、同一个 scrollTop；
 *   · 文件 / 终端（会话头部 + 浮层 ×）、模型（输入卡上下文行）、⋯ / ⚙（列表页顶栏）
 *     都还够得着；`/settings` 是详情页，没有外壳，返回在设置页自己的头部。
 *
 * 桌面（901 / 1024 / 1440）断言：
 *   · 窄屏顶栏/`data-narrow`/任何 `data-slot` **都不在 DOM 里**（不是 display:none）；
 *   · `.main` 仍是原来那个 `className="main"`，三栏并排、宽度 210/340 · 258/400，
 *     顶栏 48px —— 与改动前的盒子逐项相等；
 *   · 1440×900 出图（与 HEAD 构建逐字节相同，sha256 由脚本打印）。
 *
 * 截图：`apps/web/screenshots/narrow-shell-{list,chat}-390.png`、
 *       `apps/web/screenshots/narrow-shell-desktop-1440.png`。
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWeb,
  clickExpression,
  connectCdp,
  createRunner,
  freePort,
  log,
  makeMust,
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
const DIST = process.env.E2E_DIST ? path.resolve(process.env.E2E_DIST) : path.join(WEB_DIR, 'dist');
const OUT = screenshots(WEB_DIR);
/** Baselines build the same page without the shell; their shots must not overwrite ours. */
const PREFIX = process.env.E2E_SHOT_PREFIX ?? '';
/** `desktop` / `narrow` — run one scenario (baselines only need the desktop boxes). */
const ONLY = (process.env.E2E_ONLY ?? '').trim();

const DESKTOP_WIDTHS = [901, 1024, 1440];

// ---------------------------------------------------------------------------
// page-side helpers
// ---------------------------------------------------------------------------

const rectExpr = (selector) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x, y: r.y, w: r.width, h: r.height, top: r.top, bottom: r.bottom, left: r.left, right: r.right };
})()`;

const visibleExpr = (selector) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return false;
  const style = getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
})()`;

/** The bar's slots, left to right (data-slot is the contract, not the class list). */
const slotsExpr = `[...document.querySelectorAll('[data-testid="narrow-topbar"] [data-slot]')]
  .map((el) => el.getAttribute('data-slot'))`;

const close = (value, expected, tolerance = 1) => Math.abs(value - expected) <= tolerance;

/**
 * Make a screenshot deterministic: no blinking caret, no CSS animation tail.
 * Capture-only (a `<style>` injected after load, `prefers-reduced-motion` via CDP);
 * the product CSS is untouched, and it runs after every assertion.
 */
async function freezeForShot(page) {
  await page.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  await page.evaluate(`(() => {
    if (document.getElementById('nini-shot-freeze')) return;
    const style = document.createElement('style');
    style.id = 'nini-shot-freeze';
    // The composer textarea keeps the caret in one of the two captures otherwise.
    style.textContent = '*, *::before, *::after { caret-color: transparent !important; animation: none !important; transition: none !important; }';
    document.head.appendChild(style);
  })()`);
}

/**
 * T1046 — wait for content to settle before a pixel baseline is taken.
 *
 * The chat page's mock transcript contains media artifacts (`<img>`, `<audio>`,
 * `<video>`). The view pins to the tail once after two frames; media metadata /
 * images / fonts landing later grow the rows *after* that pin, leaving the
 * scroll offset dependent on load timing (measured: two runs differed by one
 * card — `bc70de84…` vs `5ed82402…`). Waiting for fonts + image/media readiness
 * and then pinning the transcript to its tail makes the captured frame a
 * function of the final layout, not of a race.
 */
async function settleForShot(page) {
  await page.evaluate(`(async () => {
    await document.fonts.ready;
    const media = [...document.querySelectorAll('img, audio, video')];
    await Promise.all(media.map((el) => new Promise((resolve) => {
      if (el.tagName === 'IMG') {
        if (el.complete) return resolve();
        el.addEventListener('load', resolve, { once: true });
        el.addEventListener('error', resolve, { once: true });
        return;
      }
      if (el.readyState >= 1 || el.error) return resolve();
      el.addEventListener('loadedmetadata', resolve, { once: true });
      el.addEventListener('loadeddata', resolve, { once: true });
      el.addEventListener('error', resolve, { once: true });
    })));
    const scroller = document.querySelector('.chat-scroll');
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  })()`);
}

async function shoot(page, name) {
  await freezeForShot(page);
  await settleForShot(page);
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const buffer = Buffer.from(data, 'base64');
  const file = path.join(OUT, `${PREFIX}${name}`);
  await writeFile(file, buffer);
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  log(
    `· 截图：screenshots/${PREFIX}${name}（${buffer.byteLength} bytes, sha256 ${sha256.slice(0, 16)}…）`,
  );
  return { file, bytes: buffer.byteLength, sha256 };
}

async function viewport(page, { width, height, mobile }) {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: mobile ? 2 : 1,
    mobile: Boolean(mobile),
  });
  await sleep(220);
}

/**
 * Freeze `Date` before the page runs: the mock's session rows carry relative
 * timestamps ("7 分钟前" / a clock time), so the 1440 screenshot would otherwise
 * differ by a few pixels between two runs and the sha256 comparison against the
 * baseline would be meaningless. Same trick as `e2e-drawer.mjs`.
 */
async function freezeClock(page) {
  await page.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const FIXED = Date.UTC(2026, 11, 11, 9, 30, 0);
      const RealDate = Date;
      class FrozenDate extends RealDate {
        constructor(...args) { if (args.length === 0) super(FIXED); else super(...args); }
        static now() { return FIXED; }
      }
      window.Date = FrozenDate;
    })();`,
  });
}

async function waitNarrow(page) {
  // 2026-12-13 产品口径变更：窄屏首屏落地**列表**（T822 ①），所以等的是列表页
  // 外壳 + 已经渲染出来的行；对话屏仍在 DOM 里，只是被藏起来。
  await page.waitFor(
    `!!document.querySelector('.chat-col') && !!document.querySelector('[data-testid="session-scroll"] .session-item')`,
    20000,
  );
  await page.waitFor(`!!document.querySelector('[data-testid="narrow-topbar"]')`, 15000);
  await sleep(350);
}

async function waitDesktop(page) {
  await page.waitFor(`!!document.querySelector('.topbar')`, 20000);
  await page.waitFor(`!!document.querySelector('.chat-col')`, 10000);
  await sleep(350);
}

// ---------------------------------------------------------------------------
// narrow scenario (390×844)
// ---------------------------------------------------------------------------

async function narrowScenario({ runner, cdp, base }) {
  const page = await openPage(cdp, 'about:blank');
  await freezeClock(page);
  await viewport(page, { width: 390, height: 844, mobile: true });
  await page.send('Page.navigate', { url: `${base}/?mock=1` });
  await waitNarrow(page);
  const must = makeMust(runner, page.waitFor);

  const chrome = `(() => ({
    bar: Boolean(document.querySelector('[data-testid="narrow-topbar"]')),
    tabs: Boolean(document.querySelector('.bottom-tabs')),
    barVisible: (() => {
      const el = document.querySelector('[data-testid="narrow-topbar"]');
      return Boolean(el) && getComputedStyle(el).display !== 'none';
    })(),
    tabsVisible: (() => {
      const el = document.querySelector('.bottom-tabs');
      return Boolean(el) && getComputedStyle(el).display !== 'none';
    })(),
  }))()`;

  // -------------------- 落地：列表页（2026-12-13 产品口径变更：窄屏首屏落地列表）
  // T822 ①：窄屏打开就是会话列表，进对话必须是显式动作（点行 / 本地搜索 /
  // 新建成功）。这一段验「落地」，下一段点一行验「对话页（详情）」。
  runner.check(
    '窄屏落地：列表页有外壳（顶栏 + 底部 tab 都在且可见）',
    JSON.stringify(await page.evaluate(chrome)) ===
      JSON.stringify({ bar: true, tabs: true, barVisible: true, tabsVisible: true }),
    JSON.stringify(await page.evaluate(chrome)),
  );
  runner.check(
    '窄屏落地：列表可见、对话屏只是被藏起来（仍在 DOM 里）',
    (await page.evaluate(visibleExpr('.sessions'))) === true &&
      (await page.evaluate(`getComputedStyle(document.querySelector('.chat-col')).visibility`)) ===
        'hidden',
  );
  const innerWidth = await page.evaluate('window.innerWidth');
  const listLanding = await page.evaluate(rectExpr('.sessions'));
  runner.check(
    '窄屏落地：会话列表整宽（= 视口宽，不是 86vw 抽屉）',
    Boolean(listLanding) && close(listLanding.w, innerWidth) && close(listLanding.left, 0),
    JSON.stringify(listLanding),
  );
  runner.check(
    // 2026-12-13 产品口径变更：窄屏首屏落地列表 —— 列表页没有「返回」，
    // 对话屏自己的 `‹ 会话` 此刻只是被藏起来。
    '窄屏落地：对话屏自己的 `‹ 会话` 不可见（列表页没有返回）',
    (await page.evaluate(`(() => {
      const el = document.querySelector('[data-testid="chat-back"]');
      return !el || getComputedStyle(el).visibility === 'hidden';
    })()`)) === true,
  );

  // --------------------------- 显式动作进对话：点一行 → 对话页（详情，没有外壳）
  await page.evaluate(clickExpression('.session-item'));
  await must(
    '窄屏：点一行 → 对话页（显式动作）',
    `getComputedStyle(document.querySelector('.chat-col')).visibility === 'visible'
     && getComputedStyle(document.querySelector('.sessions')).visibility === 'hidden'`,
    5000,
  );
  runner.check(
    '窄屏对话页（详情）：顶栏与底部 tab 都不渲染（不在 DOM 里）',
    JSON.stringify(await page.evaluate(chrome)) ===
      JSON.stringify({ bar: false, tabs: false, barVisible: false, tabsVisible: false }),
    JSON.stringify(await page.evaluate(chrome)),
  );
  runner.check(
    '窄屏对话页：桌面 .topbar 也收起（没有第二条顶栏）',
    !(await page.evaluate(visibleExpr('.topbar'))),
  );
  const chatLanding = await page.evaluate(rectExpr('.chat-col'));
  runner.check(
    '窄屏对话页：整屏（= 视口宽，也不是半屏）',
    Boolean(chatLanding) && close(chatLanding.w, innerWidth) && close(chatLanding.left, 0),
    JSON.stringify(chatLanding),
  );
  const backEntry = await page.evaluate(`(() => {
    const el = document.querySelector('[data-testid="chat-back"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { text: (el.textContent || '').trim(), w: r.width, h: r.height, top: r.top };
  })()`);
  runner.check(
    '窄屏对话页：详情页自己的 `‹ 会话`（≥44px）在会话头部',
    Boolean(backEntry) && backEntry.text.includes('会话') && backEntry.h >= 43.5,
    JSON.stringify(backEntry),
  );
  runner.check(
    '窄屏对话页：列表只是被藏起来（仍在 DOM 里）',
    (await page.evaluate(`getComputedStyle(document.querySelector('.sessions')).visibility`)) ===
      'hidden',
  );
  // 对话页里没有别的导航：设置 / 机器切换都在列表页的顶栏与 ⋯ 里。
  runner.check(
    '窄屏对话页：没有 ⋯ / ⚙ / 底部 tab 这些外壳控件',
    (await page.evaluate(
      `!document.querySelector('[data-testid="narrow-more"]')
       && !document.querySelector('[data-testid="narrow-topbar"] [data-testid="settings-open"]')
       && !document.querySelector('.bottom-tabs')`,
    )) === true,
  );

  // ------------------------------------------- 返回列表：外壳回来（列表页）
  await page.evaluate(clickExpression('[data-testid="chat-back"]'));
  await must(
    '窄屏：`‹ 会话` → 列表页',
    `getComputedStyle(document.querySelector('.sessions')).visibility === 'visible'
     && getComputedStyle(document.querySelector('.chat-col')).visibility === 'hidden'`,
    5000,
  );
  const listChrome = await page.evaluate(chrome);
  runner.check(
    '窄屏列表页：顶栏与底部 tab 都在',
    listChrome.bar && listChrome.tabs && listChrome.barVisible && listChrome.tabsVisible,
    JSON.stringify(listChrome),
  );
  runner.check(
    // T711 起收藏是顶栏上的**直接入口**（星标 + 角标），不再藏在 ⋯ 里；
    // 槽位清单与 `lib/narrow-shell.ts#NARROW_BAR_SLOTS` 同一份。
    '窄屏列表页：槽位 = status / connection / favorites / more / settings（没有返回）',
    JSON.stringify(await page.evaluate(slotsExpr)) ===
      JSON.stringify(['status', 'connection', 'favorites', 'more', 'settings']),
    JSON.stringify(await page.evaluate(slotsExpr)),
  );
  runner.check(
    '窄屏顶栏：没有主题 / 语言 / 模型 / 品牌控件',
    (await page.evaluate(
      `!document.querySelector('[data-testid="narrow-topbar"] .theme-toggle')
       && !document.querySelector('[data-testid="narrow-topbar"] .lang-picker')
       && !document.querySelector('[data-testid="narrow-topbar"] .model-picker')
       && !document.querySelector('[data-testid="narrow-topbar"] .logo-mark')
       && !document.querySelector('[data-testid="narrow-topbar"] [data-slot="theme"]')
       && !document.querySelector('[data-testid="narrow-topbar"] [data-slot="lang"]')`,
    )) === true,
  );
  runner.check(
    '窄屏顶栏：状态点可见（文字只留在 title/aria 里）',
    await page.evaluate(
      `(() => {
      const dot = document.querySelector('[data-testid="narrow-topbar"] .pill-dot');
      const label = document.querySelector('[data-testid="narrow-topbar"] .pill-label');
      return Boolean(dot) && Boolean(label) && getComputedStyle(label).display === 'none';
    })()`,
    ),
  );
  const conn = await page.evaluate(`(() => {
    const el = document.querySelector('[data-testid="narrow-connection"]');
    if (!el) return null;
    const name = el.querySelector('.screen-conn-name');
    const s = name ? getComputedStyle(name) : null;
    return { text: (name?.textContent || '').trim(), ellipsis: s?.textOverflow ?? '', maxW: getComputedStyle(el).maxWidth };
  })()`);
  runner.check(
    '窄屏顶栏：连接名非空、可截断（ellipsis + max-width）',
    Boolean(conn) && conn.text.length > 0 && conn.ellipsis === 'ellipsis',
    JSON.stringify(conn),
  );
  const list = await page.evaluate(rectExpr('.sessions'));
  runner.check(
    '窄屏列表页：会话列表整宽（= 视口宽，不是 86vw 抽屉）',
    Boolean(list) && close(list.w, innerWidth) && close(list.left, 0),
    JSON.stringify(list),
  );
  const tabs = await page.evaluate(rectExpr('.bottom-tabs'));
  runner.check(
    '窄屏列表页：底部三 tab 常驻并贴底',
    (await page.evaluate(visibleExpr('.bottom-tabs'))) && Boolean(tabs) && close(tabs.bottom, 844),
    JSON.stringify(tabs),
  );
  await shoot(page, 'narrow-shell-list-390.png');

  // ------------------------------ 娱乐 / 创作也是列表页：外壳照旧出现
  await page.evaluate(clickExpression('[data-testid="bottom-tab-entertainment"]'));
  await must(
    '窄屏娱乐页：首页出现（T772：真实页面）',
    `!!document.querySelector('[data-testid="entertainment-home"]')`,
    4000,
  );
  runner.check(
    '窄屏娱乐页：顶栏与底部 tab 仍在（列表页）',
    (await page.evaluate(visibleExpr('[data-testid="narrow-topbar"]'))) &&
      (await page.evaluate(visibleExpr('.bottom-tabs'))),
  );
  await page.evaluate(clickExpression('[data-testid="bottom-tab-creation"]'));
  // T775（2026-12-12）起创作 tab 是真实首页，`.tab-blank` 空态面板已随组件删除；
  // 这里验的仍是同一件事「创作 tab 能打开」，目标换成当前组件（不是放宽断言）。
  await must(
    '窄屏创作页：首页出现（T775 起取代空态面板）',
    `!!document.querySelector('[data-testid="creation-home"]')`,
    4000,
  );
  runner.check(
    '窄屏创作页：顶栏与底部 tab 仍在（列表页）',
    (await page.evaluate(visibleExpr('[data-testid="narrow-topbar"]'))) &&
      (await page.evaluate(visibleExpr('.bottom-tabs'))),
  );
  await page.evaluate(clickExpression('[data-testid="bottom-tab-chat"]'));
  await must(
    '窄屏点回对话 tab：回到列表页',
    `getComputedStyle(document.querySelector('.main')).display !== 'none'
     && getComputedStyle(document.querySelector('.sessions')).visibility === 'visible'`,
    4000,
  );

  // ------------------------------------- 滚动位置：进对话再返回必须原样保留
  await viewport(page, { width: 390, height: 420, mobile: true });
  const scrollable = await page.evaluate(`(() => {
    const el = document.querySelector('.session-scroll');
    if (!el) return null;
    return { client: el.clientHeight, total: el.scrollHeight };
  })()`);
  runner.check(
    '窄屏（390×420）：列表可滚动，才能验证 scrollTop 是否保留',
    Boolean(scrollable) && scrollable.total > scrollable.client + 8,
    JSON.stringify(scrollable),
  );
  await page.evaluate(`(() => {
    const el = document.querySelector('.session-scroll');
    el.scrollTop = 140;
    window.__narrowList = el;
    return el.scrollTop;
  })()`);
  const before = await page.evaluate(
    `({ top: document.querySelector('.session-scroll').scrollTop, count: document.querySelectorAll('.session-item').length })`,
  );

  await page.evaluate(clickExpression('.session-item'));
  await must(
    '窄屏：点会话 → 对话页',
    `getComputedStyle(document.querySelector('.chat-col')).visibility === 'visible'
     && getComputedStyle(document.querySelector('.sessions')).visibility === 'hidden'`,
    5000,
  );
  const chat = await page.evaluate(rectExpr('.chat-col'));
  runner.check(
    '窄屏对话页：整屏（对话栏宽度 = 视口宽，不是半屏）',
    Boolean(chat) && close(chat.w, 390) && close(chat.left, 0),
    JSON.stringify(chat),
  );
  runner.check(
    '窄屏对话页：进详情后顶栏与底部 tab 都不在 DOM 里',
    JSON.stringify(await page.evaluate(chrome)) ===
      JSON.stringify({ bar: false, tabs: false, barVisible: false, tabsVisible: false }),
    JSON.stringify(await page.evaluate(chrome)),
  );
  runner.check(
    '窄屏对话页：返回入口只剩会话头部的 `‹ 会话`',
    (await page.evaluate(`document.querySelectorAll('[data-testid="chat-back"]').length`)) === 1,
  );

  // ---------------------------------------------------------- 返回列表
  await page.evaluate(clickExpression('[data-testid="chat-back"]'));
  await must(
    '窄屏：返回 → 列表页',
    `getComputedStyle(document.querySelector('.sessions')).visibility === 'visible'
     && getComputedStyle(document.querySelector('.chat-col')).visibility === 'hidden'`,
    5000,
  );
  const after = await page.evaluate(`(() => {
    const el = document.querySelector('.session-scroll');
    return { top: el.scrollTop, same: window.__narrowList === el, count: document.querySelectorAll('.session-item').length };
  })()`);
  runner.check(
    '窄屏返回后：列表滚动位置保留（同一个节点、同一个 scrollTop）',
    after.same === true && Math.abs(after.top - before.top) <= 1 && after.count === before.count,
    JSON.stringify({ before, after }),
  );

  // ------------------------------------------- 对话页截图（回到 390×844）
  await viewport(page, { width: 390, height: 844, mobile: true });
  await page.evaluate(clickExpression('.session-item'));
  await must(
    '窄屏：再次点会话进入对话（同一个会话也能进）',
    `getComputedStyle(document.querySelector('.chat-col')).visibility === 'visible'`,
    5000,
  );
  runner.check(
    '窄屏对话页：没有底部 tab（详情页）',
    (await page.evaluate(rectExpr('.bottom-tabs'))) === null,
  );
  await sleep(320);
  await shoot(page, 'narrow-shell-chat-390.png');

  // -------------------------------------------------- 入口可达性（窄屏）
  const headTabs = await page.evaluate(
    `[...document.querySelectorAll('.chat-head .chat-panel-tab')].map((el) => el.getAttribute('data-panel-tab'))`,
  );
  runner.check(
    '窄屏对话页：文件 / 终端入口在会话头部（各一个）',
    JSON.stringify(headTabs) === JSON.stringify(['files', 'terminal']),
    JSON.stringify(headTabs),
  );
  runner.check(
    '窄屏对话页：模型切换入口在输入卡的上下文行',
    await page.evaluate(visibleExpr('.context-bar')),
  );
  await page.evaluate(clickExpression('.chat-head .chat-panel-tab[data-panel-tab="files"]'));
  await must(
    '窄屏对话页：文件面板可打开（浮层）',
    `!!document.querySelector('.right-panel')`,
    4000,
  );
  runner.check(
    '窄屏对话页：面板是浮层，不挤压对话宽度',
    (await page.evaluate(`getComputedStyle(document.querySelector('.right-panel')).position`)) ===
      'fixed' && close((await page.evaluate(rectExpr('.chat-col'))).w, 390),
  );
  runner.check(
    '窄屏对话页：面板自带关闭入口（×，≥44px）',
    (await page.evaluate(`(() => {
      const el = document.querySelector('.sheet-close');
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width >= 43.5 && r.height >= 43.5;
    })()`)) === true,
  );
  await page.evaluate(clickExpression('.sheet-close'));
  await must('窄屏对话页：面板可关闭，回到对话', `!document.querySelector('.right-panel')`, 4000);

  // ------------------------------------ 列表页的 ⋯ / ⚙（外壳入口只在列表页）
  await page.evaluate(clickExpression('[data-testid="chat-back"]'));
  await must(
    '窄屏：回到列表页才能用 ⋯ / ⚙',
    `!!document.querySelector('[data-testid="narrow-more"]')`,
    4000,
  );
  await page.evaluate(clickExpression('[data-testid="narrow-more"]'));
  await must('窄屏 ⋯ 菜单可展开', `!!document.querySelector('.screen-menu')`, 3000);
  const menu = await page.evaluate(
    `[...document.querySelectorAll('.screen-menu [role="menuitem"]')].map((el) => (el.textContent || '').trim())`,
  );
  runner.check(
    '窄屏 ⋯ 菜单：切换机器 / 断开（收藏已搬到顶栏的直接入口）',
    menu.length === 2 && menu[0].includes('切换机器') && menu[1].includes('断开'),
    JSON.stringify(menu),
  );
  await page.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
  await must('窄屏 ⋯ 菜单 Esc 关闭', `!document.querySelector('.screen-menu')`, 3000);

  // ⚙ → 设置页（整页详情：没有顶栏、没有底部 tab，返回在设置页自己的头部）
  await page.evaluate(clickExpression('[data-testid="settings-open"]'));
  await must(
    '窄屏 ⚙ 打开设置页',
    `!!document.querySelector('[data-testid="settings-page"]')`,
    8000,
  );
  runner.check(
    '窄屏设置页：顶栏与底部 tab 都不渲染（详情页）',
    JSON.stringify(await page.evaluate(chrome)) ===
      JSON.stringify({ bar: false, tabs: false, barVisible: false, tabsVisible: false }),
    JSON.stringify(await page.evaluate(chrome)),
  );
  runner.check(
    '窄屏设置页：设置页自己的返回（`← 返回控制台`）可见',
    await page.evaluate(visibleExpr('[data-testid="settings-back"]')),
  );
  await page.evaluate(clickExpression('[data-testid="settings-back"]'));
  await must(
    '窄屏设置返回：回到列表页，外壳恢复',
    `getComputedStyle(document.querySelector('.sessions')).visibility === 'visible'
     && !!document.querySelector('[data-testid="narrow-topbar"]')
     && !!document.querySelector('.bottom-tabs')`,
    8000,
  );

  await page.send('Target.closeTarget', { targetId: page.targetId });
}

// ---------------------------------------------------------------------------
// desktop scenario (901 / 1024 / 1440)
// ---------------------------------------------------------------------------

/** What must be identical before and after T661 at ≥901px. */
async function desktopFingerprint(page) {
  return await page.evaluate(`(() => {
    const box = (selector) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
    };
    const shell = document.querySelector('.shell');
    const main = document.querySelector('.main');
    return {
      width: window.innerWidth,
      height: window.innerHeight,
      topbar: box('.topbar'),
      sessions: box('.sessions'),
      chat: box('.chat-col'),
      right: box('.right-panel'),
      mainClass: main ? main.className : null,
      mainAttrs: main ? [...main.attributes].map((a) => a.name).sort() : null,
      shellClass: shell ? shell.className : null,
      dataNarrow: shell ? shell.getAttribute('data-narrow') : 'no-shell',
      headers: document.querySelectorAll('.shell > header').length,
      narrowBar: document.querySelectorAll('.screen-topbar').length,
      slots: document.querySelectorAll('[data-slot]').length,
      settingsEntries: document.querySelectorAll('[data-testid="settings-open"]').length,
      bottomTabsDisplay: document.querySelector('.bottom-tabs')
        ? getComputedStyle(document.querySelector('.bottom-tabs')).display
        : null,
      columns: (() => {
        const a = document.querySelector('.sessions')?.getBoundingClientRect();
        const b = document.querySelector('.chat-col')?.getBoundingClientRect();
        const c = document.querySelector('.right-panel')?.getBoundingClientRect();
        if (!a || !b || !c) return null;
        return a.right <= b.left + 1 && b.right <= c.left + 1;
      })(),
    };
  })()`);
}

async function desktopScenario({ runner, cdp, base, fingerprints }) {
  for (const width of DESKTOP_WIDTHS) {
    const height = width === 1440 ? 900 : 768;
    const page = await openPage(cdp, 'about:blank');
    await freezeClock(page);
    await viewport(page, { width, height, mobile: false });
    await page.send('Page.navigate', { url: `${base}/?mock=1` });
    await waitDesktop(page);

    const fp = await desktopFingerprint(page);
    fingerprints[String(width)] = fp;
    const label = `桌面 ${width}×${height}`;

    runner.check(
      `${label}：窄屏外壳不在 DOM 里（不是 display:none）`,
      fp.narrowBar === 0 && fp.slots === 0 && fp.dataNarrow === null,
      JSON.stringify({ narrowBar: fp.narrowBar, slots: fp.slots, dataNarrow: fp.dataNarrow }),
    );
    runner.check(
      `${label}：只有一个顶栏（桌面 .topbar）`,
      fp.headers === 1 && fp.topbar !== null && fp.topbar.h === 48,
      JSON.stringify({ headers: fp.headers, topbar: fp.topbar }),
    );
    runner.check(
      `${label}：⚙ 入口唯一（没有多渲染一个窄屏的）`,
      fp.settingsEntries === 1,
      String(fp.settingsEntries),
    );
    runner.check(
      `${label}：.main 的标记与改动前一致（className="main"，没有新属性）`,
      fp.mainClass === 'main' && JSON.stringify(fp.mainAttrs) === JSON.stringify(['class']),
      JSON.stringify({ mainClass: fp.mainClass, mainAttrs: fp.mainAttrs }),
    );
    // ≥901 是**原来那套**布局，不是三栏假设：901–1023 仍是「左抽屉 + 主区，
    // 右栏默认收起」（T661 之前就是这样，T659 的底栏只在 ≤900 出现）。
    const expected =
      width >= 1024
        ? {
            sessions: width <= 1080 ? 210 : 258,
            right: 400,
            chat: width - (width <= 1080 ? 210 : 258) - 400,
          }
        : { sessions: 360, right: null, chat: width };
    runner.check(
      `${label}：布局盒与改动前一致（会话栏 ${expected.sessions} / 对话 ${expected.chat}${
        expected.right ? ` / 右栏 ${expected.right}` : '，右栏默认收起'
      }）`,
      fp.sessions?.w === expected.sessions &&
        fp.chat?.w === expected.chat &&
        (expected.right === null ? fp.right === null : fp.right?.w === expected.right) &&
        (expected.right === null ? true : fp.columns === true),
      JSON.stringify({ sessions: fp.sessions?.w, chat: fp.chat?.w, right: fp.right?.w }),
    );
    runner.check(
      `${label}：底部 tab 不参与桌面布局`,
      fp.bottomTabsDisplay === 'none',
      String(fp.bottomTabsDisplay),
    );

    if (width === 1440) {
      await shoot(page, 'narrow-shell-desktop-1440.png');
    }
    await page.send('Target.closeTarget', { targetId: page.targetId });
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

/** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
const EXPECTED_CHECKS = 65;
const runner = createRunner().expect(EXPECTED_CHECKS);
buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
await mkdir(OUT, { recursive: true });

const port = await freePort();
const server = await startStaticServer({ port, distDir: DIST });
const base = `http://127.0.0.1:${port}`;
const chrome = await startChrome();
const cdp = await connectCdp(chrome.wsUrl);

// The three screenshots + their byte sizes (the report quotes these).
const shots = [];
let failed;

try {
  const fingerprints = {};
  if (ONLY !== 'desktop') await narrowScenario({ runner, cdp, base });
  if (ONLY !== 'narrow') await desktopScenario({ runner, cdp, base, fingerprints });

  if (process.env.E2E_FINGERPRINT_JSON) {
    await writeFile(process.env.E2E_FINGERPRINT_JSON, `${JSON.stringify(fingerprints, null, 2)}\n`);
    log(`· 桌面盒子测量：${process.env.E2E_FINGERPRINT_JSON}`);
  }
  log(`· 桌面指纹：${JSON.stringify(fingerprints)}`);

  failed = runner.summary('narrow-shell');
} catch (error) {
  log(`✖ ${error instanceof Error ? error.message : String(error)}`);
  failed = 1;
} finally {
  cdp.close();
  await stopChrome(chrome);
  server.close();
}

// Byte sizes come from the files, not from the memory of the run.
for (const name of [
  'narrow-shell-list-390.png',
  'narrow-shell-chat-390.png',
  'narrow-shell-desktop-1440.png',
]) {
  try {
    const buffer = await readFile(path.join(OUT, `${PREFIX}${name}`));
    shots.push({
      name: `${PREFIX}${name}`,
      bytes: buffer.byteLength,
      sha256: createHash('sha256').update(buffer).digest('hex'),
    });
  } catch {
    shots.push({ name: `${PREFIX}${name}`, bytes: 0, sha256: 'missing' });
  }
}
log('');
for (const shot of shots) {
  log(`${shot.name}  ${shot.bytes} bytes  sha256 ${shot.sha256}`);
}

process.exit(failed === 0 ? 0 : 1);
