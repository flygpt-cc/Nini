#!/usr/bin/env node
/**
 * Landing page at `/` + console under `/console` (T1345, CDP, no backend).
 *
 *   node apps/web/scripts/e2e-console-base.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-console-base.mjs
 *
 * Mirrors the production Caddy routing in the local static server:
 *   /, /home.html      -> dist/home.html          (landing page, no console JS)
 *   /console, /console/* -> dist/index.html       (SPA fallback, URL unchanged)
 *
 * What must hold:
 *   A. `/` is the landing page: H1/subtitle copy, 「进入控制台」→ `/console`,
 *      install → `/install.sh`, mock → `/console/?mock=1`, GitHub link;
 *   B. clicking 「进入控制台」 lands in the console under `/console/connect`
 *      (BrowserRouter basename `/console` turns `/connect` into `/console/connect`);
 *   C. direct hits on `/console`, `/console/connect`, `/console/settings`,
 *      `/console/insights` render the console at the same pathname (refresh works);
 *   D. an in-app navigation from `/console?mock=1` to settings stays under
 *      `/console/settings`.
 *
 * Exit code 0 only when every check passes.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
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
  stopChrome,
} from './lib/e2e-harness.mjs';
import { screenshots } from './screenshot-out.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const OUT = screenshots(WEB_DIR);

/** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
const EXPECTED_CHECKS = 15;
const runner = createRunner().expect(EXPECTED_CHECKS);

/** Production-like routing: `/` → home.html, `/console*` → console index.html. */
async function handleRequest(req, res, url) {
  const html = (file) =>
    readFile(path.join(DIST, file)).then((data) => {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-cache, must-revalidate',
      });
      res.end(data);
    });
  if (url.pathname === '/' || url.pathname === '/home.html') {
    await html('home.html');
    return true;
  }
  if (url.pathname === '/console' || url.pathname.startsWith('/console/')) {
    await html('index.html');
    return true;
  }
  return false;
}

async function shoot(page, name) {
  await mkdir(OUT, { recursive: true });
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${file}`);
}

const main = async () => {
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  const port = await freePort();
  const server = await startStaticServer({ port, distDir: DIST, handleRequest });
  const base = `http://127.0.0.1:${port}`;
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);
  let page;

  try {
    // ------------------------------------------------------------ A. HTTP
    const rootRes = await fetch(`${base}/`);
    const rootBody = await rootRes.text();
    runner.check(
      'GET / -> 200 landing page (home.html, not the console shell)',
      rootRes.status === 200 &&
        rootBody.includes('Agent 留在你的机器上') &&
        rootBody.includes('进入控制台') &&
        !rootBody.includes('Nini 控制台'),
    );

    const consoleRes = await fetch(`${base}/console`);
    const consoleBody = await consoleRes.text();
    runner.check(
      'GET /console -> 200 console shell (index.html referencing /assets/)',
      consoleRes.status === 200 &&
        consoleBody.includes('Nini 控制台') &&
        /\/assets\//.test(consoleBody),
    );

    const deepRes = await fetch(`${base}/console/settings`);
    const deepBody = await deepRes.text();
    runner.check(
      'GET /console/settings -> 200 console shell (SPA fallback)',
      deepRes.status === 200 && deepBody.includes('Nini 控制台'),
    );

    // ------------------------------------------------------ B. landing page
    page = await openPage(cdp, `${base}/`);
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1360,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const must = makeMust(runner, page.waitFor);

    await must(
      'landing: H1 carries the WEBSITE headline',
      `document.querySelector('h1')?.textContent?.includes('Agent 留在你的机器上') === true`,
    );
    await must(
      'landing: 「进入控制台」 CTA points at /console',
      `document.querySelector('.btn.primary[href="/console"]') !== null`,
    );
    await must(
      'landing: install CTA points at /install.sh',
      `document.querySelector('a[href="/install.sh"]') !== null`,
    );
    await must(
      'landing: GitHub repo link present',
      `document.querySelector('a[href="https://github.com/flygpt-cc/Nini"]') !== null`,
    );
    await must(
      'landing: mock entry points at /console/?mock=1',
      `document.querySelector('a[href="/console/?mock=1"]') !== null`,
    );
    await shoot(page, 'console-base-landing.png');

    // Click the hero CTA: no backend/mock configured -> App redirects to
    // /connect, which must become /console/connect under the basename.
    await page.evaluate(`document.querySelector('.btn.primary[href="/console"]').click()`);
    await must(
      'click 进入控制台 -> ConnectPage renders under basename',
      `!!document.querySelector('.connect-card')`,
      15000,
    );
    runner.check(
      'click 进入控制台 -> browser pathname is /console/connect',
      (await page.evaluate(`location.pathname`)) === '/console/connect',
    );

    // ------------------------------------------- C. direct deep-link hits
    await page.send('Page.navigate', {
      url: `${base}/console/settings?mock=1&tab=appearance`,
    });
    await must(
      'direct /console/settings -> settings page renders, pathname stays /console/settings',
      `location.pathname === '/console/settings' && !!document.querySelector('[data-testid="settings-page"]')`,
      20000,
    );

    await page.send('Page.navigate', { url: `${base}/console/insights?mock=1` });
    await must(
      'direct /console/insights -> insights page renders, pathname stays /console/insights',
      `location.pathname === '/console/insights' && !!document.querySelector('[data-testid="insights-page"]')`,
      20000,
    );

    // ------------------------------------------- D. mock chat + in-app nav
    await page.send('Page.navigate', { url: `${base}/console?mock=1` });
    await must(
      'direct /console?mock=1 -> chat console renders (topbar + session list)',
      `location.pathname === '/console' && !!document.querySelector('.topbar') && !!document.querySelector('.session-item')`,
      20000,
    );
    await must(
      'mock console shows the composer',
      `!!document.querySelector('.composer textarea')`,
      10000,
    );
    await sleep(200);
    await shoot(page, 'console-base-console.png');

    await page.evaluate(`document.querySelector('[data-testid="settings-open"]').click()`);
    await must(
      'in-app navigation to settings stays under /console/settings',
      `location.pathname === '/console/settings' && !!document.querySelector('[data-testid="settings-page"]')`,
      15000,
    );
  } catch (error) {
    log(`FAILED: ${error instanceof Error ? error.message : String(error)}`);
    if (page) await captureFailure(cdp, page.sessionId);
    process.exitCode = 1;
  } finally {
    if (chrome) await stopChrome(chrome);
    if (server) server.close();
  }

  const failed = runner.summary('t1345-console-base');
  if (failed > 0) process.exitCode = 1;
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
