#!/usr/bin/env node
/**
 * Composer anatomy / states end-to-end (CDP, mock mode, no backend).
 *
 *   node apps/web/scripts/e2e-composer.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-composer.mjs
 *
 * Pins the web half of `docs/brand/COMPOSER.md`:
 *
 *   1. idle  → one surface (raised-2), 1px `--border` closed edge, 22px radius,
 *      no left rail, label `输入`, dim outline send with `↵`, disabled;
 *   2. focus → the whole edge turns indigo + a 2px ring and a faint halo appear
 *      (box-shadow, no layout shift); no glow/ring on the textarea;
 *   3. draft → send fills brand with an ink `↵` and becomes clickable; the edge
 *      stays indigo and does *not* glow;
 *   4. send  → the filled slot becomes `■` (err) that aborts; send steps back;
 *      the hint says `esc 中断`; the halo breathes every 2.4s;
 *   5. abort → stop disappears, send returns;
 *   6. reduced motion → the running breath is off (static ring);
 *   7. English copy flips in place (placeholder / label / hint);
 *   8. 390px  → no horizontal overflow, 44px touch targets, short hint.
 *
 * Screenshots (`apps/web/screenshots/`): composer-{empty,focus,text,running}.png
 * (dark, 1360×900 @2x), composer-light-{empty,text}.png, composer-390.png.
 */

import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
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

const SHOOT_WIDTH = 1360;
const SHOOT_HEIGHT = 900;

const SEND = `[data-composer-send]`;
const STOP = `[data-composer-stop]`;

async function shoot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  await mkdir(OUT, { recursive: true });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：screenshots/${name}`);
  return file;
}

/** Crop to the composer (+pad) so the anatomy is readable at 1:1 zoom. */
async function shootComposer(page, name, pad = 14) {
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
    clip: { x, y, width, height, scale: 1 },
  });
  await mkdir(OUT, { recursive: true });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：screenshots/${name}（${width}×${height}）`);
  return file;
}

/**
 * Load the console with a pinned theme. `localStorage` only exists on a real
 * origin, so navigate first, write the choice, then reload into it.
 */
