#!/usr/bin/env node
/**
 * 窄屏输入卡 × App 对齐 — 真实浏览器实测 + 截图（T662，2026-12-12）。
 *
 *   node apps/web/scripts/capture-composer-narrow.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/capture-composer-narrow.mjs
 *
 * 源级契约由 `scripts/composer-narrow-parity.test.mjs` 守（数字对齐 App 的
 * `card-layout.ts` / `row-layout.ts`）；这里在真 build + headless Chrome 里用
 * 390×844 复核**盒子**，并把证据拍下来：
 *
 *   1. `＋` 在**输入左侧**：`＋` 右边缘 < 输入框左边缘，且 `＋` 左边缘 = 卡片内边距 14；
 *   2. 发送圆：视觉 **32×32**（getBoundingClientRect），命中区 **44×44**
 *      （`::after` 的 computed width/height），且圆右边缘 = 卡片内边距 14；
 *   3. 行距 **8px**：`＋` ↔ 输入、输入 ↔ 发送圆两段都量；
 *   4. 命中区真的可点：在视觉盒外 4px 的四个方向 `elementFromPoint` 都落在发送键上
 *      （32 + 4 × 2 = 40 > 视觉盒，证明热区确实扩了）；
 *   5. 上下文行在卡片内部、分隔线左右各内缩 14px（浅/深两套都拍）；
 *   6. 宽屏 1280 反证：`＋` 仍在**输入右侧**、发送圆没有热区伪元素 —— 宽屏没被误伤。
 *
 * 截图：`apps/web/screenshots/narrow-20261212-t662/`
 *   01-narrow-390-light.png / 02-narrow-390-dark.png   390×844 @2x 整屏
 *   03-narrow-390-composer-light.png                   卡片特写（裁切，2×）
 *   04-wide-1280-light.png                             宽屏反证（整屏）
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
  clickExpression,
  sleep,
  startChrome,
  startStaticServer,
  stopChrome,
} from './lib/e2e-harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const OUT = path.join(WEB_DIR, 'screenshots', 'narrow-20261212-t662');

const NARROW = { width: 390, height: 844 };
const WIDE = { width: 1280, height: 900 };

const runner = createRunner();

/** Everything the checks need, in one round trip (numbers, no formatting). */
const READ = `(() => {
  const card = document.querySelector('.composer');
  if (!card) return null;
  const field = document.querySelector('.composer-field');
  const input = document.querySelector('.composer textarea');
  const attach = document.querySelector('[data-composer-attach]');
  const send = document.querySelector('[data-composer-send]');
  const bar = document.querySelector('.context-bar-wrap');
  const r = (el) => {
    const b = el.getBoundingClientRect();
    return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height };
  };
  const round = (value) => Math.round(value * 100) / 100;
  const rr = (el) => {
    const b = r(el);
    return { left: round(b.left), right: round(b.right), top: round(b.top), bottom: round(b.bottom),
      width: round(b.width), height: round(b.height) };
  };
  if (!field || !input || !attach || !send || !bar) return null;
  const cardBox = r(card);
  const cs = getComputedStyle(card);
  const sendHit = getComputedStyle(send, '::after');
  const attachHit = getComputedStyle(attach, '::after');
  const sb = r(send);
  const cx = (sb.left + sb.right) / 2;
  const cy = (sb.top + sb.bottom) / 2;
  const probe = (x, y) => {
    const el = document.elementFromPoint(x, y);
    return el ? { send: el === send || send.contains(el), tag: el.tagName, cls: el.className || null } : null;
  };
  return {
    viewport: { width: innerWidth, height: innerHeight },
    card: rr(card),
    field: rr(field),
    input: rr(input),
    attach: rr(attach),
    send: rr(send),
    bar: rr(bar),
    // 卡片内边距：加号左边缘 / 发送圆右边缘 相对卡片盒的偏移
    // （应该是 1px 边框 + 14px = 15px）。
    padLeft: round(r(attach).left - cardBox.left),
    padRight: round(cardBox.right - r(send).right),
    fieldOffset: round(r(field).left - cardBox.left),
    gapAttachField: round(r(field).left - r(attach).right),
    gapFieldSend: round(r(send).left - r(field).right),
    attachHit: { width: attachHit.width, height: attachHit.height, content: attachHit.content },
    sendHit: { width: sendHit.width, height: sendHit.height, content: sendHit.content },
    radius: cs.borderTopLeftRadius,
    borderWidth: cs.borderTopWidth,
    borderStyle: cs.borderTopStyle,
    placeholder: input.placeholder,
    attachText: (attach.textContent || '').trim(),
    attachDisplayOfGlyph: getComputedStyle(document.querySelector('.composer-attach-glyph')).display,
    attachDisplayOfText: getComputedStyle(document.querySelector('.composer-attach-text')).display,
    promptVisible: getComputedStyle(document.querySelector('.composer-prompt')).display !== 'none',
    probes: {
      left: probe(sb.left - 4, cy),
      right: probe(sb.right + 4, cy),
      top: probe(cx, sb.top - 4),
      bottom: probe(cx, sb.bottom + 4),
    },
  };
})()`;

