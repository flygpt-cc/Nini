#!/usr/bin/env node
/**
 * Screenshot: a turn with several tool kinds and repeated auto-approvals.
 *
 *   NINI_E2E_ALLOW_HIGH_SWAP=1 node apps/web/scripts/capture-policy-summary.mjs
 *
 * Writes `apps/web/screenshots/policy-summary-web.png` — the folded summary
 * (one row per tool, `×N`, `… +N 类工具`) and the tool cards with real names.
 * Same fake service as the e2e, so the shot is the real console code path.
 */

import { rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWeb,
  clickExpression,
  connectCdp,
  freePort,
  log,
  openPage,
  setterExpression,
  sleep,
  startChrome,
  startStaticServer,
} from './lib/e2e-harness.mjs';

import { FakePolicyService, POLICY_TOKEN } from './e2e-policy-summary.mjs';
import { screenshots } from './screenshot-out.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const OUT = screenshots(WEB_DIR, 'policy-summary-web.png');

async function main() {
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const service = new FakePolicyService({
    // write ×2 runs first, then bash ×5 — the bar names the folded count while
    // the transcript shows two tool kinds.
    turnOneTools: ['write', 'write', 'bash', 'bash', 'bash', 'bash', 'bash'],
  });
  const staticServer = await startStaticServer({
    port,
    distDir: DIST,
    handleRequest: (req, res, url) => service.handle(req, res, url),
  });
  service.attachWebSocket(staticServer);
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);
  try {
    const page = await openPage(cdp, `${base}/connect`);
    await page.evaluate(setterExpression('input[name="baseUrl"]', ''));
    await page.evaluate(setterExpression('input[name="token"]', POLICY_TOKEN));
    await page.evaluate(clickExpression('button[type="submit"]'));
    await page.waitFor(`!!document.querySelector('.topbar')`, 20000);
    await page.evaluate(setterExpression('.composer textarea', '跑 5 段 bash，写两个文件'));
    await page.evaluate(clickExpression('.composer-actions .btn.primary'));
    await page.waitFor(`document.body.textContent.includes('第 1 回合完成。')`, 25000);
    await sleep(400);
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, page.sessionId);
    const { writeFile } = await import('node:fs/promises');
    await writeFile(OUT, Buffer.from(shot.data, 'base64'));
    log(`· screenshot: ${OUT}`);
  } finally {
    cdp.close();
    chrome.proc.kill('SIGKILL');
    await rm(chrome.userDataDir, { recursive: true, force: true }).catch(() => {});
    if (service.wss) await new Promise((resolve) => service.wss.close(resolve));
    await new Promise((resolve) => staticServer.close(resolve));
  }
}

await main();
