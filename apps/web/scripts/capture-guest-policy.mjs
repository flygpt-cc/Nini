#!/usr/bin/env node
/**
 * T805 — 「访客权限」 section screenshots + DOM assertions.
 *
 *   SCREENSHOT_DIR=/Users/jerry/aitest/reports/assets/t805 \
 *     node apps/web/scripts/capture-guest-policy.mjs
 *
 * Real browser (CDP) + `?mock=1&guestPolicy=on|empty`:
 *   · on    — 2 pending host-only requests + 1 timed-out mark + 3 guest.denied
 *             rows; wide (1440) and narrow (390) element screenshots;
 *   · empty — policy switches still render, pending/denied show empty states;
 *             wide and narrow screenshots;
 *   · wire  — changing a bit + saving PUTs /api/policy/guest and survives a
 *             refresh; approving a pending request removes its card immediately.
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
const SETTINGS_PAGE = `document.querySelector('[data-testid="settings-page"]') !== null`;
const SECTION = `document.querySelector('[data-testid="settings-guest-policy"]') !== null`;

async function click(page, selector) {
  return await page.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.click();
    return true;
  })()`);
}

async function setSelect(page, selector, value) {
  return await page.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
}

async function setViewport(page, width, height) {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 2,
    mobile: false,
  });
  await sleep(150);
}

async function shotSection(page, name) {
  const width = await page.evaluate('window.innerWidth');
  const measured = await page.evaluate(`(() => {
    const el = document.querySelector('[data-testid="settings-guest-policy"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { width: r.width, height: r.height };
  })()`);
  if (!measured) throw new Error('settings-guest-policy not found for screenshot');
  // `.settings-page` is an internal scroll container: give the viewport enough
  // height to paint the whole section, scroll the container so the section sits
  // at its top, then clip the full element. (Clip coordinates are CSS px; 1x is
  // used here so a 35-row section stays well under Chrome's texture limit.)
  const viewportHeight = Math.min(16000, Math.ceil(measured.height) + 800);
  await page.send('Emulation.setDeviceMetricsOverride', {
    width,
    height: viewportHeight,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(200);
  const box = await page.evaluate(`(() => {
    const el = document.querySelector('[data-testid="settings-guest-policy"]');
    if (!el) return null;
    const scroller = el.closest('.settings-page');
    if (scroller) {
      const before = el.getBoundingClientRect();
      scroller.scrollTop += before.top - 20;
    }
    const r = el.getBoundingClientRect();
    return {
      x: r.left + window.scrollX,
      y: r.top + window.scrollY,
      width: r.width,
      height: r.height,
    };
  })()`);
  if (!box) throw new Error('settings-guest-policy missing after resize');
  await sleep(250);
  const { data } = await page.send('Page.captureScreenshot', {
    format: 'png',
    clip: {
      x: Math.round(box.x),
      y: Math.round(box.y),
      width: Math.max(1, Math.round(box.width)),
      height: Math.max(1, Math.round(box.height)),
      scale: 1,
    },
  });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${file} (${Math.round(box.width)}×${Math.round(box.height)} @1x)`);
  return { file, width: box.width, height: box.height };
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
  await setViewport(page, 1440, 1000);

  const openService = async (guestPolicy, relay = '') => {
    const url = `${webBase}/?mock=1&guestPolicy=${guestPolicy}${relay ? `&relay=${relay}` : ''}`;
    await page.evaluate(`window.location.assign(${JSON.stringify(url)}); true`);
    const ready = await page.waitFor(
      `document.querySelector('[data-testid="settings-open"]') !== null`,
      15000,
    );
    runner.check(`[${guestPolicy}] 控制台加载完成`, ready === true);
    await click(page, '[data-testid="settings-open"]');
    await page.waitFor(`location.pathname === '/settings' && ${SETTINGS_PAGE}`, 10000);
    await click(page, '[data-testid="settings-tab-service"]');
    await page.waitFor(
      `document.querySelector('[data-testid="settings-section-service"]') !== null`,
      5000,
    );
    const section = await page.waitFor(SECTION, 8000);
    runner.check(`[${guestPolicy}] 访客权限小节出现`, section === true);
    await sleep(700);
  };

  /* ------------------------------- absent: old daemon (no guest.policy) */
  await page.evaluate(`window.location.assign(${JSON.stringify(`${webBase}/?mock=1`)}); true`);
  const plainReady = await page.waitFor(
    `document.querySelector('[data-testid="settings-open"]') !== null`,
    15000,
  );
  runner.check('[absent] 控制台加载完成', plainReady === true);
  await click(page, '[data-testid="settings-open"]');
  await page.waitFor(`location.pathname === '/settings' && ${SETTINGS_PAGE}`, 10000);
  await click(page, '[data-testid="settings-tab-service"]');
  await page.waitFor(
    `document.querySelector('[data-testid="settings-section-service"]') !== null`,
    5000,
  );
  await sleep(500);
  const absent = await page.evaluate(
    `document.querySelector('[data-testid="settings-guest-policy"]') === null`,
  );
  runner.check('缺 guest.policy 能力位：整个访客权限小节不出现', absent === true);

  /* --------------------------------------------- on: active guest state */
  await openService('on', 'on');
  const active = await page.evaluate(`(() => {
    const section = document.querySelector('[data-testid="settings-guest-policy"]');
    const text = section ? section.textContent : '';
    const bits = section
      ? section.querySelectorAll('[data-testid^="guest-policy-bit-"]').length
      : 0;
    const descs = section
      ? [...section.querySelectorAll('[data-testid^="guest-policy-desc-"]')].map((el) =>
          (el.textContent || '').trim(),
        )
      : [];
    const deniedRows = section
      ? [...section.querySelectorAll('[data-testid^="guest-policy-denied-"]')].filter((el) =>
          /^guest-policy-denied-\\d+$/.test(el.getAttribute('data-testid') || ''),
        ).length
      : 0;
    return {
      groups: ['data', 'function', 'host', 'approval'].filter(
        (key) => section && section.querySelector('[data-testid="guest-policy-group-' + key + '"]'),
      ).length,
      bits,
      descCount: descs.filter((d) => d.length >= 8).length,
      shortDescs: descs.filter((d) => d.length < 8).length,
      pending: section
        ? section.querySelectorAll('[data-testid^="guest-policy-approval-apv_"]').length
        : 0,
      timeoutMarks: section
        ? section.querySelectorAll('[data-testid^="guest-policy-timeout-"]').length
        : 0,
      denied: deniedRows,
      hasMode: !!section?.querySelector('[data-testid="guest-policy-approval-mode"]'),
      hasTimeout: !!section?.querySelector('[data-testid="guest-policy-approval-timeout"]'),
      onlineGap: !!section?.querySelector('[data-testid="guest-policy-online-gap"]'),
      auditGap: !!section?.querySelector('[data-testid="guest-policy-audit-gap"]'),
      hasText: text.includes('访客权限') && text.includes('待批准') && text.includes('被拦记录'),
      digestLeak: text.includes('demo-digest'),
      overflow: section ? section.scrollWidth - section.clientWidth : 0,
    };
  })()`);
  runner.check(
    'on：四组 + 35 个三态开关 + 每个都有说明行 + 审批旋钮',
    active.groups === 4 &&
      active.bits === 35 &&
      active.descCount >= 35 &&
      active.shortDescs === 0 &&
      active.hasMode &&
      active.hasTimeout,
    JSON.stringify(active),
  );
  runner.check(
    'on：待批准 2 条 + 超时标注 1 条 + 被拦记录 3 条；没有摘要泄漏',
    active.pending === 2 &&
      active.timeoutMarks === 1 &&
      active.denied === 3 &&
      active.hasText &&
      active.digestLeak === false,
    JSON.stringify(active),
  );
  runner.check(
    'on：在线通道/审计按缺口说明渲染（不伪造在线列表）',
    active.onlineGap === true && active.auditGap === true,
    JSON.stringify(active),
  );
  await setViewport(page, 1440, 1000);
  const wideActive = await shotSection(page, 'guest-policy-wide-active.png');

  await setViewport(page, 390, 844);
  const narrowActive = await page.evaluate(`(() => {
    const section = document.querySelector('[data-testid="settings-guest-policy"]');
    return {
      overflow: section ? section.scrollWidth - section.clientWidth : -1,
      pageOverflow:
        document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  })()`);
  runner.check(
    'narrow 390：访客权限与页面都没有横向溢出',
    narrowActive.overflow <= 1 && narrowActive.pageOverflow <= 1,
    JSON.stringify(narrowActive),
  );
  const narrowShot = await shotSection(page, 'guest-policy-narrow-active.png');

  /* --------------------------------------------- empty: no active guest */
  await setViewport(page, 1440, 1000);
  await openService('empty', 'on');
  const empty = await page.evaluate(`(() => {
    const section = document.querySelector('[data-testid="settings-guest-policy"]');
    const deniedRows = section
      ? [...section.querySelectorAll('[data-testid^="guest-policy-denied-"]')].filter((el) =>
          /^guest-policy-denied-\\d+$/.test(el.getAttribute('data-testid') || ''),
        ).length
      : 0;
    return {
      bits: section
        ? section.querySelectorAll('[data-testid^="guest-policy-bit-"]').length
        : 0,
      pendingEmpty: !!section?.querySelector('[data-testid="guest-policy-approvals-empty"]'),
      deniedEmpty: !!section?.querySelector('[data-testid="guest-policy-denied-empty"]'),
      pending: section
        ? section.querySelectorAll('[data-testid^="guest-policy-approval-apv_"]').length
        : 0,
      denied: deniedRows,
    };
  })()`);
  runner.check(
    'empty：开关仍在；待批准/被拦记录显示空态',
    empty.bits === 35 &&
      empty.pendingEmpty === true &&
      empty.deniedEmpty === true &&
      empty.pending === 0 &&
      empty.denied === 0,
    JSON.stringify(empty),
  );
  const wideEmpty = await shotSection(page, 'guest-policy-wide-empty.png');
  await setViewport(page, 390, 844);
  const narrowEmpty = await shotSection(page, 'guest-policy-narrow-empty.png');

  /* ------------------------------------------------ interactions (on) */
  await setViewport(page, 1440, 1000);
  await openService('on');
  const beforeValue = await page.evaluate(
    `document.querySelector('[data-testid="guest-policy-bit-pty.open"]').value`,
  );
  await setSelect(page, '[data-testid="guest-policy-bit-pty.open"]', 'allow');
  const dirty = await page.evaluate(
    `document.querySelector('[data-testid="guest-policy-dirty"]') !== null`,
  );
  const saved = await click(page, '[data-testid="guest-policy-save"]');
  const notice = await page.waitFor(
    `document.querySelector('[data-testid="guest-policy-notice"]') !== null`,
    5000,
  );
  await click(page, '[data-testid="guest-policy-refresh"]');
  await sleep(500);
  const afterValue = await page.evaluate(
    `document.querySelector('[data-testid="guest-policy-bit-pty.open"]').value`,
  );
  runner.check(
    '保存：改 bit → dirty → PUT → 已保存 → 刷新后仍保留',
    beforeValue === 'deny' &&
      dirty === true &&
      saved === true &&
      notice === true &&
      afterValue === 'allow',
    JSON.stringify({ beforeValue, dirty, saved, notice, afterValue }),
  );

  const approved = await click(page, '[data-testid="guest-policy-approve-apv_demo_pending_pty"]');
  await sleep(400);
  const afterApprove = await page.evaluate(`(() => {
    return {
      cardGone:
        document.querySelector('[data-testid="guest-policy-approval-apv_demo_pending_pty"]') ===
        null,
      secondCard:
        document.querySelector('[data-testid="guest-policy-approval-apv_demo_pending_write"]') !==
        null,
    };
  })()`);
  runner.check(
    '批准：点击后待批准卡片即时消失，另一条保留',
    approved === true && afterApprove.cardGone === true && afterApprove.secondCard === true,
    JSON.stringify(afterApprove),
  );

  log(`· 产物：${[wideActive.file, narrowShot.file, wideEmpty.file, narrowEmpty.file].join(', ')}`);
} catch (error) {
  log(`ERROR ${error instanceof Error ? error.stack : String(error)}`);
  runner.check('scripts 运行完成', false, String(error));
} finally {
  try {
    if (cdp) await cdp.close();
  } catch {
    /* socket already gone */
  }
  await stopChrome(chrome);
  if (server) await server.close();
}

process.exit(runner.summary('T805 guest policy capture') > 0 ? 1 : 0);
