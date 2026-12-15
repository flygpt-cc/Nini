#!/usr/bin/env node
/**
 * Desktop mode entry end-to-end (real DOM, headless Chrome, no backend).
 *
 *   node apps/web/scripts/e2e-remote-entry.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-remote-entry.mjs
 *
 * Pins the redesign of `docs/DESKTOP-MODES.md`:
 *
 *   1. a **host window without a project** shows the inline picker (choose a
 *      folder / recent projects) and says 「未选择项目」 — no wizard, no console;
 *   2. a host window's top bar carries `本机 | 远程` with `本机` active;
 *   3. 「远程」 opens the remote sheet (two tabs, recent remotes) over the host
 *      window; 「在远程窗口打开」 invokes `nini_desktop_connect_remote` and
 *      closes the sheet — this window keeps its project and daemon;
 *   4. an empty URL is refused in place (no IPC, readable copy);
 *   5. a client window shows `远程` active and `本机` invokes
 *      `nini_desktop_show_host`; Esc closes the sheet;
 *   6. a plain browser gets no desktop-only control.
 *
 * The shell bootstrap is injected with `Page.addScriptToEvaluateOnNewDocument`
 * (before any page script), because `projectSelected` is read on first render.
 *
 * Screenshots: `apps/web/screenshots/desktop-host-empty.png`,
 * `desktop-mode-switch-host.png`, `desktop-remote-sheet-direct.png`,
 * `desktop-remote-sheet-relay-default.png`, `desktop-remote-sheet-relay.png`,
 * `desktop-mode-switch-client.png`.
 */

import { mkdir, writeFile } from 'node:fs/promises';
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
  makeMust,
  openPage,
  setterExpression,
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

const PROJECT = '/Users/example/nini';

/** One paired machine the shell's address book returns. */
const PAIRING = {
  id: 'pair_e2e0001',
  machineId: 'mac-mini-abc123',
  machine: 'mac-mini',
  relayUrl: 'wss://relay.example.com',
  code: 'ABCDE-FGHJK',
  clientToken: 'secret-token-1234',
  tokenHint: '••••1234',
  pairedAt: '2026-12-01T00:00:00Z',
  expiresAt: '2026-12-08T00:00:00Z',
  lastUsedAt: '2026-12-03T00:00:00Z',
  expired: false,
};

/** Recents the shell reports (`nini_desktop_recent`). */
const RECENTS = {
  projects: [
    { path: PROJECT, name: 'nini', opened_at: 1733200000 },
    { path: '/Users/example/demo/nini-app', name: 'nini-app', opened_at: 1733100000 },
  ],
  machines: [
    { machine: 'mac-mini', url: '', relay: 'wss://relay.example.com', opened_at: 1733200000 },
    { machine: 'studio.local', url: 'http://studio.local:4096', relay: '', opened_at: 1733100000 },
  ],
};

/**
 * The shell bootstrap + IPC spy, installed before the bundle runs.
 * `mode: 'host'` with no `projectSelected` = the first-launch empty state.
 */
function bootScript(mode, { project = PROJECT, projectSelected = true } = {}) {
  return `(() => {
  window.__NINI_DESKTOP__ = {
    shell: 'tauri',
    mode: ${JSON.stringify(mode)},
    port: 47821,
    workspace: 'default',
    project: ${JSON.stringify(project)},
    projectSelected: ${projectSelected ? 'true' : 'false'},
    machine: ${JSON.stringify(mode === 'client' ? 'mac-mini' : '')},
  };
  window.__desktopCalls = [];
  window.__desktopListeners = {};
  window.__TAURI__ = { core: { invoke: async (command, args) => {
    window.__desktopCalls.push({ command, args });
    if (command === 'nini_desktop_recent') return ${JSON.stringify(RECENTS)};
    if (command === 'nini_desktop_select_project') return { cancelled: false, path: ${JSON.stringify(PROJECT)} };
    if (command === 'nini_desktop_pairings') return ${JSON.stringify({ now: 1733200000, pairings: [PAIRING] })};
    if (command === 'nini_desktop_client_window') return { open: false, label: null, machine: null };
    if (command === 'nini_desktop_focus_client') return 'client-1';
    if (command === 'nini_desktop_open_client') return 'client-1';
    if (command === 'nini_desktop_connect_remote') return 'client-1';
    if (command === 'nini_desktop_show_host') return 'main';
    return null;
  } },
  event: { listen: async (name, handler) => { window.__desktopListeners[name] = handler; return () => {}; } } };
  return true;
})()`;
}

