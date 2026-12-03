#!/usr/bin/env node
/**
 * DOM assertion for the redesigned desktop top bar (headless Chrome, mock).
 *
 *   node apps/web/scripts/check-topbar-layout.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/check-topbar-layout.mjs
 *
 * Pins the three breakpoints and the "nothing wraps in the bar" rule:
 *
 *   1. `.topbar` is exactly 48px tall and does not overflow (scrollWidth);
 *   2. every **visible** top bar button has `white-space: nowrap` and
 *      `clientHeight <= 32` (the user's report: 本机/文件/终端 broke into two
 *      lines and pills were 28–40px tall);
 *   3. 1440 = everything, 1100 = seq/theme/lang folded away + ⋯,
 *      900 = identity + status dot + ⋯ only;
 *   4. the ⋯ menu contains the right rows at each step.
 *
 * Exit code 0 only when every check passes.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWeb,
  clickExpression,
  connectCdp,
  createRunner,
  freePort,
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

const BOOT = `(() => {
  try { localStorage.setItem('nini.theme', 'dark'); } catch (error) {}
  window.__NINI_DESKTOP__ = {
    shell: 'tauri', mode: 'client', port: 47821, workspace: 'default',
    project: '/Users/example/nini', projectSelected: true,
    machine: 'leodemac-mini', connectionMode: 'relay', relayMachine: 'leodemac-mini',
  };
  window.__TAURI__ = {
    core: { invoke: async (command) => {
      if (command === 'nini_desktop_pairings') return { now: 1733240000, pairings: [] };
      if (command === 'nini_desktop_client_window') return { open: false, label: null, machine: null };
      return null;
    } },
    event: { listen: async () => () => {} },
  };
  return true;
})()`;

/** Everything that must be true about any visible button in the bar. */
const BUTTONS = `(() => {
  const bar = document.querySelector('.topbar');
  if (!bar) return { ok: false, reason: 'no topbar' };
  const visible = (el) => {
    const style = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden'
      && Number(style.opacity) !== 0 && r.width > 0 && r.height > 0 && r.right > 0;
  };
  const bad = [...bar.querySelectorAll('button')]
    .filter(visible)
    .map((el) => {
      const style = getComputedStyle(el);
      return {
        label: (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 16),
        whiteSpace: style.whiteSpace,
        height: el.clientHeight,
      };
    })
    .filter((row) => row.whiteSpace !== 'nowrap' || row.height > 32);
  const wrapped = [...bar.querySelectorAll('*')]
    .filter((el) => visible(el) && (el.textContent || '').trim())
    .filter((el) => getComputedStyle(el).whiteSpace !== 'nowrap')
    .map((el) => (el.textContent || '').trim().slice(0, 16));
  const box = bar.getBoundingClientRect();
  return {
    ok: bad.length === 0 && wrapped.length === 0,
    bad,
    wrapped: [...new Set(wrapped)],
    height: box.height,
    scrollWidth: bar.scrollWidth,
    clientWidth: bar.clientWidth,
  };
})()`;

