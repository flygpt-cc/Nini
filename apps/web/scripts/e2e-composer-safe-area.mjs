#!/usr/bin/env node
/**
 * Composer breathing room + bottom safe area (real DOM, headless Chrome).
 *
 *   node apps/web/scripts/e2e-composer-safe-area.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-composer-safe-area.mjs
 *
 * The desktop console draws the composer as a rounded card at the bottom of the
 * window. Flush against the edge it reads as "cut off", and on a phone the home
 * indicator sits under the input row. Pinned here:
 *
 *   1. desktop 1360×900: the composer card leaves ≥14px of page background
 *      below it (and its rounded bottom border is fully visible);
 *   2. phone 390 / 430: ≥12px below the card, still inside the viewport;
 *   3. `--composer-h` (published by `Composer`) equals the card's height **plus
 *      its bottom margin**, so the permission sheet / toasts / drawer offsets
 *      stay honest;
 *   4. when the emulator exposes `Emulation.setSafeAreaInsetsOverride`, a
 *      34px bottom inset is respected (the card sits above it);
 *   5. the phone drawer (sessions) has a bottom safe-area padding.
 *
 * Screenshots: `apps/web/screenshots/desktop-composer-gap.png`,
 * `phone-composer-gap-390.png`, `phone-composer-gap-430.png`.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWeb,
  captureFailure,
  connectCdp,
  createRunner,
  freePort,
  log,
  makeMust,
  openPage,
  sleep,
  startChrome,
  startStaticServer,
} from './lib/e2e-harness.mjs';
import { screenshots } from './screenshot-out.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const OUT = screenshots(WEB_DIR);

/** Geometry of the composer card vs. the viewport bottom. */
const MEASURE = `(() => {
  const card = document.querySelector('.composer');
  if (!card) return null;
  const rect = card.getBoundingClientRect();
  const style = getComputedStyle(card);
  const margin = Number.parseFloat(style.marginBottom) || 0;
  const published = Number.parseFloat(
    getComputedStyle(document.documentElement).getPropertyValue('--composer-h'),
  );
  // Narrow shells put the console above the bottom tab bar (T659), so "the gap
  // under the card" is the page background *inside the dock*, not to the viewport
  // edge — the 56px tab strip is neither padding nor dead space.
  const dock = document.querySelector('.composer-dock');
  const tabs = document.querySelector('.bottom-tabs');
  const box = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height) };
  };
  return {
    gap: Math.round(window.innerHeight - rect.bottom),
    bottom: Math.round(rect.bottom),
    height: Math.round(rect.height),
    margin: Math.round(margin),
    radius: style.borderRadius,
    published: Math.round(published * 10) / 10,
    viewport: window.innerHeight,
    dock: box(dock),
    tabs: tabs ? { ...box(tabs), display: getComputedStyle(tabs).display } : null,
    /** Card → dock bottom: the breathing room the card is meant to have. */
    gapAboveDock: dock ? Math.round(dock.getBoundingClientRect().bottom - rect.bottom) : null,
  };
})()`;

