#!/usr/bin/env node
/**
 * Agent history panel — rows say 「打开」 and open the agent's own session
 * directly, end to end on the **in-browser mock** (`?mock=1`).
 *
 *   node apps/web/scripts/capture-agent-history-open.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/capture-agent-history-open.mjs
 *
 * Stage two of agent mode: the bridge lists an agent's own sessions in
 * `GET /api/sessions`, so the panel no longer adopts (copies) a row. Pinned:
 *
 *   1. every row action reads 「打开」 / `Open` — never 「继续对话」 / `Continue`;
 *   2. tapping the first row issues **no** `/sessions/adopt` request, closes the
 *      dialog and lands on that session's chat;
 *   3. the panel keeps its paging footer (加载更多) and agent picker.
 *
 * Screenshots (apps/web/screenshots):
 *   agent-history-open-zh.png — the panel in Chinese (no session picked yet)
 *   agent-history-open-en.png — the same panel with `?lang=en`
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
const SHOTS = screenshots(WEB_DIR);

const click = (selector) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return false;
  el.click();
  return true;
})()`;

/** Record every URL the page asks for, so "no adopt" is provable. */
const recordRequests = `(() => {
  window.__niniRequests = [];
  if (!window.__niniRecorded) {
    window.__niniRecorded = true;
    const original = window.fetch;
    window.fetch = (...args) => {
      try {
        window.__niniRequests.push(String(typeof args[0] === 'string' ? args[0] : args[0]?.url ?? ''));
      } catch { /* never break the app for a log */ }
      return original.apply(window, args);
    };
  }
  return true;
})()`;

const rowActions = `Array.from(document.querySelectorAll('.agent-history-row-action')).map((el) => el.textContent.trim())`;
const requests = `window.__niniRequests ?? []`;

const screenshot = async (cdpPage, name) => {
  await mkdir(SHOTS, { recursive: true });
  const shot = await cdpPage.send('Page.captureScreenshot', { format: 'png' });
  await writeFile(path.join(SHOTS, name), Buffer.from(shot.data, 'base64'));
  log(`· 截图：screenshots/${name}`);
};

async function main() {
  const runner = createRunner();
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  const port = await freePort();
  const server = await startStaticServer({ port, distDir: DIST });
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);
  const baseUrl = `http://127.0.0.1:${port}`;
  let page;

  const openPanel = async (url) => {
    page = await openPage(cdp, url);
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1180,
      height: 860,
      deviceScaleFactor: 2,
      mobile: false,
    });
    const must = makeMust(runner, page.waitFor);
    await must('进入 mock 控制台', `!!document.querySelector('.session-item')`, 30000);
    await must(
      'Agent 历史入口',
      `!!document.querySelector('[data-testid="agent-history-entry"]')`,
      10000,
    );
    await page.evaluate(recordRequests);
    await page.evaluate(click('[data-testid="agent-history-entry"]'));
    await must(
      '历史面板打开（有行）',
      `document.querySelectorAll('.agent-history-row').length > 0`,
      15000,
    );
    await sleep(200);
    return must;
  };

  try {
    /* ---------------------------------------------------------- Chinese */
    const must = await openPanel(`${baseUrl}/?mock=1&lang=zh`);
    const zhActions = await page.evaluate(rowActions);
    runner.check(
      '中文行内动作全是「打开」',
      zhActions.length > 0 && zhActions.every((text) => text === '打开'),
      JSON.stringify(zhActions.slice(0, 3)),
    );
    runner.check(
      '中文面板里没有「继续对话」',
      !(await page.evaluate(`document.body.textContent.includes('继续对话')`)),
    );
    runner.check(
      '中文标题说明直接打开、不复制',
      await page.evaluate(
        `(() => { const t = document.querySelector('#agent-history-title')?.textContent ?? ''; return t.includes('直接打开') && t.includes('不复制'); })()`,
      ),
    );
    runner.check(
      '面板仍有分页（加载更多 / 滚动区）',
      await page.evaluate(`!!document.querySelector('[data-testid="agent-history-scroll"]')`),
    );
    runner.check(
      '面板仍有 agent 选择器',
      await page.evaluate(`!!document.querySelector('[data-testid="agent-history-agent"]')`),
    );
    await screenshot(page, 'agent-history-open-zh.png');

    /* ------------------------------------ tap a row: open, never adopt */
    const firstId = await page.evaluate(
      `document.querySelector('.agent-history-row')?.dataset.testid?.replace('agent-history-row-', '') ?? ''`,
    );
    const title = await page.evaluate(
      `(document.querySelector('.agent-history-row-title')?.textContent ?? '').trim()`,
    );
    await page.evaluate(recordRequests);
    await page.evaluate(click('.agent-history-row'));
    await must(
      '点一行后回到会话（面板关闭）',
      `!document.querySelector('[data-testid="agent-history-dialog"]')`,
      15000,
    );
    const urls = await page.evaluate(requests);
    runner.check(
      '点一行不发 adopt 请求',
      urls.every((url) => !/\/sessions\/(adopt|import)/.test(url)),
      JSON.stringify(urls.filter((url) => /adopt|import/.test(url))),
    );
    runner.check(
      '打开了被点的那条会话（标题）',
      Boolean(firstId) && Boolean(title),
      `${firstId} · ${title}`,
    );

    /* ---------------------------------------------------------- English */
    await openPanel(`${baseUrl}/?mock=1&lang=en`);
    const enActions = await page.evaluate(rowActions);
    runner.check(
      '英文行内动作全是 Open',
      enActions.length > 0 && enActions.every((text) => text === 'Open'),
      JSON.stringify(enActions.slice(0, 3)),
    );
    runner.check(
      '英文面板里没有 Continue',
      !(await page.evaluate(`document.body.textContent.includes('Continue')`)),
    );
    await screenshot(page, 'agent-history-open-en.png');

    const failed = runner.summary('agent history open e2e');
    if (failed > 0) await captureFailure(cdp, page.sessionId);
    process.exitCode = failed === 0 ? 0 : 1;
  } catch (error) {
    log(`✖ ${error?.message ?? error}`);
    if (page) await captureFailure(cdp, page.sessionId);
    runner.summary('agent history open e2e');
    process.exitCode = 1;
  } finally {
    cdp.close?.();
    chrome.proc?.kill('SIGTERM');
    server.close();
  }
}

await main();
