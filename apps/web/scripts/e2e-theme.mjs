#!/usr/bin/env node
/**
 * Theme end-to-end: three-state switch, persistence, system default, no flash.
 *
 *   node apps/web/scripts/e2e-theme.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-theme.mjs
 *
 * Runs against the built `dist` in mock mode (no backend), headless Chrome via
 * the shared CDP harness. What must hold:
 *
 *   A. first paint — `<html data-theme>` is set by the inline script before the
 *      bundle (asserted on the served HTML *and* on the live DOM);
 *   B. the top-bar button cycles system → light → dark → system and each state
 *      is visible on `<html data-theme>` plus the actual page background;
 *   C. the choice survives a reload (localStorage['nini.theme']);
 *   D. with no saved choice the console follows `prefers-color-scheme`
 *      (emulated dark → dark, emulated light → light).
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWeb,
  captureFailure,
  connectCdp,
  createRunner,
  freePort,
  log,
  openPage,
  sleep,
  startChrome,
  startStaticServer,
} from './lib/e2e-harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');

const runner = createRunner();

const themeOf = `document.documentElement.getAttribute('data-theme')`;
const prefOf = `document.querySelector('.theme-toggle')?.getAttribute('data-theme-pref')`;
const storedOf = `localStorage.getItem('nini.theme')`;
const mediaOf = `matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'`;
const bodyBg = `getComputedStyle(document.body).backgroundColor`;
const glyphOf = `document.querySelector('.theme-toggle [aria-hidden="true"]')?.textContent`;
const metaColorOf = `document.querySelector('meta[name="theme-color"]')?.getAttribute('content')`;

/** Wait for a fresh console boot after a reload / navigation. */
async function waitConsole(page) {
  const ok = await page.waitFor(`!!document.querySelector('.topbar .theme-toggle')`, 20000);
  if (!ok) throw new Error('控制台或主题按钮没出现');
  // Mock 的会话列表也到位，说明不是半渲染状态
  await page.waitFor(`!!document.querySelector('.session-item')`, 15000);
}

async function reloadConsole(page, base) {
  await page.send('Page.navigate', { url: `${base}/?mock=1` });
  await waitConsole(page);
}

