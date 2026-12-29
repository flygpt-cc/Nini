#!/usr/bin/env node
/**
 * Running-state emphasis in a real browser (design §4) — CDP, `?mock=1`.
 *
 *   node apps/web/scripts/e2e-running-motion.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-running-motion.mjs   # reuse dist/
 *
 * 用户反馈（2026-12-07）：「进行中的标记各端能通过动效和突出颜色，凸显出来吗」。
 * 源码层规格由 `scripts/running-motion.test.mjs` 钉住；这里证明**渲染出来的
 * computed style** 真的在呼吸，而且 reduced-motion 下只停动画、不退色：
 *
 *   A. mock 的 `ses_demo_fanout`（status=running，带一个还在跑的子代理）打开后，
 *      左下角悬浮标 `[data-testid="running-badge"][data-running="1"]` 的运行分段
 *      `●` 计算样式是 `run-breathe 1.2s` infinite，颜色 = `var(--accent)`；
 *      同时头部无 `.turn-status` / 无停止按钮，列表行无 `.dot`；
 *   A3. run 摘要行的 `.tool-run-active[data-state="running"]`（`⚙ 1 次工具调用 ·
 *      1 进行中`）同样带呼吸点，文字 = `var(--accent-text)` + 600；
 *   B. `⇉ 子代理` tail 行 `[data-state="subagent_running"][data-running="1"]`
 *      带同一个呼吸点，文字色 = `var(--accent-text)` + 600 字重（不是 done 的灰）；
 *   C. `prefers-reduced-motion: reduce`：`animationName` 变 `none`，但颜色与字重
 *      **不变**（不能退回和已完成一样）；
 *   D. 失败的会话（`ses_demo_auth` 的工具段）`.tool-run-failed` 仍然静态红
 *      （`animationName: none`）—— 动效只属于「进行中」；
 *   E. dark / light 两张截图（报告用）。
 *
 * Exit code 0 only when every check passes.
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

const RUNNING_SESSION = 'ses_demo_fanout';
const ERROR_SESSION = 'ses_demo_auth';

/** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
const EXPECTED_CHECKS = 11;
const runner = createRunner().expect(EXPECTED_CHECKS);

/** Resolved token colours, so the assertions never hard-code a hex. */
const TOKEN_PROBE = `(() => {
  const probe = document.createElement('span');
  document.body.appendChild(probe);
  const read = (name) => {
    probe.style.color = 'var(' + name + ')';
    return getComputedStyle(probe).color;
  };
  const out = {
    accent: read('--accent'),
    accentText: read('--accent-text'),
    err: read('--err'),
    muted: read('--text-muted'),
  };
  probe.remove();
  return out;
})()`;

/** Computed animation of one element's breathing dot, plus its text colours. */
const READ_MARK = (selector) => `(() => {
  const host = document.querySelector(${JSON.stringify(selector)});
  if (!host) return null;
  const dot = host.querySelector('.run-dot');
  const dotStyle = dot ? getComputedStyle(dot) : null;
  const hostStyle = getComputedStyle(host);
  return {
    hasDot: Boolean(dot),
    animationName: dotStyle?.animationName ?? null,
    animationDuration: dotStyle?.animationDuration ?? null,
    animationIterationCount: dotStyle?.animationIterationCount ?? null,
    dotColor: dotStyle?.color ?? null,
    color: hostStyle.color,
    fontWeight: hostStyle.fontWeight,
  };
})()`;

