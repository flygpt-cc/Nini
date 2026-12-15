#!/usr/bin/env node
/**
 * Theme end-to-end: three-state switch, persistence, system default, no flash.
 *
 *   node apps/web/scripts/e2e-theme.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-theme.mjs
 *
 * Runs against the built `dist` in mock mode (no backend), headless Chrome via
 * the shared CDP harness.
 *
 * KNOWN RED (T1099) — product bug, card
 * `task-390-124px-themetoggle-ui-f56591`. On a 390 px viewport the 外观 menu opens
 * at `left: -124` / `right: 60` (inner width 390): the menu is `right: 0` against
 * the *left-hand control* of the settings row, so it hangs 124 px off the left
 * edge. Same card also notes that the three-state `ThemeToggle` menu has no UI
 * entry of its own — the test opens it through the `nini:open-appearance` event
 * (AppLayout consumes it for navigation) to keep the tri-state coverage. Script
 * stays red on purpose; do not widen the viewport assertion.
 *
 * What must hold:
 *
 *   A. first paint — `<html data-theme>` is set by the inline script before the
 *      bundle (asserted on the served HTML *and* on the live DOM);
 *   B. the control in 设置 → 外观 cycles system → light → dark → system and each
 *      state is visible on `<html data-theme>` plus the actual page background
 *      (5ea13c31 took it out of the top bar, T762 put it in the settings page);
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
  clickExpression,
  connectCdp,
  createRunner,
  freePort,
  log,
  openPage,
  setterExpression,
  sleep,
  startChrome,
  startStaticServer,
} from './lib/e2e-harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');

/** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
const EXPECTED_CHECKS = 39;
const runner = createRunner().expect(EXPECTED_CHECKS);

const themeOf = `document.documentElement.getAttribute('data-theme')`;
const prefOf = `document.querySelector('.theme-toggle')?.getAttribute('data-theme-pref')`;
const storedOf = `localStorage.getItem('nini.theme')`;
const mediaOf = `matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'`;
const bodyBg = `getComputedStyle(document.body).backgroundColor`;
const glyphOf = `document.querySelector('.theme-toggle [aria-hidden="true"]')?.textContent`;
const labelOf = `document.querySelector('.theme-toggle-label')?.textContent`;
const labelDisplayOf = `(() => {
  const el = document.querySelector('.theme-toggle-label');
  if (!el) return null;
  return getComputedStyle(el).display;
})()`;
const titleOf = `document.querySelector('.theme-toggle')?.getAttribute('title')`;
const toggleBoxOf = `(() => {
  const el = document.querySelector('.theme-toggle');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { w: r.width, h: r.height };
})()`;
const overflowOf = `({ doc: document.documentElement.scrollWidth, inner: window.innerWidth })`;
const metaColorOf = `document.querySelector('meta[name="theme-color"]')?.getAttribute('content')`;
const LABELS = { system: '跟随系统', light: '浅色', dark: '深色' };

/** Wait for a fresh console boot after a reload / navigation. */
async function waitConsole(page) {
  const ok = await page.waitFor(`!!document.querySelector('.topbar')`, 20000);
  if (!ok) throw new Error('控制台没出现');
  // Mock 的会话列表也到位，说明不是半渲染状态
  await page.waitFor(`!!document.querySelector('.session-item')`, 15000);
}

/**
 * 设置 → 外观. `ThemeToggle` is only mounted there now, so every click and every
 * read of `data-theme-pref` / the label happens on this page.
 */
async function openAppearance(page) {
  const open = await page.waitFor(
    `!!document.querySelector('[data-testid="settings-section-appearance"] .theme-toggle')`,
    20000,
  );
  if (!open) throw new Error('设置页「外观」里的主题按钮没出现');
  await sleep(120);
}