/** 运行中（`■` + `esc 中断`）：三件控件仍在一行内，且输入区不被挤破。 */
const RUNNING_READ = `(() => {
  const card = document.querySelector('.composer');
  const send = document.querySelector('[data-composer-send]');
  const stop = document.querySelector('[data-composer-stop]');
  const hint = document.querySelector('[data-composer-stop-hint]');
  const field = document.querySelector('.composer-field');
  if (!card || !send || !stop || !hint || !field) return null;
  const b = (el) => el.getBoundingClientRect();
  const round = (v) => Math.round(v * 100) / 100;
  const sb = b(stop);
  const hb = b(hint);
  const fb = b(field);
  const hit = getComputedStyle(stop, '::after');
  return {
    send: { right: round(b(send).right), width: round(b(send).width) },
    stop: { left: round(sb.left), right: round(sb.right), top: round(sb.top), bottom: round(sb.bottom),
      width: round(sb.width), height: round(sb.height) },
    stopHit: { width: hit.width, height: hit.height },
    hint: { left: round(hb.left), right: round(hb.right), top: round(hb.top), bottom: round(hb.bottom) },
    field: { width: round(fb.width), right: round(fb.right) },
    card: { left: round(b(card).left), right: round(b(card).right) },
    overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
  };
})()`;

const near = (actual, want, tolerance = 1.5) => Math.abs(actual - want) <= tolerance;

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
  await sleep(450); // 字体 + ResizeObserver 发布
}

