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
 *   4. the ⋯ menu contains the right rows at each step — 4 rows at 900
 *      (主题/语言/切换机器/断开). 2026-12-07: 模型 moved out of the top bar and
 *      the ⋯ menu; it now lives in the composer's context bar;
 *   5. 「文件 / 终端」 live in the **chat head**, open the same panel state as
 *      `/files` / `/terminal`, and disappear with the empty state (no session);
 *   6. the model chip is under the composer (`.context-bar .model-trigger`), the
 *      chat head carries no project/agent/model line any more.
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

/** The session-scoped 「文件 / 终端」 tabs in the chat head. */
const CHAT_TABS = `(() => {
  const tabs = [...document.querySelectorAll('.chat-head .chat-panel-tab')];
  return {
    count: tabs.length,
    labels: tabs.map((el) => (el.textContent || '').trim()),
    pressed: tabs
      .filter((el) => el.getAttribute('aria-pressed') === 'true')
      .map((el) => (el.textContent || '').trim()),
  };
})()`;

/** Nothing panel-related may live in the bar (or its ⋯ menu). */
const NO_TOPBAR_PANEL = `(() => !document.querySelector('.topbar .panel-btn')
  && !document.querySelector('.topbar .chat-panel-tab')
  && !document.querySelector('.topbar .topbar-panel-btns')
  && !document.querySelector('.topbar .topbar-panel-toggle'))()`;