async function reloadConsole(page, base) {
  await page.send('Page.navigate', { url: `${base}/?mock=1` });
  await waitConsole(page);
  await page.evaluate(`window.location.assign('/settings?mock=1&tab=appearance')`);
  await waitConsole(page);
  await openAppearance(page);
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
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1360,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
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
      label: await page.evaluate(labelOf),
      labelDisplay: await page.evaluate(labelDisplayOf),
      title: await page.evaluate(titleOf),
    });

    const before = await read();
    runner.check('初始偏好是 system', before.pref === 'system', `pref=${before.pref}`);
    runner.check(
      '≥1024 设置 → 外观的主题按钮显示当前状态文字（跟随系统）',
      before.labelDisplay !== 'none' && before.label === LABELS.system,
      `display=${before.labelDisplay} label=${before.label}`,
    );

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
    runner.check(
      '浅色：文字标签是「浅色」，tooltip 说明下一次是深色',
      lightState.label === LABELS.light &&
        (lightState.title ?? '').includes(LABELS.light) &&
        (lightState.title ?? '').includes(LABELS.dark),
      `label=${lightState.label} title=${lightState.title}`,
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
    runner.check(
      '深色：文字标签是「深色」，tooltip 说明下一次是跟随系统',
      darkState.label === LABELS.dark &&
        (darkState.title ?? '').includes(LABELS.dark) &&
        (darkState.title ?? '').includes(LABELS.system),
      `label=${darkState.label} title=${darkState.title}`,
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
    runner.check(
      '跟随系统：文字标签是「跟随系统」，tooltip 说明下一次是浅色',
      backToSystem.label === LABELS.system &&
        (backToSystem.title ?? '').includes(LABELS.system) &&
        (backToSystem.title ?? '').includes(LABELS.light),
      `label=${backToSystem.label} title=${backToSystem.title}`,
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

    // ── E. 「唯一的家」在不同宽度下的形态 ──────────────────────────────────
    // The control is no longer in the top bar (so there is no ⋯ fallback to
    // check); what must hold is that the same section is usable everywhere:
    // the label is a word on a desktop window, the touch target stays 44px on a
    // phone, and neither width scrolls sideways.
    for (const [width, height, mobile, wantLabel] of [
      [1024, 768, false, true],
      [1280, 800, false, true],
      [390, 844, true, false],
    ]) {
      await page.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile,
      });
      await reloadConsole(page, base);
      const state = await page.evaluate(`(() => {
        const toggle = document.querySelector('.theme-toggle');
        const label = document.querySelector('.theme-toggle-label');
        const box = toggle?.getBoundingClientRect();
        return {
          hasToggle: Boolean(toggle),
          labelDisplay: label ? getComputedStyle(label).display : null,
          height: box ? Math.round(box.height) : 0,
          overflow: document.documentElement.scrollWidth <= window.innerWidth + 1,
        };
      })()`);
      runner.check(
        `${width} 宽：外观段里有主题控件，且${wantLabel ? '显示当前状态文字' : '收成 44px 触控图标（无文字）'}`,
        state.hasToggle &&
          (wantLabel
            ? state.labelDisplay !== 'none' && state.height >= 24
            : state.labelDisplay === 'none' && state.height >= 43.5),
        JSON.stringify(state),
      );
      runner.check(`${width} 宽：设置页不横向溢出`, state.overflow === true, JSON.stringify(state));
    }

    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1360,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    // ── F. 命令面板：用文字「主题」搜到 /theme 并执行 ──────────────────────
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1360,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    // The palette lives on the console, so this section starts there (not on the
    // settings page `reloadConsole` ends on).
    await page.send('Page.navigate', { url: `${base}/?mock=1` });
    await waitConsole(page);
    await page.evaluate(clickExpression('.composer textarea'));
    await page.evaluate(setterExpression('.composer textarea', '/主题'));
    const themeRow = await page.waitFor(
      `(() => {
        const el = document.querySelector('.composer-menu [data-id="cmd:theme"]');
        return el ? el.textContent : null;
      })()`,
      5000,
    );
    runner.check(
      '命令面板能用「主题」搜到 /theme',
      typeof themeRow === 'string' && themeRow.includes('/theme'),
      String(themeRow),
    );
    runner.check(
      '命中行的说明包含「主题」',
      typeof themeRow === 'string' && themeRow.includes('主题'),
      String(themeRow),
    );

    // Enter 是命令面板的主路径：第一项就是唯一的 /theme 命中行。
    await page.evaluate(`(() => {
      const el = document.querySelector('.composer textarea');
      if (!el) return false;
      el.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
      return true;
    })()`);
    // `/theme` = 「去设置的外观段」 now (AppLayout routes `nini:open-appearance`
    // to `openSettings('appearance')`). The three-way radio is one click further:
    // the control's own menu, opened by clicking it.
    const landed = await page.waitFor(
      `location.pathname === '/settings' && !!document.querySelector('[data-testid="settings-section-appearance"] .theme-toggle')`,
      8000,
    );
    runner.check('按 Enter 执行 /theme 跳到设置 → 外观（唯一的家）', Boolean(landed));
    // NOTE (T1099): `nini:open-appearance` is now consumed by `AppLayout` (it
    // navigates) instead of by `ThemeToggle` (it opened the radio menu), and the
    // settings page mounts a *fresh* toggle with the menu shut — so the three-way
    // menu currently has no UI entry; the button only cycles. The radio itself is
    // still the component's seam, so it is opened here through the same event a
    // caller would use; the missing entry is tracked as a card, not asserted away.
    await page.evaluate(`window.dispatchEvent(new CustomEvent('nini:open-appearance'))`);
    const appearanceOpen = await page.waitFor(`!!document.querySelector('.theme-menu')`, 5000);
    runner.check('`nini:open-appearance` 在设置页打开三态「外观」菜单', appearanceOpen);
    const choices = await page.evaluate(
      `[...document.querySelectorAll('.theme-menu [data-theme-choice]')]
        .map((el) => el.getAttribute('data-theme-choice'))`,
    );
    runner.check(
      '外观菜单有三个单选项（跟随系统 / 浅色 / 深色）',
      choices.length === 3 &&
        ['system', 'light', 'dark'].every((choice) => choices.includes(choice)),
      JSON.stringify(choices),
    );
    runner.check(
      '外观菜单标出当前项（跟随系统）',
      (await page.evaluate(
        `document.querySelector('.theme-menu [data-theme-choice="system"]')?.getAttribute('aria-checked')`,
      )) === 'true',
    );
    runner.check(
      '打开菜单后焦点落在当前选项（键盘可继续操作）',
      Boolean(
        await page.waitFor(
          `document.activeElement?.getAttribute('data-theme-choice') === 'system'`,
          2000,
        ),
      ),
    );

    await page.evaluate(clickExpression('.theme-menu [data-theme-choice="dark"]'));
    await sleep(150);
    const picked = await read();
    runner.check(
      '在「外观」菜单选深色 → 主题立即生效、写回 localStorage、按钮文字更新',
      picked.pref === 'dark' &&
        picked.theme === 'dark' &&
        picked.stored === 'dark' &&
        picked.label === LABELS.dark,
      JSON.stringify(picked),
    );
    runner.check('选完菜单自动关闭', await page.evaluate(`!document.querySelector('.theme-menu')`));

    // ── G. <1024（390 宽）：文字隐藏，保留 44px 图标按钮 ───────────────────
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await reloadConsole(page, base);
    const displaySmall = await page.evaluate(labelDisplayOf);
    const boxSmall = await page.evaluate(toggleBoxOf);
    const overflowSmall = await page.evaluate(overflowOf);
    runner.check(
      '390 宽：主题按钮是 44px 纯图标（文字隐藏）',
      displaySmall === 'none' && boxSmall.w >= 43.5 && boxSmall.h >= 43.5,
      `display=${displaySmall} box=${JSON.stringify(boxSmall)}`,
    );
    runner.check(
      '390 宽：设置页不产生横向溢出',
      overflowSmall.doc <= overflowSmall.inner + 1,
      JSON.stringify(overflowSmall),
    );

    // 手机上的「外观」菜单也必须完整落在视口内（它是 absolute 浮层，不是抽屉）。
    await page.evaluate(`window.dispatchEvent(new CustomEvent('nini:open-appearance'))`);
    const menuBox = await page.waitFor(
      `(() => {
        const el = document.querySelector('.theme-menu');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, inner: window.innerWidth };
      })()`,
      3000,
    );
    runner.check(
      '390 宽：外观菜单完整落在视口内',
      Boolean(menuBox) && menuBox.left >= 0 && menuBox.right <= menuBox.inner + 1,
      JSON.stringify(menuBox),
    );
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