async function shoot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}`);
  return file;
}

/** Crop to the composer (+pad) so the 32 circle / 28 plus / hit ring read at 2×. */
async function shootCard(page, name, pad = 20) {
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
  log(`· 截图：${path.relative(WEB_DIR, file)}（${width}×${height} @2x）`);
  return file;
}

/** 390×844：窄屏的一行必须是 `[＋] [输入] [↵]`，视觉 32 / 28，热区 44。 */
function checkNarrow(theme, m) {
  const label = `390 ${theme}`;

  runner.check(
    `${label}：＋ 在输入左侧（＋右 < 输入左）`,
    m.attach.right < m.field.left && m.attach.right < m.input.left,
    JSON.stringify({ attach: m.attach, fieldLeft: m.field.left }),
  );
  runner.check(
    `${label}：＋ 贴卡片内边距（左 15px = 1px 边框 + 14px）`,
    near(m.padLeft, 15),
    JSON.stringify({ padLeft: m.padLeft }),
  );
  runner.check(
    `${label}：\`＋\` 视觉 28×28（App COMPOSER_ATTACH_HEIGHT）`,
    near(m.attach.width, 28) && near(m.attach.height, 28),
    JSON.stringify({ width: m.attach.width, height: m.attach.height }),
  );
  runner.check(
    `${label}：\`＋\` 命中区 44×44（::after -8px）`,
    near(Number.parseFloat(m.attachHit.width), 44) &&
      near(Number.parseFloat(m.attachHit.height), 44),
    JSON.stringify(m.attachHit),
  );
  runner.check(
    `${label}：＋ 只剩一个加号（胶囊的 ▧ 与「图片」两段都下线）`,
    m.attachDisplayOfGlyph === 'none' && m.attachDisplayOfText === 'none',
    JSON.stringify({ glyph: m.attachDisplayOfGlyph, textSpan: m.attachDisplayOfText }),
  );

  runner.check(
    `${label}：发送圆视觉 32×32（App COMPOSER_SEND_SIZE）`,
    near(m.send.width, 32) && near(m.send.height, 32),
    JSON.stringify({ width: m.send.width, height: m.send.height }),
  );
  runner.check(
    `${label}：发送圆命中区 44×44（::after，App COMPOSER_SEND_HIT）`,
    near(Number.parseFloat(m.sendHit.width), 44) && near(Number.parseFloat(m.sendHit.height), 44),
    JSON.stringify(m.sendHit),
  );
  runner.check(
    `${label}：发送圆贴卡片内边距（右 15px）`,
    near(m.padRight, 15),
    JSON.stringify({ padRight: m.padRight }),
  );
  runner.check(
    `${label}：行距 8px（＋↔输入、输入↔发送圆 = App COMPOSER_ROW_GAP）`,
    near(m.gapAttachField, 8) && near(m.gapFieldSend, 8),
    JSON.stringify({ plusToInput: m.gapAttachField, inputToSend: m.gapFieldSend }),
  );
  runner.check(
    `${label}：视觉盒外 4px 仍可点（热区真的扩了，40 > 32）`,
    ['left', 'right', 'top', 'bottom'].every((side) => m.probes[side]?.send === true),
    JSON.stringify(m.probes),
  );

  runner.check(
    `${label}：上下文行在卡片内部，分隔线左右各内缩 15px`,
    m.bar.top > m.send.bottom - 1 &&
      m.bar.bottom <= m.card.bottom &&
      near(m.bar.left - m.card.left, 15) &&
      near(m.card.right - m.bar.right, 15),
    JSON.stringify({
      bar: m.bar,
      card: m.card,
      insetLeft: Math.round((m.bar.left - m.card.left) * 100) / 100,
      insetRight: Math.round((m.card.right - m.bar.right) * 100) / 100,
    }),
  );
  runner.check(
    `${label}：占位符 = 问点什么…（i18n，中文不改成英文）`,
    m.placeholder === '问点什么…',
    JSON.stringify({ placeholder: m.placeholder }),
  );
  runner.check(
    `${label}：卡片骨架 22 圆角 / 1px 四边`,
    m.radius === '22px' && m.borderWidth === '1px' && m.borderStyle === 'solid',
    JSON.stringify({ radius: m.radius, border: `${m.borderWidth} ${m.borderStyle}` }),
  );
  runner.check(
    `${label}：输入行没有 › 提示符（与 App 的 row 一致）`,
    m.promptVisible === false,
    JSON.stringify({ promptVisible: m.promptVisible }),
  );
}

