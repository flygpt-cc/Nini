#!/usr/bin/env node
/**
 * Composer border — real browser, four states, both themes (2026-12-08).
 *
 *   node apps/web/scripts/capture-composer-border.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/capture-composer-border.mjs
 *
 * 左侧竖线删除后，输入卡改用「一圈」1px 边框表达状态（focus 时再加 2px 外环
 * + 淡光晕，running 时光晕 2.4s 呼吸）。这里在真 build + headless Chrome 里
 * 依次把卡片推到四个状态，用 `getComputedStyle` 读真实像素值：
 *
 *   idle     → `border-color` = `--border`（浅 rgb(220,220,214) / 深 rgb(26,26,26)）
 *   focus    → `--indigo`（浅 rgb(75,75,224) / 深 rgb(91,91,245)），四边同时变，
 *              `box-shadow` 里出现 `0 0 0 2px` 外环 + 淡光晕
 *   has-text → 仍是 `--indigo`，但没有外环、不发光
 *   running  → 仍是 `--indigo`，静态外环 + `::before` 光晕 `animation-name` =
 *              `composer-edge-breathe`（2.4s，opacity only）
 *
 * 截图（`apps/web/screenshots/`）：
 *   composer-border-{idle,focus,has-text,running}.png       浅色
 *   composer-border-{idle,focus,has-text,running}-dark.png  深色
 *
 * 另外复核一次 `prefers-reduced-motion: reduce`：呼吸停掉、静态外环还在。
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWeb,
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

const WIDTH = 1360;
const HEIGHT = 900;

/** 两套主题下两个色值的真实 computed rgb（来自 index.css 的 token）。 */
const EXPECTED = {
  light: { border: 'rgb(220, 220, 214)', indigo: 'rgb(75, 75, 224)' },
  dark: { border: 'rgb(26, 26, 26)', indigo: 'rgb(91, 91, 245)' },
};

const runner = createRunner();

const READ = `(() => {
  const el = document.querySelector('.composer');
  if (!el) return null;
  const s = getComputedStyle(el);
  const before = getComputedStyle(el, '::before');
  return {
    state: el.dataset.state ?? null,
    theme: document.documentElement.dataset.theme ?? null,
    edges: [s.borderTopColor, s.borderRightColor, s.borderBottomColor, s.borderLeftColor],
    widths: [s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth],
    shadow: s.boxShadow,
    animation: before.animationName,
    duration: before.animationDuration,
    cardAnimation: s.animationName,
    transition: s.transitionProperty,
    rect: [el.getBoundingClientRect().width, el.getBoundingClientRect().height].map(
      (value) => Math.round(value * 100) / 100,
    ),
    hasRail: Boolean(document.querySelector('.composer-rail')),
  };
})()`;

const allEdges = (shot, colour) => shot.edges.every((edge) => edge === colour);
const ONE_PX = (shot) => shot.widths.every((width) => width === '1px');

