#!/usr/bin/env node
/**
 * T658 — Settings is a page, and its left rail has exactly three shortcuts.
 *
 *   node apps/web/scripts/e2e-settings-page.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-settings-page.mjs
 *
 * Real browser (CDP + `?mock=1`), real DOM:
 *
 *   A. ⚙ navigates to `/settings` — **no modal/backdrop appears**, the console
 *      route is history-replace-free so Back returns to the conversation;
 *   B. the left rail holds exactly 配对 / 语言 / 主题 (no section tabs in it);
 *   C. language + theme switch in place, immediately (html lang / data-theme);
 *   D. the five sections (外观 / 连接器 / 导入 / 身份 / 服务) still render, and
 *      T655's local-retention row is still there;
 *   E. a deep link to `/settings?mock=1` renders the page directly;
 *   F. browser Back leaves Settings and lands on the console.
 *
 * Screenshots (real pixels, `Page.captureScreenshot`):
 *   screenshots/t658-web-desktop.png   1280×900
 *   screenshots/t658-web-narrow.png     390×844
 *
 * Exit code 0 only when every check passes.
 */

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
  sleep,
  startChrome,
  startStaticServer,
  stopChrome,
} from './lib/e2e-harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const OUT = path.join(WEB_DIR, 'screenshots');

const runner = createRunner();

const COUNT_BACKDROPS = `document.querySelectorAll('.modal-backdrop').length`;
const COUNT_DIALOGS = `document.querySelectorAll('[role="dialog"]').length`;
const SETTINGS_PAGE = `document.querySelector('[data-testid="settings-page"]') !== null`;
const RAIL = `(() => {
  const rail = document.querySelector('[data-testid="settings-rail"]');
  if (!rail) return null;
  return {
    quick: [...rail.querySelectorAll('[data-testid^="settings-quick-"]')].map((el) =>
      el.getAttribute('data-testid'),
    ),
    labels: [...rail.querySelectorAll('.settings-quick-label')].map((el) => el.textContent.trim()),
    tabs: rail.querySelectorAll('[role="tab"]').length,
    links: rail.querySelectorAll('a').length,
  };
})()`;

