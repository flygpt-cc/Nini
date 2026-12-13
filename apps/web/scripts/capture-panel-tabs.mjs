#!/usr/bin/env node
/**
 * Screenshots of the session-head 「文件 / 终端」 tabs (real DOM, headless Chrome, mock).
 *
 *   node apps/web/scripts/capture-panel-tabs.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/capture-panel-tabs.mjs
 *
 * The user report (2026-12-03) was that the two buttons had climbed into the
 * global top bar. These shots are the evidence they now live in the chat head:
 * one with the file panel open, one with the terminal open, at 1280 / 1100 / 390.
 *
 * Outputs `apps/web/screenshots/`:
 *   panel-tabs-1280.png / panel-tabs-terminal-1280.png
 *   panel-tabs-1100.png / panel-tabs-terminal-1100.png
 *   panel-tabs-390.png  / panel-tabs-terminal-390.png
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

/** Same shell bootstrap as the top-bar shots: a client console on a relay. */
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

const SIZES = [
  { width: 1280, height: 800, mobile: false },
  { width: 1100, height: 800, mobile: false },
  { width: 390, height: 844, mobile: true },
];

const tab = (kind) => `.chat-head .chat-panel-tab[data-panel-tab="${kind}"]`;
const panelOf = `document.querySelector('.shell')?.dataset.panel ?? 'none'`;

async function shot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}`);
}

/** Bring the requested panel up without toggling it off (default is files ≥1024). */
async function showPanel(page, kind) {
  const current = await page.evaluate(panelOf);
  if (current !== kind) await page.evaluate(clickExpression(tab(kind)));
  await page.waitFor(`${panelOf} === ${JSON.stringify(kind)}`, 4000);
  if (kind === 'terminal') await page.waitFor(`!!document.querySelector('.terminal-panel')`, 8000);
  await sleep(450);
}

const main = async () => {
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
  await mkdir(OUT, { recursive: true });

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = await startStaticServer({ port, distDir: DIST });
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);

  try {
    for (const size of SIZES) {
      const page = await openPage(cdp, 'about:blank');
      await page.send('Page.addScriptToEvaluateOnNewDocument', { source: BOOT });
      await page.send('Emulation.setDeviceMetricsOverride', {
        width: size.width,
        height: size.height,
        deviceScaleFactor: 2,
        mobile: size.mobile,
      });
      await page.send('Page.navigate', { url: `${base}/?mock=1&mode=client` });
      await page.waitFor(`!!document.querySelector('.chat-panel-tab')`, 25000);
      await sleep(500);

      await showPanel(page, 'files');
      await shot(page, `panel-tabs-${size.width}.png`);

      await showPanel(page, 'terminal');
      await shot(page, `panel-tabs-terminal-${size.width}.png`);

      await page.send('Page.close');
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