async function openWithBoot(cdp, url, source) {
  const page = await openPage(cdp, 'about:blank');
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source });
  await page.send('Page.navigate', { url });
  return page;
}

async function shot(page, file, clip) {
  const { data } = await page.send('Page.captureScreenshot', {
    format: 'png',
    ...(clip ? { clip: { ...clip, scale: 1 } } : {}),
  });
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}`);
}

const calls = (page) => page.evaluate(`window.__desktopCalls || []`);

const main = async () => {
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
  await mkdir(OUT, { recursive: true });

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = await startStaticServer({ port, distDir: DIST });
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);
  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 38;
  const runner = createRunner().expect(EXPECTED_CHECKS);
  let failingSession = null;

  try {
    // -------------------------------------------- 1. first launch, no project
    const empty = await openWithBoot(
      cdp,
      `${base}/?mode=host`,
      bootScript('host', { project: '', projectSelected: false }),
    );
    failingSession = empty.sessionId;
    await empty.send('Emulation.setDeviceMetricsOverride', {
      width: 1360,
      height: 900,
      deviceScaleFactor: 2,
      mobile: false,
    });
    const emptyMust = makeMust(runner, empty.waitFor);
    await emptyMust('空态出现（不渲染控制台）', `!!document.querySelector('.host-setup')`, 20000);
    await emptyMust(
      '空态有「选择项目目录…」',
      `document.querySelector('#host-setup-choose')?.textContent?.includes('选择项目目录') === true`,
    );
    await emptyMust(
      '顶栏说明「未选择项目」',
      `document.querySelector('.host-setup-noproject')?.textContent?.includes('未选择项目') === true`,
    );
    await emptyMust(
      '最近项目列出 recents 里的项目',
      `document.querySelectorAll('.host-setup-recent').length === 2`,
    );
    await emptyMust('空态没有控制台', `!document.querySelector('.chat-col')`);
    await shot(empty, path.join(OUT, 'desktop-host-empty.png'));

    // Choosing a recent project goes through the shell (which replaces the window).
    await empty.evaluate(clickExpression('.host-setup-recent'));
    await emptyMust(
      '点最近项目调用 nini_desktop_select_project',
      `(window.__desktopCalls || []).some((c) => c.command === 'nini_desktop_select_project')`,
    );
    const chooseCall = (await calls(empty)).find(
      (c) => c.command === 'nini_desktop_select_project',
    );
    runner.check(
      'select_project 带上项目路径',
      chooseCall?.args?.path === PROJECT,
      JSON.stringify(chooseCall?.args),
    );
    await empty.send('Page.close');

    // ------------------------------------------------ 2. host window, project
    const host = await openWithBoot(cdp, `${base}/?mock=1&mode=host`, bootScript('host'));
    failingSession = host.sessionId;
    await host.send('Emulation.setDeviceMetricsOverride', {
      width: 1360,
      height: 900,
      deviceScaleFactor: 2,
      mobile: false,
    });
    const hostMust = makeMust(runner, host.waitFor);
    await hostMust('host 控制台渲染', `!!document.querySelector('#mode-switch-host')`, 25000);
    const hostState = await host.evaluate(`(() => {
      const hostBtn = document.querySelector('#mode-switch-host');
      const remoteBtn = document.querySelector('#mode-switch-remote');
      return {
        hostText: hostBtn?.textContent,
        remoteText: remoteBtn?.textContent,
        hostActive: hostBtn?.getAttribute('aria-pressed'),
        remoteActive: remoteBtn?.getAttribute('aria-pressed'),
      };
    })()`);
    runner.check(
      '顶栏分段控件 本机 | 远程',
      hostState.hostText === '本机' && hostState.remoteText === '远程',
      JSON.stringify(hostState),
    );
    runner.check(
      'host 窗口 本机 active',
      hostState.hostActive === 'true' && hostState.remoteActive === 'false',
      JSON.stringify(hostState),
    );
    await shot(host, path.join(OUT, 'desktop-mode-switch-host.png'));

    // The window's minimum size must still fit the extra control (960px).
    await host.send('Emulation.setDeviceMetricsOverride', {
      width: 960,
      height: 600,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const narrow = await host.evaluate(`(() => {
      const bar = document.querySelector('.topbar');
      return { bar: bar.scrollWidth, view: bar.clientWidth, doc: document.documentElement.scrollWidth };
    })()`);
    runner.check(
      '960px 顶栏不溢出',
      narrow.bar <= narrow.view + 1 && narrow.doc <= 961,
      JSON.stringify(narrow),
    );
    await host.send('Emulation.setDeviceMetricsOverride', {
      width: 1360,
      height: 900,
      deviceScaleFactor: 2,
      mobile: false,
    });

    // ------------------------------------------------ 3. remote machines
    await host.evaluate(clickExpression('#mode-switch-remote'));
    await hostMust('「远程」打开远程机器面板', `!!document.querySelector('.machines-sheet')`, 5000);
    await hostMust(
      '机器面板依次列出：已配对 1 条 + 用配对码连接',
      `document.querySelectorAll('.machines-sheet .machine-row').length === 2
       && document.querySelector('.machines-sheet .machine-row')?.textContent?.includes('mac-mini') === true
       && document.querySelector('.machines-sheet .machine-row:last-child')?.classList.contains('is-connect') === true`,
    );
    await shot(host, path.join(OUT, 'remote-machines.png'));

    // A live pairing reopens/refocuses the client window with code + token.
    await host.evaluate(
      `document.querySelector('.machines-sheet .machine-row:not(.is-connect)').click()`,
    );
    await hostMust(
      '点已配对机器调用 nini_desktop_open_client（带 code + token）',
      `(window.__desktopCalls || []).some((c) => c.command === 'nini_desktop_open_client' && c.args?.clientToken === 'secret-token-1234' && c.args?.code === 'ABCDE-FGHJK')`,
    );
    await hostMust('打开后机器面板关闭', `!document.querySelector('.machines-sheet')`);

    // 「用配对码连接…」 is the only path to the existing pairing-code sheet.
    await host.evaluate(clickExpression('#mode-switch-remote'));
    await hostMust('重新打开机器面板', `!!document.querySelector('.machines-sheet')`, 5000);
    await host.evaluate(
      `document.querySelector('.machines-sheet .machine-row.is-connect').click()`,
    );
    await hostMust(
      '「用配对码连接…」打开远程 sheet',
      `!!document.querySelector('.remote-sheet')`,
      5000,
    );
    await hostMust('机器面板让位给远程 sheet', `!document.querySelector('.machines-sheet')`);
    await hostMust(
      'sheet 有直连 / 中继两个 tab',
      `document.querySelectorAll('.remote-sheet .mode-switch .mode-btn').length === 2`,
    );
    await hostMust(
      'sheet 列出最近远程',
      `document.querySelectorAll('.remote-recent-item').length === 2`,
    );
    await hostMust(
      '本机窗口没有被切换（仍是 host 角色）',
      `document.querySelector('.mode-switch-topbar')?.getAttribute('data-window-mode') === 'host'`,
    );
    await shot(host, path.join(OUT, 'desktop-remote-sheet-direct.png'));

    // A fresh relay tab starts from the shared default (no history yet).
    await host.evaluate(clickExpression('#remote-tab-relay'));
    await hostMust(
      '中继 tab 预填默认地址',
      `document.querySelector('input[name="remoteRelayUrl"]')?.value === 'wss://relay.flygpt.cc'`,
    );
    await shot(host, path.join(OUT, 'desktop-remote-sheet-relay-default.png'));
    await host.evaluate(clickExpression('#remote-tab-direct'));

    // Empty URL: refused in place, nothing invoked.
    await host.evaluate(setterExpression('input[name="remoteBaseUrl"]', ''));
    await host.evaluate(clickExpression('.remote-sheet button[type="submit"]'));
    await hostMust(
      '空 URL 就地报错',
      `(document.querySelector('.remote-sheet .connect-error')?.textContent || '').includes('URL')`,
    );
    const afterEmpty = (await calls(host)).filter(
      (c) => c.command === 'nini_desktop_connect_remote',
    );
    runner.check('空 URL 不发 IPC', afterEmpty.length === 0, String(afterEmpty.length));

    // Recent remote (first = relay) switches to the relay tab and fills it.
    await host.evaluate(`document.querySelectorAll('.remote-recent-item')[0].click()`);
    await hostMust(
      '点最近远程切到中继 tab 并填好 relay',
      `document.querySelector('.remote-sheet')?.getAttribute('data-tab') === 'relay'
       && document.querySelector('input[name="remoteRelayUrl"]')?.value === 'wss://relay.example.com'`,
    );
    await host.evaluate(setterExpression('input[name="remoteCode"]', 'ABCDE-FGHJK'));
    await shot(host, path.join(OUT, 'desktop-remote-sheet-relay.png'));

    // Esc closes.
    await host.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
    await hostMust('Esc 关闭 sheet', `!document.querySelector('.remote-sheet')`);

    // The tray's 「连接远程…」 arrives as `nini://remote-entry` on the host
    // window; the scrim closes the sheet.
    await host.evaluate(
      `window.__desktopListeners['nini://remote-entry'] && window.__desktopListeners['nini://remote-entry']({ payload: { source: 'tray' } })`,
    );
    await hostMust(
      '托盘「连接远程…」打开 sheet',
      `!!document.querySelector('.remote-sheet')`,
      5000,
    );
    await host.evaluate(clickExpression('.remote-sheet-scrim'));
    await hostMust('点遮罩关闭 sheet', `!document.querySelector('.remote-sheet')`);

    // Direct submit → the exact Rust payload, then the sheet closes.
    await host.evaluate(clickExpression('#mode-switch-remote'));
    await hostMust('重新打开机器面板', `!!document.querySelector('.machines-sheet')`);
    await host.evaluate(
      `document.querySelector('.machines-sheet .machine-row.is-connect').click()`,
    );
    await hostMust('重新打开 sheet', `!!document.querySelector('.remote-sheet')`);
    await host.evaluate(clickExpression('#remote-tab-direct'));
    await host.evaluate(
      setterExpression('input[name="remoteBaseUrl"]', 'http://mac-mini.local:4096'),
    );
    await host.evaluate(setterExpression('input[name="remoteToken"]', 'tok'));
    await host.evaluate(clickExpression('.remote-sheet button[type="submit"]'));
    await hostMust(
      '提交调用 nini_desktop_connect_remote',
      `(window.__desktopCalls || []).some((c) => c.command === 'nini_desktop_connect_remote')`,
    );
    const submitCall = (await calls(host)).find((c) => c.command === 'nini_desktop_connect_remote');
    runner.check(
      '提交内容 {remote:{url,token}}',
      JSON.stringify(submitCall?.args) ===
        JSON.stringify({ remote: { url: 'http://mac-mini.local:4096', token: 'tok' } }),
      JSON.stringify(submitCall?.args),
    );
    await hostMust('提交成功后 sheet 关闭', `!document.querySelector('.remote-sheet')`);
    await hostMust(
      'host 窗口仍在原角色（未原地切换）',
      `document.querySelector('.mode-switch-topbar')?.getAttribute('data-window-mode') === 'host'`,
    );
    await host.send('Page.close');

    // ------------------------------------------------------ 4. client window
    const client = await openWithBoot(cdp, `${base}/?mock=1&mode=client`, bootScript('client'));
    failingSession = client.sessionId;
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: 1360,
      height: 900,
      deviceScaleFactor: 2,
      mobile: false,
    });
    const clientMust = makeMust(runner, client.waitFor);
    await clientMust('client 控制台渲染', `!!document.querySelector('#mode-switch-host')`, 25000);
    const clientState = await client.evaluate(`(() => ({
      hostActive: document.querySelector('#mode-switch-host')?.getAttribute('aria-pressed'),
      remoteActive: document.querySelector('#mode-switch-remote')?.getAttribute('aria-pressed'),
    }))()`);
    runner.check(
      'client 窗口 远程 active',
      clientState.remoteActive === 'true' && clientState.hostActive === 'false',
      JSON.stringify(clientState),
    );
    await shot(client, path.join(OUT, 'desktop-mode-switch-client.png'));
    await client.evaluate(clickExpression('#mode-switch-host'));
    await clientMust(
      'client 点「本机」调用 nini_desktop_show_host',
      `(window.__desktopCalls || []).some((c) => c.command === 'nini_desktop_show_host')`,
    );
    await client.send('Page.close');

    // --------------------------------------------------------- 5. browser
    const browser = await openPage(cdp, `${base}/?mock=1&mode=host`);
    await browser.waitFor(`!!document.querySelector('#mode-badge')`, 25000);
    const browserHasSwitch = await browser.evaluate(
      `!!document.querySelector('#mode-switch-host') || !!document.querySelector('#mode-switch-remote')`,
    );
    runner.check('浏览器里没有桌面分段控件', browserHasSwitch === false);
    await browser.send('Page.close');

    await sleep(100);
    failingSession = null;
    const failed = runner.summary('desktop mode e2e');
    if (failed > 0) process.exitCode = 1;
  } catch (error) {
    if (failingSession) await captureFailure(cdp, failingSession);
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
