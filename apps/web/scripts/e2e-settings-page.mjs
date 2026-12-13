#!/usr/bin/env node
/**
 * T762 — Settings is a page whose IA matches the App (no left rail).
 *
 *   node apps/web/scripts/e2e-settings-page.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-settings-page.mjs
 *
 * Real browser (CDP + `?mock=1`), real DOM:
 *
 *   A. ⚙ navigates to `/settings` — no modal/backdrop appears;
 *   B. **there is no left rail** (the App deleted it in T761 too) and no
 *      `settings-quick-*` shortcut; 语言 / 主题 still live in「外观」;
 *   C. language + theme switch in place, immediately (html lang / data-theme);
 *   D. the six sections (外观 / 存储 / 连接器 / 导入 / 身份 / 服务) all render,
 *      and there is **no `danger` section** any more;
 *   E. **配对 is in 服务** (`settings-pairing-row`, the App's landing spot);
 *   F. danger / low-frequency items live where the App puts them:
 *      清缓存 + 重启入口 → 服务；永久保留 → 存储；删除身份 → 身份；
 *      清空主机清单（App 无此项）→ 连接器；
 *   G. every danger item is two-step (first press arms, second press runs);
 *   H. the 重启 entry is a jump to `/insights` (single control stays there);
 *   I. deep links: `?tab=service` → 服务 + 配对行, `?tab=storage` → 存储,
 *      retired `?tab=danger` / unknown → first section (外观);
 *   J. no sideways scroll at 1280 / 390.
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
const SECTION = (key) =>
  `document.querySelector('[data-testid="settings-section-${key}"]') !== null`;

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

  /* ------------------------------------------- A. ⚙ → /settings, no modal */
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

  /* ---------------------------------------- B. no left rail any more (T762) */
  const rail = await page.evaluate(`({
    rail: document.querySelector('[data-testid="settings-rail"]') !== null,
    quick: document.querySelectorAll('[data-testid^="settings-quick-"]').length,
    content: document.querySelector('.settings-content') !== null,
  })`);
  runner.check(
    '左栏不存在：没有 settings-rail、没有 settings-quick-*（T762 对齐 App）',
    rail.rail === false && rail.quick === 0 && rail.content === true,
    JSON.stringify(rail),
  );

  /* ------------------- C. 外观 still owns the theme / language controls */
  await click(page, '[data-testid="settings-tab-appearance"]');
  await page.waitFor(
    `document.querySelector('[data-testid="settings-section-appearance"]') !== null`,
    5000,
  );
  const appearanceControls = await page.evaluate(`(() => ({
    theme: document.querySelectorAll('[data-testid="settings-section-appearance"] .theme-toggle').length,
    lang: document.querySelectorAll('[data-testid="settings-section-appearance"] [data-lang-choice]').length,
  }))()`);
  runner.check(
    '删左栏后「外观」里仍有一个主题控件 + 一组语言选择（入口没丢）',
    appearanceControls.theme === 1 && appearanceControls.lang >= 1,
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
  for (let step = 0; step < 3; step += 1) {
    const pref = await page.evaluate(
      `document.querySelector('[data-testid="settings-section-appearance"] .theme-toggle')?.getAttribute('data-theme-pref')`,
    );
    if (pref === 'dark') break;
    await click(page, '[data-testid="settings-section-appearance"] .theme-toggle');
    await sleep(200);
  }
  await page.waitFor(`document.documentElement.getAttribute('data-theme') === 'dark'`, 5000);

  /* ------------------- D. six sections, and no `danger` section */
  const sections = [];
  for (const key of ['appearance', 'storage', 'connectors', 'import', 'identity', 'service']) {
    const clicked = await click(page, `[data-testid="settings-tab-${key}"]`);
    const shown = clicked === true && (await page.waitFor(SECTION(key), 5000));
    sections.push({ key, shown: shown === true });
  }
  const noDangerTab = await page.evaluate(
    `document.querySelector('[data-testid="settings-tab-danger"]') === null`,
  );
  runner.check(
    '六个分区都在（外观/存储/连接器/导入/身份/服务），危险分区已删除',
    sections.every((item) => item.shown) && noDangerTab === true,
    JSON.stringify({ sections, noDangerTab }),
  );

  // 外观里没有存储类设置。
  await click(page, '[data-testid="settings-tab-appearance"]');
  const appearanceOnly = await page.waitFor(
    `(() => {
    const body = document.querySelector('[data-testid="settings-section-appearance"]');
    if (!body) return false;
    return body.querySelector('[data-testid="settings-retention-row"]') === null &&
      body.querySelector('[data-testid="settings-cache-cap"]') === null;
  })()`,
    5000,
  );
  runner.check('外观里没有存储类设置（保留期 / 容量）', appearanceOnly === true);

  await click(page, '[data-testid="settings-tab-storage"]');
  const storage = await page.waitFor(
    `document.querySelector('[data-testid="settings-retention-row"]') !== null &&
     document.querySelector('[data-testid="retention-months"]') !== null &&
     document.querySelector('[data-testid="settings-cache-cap"]') !== null`,
    5000,
  );
  const permanentInStorage = await page.evaluate(
    `document.querySelector('[data-testid="settings-section-storage"] [data-testid="settings-retention-permanent"]') !== null`,
  );
  runner.check(
    'T655 / T677「存储」分区：保留期 + 本地容量 + 永久保留（App 的落点）',
    storage === true && permanentInStorage === true,
    JSON.stringify({ storage, permanentInStorage }),
  );

  // ⓘ：默认折叠，点一下就展开。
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

  /* ------------------- E. 配对 is in 服务 (the App's landing spot) */
  await click(page, '[data-testid="settings-tab-service"]');
  await page.waitFor(SECTION('service'), 5000);
  const pairingInService = await page.evaluate(`(() => {
    const body = document.querySelector('[data-testid="settings-section-service"]');
    const row = body ? body.querySelector('[data-testid="settings-pairing-row"]') : null;
    return { inService: !!row, anywhere: document.querySelectorAll('[data-testid="settings-pairing-row"]').length };
  })()`);
  runner.check(
    '配对在服务段：settings-pairing-row 在 settings-section-service 里，且整页只有一个',
    pairingInService.inService === true && pairingInService.anywhere === 1,
    JSON.stringify(pairingInService),
  );

  // 点配对行会触发 AppLayout 的配对流程（会打开机器/配对表单）。
  await click(page, '[data-testid="settings-pairing-row"]');
  const pairingOpened = await page.waitFor(
    `(() => {
    // AppLayout owns the flow: any remote/pairing sheet or dialog appearing counts.
    return document.querySelectorAll('[role="dialog"], .remote-sheet, .modal-backdrop').length > 0;
  })()`,
    5000,
  );
  runner.check('点配对行触发配对流程（出现表单/弹层）', pairingOpened === true);
  // Close whatever opened so the rest of the run is clean.
  await page.evaluate(
    `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); true`,
  );
  await sleep(300);

  /* ------------------- F/G. danger items distributed + two-step */
  await click(page, '[data-testid="settings-tab-service"]');
  const serviceDanger = await page.evaluate(`(() => {
    const body = document.querySelector('[data-testid="settings-section-service"]');
    return {
      cache: !!body.querySelector('[data-testid="settings-cache-clear"]'),
      restart: !!body.querySelector('[data-testid="settings-restart-jump"]'),
    };
  })()`);
  runner.check(
    '服务段：清空界面缓存 + 重启服务入口（App 的服务段 danger block）',
    serviceDanger.cache === true && serviceDanger.restart === true,
    JSON.stringify(serviceDanger),
  );

  await click(page, '[data-testid="settings-tab-identity"]');
  await page.waitFor(SECTION('identity'), 5000);
  const identityDanger = await page.evaluate(
    `document.querySelector('[data-testid="settings-section-identity"] [data-testid="settings-identity-delete"]') !== null`,
  );
  runner.check('身份段：删除身份（App 的身份段）', identityDanger === true);

  await click(page, '[data-testid="settings-tab-connectors"]');
  await page.waitFor(SECTION('connectors'), 5000);
  const hostsDanger = await page.evaluate(
    `document.querySelector('[data-testid="settings-section-connectors"] [data-testid="settings-hosts-clear"]') !== null`,
  );
  runner.check(
    '连接器段：清空主机清单（App 无此项，留在主机列表旁，两步确认）',
    hostsDanger === true,
  );

  // G. two-step: cache clear arms first, then runs.
  await click(page, '[data-testid="settings-tab-service"]');
  await page.waitFor(SECTION('service'), 5000);
  await click(page, '[data-testid="settings-cache-clear-action"]');
  const armed = await page.waitFor(
    `document.querySelector('[data-testid="settings-cache-clear-confirm"]') !== null`,
    5000,
  );
  const actionGone = await page.evaluate(
    `document.querySelector('[data-testid="settings-cache-clear-action"]') === null`,
  );
  runner.check(
    '第一下只 arm（出现确认条，原按钮收起），没有第二套控件',
    armed === true && actionGone === true,
    JSON.stringify({ armed, actionGone }),
  );
  await click(page, '[data-testid="settings-cache-clear-go"]');
  const clearedDone = await page.waitFor(
    `document.body.textContent.includes('已清空界面缓存')`,
    5000,
  );
  runner.check('第二下才真的清空（出现「已清空界面缓存」）', clearedDone === true);

  /* ------------------- H. restart entry is a jump, not a second control */
  await click(page, '[data-testid="settings-restart-jump"]');
  const wentInsights = await page.waitFor(`location.pathname === '/insights'`, 8000);
  runner.check('服务段的「重启服务」是跳转到 /insights（不是第二个按钮）', wentInsights === true);

  /* ------------------- I. deep links */
  const goto = async (query) => {
    await page.evaluate(
      `window.location.assign(${JSON.stringify(`${webBase}/settings?mock=1${query}`)}); true`,
    );
    await page.waitFor(SETTINGS_PAGE, 10000);
    await sleep(150);
  };
  await goto('&tab=service');
  const deepService = await page.evaluate(`({
    service: ${SECTION('service')},
    pairing: document.querySelector('[data-testid="settings-pairing-row"]') !== null,
  })`);
  runner.check(
    '?tab=service 深链直达服务段，且配对行可见（配对在服务段）',
    deepService.service === true && deepService.pairing === true,
    JSON.stringify(deepService),
  );

  await goto('&tab=storage');
  const deepStorage = await page.evaluate(SECTION('storage'));
  runner.check('?tab=storage 深链直达存储分区', deepStorage === true);

  await goto('&tab=danger');
  const retiredDanger = await page.evaluate(
    `({ appearance: ${SECTION('appearance')}, danger: ${SECTION('danger')} })`,
  );
  runner.check(
    '已退役的 ?tab=danger 回落到首段（外观），不存在 danger 分区',
    retiredDanger.appearance === true && retiredDanger.danger === false,
    JSON.stringify(retiredDanger),
  );

  await goto('&tab=nope');
  const unknownTab = await page.evaluate(SECTION('appearance'));
  runner.check('未知 ?tab= 回落首段（外观）', unknownTab === true);

  /* --------------------------------------- J. no sideways scroll at 1280 / 390 */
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
    wideOverflow.page <= 0 &&
      wideOverflow.body <= 0 &&
      narrowOverflow.page <= 0 &&
      narrowOverflow.body <= 0,
    JSON.stringify({ wideOverflow, narrowOverflow }),
  );
  await click(page, '[data-testid="settings-tab-service"]');
  const serviceOverflow = await overflowAt(390, 844);
  runner.check(
    '服务段（含配对行 + 危险块）在 390 也不溢出',
    serviceOverflow.page <= 0 && serviceOverflow.body <= 0,
    JSON.stringify(serviceOverflow),
  );

  /* ------------------------------------------------------- screenshots */
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 900,
    deviceScaleFactor: 2,
    mobile: false,
  });
  await click(page, '[data-testid="settings-tab-appearance"]');
  const desktopShot = await shot(page, 't762-settings-appearance-wide.png', 1280, 900);
  await click(page, '[data-testid="settings-tab-service"]');
  const serviceShot = await shot(page, 't762-settings-service-wide.png', 1280, 900);
  await click(page, '[data-testid="settings-tab-storage"]');
  const narrowStorage = await shot(page, 't762-settings-storage-narrow.png', 390, 844);

  /* ------------------------------------ K. deep link + browser Back */
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 900,
    deviceScaleFactor: 2,
    mobile: false,
  });
  page = await openPage(cdp, `${webBase}/settings?mock=1`);
  const deepLinked = await page.waitFor(`${SETTINGS_PAGE}`, 15000);
  const deepState = await page.evaluate(`({ path: location.pathname, modal: ${COUNT_BACKDROPS} })`);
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
  log(`· 截图 1（外观 · 宽）：${desktopShot}`);
  log(`· 截图 2（服务 · 宽）：${serviceShot}`);
  log(`· 截图 3（存储 · 窄）：${narrowStorage}`);
  const failed = runner.summary('T762 settings-page e2e');
  process.exitCode = failed === 0 ? 0 : 1;
} catch (error) {
  log(`FAIL  e2e crashed: ${error instanceof Error ? error.stack : String(error)}`);
  process.exitCode = 1;
} finally {
  if (cdp) cdp.close();
  await stopChrome(chrome);
  if (server) await new Promise((resolve) => server.close(resolve));
}