const main = async () => {
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  const port = await freePort();
  const server = await startStaticServer({ port, distDir: DIST });
  const base = `http://127.0.0.1:${port}`;
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);
  let page;

  try {
    // ── A. 首屏：内联脚本先于 bundle 设置 data-theme ────────────────────────
    const html = await readFile(path.join(DIST, 'index.html'), 'utf8');
    const inlineAt = html.indexOf("localStorage.getItem('nini.theme')");
    const moduleAt = html.search(/<script[^>]+type="module"/);
    runner.check(
      'index.html 内联主题脚本存在且早于 module bundle',
      inlineAt > -1 && moduleAt > -1 && inlineAt < moduleAt,
      `inline=${inlineAt} module=${moduleAt}`,
    );

    page = await openPage(cdp, `${base}/?mock=1`);
    await waitConsole(page);
    await page.evaluate(`localStorage.removeItem('nini.theme')`);
    await reloadConsole(page, base);

    const initialTheme = await page.evaluate(themeOf);
    const initialMedia = await page.evaluate(mediaOf);
    runner.check(
      '无存储时首屏 data-theme = 系统偏好',
      initialTheme === initialMedia,
      `theme=${initialTheme} media=${initialMedia}`,
    );
    runner.check(
      '首屏 data-theme 不是空值（内联脚本生效）',
      initialTheme === 'light' || initialTheme === 'dark',
      `theme=${initialTheme}`,
    );

    // ── B. 三态循环 ────────────────────────────────────────────────────────
    // 起点是 system（刚清过 localStorage）。点三次：light → dark → system。
    const click = () => page.evaluate(`document.querySelector('.theme-toggle').click()`);
    const read = async () => ({
      pref: await page.evaluate(prefOf),
      theme: await page.evaluate(themeOf),
      bg: await page.evaluate(bodyBg),
      stored: await page.evaluate(storedOf),
      media: await page.evaluate(mediaOf),
      glyph: await page.evaluate(glyphOf),
      meta: await page.evaluate(metaColorOf),
    });

    const before = await read();
    runner.check('初始偏好是 system', before.pref === 'system', `pref=${before.pref}`);

    await click();
    await sleep(150);
    const lightState = await read();
    runner.check(
      '第 1 次点击 → 浅色（data-theme=light + localStorage=light）',
      lightState.pref === 'light' && lightState.theme === 'light' && lightState.stored === 'light',
      JSON.stringify(lightState),
    );
    runner.check(
      '浅色真的换了底（body 背景是纸白 #F4F4F0）',
      lightState.bg === 'rgb(244, 244, 240)',
      `bg=${lightState.bg}`,
    );
    runner.check(
      '浅色：图标是太阳 ☀，meta theme-color 跟着变',
      lightState.glyph === '☀' && lightState.meta === '#f4f4f0',
      `glyph=${lightState.glyph} meta=${lightState.meta}`,
    );

    await click();
    await sleep(150);
    const darkState = await read();
    runner.check(
      '第 2 次点击 → 深色（data-theme=dark + localStorage=dark）',
      darkState.pref === 'dark' && darkState.theme === 'dark' && darkState.stored === 'dark',
      JSON.stringify(darkState),
    );
    runner.check(
      '深色回到底色 #000000（切换后 data-theme 确实变了）',
      darkState.bg === 'rgb(0, 0, 0)' && darkState.theme !== lightState.theme,
      `bg=${darkState.bg} theme=${darkState.theme}`,
    );
    runner.check(
      '深色：图标是月亮 ☾，meta theme-color 回到 #000000',
      darkState.glyph === '☾' && darkState.meta === '#000000',
      `glyph=${darkState.glyph} meta=${darkState.meta}`,
    );

    await click();
    await sleep(150);
    const backToSystem = await read();
    runner.check(
      '第 3 次点击 → 跟随系统（data-theme = prefers-color-scheme）',
      backToSystem.pref === 'system' &&
        backToSystem.stored === 'system' &&
        backToSystem.theme === backToSystem.media,
      JSON.stringify(backToSystem),
    );
    runner.check(
      '跟随系统：图标是半圆 ◐',
      backToSystem.glyph === '◐',
      `glyph=${backToSystem.glyph}`,
    );

    // ── C. 刷新后保持 ──────────────────────────────────────────────────────
    await click(); // system → light
    await sleep(120);
    const choseLight = await read();
    await reloadConsole(page, base);
    const afterReloadLight = await read();
    runner.check(
      '选了浅色后刷新仍是浅色（且 localStorage 还在）',
      afterReloadLight.theme === 'light' &&
        afterReloadLight.pref === 'light' &&
        afterReloadLight.stored === 'light',
      `before=${JSON.stringify(choseLight)} after=${JSON.stringify(afterReloadLight)}`,
    );
    runner.check(
      '刷新后浅色底没有退回深色（无闪烁的结果态）',
      afterReloadLight.bg === 'rgb(244, 244, 240)',
      `bg=${afterReloadLight.bg}`,
    );

    await click(); // light → dark
    await sleep(120);
    await reloadConsole(page, base);
    const afterReloadDark = await read();
    runner.check(
      '选了深色后刷新仍是深色',
      afterReloadDark.theme === 'dark' &&
        afterReloadDark.pref === 'dark' &&
        afterReloadDark.bg === 'rgb(0, 0, 0)',
      JSON.stringify(afterReloadDark),
    );

    // ── D. 系统深色 / 浅色默认 ─────────────────────────────────────────────
    for (const scheme of ['dark', 'light']) {
      await page.evaluate(`localStorage.removeItem('nini.theme')`);
      await page.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: scheme }],
      });
      await reloadConsole(page, base);
      const state = await read();
      runner.check(
        `系统${scheme === 'dark' ? '深色' : '浅色'} + 无存储 → 默认${scheme === 'dark' ? '深色' : '浅色'}`,
        state.pref === 'system' && state.theme === scheme && state.media === scheme,
        JSON.stringify(state),
      );
    }

    // 恢复默认媒体，别把后续手工调试的窗口留在模拟状态
    await page.send('Emulation.setEmulatedMedia', { features: [] });
  } catch (error) {
    if (page) await captureFailure(cdp, page.sessionId);
    runner.check('e2e-theme 执行未抛错', false, String(error));
  } finally {
    const failed = runner.summary('e2e-theme');
    cdp.close();
    chrome.proc.kill();
    server.close();
    log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`);
    process.exit(failed === 0 ? 0 : 1);
  }
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
