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
import { recordScreenshot } from './screenshot-provenance.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const OUT = screenshots(WEB_DIR);

/** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
const EXPECTED_CHECKS = 46;
const runner = createRunner().expect(EXPECTED_CHECKS);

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

/** React controlled input: set through the native setter, then fire `input`. */
async function typeSearch(page, value) {
  return await page.evaluate(`(() => {
    const input = document.querySelector('[data-testid="settings-search"]');
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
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
  // T995 — evidence shots (temp dir / report assets) carry commit + dirty +
  // time; the tracked visual baseline directory is skipped so a timestamped
  // manifest cannot dirty it on every run.
  if (path.resolve(OUT) !== path.resolve(path.join(WEB_DIR, 'screenshots'))) {
    recordScreenshot(OUT, name, { cwd: REPO_ROOT });
  }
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

  /* ------------------- T780 settings search: zh / pinyin initial / Enter jump
     / not-blank empty state. The input is the page's own search entry; the
     index derives every label from the i18n keys the rows render. */
  const typedPinyin = await typeSearch(page, 'yy');
  const searchHit = await page.waitFor(
    `!!document.querySelector('[data-testid="settings-search-hit-appearance.language"]')`,
    5000,
  );
  const readHit = () =>
    page.evaluate(`(() => {
      const row = document.querySelector('[data-testid="settings-search-hit-appearance.language"]');
      return row ? { text: row.textContent.replace(/\\s+/g, ' ').trim(), section: row.getAttribute('data-section') } : null;
    })()`);
  const hitCopy = await readHit();
  await typeSearch(page, 'language');
  await sleep(150);
  const enHit = await readHit();
  await typeSearch(page, '语言');
  await sleep(150);
  const zhHit = await readHit();
  await typeSearch(page, 'yy');
  await sleep(150);
  runner.check(
    'T780 搜索中文 / 英文 / 拼音首字母 yy → 命中「语言」（来自 i18n 文案，不是手写列表）',
    typedPinyin === true &&
      searchHit === true &&
      hitCopy?.section === 'appearance' &&
      hitCopy.text.includes('语言') &&
      enHit !== null &&
      zhHit !== null,
    JSON.stringify({ hitCopy, enHit, zhHit }),
  );

  await page.evaluate(`(() => {
    const input = document.querySelector('[data-testid="settings-search"]');
    input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    return true;
  })()`);
  const jumped = await page.waitFor(
    `document.querySelector('[data-testid="settings-appearance-language"]')?.classList.contains('is-search-hit') === true`,
    5000,
  );
  const jumpState = await page.evaluate(`({
    section: document.querySelector('[data-testid="settings-section-appearance"]') !== null,
    hit: document.querySelector('[data-testid="settings-appearance-language"]')?.classList.contains('is-search-hit') === true,
    top: document.querySelector('[data-testid="settings-appearance-language"]')?.getBoundingClientRect().top ?? null,
  })`);
  runner.check(
    'T780 回车跳到目标项并高亮（is-search-hit，目标在视口内）',
    jumped === true &&
      jumpState.section === true &&
      jumpState.hit === true &&
      typeof jumpState.top === 'number' &&
      jumpState.top >= 0 &&
      jumpState.top <= 900,
    JSON.stringify(jumpState),
  );

  await typeSearch(page, 'zzzz-no-such-setting');
  const emptyShown = await page.waitFor(
    `!!document.querySelector('[data-testid="settings-search-empty"]')`,
    5000,
  );
  const emptyState = await page.evaluate(`({
    text: document.querySelector('[data-testid="settings-search-empty"]')?.textContent.trim() || '',
    results: document.querySelectorAll('[data-testid="settings-search-results"]').length,
  })`);
  runner.check(
    'T780 无匹配 → 明确显示「没有匹配的设置」而不是空白',
    emptyShown === true && emptyState.text === '没有匹配的设置' && emptyState.results === 0,
    JSON.stringify(emptyState),
  );
  await typeSearch(page, '');
  await page.waitFor(`!document.querySelector('[data-testid="settings-search-empty"]')`, 3000);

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

  // T1047 — "one click clears the hosts" used to be the script/docs shape.
  // Now the first press only arms: say so visibly (question + confirm/cancel)
  // instead of silently doing nothing, and cancel returns to the single button.
  const hostsUnarmed = await page.evaluate(`({
    action: document.querySelector('[data-testid="settings-hosts-clear-action"]') !== null,
    confirm: document.querySelector('[data-testid="settings-hosts-clear-confirm"]') !== null,
  })`);
  await click(page, '[data-testid="settings-hosts-clear-action"]');
  const hostsArmed = await page.waitFor(
    `document.querySelector('[data-testid="settings-hosts-clear-confirm"]') !== null`,
    5000,
  );
  const hostsArmedDom = await page.evaluate(`(() => {
    const row = document.querySelector('[data-testid="settings-hosts-clear"]');
    return {
      text: row ? row.innerText : '',
      question: row?.querySelector('.settings-danger-question')?.textContent ?? '',
      go: row?.querySelector('[data-testid="settings-hosts-clear-go"]')?.textContent ?? '',
      actionGone: row?.querySelector('[data-testid="settings-hosts-clear-action"]') === null,
    };
  })()`);
  log(`T1047 hosts-clear armed DOM: ${JSON.stringify({ hostsUnarmed, hostsArmedDom })}`);
  runner.check(
    '清空主机清单第一下只 arm（显示「确认清空主机清单？」+ 确认执行/取消，原按钮收起）',
    hostsUnarmed.action === true &&
      hostsUnarmed.confirm === false &&
      hostsArmed === true &&
      hostsArmedDom.actionGone === true &&
      /确认清空主机清单/.test(hostsArmedDom.question) &&
      /确认执行/.test(hostsArmedDom.go),
    JSON.stringify({ hostsUnarmed, hostsArmedDom }),
  );
  await click(page, '[data-testid="settings-hosts-clear-cancel"]');
  const hostsDisarmed = await page.waitFor(
    `document.querySelector('[data-testid="settings-hosts-clear-action"]') !== null`,
    5000,
  );
  runner.check('清空主机清单「取消」回到未 arm（只点一步不会静默清空）', hostsDisarmed === true);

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
  /* T1045 — `documentElement` / `body` are structurally blind in this shell:
     `.shell` is `height:100dvh; overflow:hidden` (src/index.css:282), so the
     document never widens no matter how wide a page-internal scroller gets.
     The element that actually scrolls is `.settings-page` (`overflow-y:auto`)
     — measure *it*, plus the two columns under it. T1011's read-only recheck
     found 576 vs 390 (service) while this very check said PASS: the old probe
     was measuring an element that can never grow. */
  const OVERFLOW_PROBE = `(() => {
    const pageEl = document.querySelector('.settings-page');
    if (!pageEl) return { missing: 'settings-page' };
    const pageClient = pageEl.clientWidth;
    const pick = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      return {
        scroll: el.scrollWidth,
        client: el.clientWidth,
        // over   = the element scrolls sideways inside itself
        // excess = the element is *wider than the visible page* (it is the
        //          thing inflating .settings-page scrollWidth). A column
        //          with align-items:flex-start is exactly this case: it is
        //          not a scroller, it is just too wide.
        over: el.scrollWidth - el.clientWidth,
        excess: el.clientWidth - pageClient,
      };
    };
    return {
      page: pick('.settings-page'),
      content: pick('.settings-content'),
      section: pick('.settings-body'),
      // document stays in the report as context only — it cannot see inside
      // .shell, which is the whole point of the bug above.
      doc: document.documentElement.scrollWidth - innerWidth,
    };
  })()`;
  const overflowAt = async (width, height) => {
    await page.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await sleep(200);
    return await page.evaluate(OVERFLOW_PROBE);
  };
  /** A missing container is a failure, not a pass: a renamed class must not
   *  turn the check green by measuring nothing. */
  const worstOverflow = (probe) => {
    if (!probe?.page || !probe?.content || !probe?.section) return null;
    return Math.max(
      probe.page.over,
      probe.content.over,
      probe.content.excess,
      probe.section.over,
      probe.section.excess,
      probe.doc,
    );
  };
  /* 三档都量：只修 390 会把 768 弄坏（反之亦然），所以每一档各出一条断言，
     失败时数字直接落在报告里。 */
  const OVERFLOW_MATRIX = [
    { tab: 'storage', width: 1280, height: 900, label: '存储分区 1280（桌面）' },
    { tab: 'storage', width: 390, height: 844, label: '存储分区 390（窄屏）' },
    { tab: 'service', width: 390, height: 844, label: '服务段 390（配对行 + 危险块）' },
    { tab: 'identity', width: 390, height: 844, label: '身份段 390（删除身份）' },
    { tab: 'service', width: 768, height: 1024, label: '服务段 768（平板）' },
    { tab: 'identity', width: 768, height: 1024, label: '身份段 768（平板）' },
  ];
  for (const entry of OVERFLOW_MATRIX) {
    await click(page, `[data-testid="settings-tab-${entry.tab}"]`);
    const probe = await overflowAt(entry.width, entry.height);
    const worst = worstOverflow(probe);
    runner.check(`${entry.label} 不溢出`, worst !== null && worst <= 0, JSON.stringify(probe));
  }

  /* --------------------- K. 危险提示在窄屏**文字完整**（不是靠裁掉换绿） */
  /* 「没有横向滚动条」可以被 `overflow:hidden` 伪造：内容被裁掉、数字变好看。
     这里直接量提示本身：`text-overflow:ellipsis` 一旦截断，元素自己的
     scrollWidth 就大于 clientWidth —— 与容器宽度无关。

     T1055 — `scrollWidth > clientWidth` 在内核之间语义并不完全一致（Chrome 对
     `overflow:visible` 盒子也报溢出内容，别的内核可能更松）。所以判定补两层不
     依赖 `scrollWidth` 的量具：① Range.getClientRects() 拿到**每一行文本**的矩形
     （行数 + 每行右沿），② getBoundingClientRect() 与 `.settings-page` 可视右边界
     对比。文字行右沿越出容器右沿 = 真的被裁/顶出，与滚动条语义无关。 */
  const hintProbe = `(() => {
    const pageEl = document.querySelector('.settings-page');
    if (!pageEl) return { missing: 'settings-page', nodes: [] };
    const pageRect = pageEl.getBoundingClientRect();
    const pageLeft = pageRect.left;
    const pageRight = pageRect.left + pageEl.clientWidth;
    const pageClient = pageEl.clientWidth;
    const nodes = [...document.querySelectorAll('.settings-danger-hint')].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    return {
      missing: null,
      page: { scroll: pageEl.scrollWidth, client: pageEl.clientWidth, over: pageEl.scrollWidth - pageEl.clientWidth },
      nodes: nodes.map((el) => {
        const rect = el.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(el);
        const lines = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
        const textRight = lines.length ? Math.max(...lines.map((r) => r.right)) : rect.right;
        const textLeft = lines.length ? Math.min(...lines.map((r) => r.left)) : rect.left;
        const round = (n) => Math.round(n * 100) / 100;
        return {
          text: (el.textContent || '').trim().slice(0, 24),
          scroll: el.scrollWidth,
          client: el.clientWidth,
          // >0 → text-overflow:ellipsis is eating characters
          cut: el.scrollWidth - el.clientWidth,
          // >0 → the hint is itself wider than the visible page (overflow hidden
          //      would have clipped it silently)
          widerThanPage: el.clientWidth - pageClient,
          // T1055 — kernel-independent geometry: per-line rects and element rect.
          lines: lines.length,
          textRightExcess: round(textRight - pageRight),
          textLeftExcess: round(pageLeft - textLeft),
          rectRightExcess: round(rect.right - pageRight),
          rectLeftExcess: round(pageLeft - rect.left),
          height: Math.round(rect.height),
        };
      }),
    };
  })()`;
  const hintClean = (probe) =>
    !probe?.missing &&
    probe.page.over <= 0 &&
    probe.nodes.length > 0 &&
    probe.nodes.every(
      (item) =>
        item.cut <= 0 &&
        item.widerThanPage <= 0 &&
        item.lines > 0 &&
        item.textRightExcess <= 1 &&
        item.textLeftExcess <= 1 &&
        item.rectRightExcess <= 1 &&
        item.rectLeftExcess <= 1,
    );
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(200);
  await click(page, '[data-testid="settings-tab-service"]');
  await sleep(150);
  const serviceProbe = await page.evaluate(hintProbe);
  const serviceHints = serviceProbe.nodes ?? [];
  await click(page, '[data-testid="settings-tab-identity"]');
  await sleep(150);
  const identityProbe = await page.evaluate(hintProbe);
  const identityHints = identityProbe.nodes ?? [];
  const newClean =
    hintClean(serviceProbe) &&
    hintClean(identityProbe) &&
    serviceHints.length >= 2 &&
    identityHints.length >= 1;
  runner.check(
    '390 下危险提示文字完整（在页内、没有 ellipsis 截断；scrollWidth + getClientRects/getBoundingClientRect 双判据）',
    newClean,
    JSON.stringify({ serviceProbe, identityProbe }),
  );

  // T1055 — 量具有效性：注回 T1045 的旧 CSS，同一探针必须抓到溢出
  // （`.settings-page` 576/390 与提示行右沿越界），移除后必须回到干净。
  await click(page, '[data-testid="settings-tab-service"]');
  await sleep(100);
  await page.evaluate(`(() => {
    const style = document.createElement('style');
    style.id = 't1055-old-css';
    style.textContent = '@media (max-width: 900px) {\\n' +
      '  .settings-layout { align-items: flex-start; }\\n' +
      '  .settings-danger-hint { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }\\n' +
      '}';
    document.head.append(style);
    return true;
  })()`);
  await sleep(300);
  const oldProbe = await page.evaluate(hintProbe);
  const oldClean = hintClean(oldProbe);
  const oldCaught =
    !oldClean &&
    oldProbe.page.over > 0 &&
    (oldProbe.nodes ?? []).some(
      (item) =>
        item.cut > 0 ||
        item.widerThanPage > 0 ||
        item.textRightExcess > 1 ||
        item.rectRightExcess > 1,
    );
  runner.check(
    'T1055 旧 CSS 必抓到（.settings-page 溢出 + 提示行右沿/截断越界）',
    oldCaught,
    JSON.stringify({ page: oldProbe.page, nodes: oldProbe.nodes }),
  );
  await page.evaluate(`(() => {
    document.getElementById('t1055-old-css')?.remove();
    return true;
  })()`);
  await sleep(200);
  const restoredProbe = await page.evaluate(hintProbe);
  runner.check(
    'T1055 新 CSS 必为空（移除旧 CSS 后探针回到干净）',
    hintClean(restoredProbe),
    JSON.stringify({ page: restoredProbe.page, nodes: restoredProbe.nodes }),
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
  const ROUTE_STATE = `({
    path: location.pathname,
    search: location.search,
    settingsPage: ${SETTINGS_PAGE},
    settingsOpen: document.querySelector('[data-testid="settings-open"]') !== null,
  })`;
  await page.evaluate('history.back(); true');
  const backHome = await page.waitFor(
    `location.pathname === '/' && document.querySelector('[data-testid="settings-page"]') === null`,
    20000,
  );
  runner.check(
    '浏览器后退离开设置页，回到控制台',
    backHome === true,
    backHome ? undefined : JSON.stringify(await page.evaluate(ROUTE_STATE)),
  );
  await page.evaluate('history.forward(); true');
  const forwardAgain = await page.waitFor(`location.pathname === '/settings'`, 20000);
  runner.check(
    '浏览器前进再回到设置页（路由真实存在）',
    forwardAgain === true,
    forwardAgain ? undefined : JSON.stringify(await page.evaluate(ROUTE_STATE)),
  );

  /* ------------------------- T1301: member hides import/identity/restart */
  await goto('&role=member&tab=import');
  await page.waitFor(
    `document.querySelector('[data-testid="settings-tab-appearance"]') !== null`,
    5000,
  );
  await sleep(200);
  const memberView = await page.evaluate(`({
    importTab: document.querySelector('[data-testid="settings-tab-import"]') !== null,
    identityTab: document.querySelector('[data-testid="settings-tab-identity"]') !== null,
    appearance: ${SECTION('appearance')},
    importSection: ${SECTION('import')},
    identitySection: ${SECTION('identity')},
    restartRow: document.querySelector('[data-testid="settings-restart"]') !== null,
    restartJump: document.querySelector('[data-testid="settings-restart-jump"]') !== null,
  })`);
  runner.check(
    'T1301 成员：看不到 import/identity tab；?tab=import 深链回退到外观',
    memberView.importTab === false &&
      memberView.identityTab === false &&
      memberView.appearance === true &&
      memberView.importSection === false &&
      memberView.identitySection === false,
    JSON.stringify(memberView),
  );

  await click(page, '[data-testid="settings-tab-service"]');
  await page.waitFor(SECTION('service'), 5000);
  const memberService = await page.evaluate(`({
    restart: document.querySelector('[data-testid="settings-restart"]') !== null,
    jump: document.querySelector('[data-testid="settings-restart-jump"]') !== null,
    cache: document.querySelector('[data-testid="settings-cache-clear"]') !== null,
  })`);
  runner.check(
    'T1301 成员：服务段隐藏重启入口，保留清缓存',
    memberService.restart === false && memberService.jump === false && memberService.cache === true,
    JSON.stringify(memberService),
  );
  await shot(page, 't1301-member-service.png', 1280, 900);

  await typeSearch(page, '导入');
  const memberImportSearch = await page.evaluate(`({
    importHit: document.querySelector('[data-testid="settings-search-hit-import.sessions"]') !== null,
    identityHit: document.querySelector('[data-testid="settings-search-hit-identity.files"]') !== null,
  })`);
  await typeSearch(page, '重启');
  const memberRestartSearch = await page.evaluate(
    `document.querySelector('[data-testid="settings-search-hit-service.restart"]') !== null`,
  );
  runner.check(
    'T1301 成员：搜索不列出 import/identity/restart 入口',
    memberImportSearch.importHit === false &&
      memberImportSearch.identityHit === false &&
      memberRestartSearch === false,
    JSON.stringify({ memberImportSearch, memberRestartSearch }),
  );
  await typeSearch(page, '');

  // Admin guest sees the same six sections and restart entry as the host.
  await goto('&role=admin');
  const adminReady = await page.waitFor(
    `document.querySelector('[data-testid="settings-tab-import"]') !== null &&
     document.querySelector('[data-testid="settings-tab-identity"]') !== null`,
    5000,
  );
  await click(page, '[data-testid="settings-tab-service"]');
  await page.waitFor(SECTION('service'), 5000);
  const adminRestart = await page.evaluate(
    `document.querySelector('[data-testid="settings-restart-jump"]') !== null`,
  );
  runner.check(
    'T1301 管理员访客：import/identity tab 与重启入口正常可见',
    adminReady === true && adminRestart === true,
    JSON.stringify({ adminReady, adminRestart }),
  );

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
