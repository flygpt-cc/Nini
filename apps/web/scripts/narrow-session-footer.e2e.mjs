#!/usr/bin/env node
/**
 * T708 — 会话列表底部状态条（`[同步点] 项目 · ● 已连接 · 模型`）在窄屏整条隐藏。
 *
 *   node apps/web/scripts/narrow-session-footer.e2e.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/narrow-session-footer.e2e.mjs   # 复用 dist/
 *
 * 契约（`apps/web/src/index.css` 的 `@media (max-width: 900px)`）：
 *
 *   窄屏（390×844 / 768×1024，`?mock=1`，列表屏）：
 *     · `.session-footer` 的**计算样式** `display === 'none'`，盒子 0×0，
 *       `getBoundingClientRect()` 全 0（不是 visibility/opacity 的障眼法）；
 *     · 列表（`.sessions`）底边直接贴住 `.bottom-tabs` 上沿 —— 34px 的状态条
 *       不再垫在中间；
 *     · 「这一页还在拉」的反馈没有一起消失（T656）：`.session-narrow-sync`
 *       挂在列表的定位盒里、`position: absolute`（不参与布局，`scrollHeight`
 *       与不渲染时相同），`data-busy` 跟 footer 那个小圆点同一个 state；
 *     · `.session-scroll` 滚到底仍能看到最后一行（状态条让出的 34px 真的还给了列表）。
 *
 *   宽屏（1024×768）：
 *     · `.session-footer` 仍 `display: flex`、可见、34px 高、文案含「已连接」，
 *       并且 `.session-narrow-sync` 是 `display: none`（新规则没有误伤桌面）。
 *
 * 截图落在 `apps/web/screenshots/narrow-20261212-t708/`（本任务的验收图）。
 * 退出码 0 仅当全部断言通过。
 */

import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWeb,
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
const OUT = screenshots(WEB_DIR, 'narrow-20261212-t708');

const NARROW = [
  { name: '390', width: 390, height: 844 },
  { name: '768', width: 768, height: 1024 },
];
const DESKTOP = { name: '1024', width: 1024, height: 768 };

// ---------------------------------------------------------------------------
// page-side helpers
// ---------------------------------------------------------------------------

async function viewport(page, { width, height, mobile }) {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: mobile ? 2 : 1,
    mobile: Boolean(mobile),
  });
  await sleep(220);
}