async function shot(page, file) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}`);
}

/**
 * `setSafeAreaInsetsOverride({ insets })` only exists on newer Chrome; probe,
 * don't assume (a flat `{bottom}` shape is rejected — the CDP call wants the
 * wrapper).
 */
async function trySafeArea(page, insets) {
  for (const params of [{ insets }, insets]) {
    try {
      await page.send('Emulation.setSafeAreaInsetsOverride', params);
      return true;
    } catch {
      /* try the next shape / give up below */
    }
  }
  return false;
}

const main = async () => {
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
  await mkdir(OUT, { recursive: true });

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = await startStaticServer({ port, distDir: DIST });
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);
  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 19;
  const runner = createRunner().expect(EXPECTED_CHECKS);
  let sessionId = null;

  try {
    // ------------------------------------------------------------ desktop
    // Same bootstrap the shell seeds, so the screenshot is the real host window
    // (badge + `本机 | 远程`), not a bare browser tab.
    const desk = await openPage(cdp, 'about:blank');
    await desk.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `window.__NINI_DESKTOP__ = { shell: 'tauri', mode: 'host', port: 47821,
        workspace: 'default', project: '/Users/example/nini', projectSelected: true };`,
    });
    await desk.send('Page.navigate', { url: `${base}/?mock=1&mode=host` });
    sessionId = desk.sessionId;
    await desk.send('Emulation.setDeviceMetricsOverride', {
      width: 1360,
      height: 900,
      deviceScaleFactor: 2,
      mobile: false,
    });
    const deskMust = makeMust(runner, desk.waitFor);
    await deskMust('桌面输入区渲染', `!!document.querySelector('.composer')`, 25000);
    await sleep(300);
    const desktop = await desk.evaluate(MEASURE);
    runner.check('桌面输入区离底边 ≥14px', desktop && desktop.gap >= 14, JSON.stringify(desktop));
    runner.check('桌面圆角卡片完整（radius 生效）', desktop?.radius === '22px', desktop?.radius);
    runner.check(
      '--composer-h = 高度 + 外边距',
      Math.abs(desktop.published - (desktop.height + desktop.margin)) <= 1,
      JSON.stringify(desktop),
    );
    await shot(desk, path.join(OUT, 'desktop-composer-gap.png'));
    await desk.send('Page.close');

    // -------------------------------------------------------------- phone
    for (const [width, height] of [
      [390, 844],
      [430, 932],
    ]) {
      const phone = await openPage(cdp, `${base}/?mock=1`);
      sessionId = phone.sessionId;
      await phone.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 2,
        mobile: true,
      });
      const phoneMust = makeMust(runner, phone.waitFor);
      await phoneMust(`输入区渲染（${width}）`, `!!document.querySelector('.composer')`, 25000);
      await sleep(300);
      const geometry = await phone.evaluate(MEASURE);
      // T659: the narrow shell owns a bottom tab strip that is `display:none`
      // above 901px. The card's breathing room is measured against the dock, and
      // the strip must account for the rest of the viewport — otherwise the 68px
      // "gap" this test used to report is really 12px of margin plus a 56px bar
      // nobody counted.
      runner.check(
        `${width}px 底部 tab 条存在且贴住视口底边`,
        geometry?.tabs?.display === 'flex' &&
          geometry.tabs.bottom === geometry.viewport &&
          geometry.tabs.height >= 48,
        JSON.stringify(geometry?.tabs),
      );
      runner.check(
        `${width}px 输入卡离控制台底边 12–24px（tab 条不算留白）`,
        geometry && geometry.gapAboveDock >= 12 && geometry.gapAboveDock <= 24,
        JSON.stringify(geometry),
      );
      runner.check(
        `${width}px 控制台底边正好接上 tab 条（中间没有空档）`,
        geometry?.dock?.bottom === geometry?.tabs?.top,
        JSON.stringify({ dock: geometry?.dock, tabs: geometry?.tabs }),
      );
      runner.check(
        `${width}px 输入区不越出视口`,
        geometry && geometry.bottom <= geometry.viewport,
        JSON.stringify(geometry),
      );

      if (width === 390) {
        // A 34px home indicator, when this Chrome can emulate one.
        const tabsBefore = geometry.tabs?.height ?? 0;
        const supported = await trySafeArea(phone, { top: 0, left: 0, bottom: 34, right: 0 });
        if (supported) {
          // `setSafeAreaInsetsOverride` drops the device-metrics override on this
          // Chrome build (the page falls back to a desktop window, where
          // `.bottom-tabs` is not even mounted) — put the phone back before
          // measuring, or the numbers describe the wrong shell.
          await phone.send('Emulation.setDeviceMetricsOverride', {
            width,
            height,
            deviceScaleFactor: 2,
            mobile: true,
          });
          // A real inset change arrives with a layout/resize; nudge the
          // listener the composer installed for exactly this case.
          await phone.evaluate(`window.dispatchEvent(new Event('resize'))`);
          await sleep(300);
          const inset = await phone.evaluate(MEASURE);
          // Two owners, one inset: the tab strip grows by the 34px (it pads
          // itself with `env(safe-area-inset-bottom)`), and the card's own margin
          // becomes `max(12px, inset + 8px)` — 42px — instead of pushing the
          // console up by an unaccounted amount.
          runner.check(
            '390px + 34px safe-area：tab 条正好长高 34px（自己吃掉安全区）',
            inset?.tabs?.height === tabsBefore + 34 && inset.tabs.bottom === inset.viewport,
            JSON.stringify({ before: tabsBefore, after: inset?.tabs }),
          );
          runner.check(
            '390px + 34px safe-area：输入卡底距 = max(12, 34+8)（卡自己让出安全区）',
            inset?.gapAboveDock === Math.max(12, 34 + 8),
            JSON.stringify(inset),
          );
          runner.check(
            '390px + safe-area：--composer-h 把安全区算进去',
            Math.abs(inset.published - (inset.height + inset.margin)) <= 1,
            JSON.stringify(inset),
          );
          await shot(phone, path.join(OUT, 'phone-composer-gap-390-inset.png'));
        } else {
          log('· 跳过 safe-area 模拟：这个 Chrome 没有 setSafeAreaInsetsOverride');
        }
      }
      // Drawer: opens over the console; its last row must clear the inset.
      await phone.evaluate(`document.querySelector('.topbar-menu')?.click()`);
      await phone.waitFor(
        `document.querySelector('.sessions')?.classList.contains('is-open')`,
        4000,
      );
      const drawer = await phone.evaluate(`(() => {
        const el = document.querySelector('.sessions');
        const style = getComputedStyle(el);
        const tabs = document.querySelector('.bottom-tabs');
        return {
          open: el.classList.contains('is-open'),
          paddingBottom: style.paddingBottom,
          bottom: Math.round(el.getBoundingClientRect().bottom),
          viewport: window.innerHeight,
          tabsTop: tabs ? Math.round(tabs.getBoundingClientRect().top) : null,
        };
      })()`);
      // The tab strip eats the home-indicator inset itself
      // (`.bottom-tabs { padding-bottom: env(safe-area-inset-bottom) }`), so the
      // drawer ends exactly on the strip and must NOT add an inset of its own —
      // padding there would be double-counting it.
      runner.check(
        `${width}px 抽屉底边停在 tab 条上沿（safe-area 由 tab 条吃掉）`,
        drawer.open &&
          drawer.tabsTop !== null &&
          Math.abs(drawer.bottom - drawer.tabsTop) <= 1 &&
          drawer.paddingBottom === '0px',
        JSON.stringify(drawer),
      );
      await phone.evaluate(
        `document.querySelector('.session-drawer-close')?.click()
           || document.querySelector('.drawer-backdrop')?.click()`,
      );
      await phone.waitFor(
        `!document.querySelector('.sessions')?.classList.contains('is-open')`,
        4000,
      );
      await sleep(120);

      await shot(phone, path.join(OUT, `phone-composer-gap-${width}.png`));

      await phone.send('Page.close');
    }

    sessionId = null;
    const failed = runner.summary('composer safe-area e2e');
    if (failed > 0) process.exitCode = 1;
  } catch (error) {
    if (sessionId) await captureFailure(cdp, sessionId);
    throw error;
  } finally {
    cdp.close?.();
    chrome.proc?.kill('SIGTERM');
    server.close();
  }
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
