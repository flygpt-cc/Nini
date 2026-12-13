#!/usr/bin/env node
/**
 * 「添加 Agent」 screenshots (mock service, no daemon needed).
 *
 *   node apps/web/scripts/capture-agent-add.mjs
 *
 * Produces:
 *   apps/web/screenshots/agent-add-zh.png
 *   apps/web/screenshots/agent-add-en.png
 *
 * The flow is the same one a user takes: open the picker (「新建会话」 row in the
 * sidebar), click 「＋ 添加 Agent」, then assert the dialog carries both preset
 * cards and the WorkBuddy 「未登录」 badge + login link. `?mock=1` serves the
 * presets/POST/DELETE contract from `lib/mock.ts`; `?lang=` pins the language.
 */

import { mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWeb,
  clickExpression,
  connectCdp,
  freePort,
  log,
  makeMust,
  openPage,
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

const runner = {
  passed: 0,
  failed: 0,
  check(name, ok, detail) {
    if (ok) this.passed += 1;
    else this.failed += 1;
    log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `  — ${detail}` : ''}`);
    return ok;
  },
};

const WIDTH = 1360;
const HEIGHT = 900;

/** Capture one language: open the picker → add dialog → screenshot + facts. */
async function shoot(page, lang, label) {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: WIDTH,
    height: HEIGHT,
    deviceScaleFactor: 2,
    mobile: false,
  });
  const must = makeMust(runner, page.waitFor);
  await must(`${label}: 控制台渲染`, `!!document.querySelector('.topbar')`, 30000);

  // The picker lives in the 「新建会话」 creation row (a real click, no shortcut).
  await must(`${label}: 有新建会话入口`, `!!document.querySelector('[data-testid="session-new"]')`);
  await page.evaluate(clickExpression('[data-testid="session-new"]'));
  await must(
    `${label}: agent 下拉出现`,
    `!!document.querySelector('[data-testid="agent-select-trigger"]')`,
    10000,
  );
  await page.evaluate(clickExpression('[data-testid="agent-select-trigger"]'));
  await must(
    `${label}: 下拉带「添加 Agent」`,
    `!!document.querySelector('[data-testid="agent-menu-add"]')`,
  );
  await page.evaluate(clickExpression('[data-testid="agent-menu-add"]'));
  await must(
    `${label}: 弹窗打开`,
    `!!document.querySelector('[data-testid="agent-add-dialog"]')`,
    10000,
  );

  const cards = await page.evaluate(
    `document.querySelectorAll('[data-testid="agent-preset-card"]').length`,
  );
  runner.check(`${label}: 两张预设卡片`, cards === 2, `got ${cards}`);

  const workbuddy = await page.evaluate(`(() => {
    const card = document.querySelector('[data-testid="agent-preset-card"][data-preset="workbuddy"]');
    return card ? { text: card.textContent || '', available: card.dataset.available } : null;
  })()`);
  runner.check(
    `${label}: WorkBuddy 卡片字段`,
    Boolean(workbuddy && workbuddy.text.includes('WorkBuddy')),
    JSON.stringify(workbuddy),
  );

  const opencode = await page.evaluate(`(() => {
    const card = document.querySelector('[data-testid="agent-preset-card"][data-preset="opencode"]');
    return card ? { text: card.textContent || '' } : null;
  })()`);
  runner.check(
    `${label}: OpenCode 卡片字段`,
    Boolean(opencode && opencode.text.includes('OpenCode')),
    JSON.stringify(opencode),
  );

  const auth = await page.evaluate(`(() => {
    const badge = document.querySelector('[data-testid="agent-preset-auth"]');
    const link = document.querySelector('[data-testid="agent-preset-login"]');
    const opencodeCard = document.querySelector('[data-testid="agent-preset-card"][data-preset="opencode"]');
    return {
      badge: badge ? badge.textContent : null,
      href: link ? link.getAttribute('href') : null,
      target: link ? link.getAttribute('target') : null,
      rel: link ? link.getAttribute('rel') : null,
      opencodeBadge: Boolean(opencodeCard?.querySelector('[data-testid="agent-preset-auth"]')),
    };
  })()`);
  runner.check(
    `${label}: 未登录徽标`,
    Boolean(auth.badge && auth.badge.trim().length > 0),
    String(auth.badge),
  );
  runner.check(
    `${label}: 登录链接 _blank + noopener`,
    Boolean(
      auth.href?.startsWith('https://www.workbuddy.cn/login') &&
      auth.target === '_blank' &&
      (auth.rel || '').split(/\s+/).includes('noopener'),
    ),
    JSON.stringify(auth),
  );
  runner.check(`${label}: OpenCode 无未登录徽标`, auth.opencodeBadge === false);

  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, `agent-add-${lang}.png`);
  await writeFile(file, Buffer.from(data, 'base64'));
  const info = await stat(file);
  runner.check(`${label}: 截图已写出`, info.size > 10_000, `${info.size} bytes`);
  log(`· 截图：${path.relative(WEB_DIR, file)}`);
}

const main = async () => {
  await mkdir(OUT, { recursive: true });
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  const port = await freePort();
  const server = await startStaticServer({ port, distDir: DIST });
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);

  try {
    const base = `http://127.0.0.1:${port}`;
    const zh = await openPage(cdp, `${base}/?mock=1&lang=zh`);
    await shoot(zh, 'zh', '中文');

    const en = await openPage(cdp, `${base}/?mock=1&lang=en`);
    await shoot(en, 'en', 'English');
  } finally {
    cdp.close?.();
    await stopChrome(chrome);
    server.close();
  }

  log('');
  log(`capture-agent-add: ${runner.passed} passed, ${runner.failed} failed`);
  if (runner.failed > 0) process.exitCode = 1;
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