/** 固定 `Date`：mock 的行尾相对时间是「7 分钟前」，不定住截图每次都不一样。 */
async function freezeClock(page) {
  await page.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const FIXED = Date.UTC(2026, 11, 12, 9, 30, 0);
      const RealDate = Date;
      class FrozenDate extends RealDate {
        constructor(...args) { if (args.length === 0) super(FIXED); else super(...args); }
        static now() { return FIXED; }
      }
      window.Date = FrozenDate;
    })();`,
  });
}

async function solidShot(page, name) {
  await page.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  await page.evaluate(`(() => {
    if (document.getElementById('t708-shot-freeze')) return;
    const style = document.createElement('style');
    style.id = 't708-shot-freeze';
    style.textContent = '*, *::before, *::after { caret-color: transparent !important; animation: none !important; transition: none !important; }';
    document.head.appendChild(style);
  })()`);
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const buffer = Buffer.from(data, 'base64');
  const file = path.join(OUT, name);
  await writeFile(file, buffer);
  log(
    `· 截图：screenshots/narrow-20261212-t708/${name}（${buffer.byteLength} bytes, sha256 ${createHash(
      'sha256',
    )
      .update(buffer)
      .digest('hex')
      .slice(0, 16)}…）`,
  );
  return file;
}

/** 每张图都要带「判据」，报告里按这个名字回填。 */
const MEASURE = `(() => {
  const footer = document.querySelector('.session-footer');
  const wrap = document.querySelector('.session-scroll-wrap');
  const scroller = document.querySelector('.session-scroll');
  const sync = document.querySelector('.session-narrow-sync');
  const list = document.querySelector('.sessions');
  const tabs = document.querySelector('.bottom-tabs');
  const box = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), bottom: Math.round(r.bottom) };
  };
  const style = (el, prop) => (el ? getComputedStyle(el)[prop] : null);
  return {
    viewport: { w: window.innerWidth, h: window.innerHeight },
    footer: box(footer),
    footerDisplay: style(footer, 'display'),
    footerText: footer ? footer.textContent.replace(/\\s+/g, ' ').trim() : null,
    syncDisplay: style(sync, 'display'),
    syncPosition: style(sync, 'position'),
    syncBusy: sync ? sync.getAttribute('data-busy') : null,
    syncInsideWrap: Boolean(sync && wrap && wrap.contains(sync)),
    wrapH: box(wrap) ? box(wrap).h : null,
    scrollerClientHeight: scroller ? scroller.clientHeight : null,
    listBottom: box(list) ? box(list).bottom : null,
    tabsTop: tabs && getComputedStyle(tabs).display !== 'none' ? Math.round(tabs.getBoundingClientRect().top) : null,
    tabsDisplay: tabs ? getComputedStyle(tabs).display : null,
    lastRowVisible: (() => {
      const rows = document.querySelectorAll('.session-item');
      const row = rows[rows.length - 1];
      if (!row || !scroller) return null;
      const r = row.getBoundingClientRect();
      const s = scroller.getBoundingClientRect();
      return r.bottom <= s.bottom + 1;
    })(),
    rows: document.querySelectorAll('.session-item').length,
  };
})()`;

// ---------------------------------------------------------------------------
// scenarios
// ---------------------------------------------------------------------------

async function narrowScenario({ runner, cdp, base, shot }) {
  for (const vp of NARROW) {
    const page = await openPage(cdp, 'about:blank');
    await freezeClock(page);
    await viewport(page, { ...vp, mobile: true });
    await page.send('Page.navigate', { url: `${base}/?mock=1` });
    // 2026-12-13 产品口径变更：窄屏首屏落地**列表**（T822 ①），不再需要先点
    // `‹ 会话`；等的是列表屏 + 外壳。
    await page.waitFor(
      `!!document.querySelector('[data-testid="narrow-topbar"]')
       && getComputedStyle(document.querySelector('.sessions')).visibility === 'visible'`,
      20000,
    );
    await sleep(320);
    const must = makeMust(runner, page.waitFor);
    await must(
      `窄屏 ${vp.name}：进入列表屏`,
      `getComputedStyle(document.querySelector('.sessions')).visibility === 'visible'
       && !!document.querySelector('[data-testid="narrow-topbar"]') && !!document.querySelector('.bottom-tabs')`,
      8000,
    );
    await sleep(260);

    const m = await page.evaluate(MEASURE);
    runner.check(
      `窄屏 ${vp.name}：.session-footer 计算样式 display === 'none'（整条隐藏，不是 visibility/opacity）`,
      m.footerDisplay === 'none' && m.footer !== null && m.footer.w === 0 && m.footer.h === 0,
      JSON.stringify({ display: m.footerDisplay, box: m.footer }),
    );
    runner.check(
      `窄屏 ${vp.name}：状态条只是被隐藏，DOM 与文案都还在（项目 · 已连接 · 模型）`,
      Boolean(m.footerText) &&
        ['已连接', '·'].every((part) => m.footerText.includes(part)) &&
        m.footerText.length > 6,
      JSON.stringify({ text: m.footerText }),
    );
    runner.check(
      `窄屏 ${vp.name}：列表底边贴住底部 tab（34px 状态条的位置还给了列表）`,
      m.tabsTop !== null && m.listBottom !== null && Math.abs(m.listBottom - m.tabsTop) <= 1,
      JSON.stringify({ listBottom: m.listBottom, tabsTop: m.tabsTop }),
    );
    runner.check(
      `窄屏 ${vp.name}：「加载更多」的反馈仍在（列表右上角的同一个脉冲点，overlay 不占位）`,
      // 绝对定位会把 inline-flex 块级化，计算值就是 `flex`（不是 bug）。
      m.syncInsideWrap &&
        m.syncDisplay === 'flex' &&
        m.syncPosition === 'absolute' &&
        m.syncBusy === 'false',
      JSON.stringify({
        display: m.syncDisplay,
        position: m.syncPosition,
        busy: m.syncBusy,
        inside: m.syncInsideWrap,
      }),
    );
    // overlay 契约：定位盒的高度就是 scroller 的可见高度，同步点没有把列表垫高。
    runner.check(
      `窄屏 ${vp.name}：同步点是 overlay —— 定位盒高度 = 滚动区高度（不参与布局、不改 scrollHeight）`,
      m.wrapH !== null &&
        m.scrollerClientHeight !== null &&
        Math.abs(m.wrapH - m.scrollerClientHeight) <= 1,
      JSON.stringify({ wrapH: m.wrapH, scrollerClientHeight: m.scrollerClientHeight }),
    );

    // 滚到底：状态条让出的空间真的还给了列表（最后一行能完整看到）。
    await page.evaluate(`(() => {
      const el = document.querySelector('.session-scroll');
      el.scrollTop = el.scrollHeight;
      return el.scrollTop;
    })()`);
    await sleep(300);
    const bottom = await page.evaluate(MEASURE);
    runner.check(
      `窄屏 ${vp.name}：滚到底时最后一行完整落在滚动区内（没有底部空槽）`,
      bottom.lastRowVisible === true && bottom.rows > 0,
      JSON.stringify({ lastRowVisible: bottom.lastRowVisible, rows: bottom.rows }),
    );

    await page.evaluate(
      `(() => { document.querySelector('.session-scroll').scrollTop = 0; return true; })()`,
    );
    await sleep(220);
    shot(`narrow-${vp.name}-sessions.png`, await solidShot(page, `narrow-${vp.name}-sessions.png`));
    await page.send('Target.closeTarget', { targetId: page.targetId });
  }
}

async function desktopScenario({ runner, cdp, base, shot }) {
  const vp = DESKTOP;
  const page = await openPage(cdp, 'about:blank');
  await freezeClock(page);
  await viewport(page, { ...vp, mobile: false });
  await page.send('Page.navigate', { url: `${base}/?mock=1` });
  await page.waitFor(
    `!!document.querySelector('.topbar') && !!document.querySelector('.session-item')`,
    20000,
  );
  await sleep(360);

  const m = await page.evaluate(MEASURE);
  runner.check(
    `桌面 ${vp.name}：.session-footer 仍 display: flex（新规则没有误伤宽屏）`,
    m.footerDisplay === 'flex',
    JSON.stringify({ display: m.footerDisplay }),
  );
  runner.check(
    `桌面 ${vp.name}：状态条可见、约 34px、贴列表底边，文案含「已连接」`,
    m.footer !== null &&
      m.footer.h >= 32 &&
      m.footer.h <= 36 &&
      m.footer.w > 0 &&
      Boolean(m.footerText) &&
      m.footerText.includes('已连接') &&
      m.listBottom !== null &&
      Math.abs(m.listBottom - m.footer.bottom) <= 1,
    JSON.stringify({ box: m.footer, text: m.footerText, listBottom: m.listBottom }),
  );
  runner.check(
    `桌面 ${vp.name}：窄屏那个同步点不渲染（display: none，桌面仍只有 footer 里那一个）`,
    m.syncDisplay === 'none',
    JSON.stringify({ display: m.syncDisplay }),
  );
  runner.check(
    `桌面 ${vp.name}：底部 tab 不参与桌面布局（display: none，≤900 才出现）`,
    m.tabsDisplay === 'none' && m.tabsTop === null,
    JSON.stringify({ tabsDisplay: m.tabsDisplay, tabsTop: m.tabsTop }),
  );

  shot(`desktop-${vp.name}-sessions.png`, await solidShot(page, `desktop-${vp.name}-sessions.png`));
  await page.send('Target.closeTarget', { targetId: page.targetId });
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

/** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
const EXPECTED_CHECKS = 18;
const runner = createRunner().expect(EXPECTED_CHECKS);
buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
await mkdir(OUT, { recursive: true });

const port = await freePort();
const server = await startStaticServer({ port, distDir: DIST });
const base = `http://127.0.0.1:${port}`;
const chrome = await startChrome();
const cdp = await connectCdp(chrome.wsUrl);

const shots = [];
const shot = (name, file) => shots.push({ name, file });

let failed;
try {
  await narrowScenario({ runner, cdp, base, shot });
  await desktopScenario({ runner, cdp, base, shot });
  failed = runner.summary('narrow-session-footer');
} catch (error) {
  log(`✖ ${error instanceof Error ? error.message : String(error)}`);
  failed = 1;
} finally {
  cdp.close();
  await stopChrome(chrome);
  server.close();
}

log('');
for (const item of shots) log(`· ${item.name} → ${item.file}`);

process.exit(failed === 0 ? 0 : 1);