async function loadThemed(page, base, query, theme) {
  await page.send('Page.navigate', { url: `${base}/${query}` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await page.evaluate(`localStorage.setItem('nini.theme', ${JSON.stringify(theme)})`);
  await page.send('Page.reload', {});
  const ready = await page.waitFor(
    `!!document.querySelector('.composer textarea') && !document.querySelector('.composer textarea').disabled`,
    25000,
  );
  if (!ready) throw new Error('mock 控制台没起来（session 未选中）');
  await sleep(400);
}

/** Focus the textarea the way a click would, then let the 160ms edge settle. */
async function focusComposer(page) {
  await page.evaluate(`document.querySelector('.composer textarea').focus()`);
  await sleep(260);
}

const styleOf = (selector, prop) =>
  `getComputedStyle(document.querySelector(${JSON.stringify(selector)})).getPropertyValue(${JSON.stringify(prop)})`;

/** Same, but read off the `::after` box — that is where Send / Stop paint their fill
 *  since T832 (the 44px element box itself is transparent so the hit area can grow
 *  without the 32px circle growing with it). */
const styleOfAfter = (selector, prop) =>
  `getComputedStyle(document.querySelector(${JSON.stringify(selector)}), '::after').getPropertyValue(${JSON.stringify(prop)})`;

/** Read a property off the `::before` box — the running halo lives there. */
const styleOfBefore = (selector, prop) =>
  `getComputedStyle(document.querySelector(${JSON.stringify(selector)}), '::before').getPropertyValue(${JSON.stringify(prop)})`;

async function bootDark(page, base) {
  await loadThemed(page, base, '?mock=1&lang=zh', 'dark');
}

async function runStates({ runner, page }) {
  const { evaluate, waitFor } = page;
  const must = makeMust(runner, waitFor);

  // --- 1. idle, empty ----------------------------------------------------
  runner.check(
    '空态：data-state=idle',
    (await evaluate(`document.querySelector('.composer')?.dataset.state`)) === 'idle',
  );
  runner.check(
    '空态：composer 是带标签的 group',
    (await evaluate(`(() => {
    const el = document.querySelector('.composer');
    return el?.getAttribute('role') === 'group' && (el?.getAttribute('aria-label') || '').length > 0;
  })()`)) === true,
  );
  runner.check(
    '空态：没有左侧竖线（rail 已删）',
    (await evaluate(`!document.querySelector('.composer-rail')`)) === true,
  );
  runner.check(
    '空态：整圈边框是 1px --border（暗色 rgb(26, 26, 26)）',
    (await evaluate(`(() => {
      const s = getComputedStyle(document.querySelector('.composer'));
      return [s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth].join(',')
        === '1px,1px,1px,1px' && s.borderTopColor === 'rgb(26, 26, 26)';
    })()`)) === true,
    await evaluate(styleOf('.composer', 'border-top-color')),
  );
  runner.check(
    '空态：卡片顶部没有空行占位（输入区距上沿 ≤ 22px）',
    (await evaluate(`(() => {
      const card = document.querySelector('.composer').getBoundingClientRect();
      const box = document.querySelector('.composer textarea').getBoundingClientRect();
      return box.top - card.top <= 22;
    })()`)) === true,
  );
  runner.check(
    '空态：Send 是 dim 轮廓 + ↵ 且禁用',
    (await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(SEND)});
      return el?.dataset.tone === 'dim' && el.disabled === true && el.textContent.trim() === '↵';
    })()`)) === true,
  );
  runner.check(
    '空态：Send 是 32px 圆形 / 44 命中区（盒是热区，圆由 ::after 画）',
    (await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(SEND)});
      const r = el.getBoundingClientRect();
      const ring = getComputedStyle(el, '::after');
      return Math.round(r.width) === 44 && Math.round(r.height) === 44 &&
        getComputedStyle(el).borderRadius === '8px' &&
        ring.width === '32px' && ring.height === '32px' &&
        ring.borderRadius === '50%';
    })()`)) === true,
    await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(SEND)});
      const r = el.getBoundingClientRect();
      const ring = getComputedStyle(el, '::after');
      return JSON.stringify({ box: [r.width, r.height], radius: getComputedStyle(el).borderRadius, ring: [ring.width, ring.height, ring.borderRadius] });
    })()`),
  );
  runner.check(
    '空态：Send aria-label = 发送',
    (await evaluate(
      `document.querySelector(${JSON.stringify(SEND)})?.getAttribute('aria-label')`,
    )) === '发送',
  );
  runner.check(
    '空态：输入框有可读标签',
    (await evaluate(`document.querySelector('.composer textarea')?.getAttribute('aria-label')`)) ===
      '输入消息',
  );
  runner.check(
    '空态：常驻提示行已删除（不留空行）',
    (await evaluate(`!document.querySelector('.composer-hint') &&
      !document.querySelector('.composer-label') &&
      !document.querySelector('[data-composer-hint]')`)) === true,
  );
  runner.check(
    '空态：placeholder 缩短为「问点什么…」',
    (await evaluate(`document.querySelector('.composer textarea')?.placeholder`)) === '问点什么…',
  );
  runner.check(
    '空态：表面是 raised-2 / 四边 1px 描边 / 22px 圆角',
    (await evaluate(`(() => {
      const el = document.querySelector('.composer');
      const s = getComputedStyle(el);
      return {
        bg: s.backgroundColor,
        top: s.borderTopWidth + ' ' + s.borderTopColor,
        bottom: s.borderBottomWidth + ' ' + s.borderBottomColor,
        left: s.borderLeftWidth,
        right: s.borderRightWidth,
        radius: s.borderTopLeftRadius,
      };
    })()`)) &&
      (await evaluate(`(() => {
        const s = getComputedStyle(document.querySelector('.composer'));
        return s.backgroundColor === 'rgb(16, 16, 16)' &&
          s.borderTopWidth === '1px' && s.borderBottomWidth === '1px' &&
          s.borderLeftWidth === '1px' && s.borderRightWidth === '1px' &&
          s.borderTopLeftRadius === '22px';
      })()`)) === true,
  );
  await shootComposer(page, 'composer-empty.png');

  // --- 2. focus ----------------------------------------------------------
  await focusComposer(page);
  await must(
    '聚焦：整圈边框变 brand（四边同时）',
    `(() => {
      const s = getComputedStyle(document.querySelector('.composer'));
      return [s.borderTopColor, s.borderRightColor, s.borderBottomColor, s.borderLeftColor]
        .every((c) => c === 'rgb(91, 91, 245)');
    })()`,
    3000,
  );
  runner.check(
    '聚焦：外环 0 0 0 2px + 淡光晕出现（不只靠颜色）',
    (await evaluate(`getComputedStyle(document.querySelector('.composer')).boxShadow`)).includes(
      '0px 0px 0px 2px',
    ),
  );
  runner.check(
    '聚焦：输入框没有 glow / 描边',
    (await evaluate(`(() => {
      const s = getComputedStyle(document.querySelector('.composer textarea'));
      return s.boxShadow === 'none' && s.borderTopWidth === '0px';
    })()`)) === true,
  );
  await shootComposer(page, 'composer-focus.png');

  // --- 3. has text -------------------------------------------------------
  await evaluate(setterExpression('.composer textarea', '帮我看一下这个项目的输入区'));
  await must(
    '有文字：Send 变实心 + ink ↵',
    `(() => {
      const el = document.querySelector(${JSON.stringify(SEND)});
      return el.dataset.tone === 'filled' && el.disabled === false &&
        el.textContent.trim() === '↵';
    })()`,
    5000,
  );
  // The fill animates (120ms), so wait for the end state instead of racing it.
  runner.check(
    '有文字：Send 背景是 brand',
    Boolean(
      await page.waitFor(
        `${styleOfAfter(`.composer-actions ${SEND}`, 'background-color')} === 'rgb(91, 91, 245)'`,
        4000,
      ),
    ),
    await evaluate(styleOfAfter(`.composer-actions ${SEND}`, 'background-color')),
  );
  runner.check(
    '有文字：边框保持 brand，且聚焦期间外环仍在（打字不等于失焦）',
    Boolean(
      await page.waitFor(
        `${styleOf('.composer', 'border-top-color')} === 'rgb(91, 91, 245)'`,
        3000,
      ),
    ) &&
      (await evaluate(`getComputedStyle(document.querySelector('.composer')).boxShadow`)).includes(
        '0px 0px 0px 2px',
      ),
  );
  await shootComposer(page, 'composer-text.png');

  // --- 4. running → stop -------------------------------------------------
  await evaluate(clickExpression(`.composer-actions ${SEND}`));
  await must('发送后出现 stop（■）', `!!document.querySelector(${JSON.stringify(STOP)})`, 10000);
  await must(
    '运行中：■ 方块 + aria-label 停止',
    `(() => {
      const el = document.querySelector(${JSON.stringify(STOP)});
      return el.dataset.tone === 'stop' && el.textContent.trim() === '■' &&
        el.getAttribute('aria-label') === '停止';
    })()`,
    5000,
  );
  runner.check(
    '运行中：■ 背景是 err',
    Boolean(
      await page.waitFor(
        `${styleOfAfter(`.composer-actions ${STOP}`, 'background-color')} === 'rgb(194, 91, 91)'`,
        4000,
      ),
    ),
    await evaluate(styleOfAfter(`.composer-actions ${STOP}`, 'background-color')),
  );
  runner.check(
    '运行中：Send 退回 dim（不再占实心位）',
    (await evaluate(`document.querySelector(${JSON.stringify(SEND)})?.dataset.tone`)) === 'dim',
  );
  runner.check(
    '运行中：esc 中断 贴在 Stop 旁',
    (await evaluate(`document.querySelector('[data-composer-stop-hint]')?.innerText.trim()`)) ===
      'esc 中断',
  );
  runner.check(
    '运行中：::before 光晕在呼吸（composer-edge-breathe, 2.4s，只动 opacity）',
    (await evaluate(styleOfBefore('.composer', 'animation-name'))) === 'composer-edge-breathe' &&
      (await evaluate(styleOfBefore('.composer', 'animation-duration'))) === '2.4s' &&
      (await evaluate(styleOf('.composer', 'animation-name'))) === 'none',
  );
  await shootComposer(page, 'composer-running.png');

  // --- 5. reduced motion: pulse frozen ----------------------------------
  await page.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  await sleep(120);
  runner.check(
    '减少动效：呼吸停掉，保留静态蓝边框 + 静态外环',
    (await evaluate(`(() => {
      const el = document.querySelector('.composer');
      const s = getComputedStyle(el);
      const before = getComputedStyle(el, '::before');
      return s.animationName === 'none' &&
        before.animationName === 'none' &&
        s.borderTopColor === 'rgb(91, 91, 245)' &&
        s.boxShadow.includes('0px 0px 0px 2px');
    })()`)) === true,
    JSON.stringify({
      animation: await evaluate(styleOf('.composer', 'animation-name')),
      shadow: await evaluate(styleOf('.composer', 'box-shadow')),
    }),
  );
  await page.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
  });

  // --- 6. abort clears the stop slot ------------------------------------
  await evaluate(clickExpression(STOP));
  await must('中断后 stop 消失', `!document.querySelector(${JSON.stringify(STOP)})`, 10000);
  await must(
    '中断后回到 idle 且 Send 回到 dim',
    `document.querySelector('.composer')?.dataset.state !== 'running' &&
     document.querySelector(${JSON.stringify(SEND)})?.dataset.tone === 'dim'`,
    10000,
  );
}

async function runLight({ runner, cdp, base }) {
  const page = await openPage(cdp, 'about:blank');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: SHOOT_WIDTH,
    height: SHOOT_HEIGHT,
    deviceScaleFactor: 2,
    mobile: false,
  });
  await loadThemed(page, base, '?mock=1&lang=zh', 'light');

  runner.check(
    '浅色：表面是纸白（raised-2）',
    (await page.evaluate(styleOf('.composer', 'background-color'))) === 'rgb(250, 250, 248)',
  );
  await shootComposer(page, 'composer-light-empty.png');

  await focusComposer(page);
  await page.evaluate(setterExpression('.composer textarea', '浅色主题下的输入区'));
  runner.check(
    '浅色：有文字仍是 brand 实心（indigo 换色不换结构）',
    Boolean(
      await page.waitFor(
        `${styleOfAfter(`.composer-actions ${SEND}`, 'background-color')} === 'rgb(75, 75, 224)'`,
        4000,
      ),
    ),
    await page.evaluate(styleOfAfter(`.composer-actions ${SEND}`, 'background-color')),
  );
  await shootComposer(page, 'composer-light-text.png');
}

async function runNarrow({ runner, cdp, base }) {
  const page = await openPage(cdp, 'about:blank');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true,
  });
  await loadThemed(page, base, '?mock=1&lang=zh', 'dark');
  await page.evaluate(setterExpression('.composer textarea', '390 宽度的输入区'));
  await sleep(160);

  const metrics = await page.evaluate(`(() => {
    const doc = document.documentElement;
    const composer = document.querySelector('.composer');
    const send = document.querySelector(${JSON.stringify(SEND)});
    const r = send.getBoundingClientRect();
    return {
      docOverflow: doc.scrollWidth - doc.clientWidth,
      composerOverflow: composer.scrollWidth - composer.clientWidth,
      sendW: Math.round(r.width),
      sendH: Math.round(r.height),
      hint: Boolean(document.querySelector('.composer-hint')),
      steerHint: Boolean(document.querySelector('[data-composer-steer-hint]')),
    };
  })()`);
  runner.check(
    '390：整页与输入区都不横向溢出',
    metrics.docOverflow <= 1 && metrics.composerOverflow <= 1,
    JSON.stringify(metrics),
  );
  runner.check(
    '390：Send 是 44px 触控目标',
    metrics.sendW >= 44 && metrics.sendH >= 44,
    JSON.stringify(metrics),
  );
  runner.check(
    '390：不再有常驻提示行，未运行时也没有插话提示',
    metrics.hint === false && metrics.steerHint === false,
    JSON.stringify(metrics),
  );
  // 160ms 的边框过渡可能还没走完，等终态而不是抢跑读中间值。
  const narrowBrand = await page.waitFor(
    `(() => {
      const s = getComputedStyle(document.querySelector('.composer'));
      return [s.borderTopColor, s.borderRightColor, s.borderBottomColor, s.borderLeftColor]
        .every((c) => c === 'rgb(91, 91, 245)');
    })()`,
    3000,
  );
  runner.check(
    '390：有文字时整圈边框变 brand（不只靠底边）',
    narrowBrand === true,
    await page.evaluate(styleOf('.composer', 'border-top-color')),
  );
  await shoot(page, 'composer-390.png');
}

async function runEnglish({ runner, cdp, base }) {
  const page = await openPage(cdp, 'about:blank');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: SHOOT_WIDTH,
    height: SHOOT_HEIGHT,
    deviceScaleFactor: 2,
    mobile: false,
  });
  await loadThemed(page, base, '?mock=1&lang=en', 'dark');
  const copy = await page.evaluate(`(() => ({
    hint: Boolean(document.querySelector('.composer-hint')),
    label: Boolean(document.querySelector('.composer-label')),
    placeholder: document.querySelector('.composer textarea')?.placeholder,
    aria: document.querySelector('.composer')?.getAttribute('aria-label'),
    send: document.querySelector(${JSON.stringify(SEND)})?.getAttribute('aria-label'),
  }))()`);
  runner.check(
    '英文：placeholder / aria 全部切换，常驻提示行仍然不存在',
    copy.hint === false &&
      copy.label === false &&
      copy.placeholder === 'Ask anything…' &&
      copy.aria === 'Composer' &&
      copy.send === 'Send',
    JSON.stringify(copy),
  );
}

async function main() {
  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 34;
  const runner = createRunner().expect(EXPECTED_CHECKS);
  const state = { staticServer: null, chrome: null, cdp: null };

  const cleanup = async () => {
    try {
      state.cdp?.close();
    } catch {
      /* ignore */
    }
    if (state.chrome) {
      state.chrome.proc.kill('SIGKILL');
      await rm(state.chrome.userDataDir, { recursive: true, force: true }).catch(() => {});
    }
    if (state.staticServer) await new Promise((resolve) => state.staticServer.close(resolve));
  };

  try {
    if (!process.env.E2E_SKIP_BUILD) buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
    if (!existsSync(path.join(DIST, 'index.html'))) {
      throw new Error('apps/web/dist 不存在，先跑 pnpm -C apps/web build');
    }
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    state.staticServer = await startStaticServer({ port, distDir: DIST });
    state.chrome = await startChrome();
    state.cdp = await connectCdp(state.chrome.wsUrl);
    log(`· mock web on ${base}`);

    const page = await openPage(state.cdp, 'about:blank');
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: SHOOT_WIDTH,
      height: SHOOT_HEIGHT,
      deviceScaleFactor: 2,
      mobile: false,
    });
    try {
      await bootDark(page, base);
      await runStates({ runner, page });
      await runLight({ runner, cdp: state.cdp, base });
      await runNarrow({ runner, cdp: state.cdp, base });
      await runEnglish({ runner, cdp: state.cdp, base });
    } catch (error) {
      await captureFailure(state.cdp, page.sessionId);
      throw error;
    }

    const failed = runner.summary('composer e2e');
    await cleanup();
    process.exit(failed === 0 ? 0 : 1);
  } catch (error) {
    log(`FATAL: ${error?.stack || error}`);
    await cleanup();
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