/** 1280：反证宽屏没被误伤 —— `＋` 仍在输入右侧、圆形没有热区伪元素。 */
function checkWide(m) {
  runner.check(
    '1280：`＋` 仍在输入右侧（宽屏不动）',
    m.attach.left > m.input.right,
    JSON.stringify({ attachLeft: m.attach.left, inputRight: m.input.right }),
  );
  runner.check(
    '1280：发送圆 32×32 且没有 ::after 热区（窄屏规则不外泄）',
    near(m.send.width, 32) &&
      near(m.send.height, 32) &&
      (m.sendHit.content === 'none' || m.sendHit.content === 'normal'),
    JSON.stringify({ send: { w: m.send.width, h: m.send.height }, hit: m.sendHit }),
  );
  runner.check(
    '1280：胶囊仍是 `+ ▧ 图片`（窄屏的下线不出现在宽屏）',
    m.attachDisplayOfGlyph !== 'none' && m.attachDisplayOfText !== 'none',
    JSON.stringify({ glyph: m.attachDisplayOfGlyph, text: m.attachDisplayOfText }),
  );
  runner.check(
    '1280：`›` 提示符还在（窄屏隐藏不外泄）',
    m.promptVisible === true,
    JSON.stringify({ promptVisible: m.promptVisible }),
  );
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

  for (const theme of ['light', 'dark']) {
    const page = await openPage(cdp, 'about:blank');
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: NARROW.width,
      height: NARROW.height,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await loadTheme(page, base, theme);
    const m = await page.evaluate(READ);
    if (!m) throw new Error(`390 ${theme}：读不到输入卡`);
    log(
      `· 390 ${theme}：＋ ${m.attach.width}×${m.attach.height}（hit ${m.attachHit.width}） · ` +
        `输入 ${Math.round(m.input.width)}px · 发送 ${m.send.width}×${m.send.height}` +
        `（hit ${m.sendHit.width}） · 行距 ${m.gapAttachField}/${m.gapFieldSend}`,
    );
    checkNarrow(theme, m);
    await shoot(page, `0${theme === 'light' ? 1 : 2}-narrow-390-${theme}.png`);
    if (theme === 'light') {
      await shootCard(page, '03-narrow-390-composer-light.png');
      // 关键状态：运行中 = `↵` + `esc 中断` + `■` 三个控件挤在同一行，最容易破版。
      await page.evaluate(setterExpression('.composer textarea', '窄屏下这一行要和 App 一致'));
      await page.evaluate(clickExpression('[data-composer-send]'));
      const running = await page.waitFor(`!!document.querySelector('[data-composer-stop]')`, 15000);
      if (!running) throw new Error('390 light：mock 没有进入运行态');
      await sleep(300);
      const r = await page.evaluate(RUNNING_READ);
      if (!r) throw new Error('390 light：运行态读不到控件');
      log(
        `· 390 light running：发送 ${r.send.width} + 中断提示 ${Math.round(
          r.hint.right - r.hint.left,
        )}px + 停止 ${r.stop.width}×${r.stop.height} · 输入 ${r.field.width}px`,
      );
      runner.check(
        '390 light running：`■` 视觉仍是 32、热区 44（不只空闲态）',
        near(r.stop.width, 32) &&
          near(r.stop.height, 32) &&
          near(Number.parseFloat(r.stopHit.width), 44),
        JSON.stringify({ stop: r.stop, hit: r.stopHit }),
      );
      runner.check(
        '390 light running：`esc 中断` 夹在发送圆与停止之间，且同一条中线',
        r.hint.left > r.send.right &&
          r.hint.right < r.stop.left &&
          near((r.hint.top + r.hint.bottom) / 2, (r.stop.top + r.stop.bottom) / 2, 2),
        JSON.stringify({ sendRight: r.send.right, hint: r.hint, stopLeft: r.stop.left }),
      );
      runner.check(
        '390 light running：输入区还有 ≥120px（三件控件没有挤破一行）且不横向溢出',
        r.field.width >= 120 && r.overflowX === false,
        JSON.stringify({ fieldWidth: r.field.width, overflowX: r.overflowX }),
      );
      await shootCard(page, '05-narrow-390-running-light.png', 26);
    }
    await page.send('Page.close');
  }

  // 宽屏反证
  const widePage = await openPage(cdp, 'about:blank');
  await widePage.send('Emulation.setDeviceMetricsOverride', {
    width: WIDE.width,
    height: WIDE.height,
    deviceScaleFactor: 2,
    mobile: false,
  });
  await loadTheme(widePage, base, 'light');
  const wide = await widePage.evaluate(READ);
  if (!wide) throw new Error('1280：读不到输入卡');
  log(
    `· 1280 light：＋ 左 ${Math.round(wide.attach.left)} / 输入右 ${Math.round(wide.input.right)} · ` +
      `发送 ${wide.send.width}×${wide.send.height}（hit ${wide.sendHit.content}）`,
  );
  checkWide(wide);
  await shoot(widePage, '04-wide-1280-light.png');
  await widePage.send('Page.close');

  const failed = runner.summary('composer narrow parity (390 / 1280)');
  if (failed > 0) process.exitCode = 1;
} catch (error) {
  process.exitCode = 1;
  log(`ERROR ${error?.stack ?? error}`);
} finally {
  if (chrome) await stopChrome(chrome);
  if (server) await new Promise((resolve) => server.close(resolve));
}