async function screenshot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${file}`);
}

async function openSession(page, id) {
  await page.evaluate(
    `document.querySelector('[data-session-id="${id}"] .session-item')?.click() ?? null`,
  );
  return await page.waitFor(
    `document.querySelector('.chat-title-row h2')?.textContent?.length > 0`,
    10000,
  );
}

let server;
let chrome;
let cdp;
let page;

try {
  await mkdir(OUT, { recursive: true });
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  const port = await freePort();
  server = await startStaticServer({ port, distDir: DIST });
  const webBase = `http://127.0.0.1:${port}`;

  chrome = await startChrome();
  cdp = await connectCdp(chrome.wsUrl);
  page = await openPage(cdp, 'about:blank');
  await page.send('Network.enable');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });

  // The mock console boots without a backend; the running session is seeded by
  // `src/lib/mock.ts` (status=running, subagent `review` still live).
  // localStorage is origin-scoped: land on the origin once before seeding it.
  await page.evaluate(`window.location.assign(${JSON.stringify(`${webBase}/connect`)}); true`);
  await page.waitFor(`location.origin === ${JSON.stringify(webBase)}`, 10000);
  await page.evaluate(`window.localStorage.setItem('nini.theme', 'dark'); true`);
  await page.evaluate(`window.location.assign(${JSON.stringify(`${webBase}/?mock=1`)}); true`);
  const connected = await page.waitFor(`document.querySelector('.pill-connected') !== null`, 15000);
  runner.check('mock 控制台连上', connected === true);
  await page.waitFor(
    `document.querySelector('[data-session-id="${RUNNING_SESSION}"]') !== null`,
    10000,
  );
  const opened = await openSession(page, RUNNING_SESSION);
  runner.check('打开运行中的会话', opened === true);

  const nav = await page.evaluate(`(() => {
    const row = document.querySelector('[data-session-id="${RUNNING_SESSION}"]');
    return {
      headTurnStatus: document.querySelector('.chat-head .turn-status') !== null,
      headStop: document.querySelector('.chat-head [data-chat-stop="1"]') !== null,
      rowDots: row ? row.querySelectorAll('.dot').length : -1,
    };
  })()`);
  runner.check(
    'A0. 运行中列表行无圆点、头部无回合标语 / 无停止按钮（T1382）',
    nav.headTurnStatus === false && nav.headStop === false && nav.rowDots === 0,
    JSON.stringify(nav),
  );

  const tokens = await page.evaluate(TOKEN_PROBE);

  // A. the live turn: the floating badge's running segment breathes.
  const badge = await page.evaluate(READ_MARK('[data-testid="running-badge"][data-running="1"]'));
  runner.check(
    'A. 悬浮标 data-running=1 + 运行分段呼吸点',
    badge !== null &&
      badge.hasDot === true &&
      badge.animationName === 'run-breathe' &&
      badge.animationDuration === '1.2s' &&
      badge.animationIterationCount === 'infinite',
    badge
      ? `dot=${badge.hasDot} ${badge.animationName} ${badge.animationDuration}`
      : 'missing badge',
  );
  runner.check(
    'A2. 呼吸点用 --accent（indigo），不是 done 的灰',
    badge !== null && badge.dotColor === tokens.accent && tokens.accent !== tokens.muted,
    badge ? `${badge.dotColor} vs accent ${tokens.accent} / muted ${tokens.muted}` : 'missing',
  );
  await screenshot(page, 'running-motion-dark.png');

  // A3. the run summary row: `⚙ N 次工具调用 · 1 进行中` is a running state.
  const runSummary = await page.evaluate(READ_MARK('.tool-run-active[data-state="running"]'));
  const runSummaryText = await page.evaluate(
    `document.querySelector('.tool-run-active[data-state="running"]')?.textContent?.trim() ?? null`,
  );
  runner.check(
    'A3. run 摘要行「N 进行中」带呼吸点 + brand 色',
    runSummary !== null &&
      runSummary.hasDot === true &&
      runSummary.animationName === 'run-breathe' &&
      runSummary.color === tokens.accentText &&
      runSummary.fontWeight === '600',
    runSummary ? `${runSummary.animationName} ${runSummary.color} "${runSummaryText}"` : 'missing',
  );

  // B. the subagent tail row: brand text while something is still running.
  const tail = await page.evaluate(READ_MARK('[data-state="subagent_running"][data-running="1"]'));
  runner.check(
    'B. ⇉ 子代理 tail 行（running>0）带呼吸点 + brand 字重',
    tail !== null &&
      tail.hasDot === true &&
      tail.animationName === 'run-breathe' &&
      tail.color === tokens.accentText &&
      tail.fontWeight === '600',
    tail ? `${tail.hasDot} ${tail.animationName} ${tail.color} ${tail.fontWeight}` : 'missing row',
  );
  const doneTail = await page.evaluate(`(() => {
    const row = [...document.querySelectorAll('.tail-label')].find(
      (el) => el.getAttribute('data-state') === 'subagent_running' && el.getAttribute('data-running') === '0',
    );
    if (!row) return 'absent';
    return { dots: row.querySelectorAll('.run-dot').length, color: getComputedStyle(row).color };
  })()`);
  const doneTailMuted =
    doneTail === 'absent' || (doneTail.dots === 0 && doneTail.color === tokens.muted);
  runner.check(
    'B2. 全完成的 tail 行不亮点、不呼吸（与 done 同色）',
    doneTailMuted,
    doneTail === 'absent' ? 'mock 无全完成行（不适用）' : JSON.stringify(doneTail),
  );

  // C. reduced motion: the breath stops, the colour and weight stay.
  await page.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  await sleep(300);
  const reducedBadge = await page.evaluate(READ_MARK('[data-testid="running-badge"]'));
  const reducedTail = await page.evaluate(
    READ_MARK('[data-state="subagent_running"][data-running="1"]'),
  );
  runner.check(
    'C. reduce → animation:none，颜色/字重不退',
    reducedBadge !== null &&
      reducedBadge.animationName === 'none' &&
      reducedBadge.dotColor === tokens.accent &&
      reducedTail !== null &&
      reducedTail.animationName === 'none' &&
      reducedTail.color === tokens.accentText &&
      reducedTail.fontWeight === '600',
    reducedBadge
      ? `${reducedBadge.animationName} ${reducedBadge.dotColor} / ${reducedTail?.animationName} ${reducedTail?.color}`
      : 'missing',
  );
  await page.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
  });

  // D. failures stay static red — motion belongs to "running" only.
  await openSession(page, ERROR_SESSION);
  const failed = await page.evaluate(`(() => {
    const el = document.querySelector('.tool-run-failed');
    if (!el) return null;
    const style = getComputedStyle(el);
    return { animationName: style.animationName, color: style.color };
  })()`);
  runner.check(
    'D. 失败段保持静态红（无动效）',
    failed !== null && failed.animationName === 'none' && failed.color === tokens.err,
    failed ? `${failed.animationName} ${failed.color}` : 'missing .tool-run-failed',
  );

  // E. light theme screenshot of the same running session.
  await page.evaluate(
    `window.localStorage.setItem('nini.theme', 'light'); window.location.reload(); true`,
  );
  await page.waitFor(`document.documentElement.dataset.theme === 'light'`, 10000);
  await page.waitFor(
    `document.querySelector('[data-session-id="${RUNNING_SESSION}"]') !== null`,
    10000,
  );
  await openSession(page, RUNNING_SESSION);
  await page.waitFor(
    `document.querySelector('[data-testid="running-badge"][data-running="1"]') !== null`,
    10000,
  );
  await screenshot(page, 'running-motion-light.png');
  const lightTokens = await page.evaluate(TOKEN_PROBE);
  const lightBadge = await page.evaluate(
    READ_MARK('[data-testid="running-badge"][data-running="1"]'),
  );
  runner.check(
    'E. 浅色主题同样呼吸，颜色跟 token 走',
    lightBadge !== null &&
      lightBadge.animationName === 'run-breathe' &&
      lightBadge.dotColor === lightTokens.accent,
    lightBadge ? `${lightBadge.animationName} ${lightBadge.dotColor}` : 'missing',
  );

  const failedChecks = runner.summary('E2E running motion');
  if (failedChecks > 0) await captureFailure(cdp, page.sessionId);
  process.exitCode = failedChecks === 0 ? 0 : 1;
} catch (error) {
  log(`FAIL  ${error instanceof Error ? error.stack : String(error)}`);
  if (cdp && page) await captureFailure(cdp, page.sessionId);
  process.exitCode = 1;
} finally {
  await stopChrome(chrome);
  if (server) await new Promise((resolve) => server.close(resolve));
}