const VISIBLE = (selector) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return false;
  const style = getComputedStyle(el);
  const r = el.getBoundingClientRect();
  return style.display !== 'none' && style.visibility !== 'hidden' && r.width > 0 && r.height > 0;
})()`;

/** Visible rows of the open ⋯ menu, by label prefix. */
const MENU_ROWS = `(() => [...document.querySelectorAll('.more-menu .more-item')]
  .filter((el) => {
    const r = el.getBoundingClientRect();
    return getComputedStyle(el).display !== 'none' && r.width > 0 && r.height > 0;
  })
  .map((el) => (el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 20)))()`;

async function openConsole(cdp, url) {
  const page = await openPage(cdp, 'about:blank');
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: BOOT });
  await page.send('Page.navigate', { url });
  await page.waitFor(`!!document.querySelector('.topbar')`, 25000);
  await page.waitFor(`!!document.querySelector('.session-item')`, 15000);
  await sleep(250);
  return page;
}

async function measure(page, width, height = 800) {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(200);
  return await page.evaluate(BUTTONS);
}

const main = async () => {
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = await startStaticServer({ port, distDir: DIST });
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);
  const runner = createRunner();

  try {
    const page = await openConsole(cdp, `${base}/?mock=1&mode=client`);

    // ---- 1440: everything, all buttons nowrap and ≤32px tall -------------
    const full = await measure(page, 1440, 900);
    runner.check('1440：顶栏高 48px', Math.round(full.height) === 48, JSON.stringify(full));
    runner.check(
      '1440：顶栏不溢出',
      full.scrollWidth <= full.clientWidth + 1,
      JSON.stringify(full),
    );
    runner.check(
      '1440：可见按钮全部 nowrap 且高度 ≤32',
      full.ok,
      JSON.stringify({ bad: full.bad, wrapped: full.wrapped }),
    );
    for (const selector of [
      '.topbar-action-model',
      '.topbar-action-theme',
      '.topbar-action-lang',
      '.topbar-panel-toggle',
      '.topbar-disconnect',
      '.pill-seq',
    ]) {
      runner.check(`1440：${selector} 可见`, Boolean(await page.evaluate(VISIBLE(selector))));
    }
    runner.check('1440：⋯ 不出现', (await page.evaluate(VISIBLE('.more-btn'))) === false);

    // ---- 1100: seq + theme/lang folded away ------------------------------
    const mid = await measure(page, 1100, 800);
    runner.check('1100：顶栏高 48px', Math.round(mid.height) === 48, JSON.stringify(mid));
    runner.check('1100：顶栏不溢出', mid.scrollWidth <= mid.clientWidth + 1, JSON.stringify(mid));
    runner.check(
      '1100：可见按钮全部 nowrap 且高度 ≤32',
      mid.ok,
      JSON.stringify({ bad: mid.bad, wrapped: mid.wrapped }),
    );
    for (const selector of ['.topbar-action-model', '.topbar-panel-toggle', '.topbar-disconnect']) {
      runner.check(`1100：${selector} 仍可见`, Boolean(await page.evaluate(VISIBLE(selector))));
    }
    runner.check(
      '1100：主题/语言收进 ⋯',
      (await page.evaluate(VISIBLE('.topbar-action-theme'))) === false &&
        (await page.evaluate(VISIBLE('.topbar-action-lang'))) === false &&
        Boolean(await page.evaluate(VISIBLE('.more-btn'))),
    );
    runner.check('1100：seq 不在条上', (await page.evaluate(VISIBLE('.pill-seq'))) === false);
    await page.evaluate(clickExpression('.more-btn'));
    await page.waitFor(`!!document.querySelector('.more-menu')`, 3000);
    const midMenu = await page.evaluate(MENU_ROWS);
    await page.evaluate(`document.querySelector('.more-scrim')?.click()`);
    runner.check(
      '1100：⋯ 菜单只有主题/语言',
      midMenu.length === 2 && midMenu.every((row) => /主题|语言/.test(row)),
      JSON.stringify(midMenu),
    );

    // ---- 900: identity + dot + ⋯ only ------------------------------------
    const narrow = await measure(page, 900, 800);
    runner.check('900：顶栏高 48px', Math.round(narrow.height) === 48, JSON.stringify(narrow));
    runner.check(
      '900：顶栏不溢出',
      narrow.scrollWidth <= narrow.clientWidth + 1,
      JSON.stringify(narrow),
    );
    runner.check(
      '900：可见按钮全部 nowrap 且高度 ≤32',
      narrow.ok,
      JSON.stringify({ bad: narrow.bad, wrapped: narrow.wrapped }),
    );
    runner.check(
      '900：只留身份 + 状态点 + ⋯',
      Boolean(await page.evaluate(VISIBLE('.topbar-identity'))) &&
        Boolean(await page.evaluate(VISIBLE('.pill'))) &&
        Boolean(await page.evaluate(VISIBLE('.more-btn'))) &&
        (await page.evaluate(VISIBLE('.pill-label'))) === false &&
        (await page.evaluate(VISIBLE('.topbar-action-model'))) === false &&
        (await page.evaluate(VISIBLE('.topbar-panel-toggle'))) === false &&
        (await page.evaluate(VISIBLE('.topbar-disconnect'))) === false,
    );
    await page.evaluate(clickExpression('.more-btn'));
    await page.waitFor(`!!document.querySelector('.more-menu')`, 3000);
    const narrowMenu = await page.evaluate(MENU_ROWS);
    await page.evaluate(`document.querySelector('.more-scrim')?.click()`);
    runner.check(
      '900：⋯ 菜单有模型/主题/语言/文件/终端/切换机器/断开',
      ['模型', '主题', '语言', '文件', '终端', '切换机器', '断开'].every((label) =>
        narrowMenu.some((row) => row.includes(label)),
      ),
      JSON.stringify(narrowMenu),
    );

    const failed = runner.summary('topbar layout');
    if (failed > 0) process.exitCode = 1;
  } finally {
    cdp.close?.();
    await stopChrome(chrome);
    server.close();
  }
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
