#!/usr/bin/env node
/**
 * `/consolelog` screenshots against a **real daemon + real model**.
 *
 *   CONSOLE_LOG_BASE=http://127.0.0.1:4799 \
 *   CONSOLE_LOG_TOKEN=$(cat /tmp/…/token) \
 *   CONSOLE_LOG_TITLE="consolelog prefix" \
 *   node apps/web/scripts/capture-console-log.mjs
 *
 * Outputs `apps/web/screenshots/`:
 *   console-log-live.png     — a running card with the last 200 chars of stream
 *   console-log-final.png    — finished cards, hit-rate badges, divergence + summary
 *   console-log-dragged.png  — the window after a header drag (clamped)
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWeb,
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
  stopChrome,
} from './lib/e2e-harness.mjs';
import { screenshots } from './screenshot-out.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const OUT = screenshots(WEB_DIR);

const BASE = process.env.CONSOLE_LOG_BASE;
const TOKEN = process.env.CONSOLE_LOG_TOKEN;
const TITLE = process.env.CONSOLE_LOG_TITLE ?? 'consolelog prefix';
const PROMPT =
  process.env.CONSOLE_LOG_PROMPT ??
  '请使用 read 工具读取 hello.txt，然后只回答第一行内容，不要做别的。';

if (!BASE || !TOKEN) {
  log('CONSOLE_LOG_BASE and CONSOLE_LOG_TOKEN are required');
  process.exit(2);
}

const runner = createRunner();

async function shot(cdp, sessionId, name) {
  const result = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(result.data, 'base64'));
  log(`· ${file}`);
}

async function connectDirect(page) {
  await page.waitFor(`!!document.querySelector('.mode-switch')`, 15000);
  await page.evaluate(setterExpression('input[name="baseUrl"]', BASE));
  await page.evaluate(setterExpression('input[name="token"]', TOKEN));
  await page.evaluate(clickExpression('button[type="submit"]'));
  const ok = await page.waitFor(`!!document.querySelector('.topbar')`, 25000);
  runner.check('connected to the real daemon', Boolean(ok));
  if (!ok) throw new Error('connect failed');
}

async function selectSession(page) {
  const ok = await page.waitFor(
    `[...document.querySelectorAll('.session-row')].some((row) => row.textContent.includes(${JSON.stringify(
      TITLE,
    )}))`,
    20000,
  );
  runner.check(`session 「${TITLE}」 is listed`, Boolean(ok));
  await page.evaluate(`(() => {
    const row = [...document.querySelectorAll('.session-row')].find((el) =>
      el.textContent.includes(${JSON.stringify(TITLE)}),
    );
    row?.querySelector('.session-item')?.click();
    return Boolean(row);
  })()`);
  const selected = await page.waitFor(
    `document.querySelector('.chat-head h2')?.textContent === ${JSON.stringify(TITLE)}`,
    20000,
  );
  runner.check('session selected', Boolean(selected));
}

async function openWindow(page) {
  await page.evaluate(setterExpression('.composer textarea', '/consolelog'));
  await page.evaluate(clickExpression('.composer-actions .btn.primary'));
  const open = await page.waitFor(
    `!!document.querySelector('[data-testid="console-log-window"]')`,
    15000,
  );
  runner.check('/consolelog opens the window without sending', Boolean(open));
  if (!open) throw new Error('window did not open');
  // History seeded from sqlite (the real daemon kept the earlier calls).
  const cards = await page.waitFor(
    `document.querySelectorAll('[data-testid="console-log-card"]').length >= 1`,
    15000,
  );
  runner.check('history cards are rendered', Boolean(cards));
}

async function main() {
  await mkdir(OUT, { recursive: true });
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
  const webPort = await freePort();
  const webBase = `http://127.0.0.1:${webPort}`;
  const staticServer = await startStaticServer({ port: webPort, distDir: DIST });
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);
  log(`· web ${webBase} · daemon ${BASE}`);
  try {
    const page = await openPage(cdp, `${webBase}/connect?lang=zh`);
    await connectDirect(page);
    await selectSession(page);
    await openWindow(page);

    // A second real turn, watched live through `console.call.started` + deltas.
    await page.evaluate(setterExpression('.composer textarea', PROMPT));
    await page.evaluate(clickExpression('.composer-actions .btn.primary'));
    const live = await page.waitFor(
      `(() => {
        const text = document.querySelector('[data-testid="console-log-live"]')?.textContent?.trim() || '';
        return text.length > 0 && !text.includes('生成中');
      })()`,
      30000,
    );
    runner.check('a running card streams part.delta text', Boolean(live));
    await shot(cdp, page.sessionId, 'console-log-live.png');

    const done = await page.waitFor(
      `document.querySelectorAll('[data-testid="console-log-card"]').length >= 1 &&
       !document.querySelector('[data-testid="console-log-live"]')`,
      60000,
    );
    runner.check('the card completes in place', Boolean(done));
    const badges = await page.evaluate(
      `[...document.querySelectorAll('[data-testid="console-log-rate"]')].map((el) => el.textContent)`,
    );
    runner.check(
      'hit-rate badges rendered',
      Array.isArray(badges) && badges.length > 0,
      String(badges),
    );
    await sleep(400);
    await shot(cdp, page.sessionId, 'console-log-final.png');

    // Drag by ~320/160 px through the header. React commits the new position
    // asynchronously, so pointerdown/move/up are split across JS turns.
    const before = await page.evaluate(`(() => {
      const win = document.querySelector('[data-testid="console-log-window"]');
      const head = document.querySelector('[data-testid="console-log-head"]');
      if (!win || !head) return null;
      const rect = win.getBoundingClientRect();
      head.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, button: 0, clientX: rect.x + 30, clientY: rect.y + 12,
      }));
      return { x: rect.x, y: rect.y };
    })()`);
    await sleep(120);
    await page.evaluate(`window.dispatchEvent(new PointerEvent('pointermove', {
      bubbles: true, clientX: ${before.x + 350}, clientY: ${before.y + 172},
    }))`);
    await sleep(200);
    await page.evaluate(`window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))`);
    const moved = await page.evaluate(`(() => {
      const win = document.querySelector('[data-testid="console-log-window"]');
      if (!win) return null;
      const rect = win.getBoundingClientRect();
      return Math.round(rect.x - ${before.x}) + ',' + Math.round(rect.y - ${before.y});
    })()`);
    runner.check(
      'header drag moves the window',
      typeof moved === 'string' && moved !== '0,0',
      moved,
    );
    await sleep(300);
    await shot(cdp, page.sessionId, 'console-log-dragged.png');
  } finally {
    await stopChrome(chrome);
    staticServer.close();
  }
  const failed = runner.summary('console-log capture');
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  log(`capture failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
