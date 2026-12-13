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
 *   D. the seven sections (外观 / 存储 / 连接器 / 导入 / 身份 / 服务 / 危险操作)
 *      all render, and T655's local-retention row is now in 存储 (not 外观);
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
import { screenshots } from './screenshot-out.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const OUT = screenshots(WEB_DIR);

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

  /* ------------------------------- C. 左栏语言 / 主题只是跳转（T822 ②） */
  // 同一设置项同一屏只渲染一次：左栏不再带控件，点它只把「外观」推到前面。
  const railControls = await page.evaluate(`(() => {
    const rail = document.querySelector('[data-testid="settings-rail"]');
    return {
      toggles: rail ? rail.querySelectorAll('.theme-toggle, [data-lang-choice]').length : -1,
      section: document.querySelector('[data-testid^="settings-section-"]')?.getAttribute('data-testid') ?? '',
    };
  })()`);
  runner.check(
    '左栏没有任何切换控件（主题 / 语言只有一个控件，在「外观」里）',
    railControls.toggles === 0,
    JSON.stringify(railControls),
  );
  await click(page, '[data-testid="settings-quick-language"]');
  const jumpedToAppearance = await page.waitFor(
    `document.querySelector('[data-testid="settings-section-appearance"]') !== null`,
    5000,
  );
  const appearanceControls = await page.evaluate(`(() => ({
    theme: document.querySelectorAll('[data-testid="settings-section-appearance"] .theme-toggle').length,
    lang: document.querySelectorAll('[data-testid="settings-section-appearance"] [data-lang-choice]').length,
  }))()`);
  runner.check(
    '点左栏「语言」跳到外观，外观里正好一个主题控件 + 一组语言选择',
    jumpedToAppearance === true &&
      appearanceControls.theme === 1 &&
      appearanceControls.lang >= 1,
    JSON.stringify(appearanceControls),
  );

  const langBefore = await page.evaluate('document.documentElement.lang');
  await click(page, '[data-testid="settings-section-appearance"] [data-lang-choice="en"]');
  const langAfter = await page.waitFor(`document.documentElement.lang === 'en'`, 5000);
  const enTitle = await page.evaluate(
    `document.querySelector('.settings-title')?.textContent?.trim()`,
  );
  runner.check(
    '外观里的语言就地切到 English（<html lang> + 标题立即变）',
    langBefore === 'zh-CN' && langAfter === true && enTitle === 'Settings',
    JSON.stringify({ langBefore, enTitle }),
  );
  await click(page, '[data-testid="settings-section-appearance"] [data-lang-choice="zh"]');
  await page.waitFor(`document.documentElement.lang === 'zh-CN'`, 5000);

  const themeBefore = await page.evaluate(
    `document.querySelector('[data-testid="settings-section-appearance"] .theme-toggle')?.getAttribute('data-theme-pref')`,
  );
  await click(page, '[data-testid="settings-section-appearance"] .theme-toggle');
  const themeAfter = await page.waitFor(
    `document.querySelector('[data-testid="settings-section-appearance"] .theme-toggle')?.getAttribute('data-theme-pref') !== ${JSON.stringify(themeBefore)}`,
    5000,
  );
  const htmlTheme = await page.evaluate('document.documentElement.getAttribute("data-theme")');
  runner.check(
    '外观里的主题就地循环（data-theme-pref 前进一格，<html data-theme> 同步）',
    themeAfter === true && (htmlTheme === 'dark' || htmlTheme === 'light'),
    JSON.stringify({ themeBefore, htmlTheme }),
  );
  // Put the theme back to the canonical dark face for the screenshots: cycle
  // the same control until `data-theme-pref` is `dark` (no direct localStorage
  // write — the screenshots must show a state a user can reach by tapping).
  for (let step = 0; step < 3; step += 1) {
    const pref = await page.evaluate(
      `document.querySelector('[data-testid="settings-section-appearance"] .theme-toggle')?.getAttribute('data-theme-pref')`,
    );
    if (pref === 'dark') break;
    await click(page, '[data-testid="settings-section-appearance"] .theme-toggle');
    await sleep(200);
  }
  await page.waitFor(`document.documentElement.getAttribute('data-theme') === 'dark'`, 5000);

  /* ------------------------------- D. seven sections + T655 retention intact */
  const sections = [];
  for (const key of ['appearance', 'storage', 'connectors', 'import', 'identity', 'service', 'danger']) {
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
    '七个内容分区都还在内容区（外观/存储/连接器/导入/身份/服务/危险操作）',
    sections.every((item) => item.shown),
    JSON.stringify(sections),
  );

  // T822 ②：外观只有 主题 / 语言，存储类不在这里。
  await click(page, '[data-testid="settings-tab-appearance"]');
  const appearanceOnly = await page.waitFor(`(() => {
    const body = document.querySelector('[data-testid="settings-section-appearance"]');
    if (!body) return false;
    return body.querySelector('[data-testid="settings-retention-row"]') === null &&
      body.querySelector('[data-testid="settings-cache-cap"]') === null;
  })()`, 5000);
  runner.check('外观里没有存储类设置（保留期 / 容量）', appearanceOnly === true);

  await click(page, '[data-testid="settings-tab-storage"]');
  const retention = await page.waitFor(
    `document.querySelector('[data-testid="settings-retention-row"]') !== null &&
     document.querySelector('[data-testid="retention-months"]') !== null &&
     document.querySelector('[data-testid="settings-cache-cap"]') !== null`,
    5000,
  );
  runner.check('T655 / T677「存储」分区：保留期 + 本地容量都在', retention === true);

  // ⓘ：默认折叠，点一下就展开（长解释不会挤在每一行下面）。
  const infoBefore = await page.evaluate(`(() => {
    const btn = document.querySelector('[data-testid="retention-info-more"]');
    return btn ? { expanded: btn.getAttribute('aria-expanded'), detail: !!document.querySelector('[data-testid="retention-info-detail"]') } : null;
  })()`);
  await click(page, '[data-testid="retention-info-more"]');
  const infoAfter = await page.waitFor(
    `document.querySelector('[data-testid="retention-info-detail"]') !== null`,
    5000,
  );
  runner.check(
    '长解释默认折叠在 ⓘ 里，点开才出现',
    infoBefore !== null &&
      infoBefore.expanded === 'false' &&
      infoBefore.detail === false &&
      infoAfter === true,
    JSON.stringify({ infoBefore, infoAfter }),
  );

  // 危险操作：五项集中一屏；每条第一下只 arm，第二下才执行。
  await click(page, '[data-testid="settings-tab-danger"]');
  await page.waitFor(`document.querySelector('[data-testid="settings-danger"]') !== null`, 5000);
  const danger = await page.evaluate(`(() => {
    const root = document.querySelector('[data-testid="settings-danger"]');
    const ids = ['settings-cache-clear', 'settings-retention-permanent', 'settings-hosts-clear', 'settings-identity-delete'];
    return {
      present: ids.filter((id) => root.querySelector('[data-testid="' + id + '"]')),
      restartJump: !!root.querySelector('[data-testid="settings-restart-jump"]'),
    };
  })()`);
  runner.check(
    '危险操作一屏集中五项（清缓存 / 永久保留 / 清空主机 / 删除身份 / 重启跳转）',
    danger.present.length === 4 && danger.restartJump === true,
    JSON.stringify(danger),
  );
  const postsBefore = await page.evaluate(
    `window.__niniStats ? JSON.stringify(window.__niniStats) : 'stats-missing'`,
  );
  await click(page, '[data-testid="settings-cache-clear-action"]');
  const armed = await page.waitFor(
    `document.querySelector('[data-testid="settings-cache-clear-confirm"]') !== null`,
    5000,
  );
  // 第一下只 arm：动作按钮收起、确认条出现（同一项没有第二个控件）。
  const actionGone = await page.evaluate(
    `document.querySelector('[data-testid="settings-cache-clear-action"]') === null`,
  );
  runner.check(
    '第一下只 arm（出现确认条，原按钮收起），没有第二套控件',
    armed === true && actionGone === true,
    JSON.stringify({ armed, actionGone, postsBefore }),
  );
  await click(page, '[data-testid="settings-cache-clear-go"]');
  const clearedDone = await page.waitFor(
    `document.body.textContent.includes('已清空界面缓存')`,
    5000,
  );
  runner.check('第二下才真的清空（出现「已清空界面缓存」）', clearedDone === true);

  // 危险操作里点「重启服务」只跳去洞察页（唯一控件与二次确认在那里）。
  await click(page, '[data-testid="settings-restart-jump"]');
  const wentInsights = await page.waitFor(`location.pathname === '/insights'`, 8000);
  runner.check('危险操作里的「重启服务」是跳转到 /insights（不是第二个按钮）', wentInsights === true);
  await page.evaluate(`window.location.assign(${JSON.stringify(`${webBase}/settings?mock=1&tab=storage`)}); true`);
  await page.waitFor(`${SETTINGS_PAGE}`, 10000);
  const deepTab = await page.evaluate(
    `document.querySelector('[data-testid="settings-section-storage"]') !== null`,
  );
  runner.check('?tab=storage 深链直达存储分区', deepTab === true);

  /* ------------------------------ 窄屏落地：控制台打开 = 会话列表（T822 ①） */
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true,
  });
  await page.evaluate(`window.location.assign(${JSON.stringify(`${webBase}/?mock=1`)}); true`);
  await page.waitFor(`document.querySelector('[data-testid="narrow-topbar"]') !== null`, 15000);
  const landingState = await page.evaluate(`(() => {
    const chat = document.querySelector('.chat-col');
    return {
      narrow: document.querySelector('.shell')?.getAttribute('data-narrow') ?? null,
      // 对话屏仍在 DOM 里（隐藏不卸载），所以判「看不见」而不是「不存在」。
      chatHidden: chat ? getComputedStyle(chat).visibility === 'hidden' : false,
      chatBackVisible: (() => {
        const el = document.querySelector('[data-testid="chat-back"]');
        return el ? getComputedStyle(el).visibility !== 'hidden' : false;
      })(),
      rows: document.querySelectorAll('[data-testid="session-scroll"] .session-item').length,
    };
  })()`);
  runner.check(
    '390 打开控制台落在会话列表：data-narrow=list、对话屏被藏起、行已渲染',
    landingState.narrow === 'list' &&
      landingState.chatHidden === true &&
      landingState.chatBackVisible === false &&
      landingState.rows > 0,
    JSON.stringify(landingState),
  );
  const landingShot = await shot(page, 't822-narrow-landing.png', 390, 844);
  // 点一行才是进对话屏的显式动作（短验一下，详细的两屏导航在 e2e:drawer）。
  await click(page, '.session-item');
  const entered = await page.waitFor(
    `document.querySelector('.shell')?.getAttribute('data-narrow') === 'chat'`,
    5000,
  );
  runner.check('390 点一行才进对话屏（显式动作）', entered === true);
  await page.evaluate(`window.location.assign(${JSON.stringify(`${webBase}/settings?mock=1&tab=storage`)}); true`);
  await page.waitFor(`${SETTINGS_PAGE}`, 10000);

  /* --------------------------------------- no sideways scroll at 1024 / 390 */
  const overflowAt = async (width, height) => {
    await page.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await sleep(200);
    return await page.evaluate(`(() => ({
      page: document.documentElement.scrollWidth - innerWidth,
      body: document.body.scrollWidth - innerWidth,
    }))()`);
  };
  await click(page, '[data-testid="settings-tab-storage"]');
  const wideOverflow = await overflowAt(1280, 900);
  const narrowOverflow = await overflowAt(390, 844);
  runner.check(
    '存储分区在 1280 与 390 都不溢出（无横向滚动条）',
    wideOverflow.page <= 0 && wideOverflow.body <= 0 && narrowOverflow.page <= 0 && narrowOverflow.body <= 0,
    JSON.stringify({ wideOverflow, narrowOverflow }),
  );
  await click(page, '[data-testid="settings-tab-danger"]');
  const dangerOverflow = await overflowAt(390, 844);
  runner.check(
    '危险操作在 390 也不溢出',
    dangerOverflow.page <= 0 && dangerOverflow.body <= 0,
    JSON.stringify(dangerOverflow),
  );
  await click(page, '[data-testid="settings-tab-appearance"]');

  /* ------------------------------------------------------- screenshots */
  const desktopShot = await shot(page, 't658-web-desktop.png', 1280, 900);
  const wideShot = await shot(page, 't822-settings-wide.png', 1280, 900);
  const narrowShot = await shot(page, 't658-web-narrow.png', 390, 844);
  const narrowSettings = await shot(page, 't822-settings-narrow.png', 390, 844);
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
  log(`· 截图 3（宽 · T822）：${wideShot}`);
  log(`· 截图 4（窄 · T822）：${narrowSettings}`);
  log(`· 截图 5（窄屏落地列表 · T822）：${landingShot}`);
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
