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
  return {
    gap: Math.round(window.innerHeight - rect.bottom),
    bottom: Math.round(rect.bottom),
    height: Math.round(rect.height),
    margin: Math.round(margin),
    radius: style.borderRadius,
    published: Math.round(published * 10) / 10,
    viewport: window.innerHeight,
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
  const runner = createRunner();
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
    runner.check(
      '桌面输入区离底边 ≥14px',
      desktop && desktop.gap >= 14,
      JSON.stringify(desktop),
    );
    runner.check(
      '桌面圆角卡片完整（radius 生效）',
      desktop?.radius === '22px',
      desktop?.radius,
    );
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
      runner.check(
        `${width}px 输入区离底边 12–24px`,
        geometry && geometry.gap >= 12 && geometry.gap <= 24,
        JSON.stringify(geometry),
      );
      runner.check(
        `${width}px 输入区不越出视口`,
        geometry && geometry.bottom <= geometry.viewport,
        JSON.stringify(geometry),
      );

      // Drawer: opens over the console; its last row must clear the inset.
      await phone.evaluate(`document.querySelector('.topbar-menu')?.click()`);
      await phone.waitFor(`document.querySelector('.sessions')?.classList.contains('is-open')`, 4000);
      const drawer = await phone.evaluate(`(() => {
        const el = document.querySelector('.sessions');
        const style = getComputedStyle(el);
        return {
          open: el.classList.contains('is-open'),
          paddingBottom: style.paddingBottom,
          bottom: Math.round(el.getBoundingClientRect().bottom),
          viewport: window.innerHeight,
        };
      })()`);
      runner.check(
        `${width}px 抽屉覆盖到底边（自身 padding 兜住 safe-area）`,
        drawer.open && drawer.bottom === drawer.viewport,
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

      if (width === 390) {
        // A 34px home indicator, when this Chrome can emulate one.
        const supported = await trySafeArea(phone, { top: 0, left: 0, bottom: 34, right: 0 });
        if (supported) {
          // A real inset change arrives with a layout/resize; nudge the
          // listener the composer installed for exactly this case.
          await phone.evaluate(`window.dispatchEvent(new Event('resize'))`);
          await sleep(250);
          const inset = await phone.evaluate(MEASURE);
          runner.check(
            '390px + 34px safe-area：输入区让出安全区',
            inset && inset.gap >= 34,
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