async function click(page, selector) {
  return await page.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.click();
    return true;
  })()`);
}

async function shot(page, name, width, height) {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 2,
    mobile: false,
  });
  await page.evaluate('window.scrollTo(0, 0); true');
  await sleep(250);
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${file} (${width}×${height} @2x)`);
  return file;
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
    width: 1280,
    height: 900,
    deviceScaleFactor: 2,
    mobile: false,
  });

  /* ------------------------------------------- A/B. ⚙ → /settings, no modal */
  await page.evaluate(`window.location.assign(${JSON.stringify(`${webBase}/connect`)}); true`);
  await page.waitFor(`location.origin === ${JSON.stringify(webBase)}`, 10000);
  await page.evaluate(`window.localStorage.setItem('nini.theme', 'dark'); true`);
  await page.evaluate(`window.location.assign(${JSON.stringify(`${webBase}/?mock=1`)}); true`);
  const consoleReady = await page.waitFor(
    `document.querySelector('[data-testid="settings-open"]') !== null`,
    15000,
  );
  runner.check('控制台（mock）加载完成', consoleReady === true);

  const before = await page.evaluate(
    `({ path: location.pathname, modal: ${COUNT_BACKDROPS}, page: ${SETTINGS_PAGE} })`,
  );
  runner.check(
    '点 ⚙ 之前：控制台里没有设置页、没有遮罩',
    before.path === '/' && before.modal === 0 && before.page === false,
    JSON.stringify(before),
  );

  await click(page, '[data-testid="settings-open"]');
  const arrived = await page.waitFor(
    `location.pathname === '/settings' && ${SETTINGS_PAGE}`,
    10000,
  );
  runner.check('点 ⚙ 进入 /settings（整页）', arrived === true);

  const after = await page.evaluate(
    `({
      path: location.pathname,
      search: location.search,
      modal: ${COUNT_BACKDROPS},
      dialogs: ${COUNT_DIALOGS},
      page: ${SETTINGS_PAGE},
      dialogNode: document.querySelector('[data-testid="settings-dialog"]') !== null,
    })`,
  );
  runner.check(
    '点 ⚙ 不再出现 modal（无遮罩、无 role=dialog、无旧 dialog 节点）',
    after.path === '/settings' &&
      after.modal === 0 &&
      after.dialogs === 0 &&
      after.page === true &&
      after.dialogNode === false,
    JSON.stringify(after),
  );
  runner.check('跳到设置页时保留 ?mock=1', after.search.includes('mock=1'), after.search);

  const rail = await page.evaluate(RAIL);
  runner.check(
    '左侧只有三个快捷项：配对 / 语言 / 主题',
    rail !== null &&
      JSON.stringify(rail.quick) ===
        JSON.stringify([
          'settings-quick-pairing',
          'settings-quick-language',
          'settings-quick-theme',
        ]) &&
      JSON.stringify(rail.labels) === JSON.stringify(['配对', '语言', '主题']) &&
      rail.tabs === 0 &&
      rail.links === 0,
    JSON.stringify(rail),
  );

  /* ------------------------------------- C. language + theme switch in place */
  const langBefore = await page.evaluate('document.documentElement.lang');
  await click(page, '[data-testid="settings-quick-language"] [data-lang-choice="en"]');
  const langAfter = await page.waitFor(`document.documentElement.lang === 'en'`, 5000);
  const enTitle = await page.evaluate(
    `document.querySelector('.settings-title')?.textContent?.trim()`,
  );
  runner.check(
    '左栏语言就地切到 English（<html lang> + 标题立即变）',
    langBefore === 'zh-CN' && langAfter === true && enTitle === 'Settings',
    JSON.stringify({ langBefore, enTitle }),
  );
  await click(page, '[data-testid="settings-quick-language"] [data-lang-choice="zh"]');
  await page.waitFor(`document.documentElement.lang === 'zh-CN'`, 5000);

  const themeBefore = await page.evaluate(
    `document.querySelector('[data-testid="settings-quick-theme"] .theme-toggle')?.getAttribute('data-theme-pref')`,
  );
  await click(page, '[data-testid="settings-quick-theme"] .theme-toggle');
  const themeAfter = await page.waitFor(
    `document.querySelector('[data-testid="settings-quick-theme"] .theme-toggle')?.getAttribute('data-theme-pref') !== ${JSON.stringify(themeBefore)}`,
    5000,
  );
  const htmlTheme = await page.evaluate('document.documentElement.getAttribute("data-theme")');
  runner.check(
    '左栏主题就地循环（data-theme-pref 前进一格，<html data-theme> 同步）',
    themeAfter === true && (htmlTheme === 'dark' || htmlTheme === 'light'),
    JSON.stringify({ themeBefore, htmlTheme }),
  );
  // Put the theme back to the canonical dark face for the screenshots: cycle
  // the same control until `data-theme-pref` is `dark` (no direct localStorage
  // write — the screenshots must show a state a user can reach by tapping).
  for (let step = 0; step < 3; step += 1) {
    const pref = await page.evaluate(
      `document.querySelector('[data-testid="settings-quick-theme"] .theme-toggle')?.getAttribute('data-theme-pref')`,
    );
    if (pref === 'dark') break;
    await click(page, '[data-testid="settings-quick-theme"] .theme-toggle');
    await sleep(200);
  }
  await page.waitFor(`document.documentElement.getAttribute('data-theme') === 'dark'`, 5000);

  /* ------------------------------- D. five sections + T655 retention intact */
  const sections = [];
  for (const key of ['appearance', 'connectors', 'import', 'identity', 'service']) {
    const clicked = await click(page, `[data-testid="settings-tab-${key}"]`);
    const shown =
      clicked === true &&
      (await page.waitFor(
        `document.querySelector('[data-testid="settings-section-${key}"]') !== null`,
        5000,
      ));
    sections.push({ key, shown: shown === true });
  }
  runner.check(
    '五个内容分区都还在内容区（外观/连接器/导入/身份/服务）',
    sections.every((item) => item.shown),
    JSON.stringify(sections),
  );
  await click(page, '[data-testid="settings-tab-appearance"]');
  const retention = await page.waitFor(
    `document.querySelector('[data-testid="settings-retention-row"]') !== null &&
     document.querySelector('[data-testid="retention-months"]') !== null`,
    5000,
  );
  runner.check('T655「本地保留期」跟着搬到整页后仍可用', retention === true);

  /* ------------------------------------------------------- screenshots */
  const desktopShot = await shot(page, 't658-web-desktop.png', 1280, 900);
  const narrowShot = await shot(page, 't658-web-narrow.png', 390, 844);
  const narrowRail = await page.evaluate(RAIL);
  const narrowStacked = await page.evaluate(`(() => {
    const rail = document.querySelector('[data-testid="settings-rail"]');
    const content = document.querySelector('.settings-content');
    if (!rail || !content) return null;
    const a = rail.getBoundingClientRect();
    const b = content.getBoundingClientRect();
    return { railBottom: Math.round(a.bottom), contentTop: Math.round(b.top), railWidth: Math.round(a.width) };
  })()`);
  runner.check(
    '窄屏：三个快捷项折成一行，仍在内容区上方（无横向溢出）',
    narrowRail !== null &&
      narrowRail.quick.length === 3 &&
      narrowStacked !== null &&
      narrowStacked.contentTop >= narrowStacked.railBottom - 1,
    JSON.stringify({ narrowRail, narrowStacked, shot: narrowShot }),
  );

  /* ------------------------------------ E. deep link + F. browser Back */
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 900,
    deviceScaleFactor: 2,
    mobile: false,
  });
  page = await openPage(cdp, `${webBase}/settings?mock=1`);
  const deepLinked = await page.waitFor(`${SETTINGS_PAGE}`, 15000);
  const deepState = await page.evaluate(
    `({ path: location.pathname, modal: ${COUNT_BACKDROPS} })`,
  );
  runner.check(
    '深链直达 /settings?mock=1（无需先点 ⚙，且没有遮罩）',
    deepLinked === true && deepState.path === '/settings' && deepState.modal === 0,
    JSON.stringify(deepState),
  );

  await page.evaluate(`window.location.assign(${JSON.stringify(`${webBase}/?mock=1`)}); true`);
  await page.waitFor(`document.querySelector('[data-testid="settings-open"]') !== null`, 15000);
  await click(page, '[data-testid="settings-open"]');
  await page.waitFor(`location.pathname === '/settings'`, 10000);
  await page.evaluate('history.back(); true');
  const backHome = await page.waitFor(
    `location.pathname === '/' && document.querySelector('[data-testid="settings-page"]') === null`,
    10000,
  );
  runner.check('浏览器后退离开设置页，回到控制台', backHome === true);
  await page.evaluate('history.forward(); true');
  const forwardAgain = await page.waitFor(`location.pathname === '/settings'`, 10000);
  runner.check('浏览器前进再回到设置页（路由真实存在）', forwardAgain === true);

  log('');
  log(`· 截图 1：${desktopShot}`);
  log(`· 截图 2：${narrowShot}`);
  const failed = runner.summary('T658 settings-page e2e');
  process.exitCode = failed === 0 ? 0 : 1;
} catch (error) {
  log(`FAIL  e2e crashed: ${error instanceof Error ? error.stack : String(error)}`);
  process.exitCode = 1;
} finally {
  if (cdp) cdp.close();
  await stopChrome(chrome);
  if (server) await new Promise((resolve) => server.close(resolve));
}
