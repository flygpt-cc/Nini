#!/usr/bin/env node
/**
 * Top bar screenshots (real DOM, headless Chrome, no backend).
 *
 *   node apps/web/scripts/capture-topbar-shots.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/capture-topbar-shots.mjs
 *
 * The window is bootstrapped as a **client console on a relay** (the shape in
 * the user's report: `本机 | 远程`, `已连接`, `文件/终端`, `中继 · machine`),
 * so the merged identity chip and the responsive three-step bar are what get
 * captured — not a hand-made mock-up.
 *
 * Outputs `apps/web/screenshots/`:
 *   topbar-1440-dark.png / -light.png
 *   topbar-1100-dark.png / -light.png
 *   topbar-900-dark.png  / -light.png
 *   remote-machines.png
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWeb,
  clickExpression,
  connectCdp,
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

const PAIRINGS = [
  {
    id: 'pair_theme0001',
    machineId: 'mac-mini-home-abc123',
    machine: 'mac-mini-home',
    relayUrl: 'wss://relay.flygpt.cc',
    code: 'ABCDE-FGHJK',
    clientToken: 'secret-token-1234',
    tokenHint: '••••1234',
    pairedAt: '2026-12-01T00:00:00Z',
    expiresAt: '2026-12-10T00:00:00Z',
    lastUsedAt: '2026-12-03T10:20:00Z',
    expired: false,
  },
  {
    id: 'pair_theme0002',
    machineId: 'studio-def456',
    machine: 'studio',
    relayUrl: 'wss://relay.flygpt.cc',
    code: 'ZZZZZ-YYYYY',
    clientToken: 'other-token-9876',
    tokenHint: '••••9876',
    pairedAt: '2026-11-20T00:00:00Z',
    expiresAt: '2026-11-27T00:00:00Z',
    lastUsedAt: '2026-11-26T09:10:00Z',
    expired: true,
  },
];

/** Shell bootstrap + IPC stub, installed before any page script runs. */
function bootScript(theme) {
  return `(() => {
  try { localStorage.setItem('nini.theme', ${JSON.stringify(theme)}); } catch (error) {}
  window.__NINI_DESKTOP__ = {
    shell: 'tauri',
    mode: 'client',
    port: 47821,
    workspace: 'default',
    project: '/Users/example/nini',
    projectSelected: true,
    machine: 'leodemac-mini',
    connectionMode: 'relay',
    relayMachine: 'leodemac-mini',
  };
  window.__TAURI__ = {
    core: { invoke: async (command) => {
      if (command === 'nini_desktop_pairings') {
        return { now: 1733240000, pairings: ${JSON.stringify(PAIRINGS)} };
      }
      if (command === 'nini_desktop_client_window') {
        return { open: true, label: 'client-1', machine: 'leodemac-mini' };
      }
      if (command === 'nini_desktop_focus_client') return 'client-1';
      if (command === 'nini_desktop_open_client') return 'client-1';
      return null;
    } },
    event: { listen: async () => () => {} },
  };
  return true;
})()`;
}

async function openConsole(cdp, url, theme) {
  const page = await openPage(cdp, 'about:blank');
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: bootScript(theme) });
  await page.send('Page.navigate', { url });
  await page.waitFor(`!!document.querySelector('.topbar')`, 25000);
  await page.waitFor(`!!document.querySelector('.session-item')`, 15000);
  await sleep(350);
  return page;
}

async function shot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}`);
}

const SIZES = [
  { width: 1440, height: 900 },
  { width: 1100, height: 800 },
  { width: 900, height: 800 },
];

const main = async () => {
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
  await mkdir(OUT, { recursive: true });

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = await startStaticServer({ port, distDir: DIST });
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);

  try {
    for (const theme of ['dark', 'light']) {
      for (const size of SIZES) {
        const page = await openConsole(cdp, `${base}/?mock=1&mode=client`, theme);
        await page.send('Emulation.setDeviceMetricsOverride', {
          ...size,
          deviceScaleFactor: 2,
          mobile: false,
        });
        await sleep(300);
        const bar = await page.evaluate(`(() => {
          const el = document.querySelector('.topbar');
          return el ? { h: el.getBoundingClientRect().height, sw: el.scrollWidth, cw: el.clientWidth } : null;
        })()`);
        log(`· ${theme} ${size.width}px 顶栏：${JSON.stringify(bar)}`);
        await shot(page, `topbar-${size.width}-${theme}.png`);
        if (theme === 'dark' && size.width === 1440) {
          // Machine switcher (open window → pairings → pairing code).
          await page.evaluate(clickExpression('#mode-badge'));
          await page.waitFor(`!!document.querySelector('.machines-sheet')`, 5000);
          await sleep(200);
          await shot(page, 'remote-machines.png');
        }
        await page.send('Page.close');
      }
    }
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