const OPEN_PANEL = `document.querySelector('.shell')?.dataset.panel ?? 'none'`;
const clickTab = (kind) =>
  `(() => { const el = document.querySelector('.chat-head .chat-panel-tab[data-panel-tab="${kind}"]');
    if (!el) return false; el.click(); return true; })()`;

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
    for (const selector of ['.topbar-settings', '.topbar-disconnect', '.pill-seq']) {
      runner.check(`1440：${selector} 可见`, Boolean(await page.evaluate(VISIBLE(selector))));
    }
    runner.check('1440：⋯ 不出现', (await page.evaluate(VISIBLE('.more-btn'))) === false);
    runner.check('1440：顶栏没有文件/终端入口', await page.evaluate(NO_TOPBAR_PANEL));

    // 2026-12-07: 项目/路径、agent、模型都在 composer 下方；头部只有标题+状态。
    const contextBar = await page.evaluate(`(() => {
      const bar = document.querySelector('.context-bar');
      const head = document.querySelector('.chat-head');
      return {
        bar: Boolean(bar),
        modelInBar: Boolean(bar && bar.querySelector('[data-context="model"]')),
        kinds: [...((bar && bar.querySelectorAll('[data-context]')) || [])].map(
          (el) => el.getAttribute('data-context'),
        ),
        headHasModel: Boolean(head && head.querySelector('.model-trigger')),
        headHasBadge: Boolean(head && head.querySelector('.agent-badge')),
        headHasLocation: Boolean(head && head.querySelector('[data-testid="chat-location"]')),
      };
    })()`);
    runner.check(
      '1440：模型/agent chip 在输入框下方',
      contextBar.bar &&
        contextBar.modelInBar &&
        contextBar.kinds.includes('agent') &&
        contextBar.kinds.includes('model'),
      JSON.stringify(contextBar),
    );
    runner.check(
      '1440：头部没有模型按钮 / agent 徽章 / 项目行',
      !contextBar.headHasModel && !contextBar.headHasBadge && !contextBar.headHasLocation,
      JSON.stringify(contextBar),
    );

    // 「文件 / 终端」在会话头部：两个分片，默认面板是文件 → 文件选中。
    const fullTabs = await page.evaluate(CHAT_TABS);
    runner.check(
      '1440：会话头部有 文件/终端 两个分片',
      fullTabs.count === 2 && fullTabs.labels.join('/') === '文件/终端',
      JSON.stringify(fullTabs),
    );
    runner.check(
      '1440：默认打开的「文件」为选中态',
      (await page.evaluate(OPEN_PANEL)) === 'files' && fullTabs.pressed.join('/') === '文件',
      JSON.stringify({ panel: await page.evaluate(OPEN_PANEL), pressed: fullTabs.pressed }),
    );
    await page.evaluate(clickTab('terminal'));
    await sleep(120);
    runner.check(
      '1440：点「终端」切到终端（同一 panel 状态）',
      (await page.evaluate(OPEN_PANEL)) === 'terminal' &&
        (await page.evaluate(CHAT_TABS)).pressed.join('/') === '终端',
      JSON.stringify(await page.evaluate(CHAT_TABS)),
    );
    await page.evaluate(clickTab('terminal'));
    await sleep(120);
    runner.check('1440：再点「终端」关闭面板', (await page.evaluate(OPEN_PANEL)) === 'none');
    await page.evaluate(clickTab('files'));
    await sleep(120);
    runner.check('1440：点「文件」重新打开面板', (await page.evaluate(OPEN_PANEL)) === 'files');

    // ---- 1100: seq + theme/lang folded away ------------------------------
    const mid = await measure(page, 1100, 800);
    runner.check('1100：顶栏高 48px', Math.round(mid.height) === 48, JSON.stringify(mid));
    runner.check('1100：顶栏不溢出', mid.scrollWidth <= mid.clientWidth + 1, JSON.stringify(mid));
    runner.check(
      '1100：可见按钮全部 nowrap 且高度 ≤32',
      mid.ok,
      JSON.stringify({ bad: mid.bad, wrapped: mid.wrapped }),
    );
    for (const selector of ['.topbar-disconnect']) {
      runner.check(`1100：${selector} 仍可见`, Boolean(await page.evaluate(VISIBLE(selector))));
    }
    runner.check('1100：顶栏没有文件/终端入口', await page.evaluate(NO_TOPBAR_PANEL));
    runner.check(
      '1100：会话头部分片仍在',
      (await page.evaluate(CHAT_TABS)).count === 2,
      JSON.stringify(await page.evaluate(CHAT_TABS)),
    );
    runner.check(
      '1100：设置入口还在条上',
      Boolean(await page.evaluate(VISIBLE('.topbar-settings'))) &&
        (await page.evaluate(VISIBLE('.topbar .lang-picker'))) === false,
    );
    runner.check('1100：seq 不在条上', (await page.evaluate(VISIBLE('.pill-seq'))) === false);
    await page.evaluate(clickExpression('.more-btn'));
    await page.waitFor(`!!document.querySelector('.more-menu')`, 3000);
    const midMenu = await page.evaluate(MENU_ROWS);
    await page.evaluate(`document.querySelector('.more-scrim')?.click()`);
    runner.check(
      '1100：⋯ 菜单只剩切换机器/断开（主题、语言在设置里）',
      midMenu.length === 2 && midMenu.every((row) => /切换机器|断开/.test(row)),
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
        (await page.evaluate(VISIBLE('.topbar .model-trigger'))) === false &&
        (await page.evaluate(VISIBLE('.topbar-disconnect'))) === false &&
        (await page.evaluate(NO_TOPBAR_PANEL)),
    );
    await page.evaluate(clickExpression('.more-btn'));
    await page.waitFor(`!!document.querySelector('.more-menu')`, 3000);
    const narrowMenu = await page.evaluate(MENU_ROWS);
    await page.evaluate(`document.querySelector('.more-scrim')?.click()`);
    runner.check(
      '900：⋯ 菜单只有 2 项（切换机器/断开）',
      narrowMenu.length === 2 &&
        ['切换机器', '断开'].every((label) => narrowMenu.some((row) => row.includes(label))) &&
        !narrowMenu.some((row) => /文件|终端|模型/.test(row)),
      JSON.stringify(narrowMenu),
    );
    runner.check(
      '900：会话头部分片仍在（窄屏位置不变）',
      (await page.evaluate(CHAT_TABS)).count === 2,
      JSON.stringify(await page.evaluate(CHAT_TABS)),
    );

    // ---- 900: the tabs open the sheet, then vanish with the empty state ---
    if ((await page.evaluate(OPEN_PANEL)) !== 'none') {
      await page.evaluate(clickTab('files'));
      await sleep(150);
    }
    await page.evaluate(clickTab('files'));
    await page.waitFor(`document.querySelector('.shell')?.dataset.panel === 'files'`, 3000);
    runner.check(
      '900：点会话头部「文件」打开面板（窄屏是底部 sheet）',
      (await page.evaluate(OPEN_PANEL)) === 'files' &&
        Boolean(await page.evaluate(VISIBLE('.right-panel'))),
    );
    await page.evaluate(`document.querySelector('.sheet-scrim')?.click()`);
    await page.waitFor(`document.querySelector('.shell')?.dataset.panel === 'none'`, 4000);

    // Delete every session → the empty console has no file/terminal context.
    for (let guard = 0; guard < 8; guard += 1) {
      const left = await page.evaluate(`document.querySelectorAll('.session-row').length`);
      if (left === 0) break;
      // The row's only entry is `⋯`; 删除 lives in its menu (2026-12-10).
      await page.evaluate(`document.querySelector('.session-row .session-dots')?.click() || null`);
      await page.waitFor(
        `!!document.querySelector('.session-row [data-testid^="session-delete-"]')`,
        4000,
      );
      await page.evaluate(
        `document.querySelector('.session-row [data-testid^="session-delete-"]').click()`,
      );
      await page.waitFor(
        `!!document.querySelector('[data-testid="session-delete-confirm"]')`,
        4000,
      );
      await page.evaluate(
        `document.querySelector('[data-testid="session-delete-confirm"]').click()`,
      );
      await page.waitFor(`document.querySelectorAll('.session-row').length < ${left}`, 6000);
    }
    const emptyTabs = await page.evaluate(CHAT_TABS);
    runner.check(
      '900：无会话（空态）时不再渲染 文件/终端',
      (await page.evaluate(`document.querySelectorAll('.session-row').length`)) === 0 &&
        emptyTabs.count === 0 &&
        Boolean(await page.evaluate(`!!document.querySelector('.chat > .empty')`)),
      JSON.stringify(emptyTabs),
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