async function loadTheme(page, base, theme) {
  await page.send('Page.navigate', { url: `${base}/?mock=1&lang=zh` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await page.evaluate(`localStorage.setItem('nini.theme', ${JSON.stringify(theme)})`);
  await page.send('Page.reload');
  const ready = await page.waitFor(
    `!!document.querySelector('.composer textarea') && !document.querySelector('.composer textarea').disabled`,
    25000,
  );
  if (!ready) throw new Error(`mock 控制台没起来（${theme}）`);
  await sleep(400);
}

/** Real mouse click at the textarea centre (a `.focus()` call would skip the DOM path). */
async function clickTextarea(page) {
  const point = await page.evaluate(`(() => {
    const el = document.querySelector('.composer textarea');
    const r = el.getBoundingClientRect();
    return { x: r.left + Math.min(r.width / 2, 120), y: r.top + r.height / 2 };
  })()`);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await page.send('Input.dispatchMouseEvent', {
      type,
      x: point.x,
      y: point.y,
      button: 'left',
      clickCount: 1,
    });
  }
}

/** Crop to the composer (+pad) at 2× so the 1px edge and the halo are visible. */
async function shootComposer(page, name, pad = 26) {
  const rect = await page.evaluate(`(() => {
    const r = document.querySelector('.composer').getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  })()`);
  const viewport = await page.evaluate(`({ w: innerWidth, h: innerHeight })`);
  const x = Math.max(0, Math.floor(rect.x - pad));
  const y = Math.max(0, Math.floor(rect.y - pad));
  const width = Math.min(viewport.w - x, Math.ceil(rect.width + pad * 2));
  const height = Math.min(viewport.h - y, Math.ceil(rect.height + pad * 2));
  const { data } = await page.send('Page.captureScreenshot', {
    format: 'png',
    clip: { x, y, width, height, scale: 2 },
  });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：screenshots/${name}（${width}×${height} @2x）`);
  return file;
}

/** Walk idle → focus → has-text → running once, on one theme. */
async function runStates(page, theme) {
  const suffix = theme === 'dark' ? '-dark' : '';
  const want = EXPECTED[theme];
  const shots = {};

  // --- idle ------------------------------------------------------------
  const idle = await page.evaluate(READ);
  runner.check(
    `${theme} idle：四边都是 1px --border`,
    Boolean(idle) && idle.state === 'idle' && ONE_PX(idle) && allEdges(idle, want.border),
    JSON.stringify({ state: idle?.state, edges: idle?.edges, widths: idle?.widths }),
  );
  runner.check(
    `${theme} idle：没有左侧竖线`,
    idle?.hasRail === false,
    JSON.stringify({ hasRail: idle?.hasRail }),
  );
  runner.check(
    `${theme} idle：无外环`,
    idle ? !idle.shadow.includes('0px 0px 0px 2px') : false,
    idle?.shadow,
  );
  shots.idle = await shootComposer(page, `composer-border-idle${suffix}.png`);

  // --- focus (real click) ----------------------------------------------
  await clickTextarea(page);
  const focused = await page.waitFor(
    `document.querySelector('.composer').dataset.state === 'focus'`,
    5000,
  );
  await sleep(320); // 160ms border + 200ms shadow settle
  const focus = await page.evaluate(READ);
  runner.check(
    `${theme} focus：四边同时变 --indigo（点输入框）`,
    Boolean(focused) && focus?.state === 'focus' && ONE_PX(focus) && allEdges(focus, want.indigo),
    JSON.stringify({ state: focus?.state, edges: focus?.edges }),
  );
  runner.check(
    `${theme} focus：box-shadow 含 0 0 0 2px 外环 + 淡光晕`,
    Boolean(focus) &&
      focus.shadow.includes('0px 0px 0px 2px') &&
      focus.shadow.includes('0px 0px 22px -8px'),
    focus?.shadow,
  );
  shots.focus = await shootComposer(page, `composer-border-focus${suffix}.png`);

  // --- has-text --------------------------------------------------------
  await page.evaluate(setterExpression('.composer textarea', '帮我看看这一圈边框和动效'));
  const typed = await page.waitFor(
    `document.querySelector('.composer').dataset.state === 'has-text'`,
    5000,
  );
  await sleep(320);
  const draft = await page.evaluate(READ);
  runner.check(
    `${theme} has-text：仍是 --indigo`,
    Boolean(typed) && draft?.state === 'has-text' && allEdges(draft, want.indigo),
    JSON.stringify({ state: draft?.state, edges: draft?.edges }),
  );
  runner.check(
    `${theme} has-text：聚焦期间外环 + 光晕仍在（打字不等于失焦）`,
    Boolean(draft) &&
      draft.shadow.includes('0px 0px 0px 2px') &&
      draft.shadow.includes('0px 0px 22px -8px') &&
      draft.animation === 'none',
    JSON.stringify({ shadow: draft?.shadow, animation: draft?.animation }),
  );
  shots['has-text'] = await shootComposer(page, `composer-border-has-text${suffix}.png`);

  // --- has-text 但失焦：只剩蓝边，没有环 --------------------------------
  await page.evaluate(`(() => {
    document.querySelector('.composer textarea').blur();
    return true;
  })()`);
  const blurred = await page.waitFor(
    `document.querySelector('.composer').dataset.state === 'has-text'`,
    5000,
  );
  await sleep(320); // 200ms 阴影过渡
  const draftBlurred = await page.evaluate(READ);
  runner.check(
    `${theme} has-text 失焦：仍是 --indigo 边框，但没有外环`,
    Boolean(blurred) &&
      draftBlurred?.state === 'has-text' &&
      allEdges(draftBlurred, want.indigo) &&
      !draftBlurred.shadow.includes('0px 0px 0px 2px'),
    JSON.stringify({ state: draftBlurred?.state, shadow: draftBlurred?.shadow }),
  );

  // --- running (mock: 置 data-state='running'，跳过真实回合；此处在失焦
  //     状态下推 running，专门证明环由 keyframe 自己保证) ----------------
  await page.evaluate(`(() => {
    document.querySelector('.composer').dataset.state = 'running';
    return true;
  })()`);
  await sleep(1200); // 落在 2.4s 呼吸的峰谷之间
  const running = await page.evaluate(READ);
  runner.check(
    `${theme} running：--indigo 边框恒定`,
    running?.state === 'running' && allEdges(running, want.indigo),
    JSON.stringify({ state: running?.state, edges: running?.edges }),
  );
  runner.check(
    `${theme} running：::before 光晕 2.4s 呼吸（opacity）+ 卡片环不丢`,
    running?.animation === 'composer-edge-breathe' &&
      running?.cardAnimation === 'none' &&
      running?.duration === '2.4s' &&
      running.shadow.includes('0px 0px 0px 2px') &&
      /0px 0px (22px -8px|26px -6px)/.test(running.shadow),
    JSON.stringify({ animation: running?.animation, shadow: running?.shadow }),
  );
  shots.running = await shootComposer(page, `composer-border-running${suffix}.png`);

  // --- 状态序列：border → indigo → indigo → indigo ----------------------
  runner.check(
    `${theme} 序列：border → indigo → indigo → indigo`,
    [idle, focus, draft, running].every(Boolean) &&
      idle.edges[0] === want.border &&
      focus.edges[0] === want.indigo &&
      draft.edges[0] === want.indigo &&
      running.edges[0] === want.indigo,
    JSON.stringify([idle?.edges[0], focus?.edges[0], draft?.edges[0], running?.edges[0]]),
  );

  // --- 无布局位移：四态卡片盒子完全一致（只动颜色 / 阴影） ----------------
  runner.check(
    `${theme} 四态卡片盒子不变（动效不引起布局移动）`,
    [idle, focus, draft, running].every(Boolean) &&
      [focus, draft, running].every(
        (shot) => shot.rect[0] === idle.rect[0] && shot.rect[1] === idle.rect[1],
      ),
    JSON.stringify([idle?.rect, focus?.rect, draft?.rect, running?.rect]),
  );

  // --- reduced motion ---------------------------------------------------
  await page.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  await sleep(150);
  const reduced = await page.evaluate(READ);
  runner.check(
    `${theme} reduced-motion：呼吸停掉，保留静态外环`,
    reduced?.animation === 'none' &&
      allEdges(reduced, want.indigo) &&
      reduced.shadow.includes('0px 0px 0px 2px'),
    JSON.stringify({ animation: reduced?.animation, shadow: reduced?.shadow }),
  );
  await page.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
  });

  return shots;
}

let server;
let chrome;
let cdp;

try {
  await mkdir(OUT, { recursive: true });
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  const port = await freePort();
  server = await startStaticServer({ port, distDir: DIST });
  const base = `http://127.0.0.1:${port}`;

  chrome = await startChrome();
  cdp = await connectCdp(chrome.wsUrl);
  const page = await openPage(cdp, 'about:blank');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: WIDTH,
    height: HEIGHT,
    deviceScaleFactor: 2,
    mobile: false,
  });

  for (const theme of ['light', 'dark']) {
    await loadTheme(page, base, theme);
    await runStates(page, theme);
  }

  const failed = runner.summary('composer border capture');
  if (failed > 0) process.exitCode = 1;
} catch (error) {
  process.exitCode = 1;
  log(`ERROR ${error?.stack ?? error}`);
} finally {
  if (chrome) await stopChrome(chrome);
  if (server) await new Promise((resolve) => server.close(resolve));
}
