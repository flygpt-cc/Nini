#!/usr/bin/env node
/**
 * Responsive regression for the web console (CDP, **mock mode**, no backend).
 *
 *   node apps/web/scripts/e2e-responsive.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-responsive.mjs   # reuse dist/
 *
 * 内存吃紧时可以只跑一个子集（一次 Chrome 起停，不重复起浏览器）：
 *   E2E_VIEWPORTS=390,1440 node apps/web/scripts/e2e-responsive.mjs
 *   E2E_VIEWPORTS=390,1440 E2E_VIEWPORTS_SHOTS=430,768 ...   # 后者只出图，不跑断言
 *
 * Breakpoints under test (mirrors `src/index.css`):
 *   390×844 / 430×932  手机：单列、会话抽屉、文件/终端 bottom sheet、输入框贴底
 *   768×1024           平板：主区 + 左抽屉，右侧面板折叠为浮层
 *   1024×768 / 1440×900 桌面：三栏（回归，观感与交互不变）
 *
 * Every viewport asserts:
 *   · `document.documentElement.scrollWidth <= innerWidth`（无整页横向溢出）
 *   · 输入框可见且不被裁切
 * 手机额外断言：抽屉可开合 / 选中后自动关闭、bottom sheet 贴底与圆角/把手/
 * 动效、文件↔终端切换不卸载、权限卡片停在输入框上方、触控目标 ≥44px、
 * 代码块内部横向滚动而整页不滚。
 *
 * T1053 — 探针的「有意横滚」白名单是**数据 + 证明**（`lib/responsive-allowlist.mjs`）：
 * 元素只有在白名单条目上、且该条目的证明在当前 DOM 上成立时才被跳过；
 * 证明不成立就照旧报出来（`unproven` + `why`）。跑完 5 个视口后再做一遍
 * 「白名单自检」：把 T1045 的旧 CSS 注回页面（必须抓到 .settings-page 576/390），
 * 再把 `.settings-page` 塞进白名单（必须仍然红）——量具自己也要被量。
 *
 * 截图写入 `apps/web/screenshots/responsive-<width>.png`（手机再补
 * `-drawer` / `-sheet` / `-permission` 三张过程图）。退出码 0 才算通过。
 */

import { mkdir, writeFile } from 'node:fs/promises';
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
import {
  ALLOWED_HORIZONTAL_SCROLLERS,
  allowlistSelector,
  validateAllowlist,
} from './lib/responsive-allowlist.mjs';
import { screenshots } from './screenshot-out.mjs';
import { recordScreenshot } from './screenshot-provenance.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const OUT = screenshots(WEB_DIR);

const VIEWPORTS = [
  { width: 390, height: 844, mobile: true, kind: 'phone' },
  { width: 430, height: 932, mobile: true, kind: 'phone' },
  { width: 768, height: 1024, mobile: false, kind: 'tablet' },
  { width: 1024, height: 768, mobile: false, kind: 'desktop' },
  { width: 1440, height: 900, mobile: false, kind: 'desktop' },
];

const parseWidths = (value) =>
  (value ?? '')
    .split(',')
    .map((item) => Number(item.trim()))
    .filter((item) => Number.isFinite(item) && item > 0);

// 只跑指定视口（内存紧时的有界验收）；SHOTS_ONLY 的视口只出图、不跑断言。
const ONLY = parseWidths(process.env.E2E_VIEWPORTS);
const SHOTS_ONLY = new Set(parseWidths(process.env.E2E_VIEWPORTS_SHOTS));

// ---------------------------------------------------------------------------
// expression helpers (string snippets evaluated in the page)
// ---------------------------------------------------------------------------

const rectExpr = (selector) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x, y: r.y, w: r.width, h: r.height, top: r.top, bottom: r.bottom, left: r.left, right: r.right };
})()`;

const visibleExpr = (selector) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return false;
  const style = getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
})()`;

const clickByText = (selector, text) => `(() => {
  const el = [...document.querySelectorAll(${JSON.stringify(selector)})]
    .find((node) => (node.textContent || '').includes(${JSON.stringify(text)}));
  if (!el) return false;
  el.click();
  return true;
})()`;

const overflowExpr = (extraAllow = []) => `(() => {
  const main = document.querySelector('.main');
  // T1045 — documentElement / body are structurally blind in this shell:
  // .shell is 100dvh tall with overflow:hidden, so nothing a page does can
  // widen the document. .main 也是盲的（实测：.settings-page 576 时
  // .main 仍报 390/390 —— 中间还隔着定位祖先 .chat-col），所以真正有牙的
  // 口径是「谁在横向滚」：凡是 overflow-x 为 auto/scroll、且
  // scrollWidth > clientWidth 的元素都要报出来。
  //
  // T1053 — 白名单不再是「一句 closest('pre, code, …')」。它带着理由和证明：
  // 元素只有落在白名单条目上、**且**该条目的证明在当前 DOM 上成立时才被跳过；
  // 证明不成立（或根本没有这个证明）就照旧报出来（带 unproven / why）。
  // 所以「把真 bug 容器塞进白名单」不会变绿，只会换来一条 why。
  const ALLOW = ${JSON.stringify(
    [...ALLOWED_HORIZONTAL_SCROLLERS, ...extraAllow].map(({ selector, proof }) => ({
      selector,
      proof,
    })),
  )};
  const label = (el) => {
    const cls = typeof el.className === 'string' ? el.className.trim().split(/\\s+/).filter(Boolean).join('.') : '';
    return el.tagName.toLowerCase() + (cls ? '.' + cls : '');
  };
  // 内容**完整可达**：把 scrollLeft 推到上限再读回来（读完立刻还原，
  // 不影响后面的场景断言）。这是白名单唯一能接受「藏起来」的理由 ——
  // 不是「看起来像代码块」，而是「滚得到行尾」。
  const reachable = (el) => {
    const max = el.scrollWidth - el.clientWidth;
    if (max <= 1) return { ok: true, max: 0, at: 0 };
    const before = el.scrollLeft;
    el.scrollLeft = max + 16;
    const at = el.scrollLeft;
    el.scrollLeft = before;
    return { ok: at >= max - 2, max, at: Math.round(at) };
  };
  const PROOF_FNS = {
    'preformatted-scroll': (anc, scroller) => {
      const ws = getComputedStyle(scroller).whiteSpace;
      if (!String(ws).startsWith('pre')) return { ok: false, why: 'not-preformatted:' + ws };
      const r = reachable(scroller);
      if (!r.ok) return { ok: false, why: 'unreachable:' + JSON.stringify(r) };
      return { ok: true, note: 'white-space=' + ws + ' scroll=' + scroller.scrollWidth + '/' + scroller.clientWidth };
    },
    'code-block-wrapper': (anc) => {
      if (!anc.classList.contains('code-block')) return { ok: false, why: 'not-a-code-block' };
      const pre = anc.querySelector('pre');
      if (!pre) return { ok: false, why: 'no-pre-inside' };
      const ws = getComputedStyle(pre).whiteSpace;
      if (!String(ws).startsWith('pre')) return { ok: false, why: 'pre-not-preformatted:' + ws };
      const own = getComputedStyle(anc).overflowX;
      if (own === 'hidden' || own === 'clip') return { ok: false, why: 'wrapper-clips:' + own };
      const r = reachable(pre);
      if (!r.ok) return { ok: false, why: 'unreachable:' + JSON.stringify(r) };
      return { ok: true, note: 'pre white-space=' + ws + ' scroll=' + pre.scrollWidth + '/' + pre.clientWidth };
    },
    'textarea-reachable': (anc) => {
      if (anc.tagName !== 'TEXTAREA') return { ok: false, why: 'not-textarea:' + anc.tagName };
      const cs = getComputedStyle(anc);
      if (cs.overflowX === 'hidden' || cs.overflowX === 'clip') return { ok: false, why: 'textarea-clips:' + cs.overflowX };
      if (anc.scrollWidth <= anc.clientWidth + 1) return { ok: false, why: 'not-a-scroller' };
      const r = reachable(anc);
      if (!r.ok) return { ok: false, why: 'unreachable:' + JSON.stringify(r) };
      return { ok: true, note: 'scroll=' + anc.scrollWidth + '/' + anc.clientWidth };
    },
    'table-scroll-on-narrow': (anc) => {
      if (anc.tagName !== 'TABLE') return { ok: false, why: 'not-a-table:' + anc.tagName };
      const cs = getComputedStyle(anc);
      if (cs.display !== 'block') return { ok: false, why: 'display:' + cs.display };
      if (cs.overflowX !== 'auto' && cs.overflowX !== 'scroll') return { ok: false, why: 'overflow-x:' + cs.overflowX };
      if (!anc.querySelector('thead, tbody tr')) return { ok: false, why: 'no-rows' };
      const r = reachable(anc);
      if (!r.ok) return { ok: false, why: 'unreachable:' + JSON.stringify(r) };
      return { ok: true, note: 'display=block overflow-x=' + cs.overflowX };
    },
    'diff-preformatted': (anc) => {
      if (!anc.classList.contains('git-diff-body')) return { ok: false, why: 'not-a-diff-body' };
      const lines = anc.querySelector('.diff-lines, .diff-line');
      if (!lines) return { ok: false, why: 'no-diff-lines' };
      const ws = getComputedStyle(lines).whiteSpace;
      if (!String(ws).startsWith('pre')) return { ok: false, why: 'diff-lines-not-preformatted:' + ws };
      const r = reachable(anc);
      if (!r.ok) return { ok: false, why: 'unreachable:' + JSON.stringify(r) };
      return { ok: true, note: 'diff white-space=' + ws };
    },
  };
  const prove = (entry, anc, scroller) => {
    const fn = PROOF_FNS[entry.proof];
    if (!fn) return { ok: false, why: 'unknown-proof:' + entry.proof };
    try {
      return fn(anc, scroller);
    } catch (error) {
      return { ok: false, why: 'proof-threw:' + (error && error.message) };
    }
  };
  const scrollers = [];
  const hidden = [];
  for (const el of document.body.querySelectorAll('*')) {
    const cs = getComputedStyle(el);
    if (cs.overflowX !== 'auto' && cs.overflowX !== 'scroll') continue;
    if (el.scrollWidth <= el.clientWidth + 1) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    let matched = null;
    let anc = el;
    while (anc && !matched) {
      matched = ALLOW.find((entry) => {
        try {
          return anc.matches(entry.selector);
        } catch {
          return false;
        }
      }) ?? null;
      if (!matched) anc = anc.parentElement;
    }
    const row = { sel: label(el), scroll: el.scrollWidth, client: el.clientWidth };
    if (!matched) {
      scrollers.push(row);
      continue;
    }
    const verdict = prove(matched, anc, el);
    if (verdict.ok) hidden.push({ via: matched.selector, proof: matched.proof, sel: row.sel, note: verdict.note });
    else scrollers.push({ ...row, unproven: matched.selector, proof: matched.proof, why: verdict.why });
  }
  return {
    doc: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
    main: main ? { scroll: main.scrollWidth, client: main.clientWidth } : null,
    scrollers: scrollers.slice(0, 8),
    hidden: hidden.slice(0, 8),
    inner: window.innerWidth,
    height: window.innerHeight,
  };
})()`;

/** 「没溢出」的唯一口径：三个容器都不宽，且没有**没被证明**的横向滚动容器。 */
function probeOk(metrics) {
  if (!metrics || !metrics.main) return false;
  const mainOver = metrics.main.scroll - metrics.main.client;
  return (
    metrics.doc <= metrics.inner + 1 &&
    metrics.body <= metrics.inner + 1 &&
    mainOver <= 0 &&
    Array.isArray(metrics.scrollers) &&
    metrics.scrollers.length === 0
  );
}

async function checkNoOverflow(runner, page, label, extraAllow = []) {
  const metrics = await page.evaluate(overflowExpr(extraAllow));
  // 白名单真正「藏起来」的东西要留痕：哪一条、靠哪条证明、被藏的元素与数字。
  if (metrics.hidden?.length) {
    log(
      `· 白名单生效：${metrics.hidden
        .map((item) => `${item.via} ← ${item.proof}（${item.sel} ${item.note}）`)
        .join('；')}`,
    );
  }
  // A missing `.main` means we measured nothing: that must not read as "ok".
  runner.check(
    `${label} 无横向溢出（document / .main / 页内滚动容器都不横滚）`,
    probeOk(metrics),
    JSON.stringify(metrics),
  );
  return metrics;
}

/** Every visible interactive element (in `selector`) must be a ≥44px touch target. */
async function checkTouchTargets(runner, page, label, selector = 'button, [role="tab"]') {
  const small = await page.evaluate(`(() => {
    const nodes = [...document.querySelectorAll(${JSON.stringify(selector)})];
    return nodes
      .filter((el) => {
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        if (Number(style.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        // 抽屉收起时整块 translateX(-102%) 仍在文档里：视口外的节点点不到，
        // 不属于“本屏触控目标”，不能把别处的检查判红。
        if (r.right <= 0 || r.bottom <= 0) return false;
        return r.width > 0 && r.height > 0;
      })
      .map((el) => {
        const r = el.getBoundingClientRect();
        return { label: (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 12), w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 };
      })
      .filter((item) => item.w < 43.5 || item.h < 43.5);
  })()`);
  runner.check(`${label} 触控目标 ≥44px`, small.length === 0, JSON.stringify(small.slice(0, 6)));
}

async function shoot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  // T995 — provenance for evidence shots; skipped for the tracked baseline dir.
  if (path.resolve(OUT) !== path.resolve(path.join(WEB_DIR, 'screenshots'))) {
    recordScreenshot(OUT, name, { cwd: REPO_ROOT });
  }
  log(`· 截图：screenshots/${name}`);
  return file;
}

function reducedMotion() {
  return `matchMedia('(prefers-reduced-motion: reduce)').matches`;
}

// ---------------------------------------------------------------------------
// scenarios
// ---------------------------------------------------------------------------

async function openMockPage(cdp, base, viewport) {
  const page = await openPage(cdp, 'about:blank');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: viewport.mobile ? 2 : 1,
    mobile: viewport.mobile,
  });
  await page.send('Page.navigate', { url: `${base}/?mock=1` });
  await page.waitFor(`!!document.querySelector('.topbar')`, 20000);
  await page.waitFor(`!!document.querySelector('.session-item')`, 15000);
  await page.waitFor(`!!document.querySelector('.composer')`, 10000);
  await sleep(400);
  return page;
}

/** 手机：单列 + 左抽屉 + 底部面板 + 贴底输入框。 */
async function phoneScenario({ runner, page, viewport, base }) {
  const must = makeMust(runner, page.waitFor);
  const label = `${viewport.width}×${viewport.height}`;
  const width = viewport.width;
  void base;

  runner.check(
    `${label} 视口宽度正确`,
    (await page.evaluate('window.innerWidth')) === width,
    `innerWidth=${await page.evaluate('window.innerWidth')}`,
  );
  await checkNoOverflow(runner, page, label);

  // 2026-12-13 产品口径变更：窄屏首屏落地**列表**（T822 ①）。原先这里要先点一次
  // `‹ 会话` 才到列表；现在落地即列表，先验列表那一屏，再点一行进对话。
  await must(
    `${label} 落地即列表屏`,
    `getComputedStyle(document.querySelector('.sessions')).visibility === 'visible'
     && getComputedStyle(document.querySelector('.chat-col')).visibility === 'hidden'`,
    4000,
  );

  // --- §T661 窄屏外壳：列表页 ↔ 对话页两屏栈（不是 ☰ 抽屉压在主区上） --------
  // 顶栏收敛成手机 App 那一条：● + 连接名 + ⋯ + ⚙（对话页最左多 `‹ 会话`）。
  // 主题/语言收在 /settings，模型在输入卡的上下文行，品牌在 390px 没有位置。
  const slots = await page.evaluate(
    `[...document.querySelectorAll('[data-testid="narrow-topbar"] [data-slot]')].map((el) => el.getAttribute('data-slot'))`,
  );
  // T711（2026-12-12）把「收藏」从 ⋯ 里搬成了顶栏的直接入口：现在的槽位是五项，
  // 与 `lib/narrow-shell.ts#NARROW_BAR_SLOTS` 同一份真值。
  runner.check(
    `${label} 顶栏 = 在线点 + 连接名 + ★收藏 + ⋯ + ⚙`,
    JSON.stringify(slots) ===
      JSON.stringify(['status', 'connection', 'favorites', 'more', 'settings']),
    JSON.stringify(slots),
  );
  runner.check(
    `${label} 顶栏没有主题/语言/模型/品牌`,
    await page.evaluate(
      `!document.querySelector('[data-testid="narrow-topbar"] .theme-toggle')
       && !document.querySelector('[data-testid="narrow-topbar"] .lang-picker')
       && !document.querySelector('[data-testid="narrow-topbar"] .model-picker')
       && !document.querySelector('[data-testid="narrow-topbar"] .logo-mark')`,
    ),
  );
  runner.check(
    `${label} 旧顶栏（☰ / 标题 / 断开 / 徽标）在窄屏收起`,
    !(await page.evaluate(visibleExpr('.topbar'))) &&
      !(await page.evaluate(visibleExpr('.topbar-menu'))),
  );
  runner.check(
    `${label} 连接状态点可见`,
    await page.evaluate(visibleExpr('[data-testid="narrow-topbar"] .pill-dot')),
  );
  const listRect = await page.evaluate(rectExpr('.sessions'));
  runner.check(
    `${label} 列表页整屏（会话列表 = 视口宽）`,
    Boolean(listRect) && Math.abs(listRect.w - width) <= 1 && listRect.left >= -1,
    JSON.stringify(listRect),
  );
  runner.check(
    `${label} 列表页：对话只是被藏起来（仍在 DOM 里）`,
    (await page.evaluate(`getComputedStyle(document.querySelector('.chat-col')).visibility`)) ===
      'hidden',
  );
  runner.check(
    `${label} 列表页：‹ 会话 只在对话页可见（对话屏还是被藏起来的那一份）`,
    !(await page.evaluate(visibleExpr('[data-testid="chat-back"]'))),
  );
  await checkTouchTargets(runner, page, `${label} 列表页`, '.sessions .session-item');
  await shoot(page, `responsive-${width}-list.png`);

  await page.evaluate(clickByText('.session-item', '解释事件重放机制'));
  await must(
    `${label} 点会话 → 对话页`,
    `getComputedStyle(document.querySelector('.chat-col')).visibility === 'visible'
     && getComputedStyle(document.querySelector('.sessions')).visibility === 'hidden'`,
    5000,
  );
  const chatRect = await page.evaluate(rectExpr('.chat-col'));
  runner.check(
    `${label} 对话页整屏（= 视口宽，不是半屏）`,
    Boolean(chatRect) && Math.abs(chatRect.w - width) <= 1,
    JSON.stringify(chatRect),
  );
  runner.check(
    `${label} 对话页有「‹ 会话」返回（会话头部）`,
    await page.evaluate(`(() => {
      const el = document.querySelector('[data-testid="chat-back"]');
      return Boolean(el) && (el.textContent || '').includes('会话');
    })()`),
  );
  // §T661（2026-12-11 17:29）：详情页没有导航 —— 顶栏与底部 tab 都不在 DOM 里。
  runner.check(
    `${label} 对话页：顶栏与底部 tab 都不渲染（详情页没有导航）`,
    await page.evaluate(
      `!document.querySelector('[data-testid="narrow-topbar"]')
       && !document.querySelector('.bottom-tabs')`,
    ),
  );
  runner.check(
    `${label} 会话头部有文件/终端（各 ≥44px）`,
    (await page.evaluate(`[...document.querySelectorAll('.chat-head .chat-panel-tab')]
      .filter((el) => el.getBoundingClientRect().height >= 43.5).length`)) === 2,
  );
  // 标题必须是一条完整的横排文字，不能被右侧按钮挤成逐字竖排。
  // 曾经的回归：`.chat-head` 是不换行的单行 flex，actions 全是 `flex: none`
  // （停止 + 文件/终端 + 显示系统事件 ≈ 290px），390px 下只剩 ~60px 给标题；
  // 中文标题的 min-content 只有一个字宽，于是被压成 5 行 41px 的竖条。
  // 只断言 textContent 是看不出这个的，必须量盒子。
  const head = await page.evaluate(`(() => {
    const h2 = document.querySelector('.chat-title h2');
    if (!h2) return null;
    const b = h2.getBoundingClientRect();
    const cs = getComputedStyle(h2);
    const lineHeight = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.25;
    return {
      titleWidth: Math.round(b.width),
      titleHeight: Math.round(b.height),
      lines: Math.round(b.height / lineHeight),
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
    };
  })()`);
  runner.check(
    `${label} 标题单行横排（不被按钮挤成竖排）`,
    head !== null && head.lines === 1 && head.titleWidth >= 120,
    JSON.stringify(head),
  );
  runner.check(
    `${label} 标题换行后横不溢出`,
    head !== null && !head.overflowX,
    JSON.stringify(head),
  );
  runner.check(
    `${label} 顶栏只剩这四项（隐藏工作区/旧 seg/断开/徽标）`,
    !(await page.evaluate(visibleExpr('.topbar .workspace'))) &&
      !(await page.evaluate(visibleExpr('.topbar-disconnect'))) &&
      !(await page.evaluate(visibleExpr('.topbar .badge'))),
  );
  runner.check(
    `${label} 输入框上方没有任何文件/终端入口`,
    await page.evaluate(`!document.querySelector('.mobile-dock')`),
  );
  runner.check(
    `${label} 输入框紧贴消息流（中间无控件）`,
    await page.evaluate(`(() => {
      // 2026-12-07: the composer lives inside the floating dock overlay; the dock
      // itself must follow the transcript (no extra chrome between them).
      const dock = document.querySelector('.composer-dock');
      const prev = dock?.previousElementSibling;
      if (!dock) return false;
      if (!prev) return true;
      return prev.classList.contains('chat-scroll') || prev.classList.contains('empty');
    })()`),
  );

  // --- 输入框离底边留白（docs/brand/COMPOSER.md § Layout） -------------------
  // 2026-12-07: the context row moved **inside** the card, so the 16px / 12px
  // floor is measured from the card's own bottom edge.
  const composer = await page.evaluate(rectExpr('.composer'));
  const viewportHeight = await page.evaluate('window.innerHeight');
  const bottomGap = composer ? Math.round(viewportHeight - composer.bottom) : null;
  // T661：输入卡下面还坐着底部三 tab（T659，≤900 常驻），所以「离视口底」的
  // 距离 = 卡片留白 + 底栏高度。留白本身仍是 12 / 16。
  const tabsHeight = (await page.evaluate(rectExpr('.bottom-tabs')))?.h ?? 0;
  const expectedGap = (width < 768 ? 12 : 16) + tabsHeight;
  runner.check(
    `${label} 输入框四边留白（底 ${expectedGap}px）`,
    Boolean(composer) &&
      composer.top > 0 &&
      composer.bottom <= viewportHeight + 1 &&
      Math.abs(bottomGap - expectedGap) <= 1 &&
      composer.h >= 44,
    JSON.stringify({ ...composer, bottomGap, expectedGap }),
  );
  runner.check(
    `${label} 输入框高度已发布为 --composer-h`,
    Number(
      (
        await page.evaluate(
          `getComputedStyle(document.documentElement).getPropertyValue('--composer-h')`,
        )
      ).replace('px', ''),
    ) >= 44,
  );

  // --- 白名单证据①：`textarea`（T1045 只写了 class 名，没有断言） ------------
  // 两步：先量**默认行为**（长 token 折行 → 输入框根本不横滚），再关掉折行逼它
  // 横滚，验证 scrollLeft 能到行尾。白名单里那句「输入框横滚是设计」只有在
  // 「滚得到行尾」时才成立 —— 否则它就是一条能把真溢出藏起来的空话。
  const LONG_TOKEN = `https://example.com/${'a'.repeat(180)}`;
  await page.evaluate(setterExpression('.composer textarea', LONG_TOKEN));
  await sleep(200);
  const taWrap = await page.evaluate(`(() => {
    const el = document.querySelector('.composer textarea');
    if (!el) return null;
    const cs = getComputedStyle(el);
    return {
      scroll: el.scrollWidth,
      client: el.clientWidth,
      whiteSpace: cs.whiteSpace,
      overflowWrap: cs.overflowWrap,
      len: el.value.length,
      height: Math.round(el.getBoundingClientRect().height),
    };
  })()`);
  runner.check(
    `${label} 输入框长 token 默认折行（不横滚 → 没有东西被白名单藏起来）`,
    Boolean(taWrap) &&
      taWrap.len === LONG_TOKEN.length &&
      taWrap.scroll <= taWrap.client + 1 &&
      taWrap.overflowWrap === 'break-word',
    JSON.stringify(taWrap),
  );
  await page.evaluate(`(() => {
    const el = document.querySelector('.composer textarea');
    if (!el) return false;
    el.style.whiteSpace = 'pre';
    el.style.overflowWrap = 'normal';
    return true;
  })()`);
  await sleep(150);
  const taScroll = await page.evaluate(`(() => {
    const el = document.querySelector('.composer textarea');
    if (!el) return null;
    const cs = getComputedStyle(el);
    const max = el.scrollWidth - el.clientWidth;
    const before = el.scrollLeft;
    el.scrollLeft = max + 16;
    const at = el.scrollLeft;
    el.scrollLeft = before;
    return { scroll: el.scrollWidth, client: el.clientWidth, overflowX: cs.overflowX, whiteSpace: cs.whiteSpace, max, at: Math.round(at) };
  })()`);
  runner.check(
    `${label} 输入框关掉折行后横滚且行尾可达（textarea 白名单的证据）`,
    Boolean(taScroll) &&
      taScroll.max > 0 &&
      taScroll.at >= taScroll.max - 2 &&
      taScroll.overflowX === 'auto' &&
      String(taScroll.whiteSpace).startsWith('pre'),
    JSON.stringify(taScroll),
  );
  await checkNoOverflow(runner, page, `${label} 输入框横滚时`);
  await page.evaluate(`(() => {
    const el = document.querySelector('.composer textarea');
    if (!el) return false;
    el.style.whiteSpace = '';
    el.style.overflowWrap = '';
    return true;
  })()`);
  await page.evaluate(setterExpression('.composer textarea', ''));
  await sleep(150);

  // --- 返回列表 → 再进对话（换的是屏幕，不是抽屉） ---------------------------
  // 完整的滚动位置断言在 `narrow-shell.e2e.mjs`（390×420 才滚得动）。
  await page.evaluate(clickExpression('[data-testid="chat-back"]'));
  await must(
    `${label} 返回列表页`,
    `getComputedStyle(document.querySelector('.sessions')).visibility === 'visible'
     && getComputedStyle(document.querySelector('.chat-col')).visibility === 'hidden'`,
    4000,
  );
  await checkNoOverflow(runner, page, `${label} 列表页（返回后）`);
  await page.evaluate(clickByText('.session-item', '解释事件重放机制'));
  await must(
    `${label} 再次进入对话页`,
    `getComputedStyle(document.querySelector('.chat-col')).visibility === 'visible'
     && document.querySelector('.chat-title h2')?.textContent.includes('解释事件重放机制')`,
    8000,
  );

  // --- 代码块横向滚动，整页不滚 ---------------------------------------------
  const code = await page.waitFor(
    `(() => {
      const pre = [...document.querySelectorAll('.md pre')]
        .find((el) => el.scrollWidth > el.clientWidth + 1);
      if (!pre) return null;
      return { scrollWidth: pre.scrollWidth, clientWidth: pre.clientWidth };
    })()`,
    8000,
  );
  runner.check(
    `${label} 长代码块内部横向滚动`,
    Boolean(code) && code.scrollWidth > code.clientWidth,
    JSON.stringify(code),
  );
  // --- 白名单证据②：`.code-block`（外层只放复制按钮，不许裁掉 pre 的横滚） --
  const codeBlock = await page.evaluate(`(() => {
    const wrap = document.querySelector('.code-block');
    if (!wrap) return null;
    const pre = wrap.querySelector('pre');
    if (!pre) return null;
    const cs = getComputedStyle(wrap);
    const pcs = getComputedStyle(pre);
    const max = pre.scrollWidth - pre.clientWidth;
    const before = pre.scrollLeft;
    pre.scrollLeft = max + 16;
    const at = pre.scrollLeft;
    pre.scrollLeft = before;
    return {
      wrapOverflowX: cs.overflowX,
      preWhiteSpace: pcs.whiteSpace,
      scroll: pre.scrollWidth,
      client: pre.clientWidth,
      max,
      at: Math.round(at),
    };
  })()`);
  runner.check(
    `${label} 代码块外层不裁横滚（.code-block 无 hidden/clip，pre 能滚到行尾）`,
    Boolean(codeBlock) &&
      codeBlock.wrapOverflowX !== 'hidden' &&
      codeBlock.wrapOverflowX !== 'clip' &&
      String(codeBlock.preWhiteSpace).startsWith('pre') &&
      codeBlock.max > 0 &&
      codeBlock.at >= codeBlock.max - 2,
    JSON.stringify(codeBlock),
  );
  await checkNoOverflow(runner, page, `${label} 长代码块`);

  // --- 文件 / 终端 bottom sheet --------------------------------------------
  const beforeOpen = await page.evaluate(`(() => ({
    scrollH: document.querySelector('.chat-scroll').clientHeight,
    composerTop: document.querySelector('.composer').getBoundingClientRect().top,
  }))()`);
  await page.evaluate(clickExpression('.chat-head .chat-panel-tab[data-panel-tab="files"]'));
  await must(
    `${label} 会话头部文件按钮打开底部面板`,
    `!!document.querySelector('.right-panel')`,
    3000,
  );
  await sleep(320);

  const afterOpen = await page.evaluate(`(() => ({
    scrollH: document.querySelector('.chat-scroll').clientHeight,
    composerTop: document.querySelector('.composer').getBoundingClientRect().top,
    position: getComputedStyle(document.querySelector('.right-panel')).position,
  }))()`);
  runner.check(
    `${label} 面板是 fixed 覆盖层（不参与文档流）`,
    afterOpen.position === 'fixed',
    `position=${afterOpen.position}`,
  );
  runner.check(
    `${label} 打开面板后消息流高度不变`,
    afterOpen.scrollH === beforeOpen.scrollH,
    JSON.stringify({ before: beforeOpen.scrollH, after: afterOpen.scrollH }),
  );
  runner.check(
    `${label} 打开面板后输入框不位移`,
    Math.abs(afterOpen.composerTop - beforeOpen.composerTop) <= 0.5,
    JSON.stringify({ before: beforeOpen.composerTop, after: afterOpen.composerTop }),
  );

  const sheet = await page.evaluate(rectExpr('.right-panel'));
  runner.check(
    `${label} 面板贴底且不超出视口`,
    Boolean(sheet) &&
      Math.abs(sheet.bottom - (await page.evaluate('window.innerHeight'))) <= 1 &&
      sheet.left >= -1 &&
      sheet.right <= width + 1,
    JSON.stringify(sheet),
  );
  runner.check(
    `${label} 面板顶部圆角 16px`,
    (await page.evaluate(
      `getComputedStyle(document.querySelector('.right-panel')).borderTopLeftRadius`,
    )) === '16px',
  );
  const grab = await page.evaluate(rectExpr('.sheet-grab'));
  const bar = await page.evaluate(`(() => {
    const el = document.querySelector('.sheet-grab-bar');
    if (!el) return null;
    const s = getComputedStyle(el);
    return { w: parseFloat(s.width), h: parseFloat(s.height), radius: s.borderRadius };
  })()`);
  runner.check(
    `${label} 拖拽把手 28px 高 + 32×4 胶囊`,
    Boolean(grab) &&
      Math.round(grab.h) === 28 &&
      bar.w === 32 &&
      bar.h === 4 &&
      bar.radius === '999px',
    JSON.stringify({ grab, bar }),
  );
  const reduce = await page.evaluate(reducedMotion());
  const sheetAnim = await page.evaluate(
    `getComputedStyle(document.querySelector('.right-panel')).animationDuration`,
  );
  runner.check(
    `${label} 打开动效 240ms（reduce 时 0s）`,
    sheetAnim === (reduce ? '0s' : '0.24s'),
    `animation-duration=${sheetAnim}`,
  );
  const closeBtn = await page.evaluate(rectExpr('.sheet-close'));
  runner.check(
    `${label} 面板关闭按钮 ≥44px`,
    Boolean(closeBtn) && closeBtn.h >= 43.5 && closeBtn.w >= 43.5,
    JSON.stringify(closeBtn),
  );
  runner.check(`${label} 文件面板可见`, await page.evaluate(visibleExpr('.file-panel')));
  await checkNoOverflow(runner, page, `${label} 面板打开时`);
  await checkTouchTargets(runner, page, `${label} 面板内`);
  await shoot(page, `responsive-${width}-sheet.png`);

  // 文件 → 终端：首次打开才挂载，之后切换不卸载（同一个 xterm host DOM 节点）
  await page.evaluate(clickByText('.right-tabs .tab', '终端'));
  await must(
    `${label} 终端页签可切换`,
    `(() => {
      const t = document.querySelector('.terminal-panel');
      const f = document.querySelector('.file-panel');
      if (!t) return false;
      const vis = (el) => Boolean(el) && el.getBoundingClientRect().height > 0;
      return vis(t) && !vis(f);
    })()`,
    5000,
  );
  runner.check(
    `${label} 终端首次打开才挂载（此前无 .terminal-panel）`,
    await page.evaluate(`Boolean(document.querySelector('.terminal-panel .term-host'))`),
  );
  await page.evaluate(`(() => {
    window.__termHost = document.querySelector('.terminal-panel .term-host');
    return Boolean(window.__termHost);
  })()`);
  // 切回文件再切回终端：同一个 xterm host 节点必须还在（不重开 PTY）
  await page.evaluate(clickByText('.right-tabs .tab', '文件'));
  await page.evaluate(clickByText('.right-tabs .tab', '终端'));
  await must(`${label} 切回文件再回来`, `!!document.querySelector('.terminal-panel')`, 3000);
  runner.check(
    `${label} 文件/终端切换不卸载终端`,
    await page.evaluate(
      `window.__termHost && window.__termHost === document.querySelector('.terminal-panel .term-host')`,
    ),
  );
  await checkNoOverflow(runner, page, `${label} 终端页签`);
  await page.evaluate(clickByText('.right-tabs .tab', '文件'));

  // 遮罩点击关闭
  await page.evaluate(clickExpression('.sheet-scrim'));
  await must(`${label} 点击遮罩关闭面板`, `!document.querySelector('.right-panel')`, 4000);
  await must(
    `${label} 关闭后回到对话`,
    `!!document.querySelector('.composer')?.getBoundingClientRect().height`,
    3000,
  );

  // --- 权限卡片停在输入框上方 ------------------------------------------------
  await page.evaluate(setterExpression('.composer textarea', '请删除 tmp/build.log'));
  await page.evaluate(clickExpression('.composer-actions .btn.primary'));
  await must(
    `${label} 权限卡片出现`,
    `!!document.querySelector('.modal-actions .btn.primary')`,
    15000,
  );
  await sleep(300);
  const modal = await page.evaluate(rectExpr('.modal'));
  const composerNow = await page.evaluate(rectExpr('.composer'));
  runner.check(
    `${label} 权限卡片不遮挡输入框`,
    Boolean(modal) && Boolean(composerNow) && modal.bottom <= composerNow.top + 1 && modal.top >= 0,
    JSON.stringify({ modal, composer: composerNow }),
  );
  runner.check(
    `${label} 权限卡片贴底（bottom sheet）`,
    Boolean(modal) && modal.bottom >= composerNow.top - 2,
    JSON.stringify(modal),
  );
  const approve = await page.evaluate(rectExpr('.modal-actions .btn.primary'));
  runner.check(
    `${label} 审批按钮 ≥44px`,
    Boolean(approve) && approve.h >= 43.5 && approve.w >= 44,
    JSON.stringify(approve),
  );
  await checkNoOverflow(runner, page, `${label} 权限卡片`);
  await shoot(page, `responsive-${width}-permission.png`);

  await page.evaluate(clickExpression('.modal-actions .btn.primary'));
  await must(`${label} 允许后卡片关闭`, `!document.querySelector('.modal-backdrop')`, 8000);
  await must(
    `${label} 审批后继续输出（移动端功能可用）`,
    `document.body.textContent.includes('已按授权删除')`,
    15000,
  );
  await checkNoOverflow(runner, page, `${label} 审批后`);
  await sleep(400);
  await shoot(page, `responsive-${width}.png`);
}

/** 平板（768 ≤ 900）：同样是窄屏两屏栈，右侧面板是浮层。 */
async function tabletScenario({ runner, page, viewport }) {
  const must = makeMust(runner, page.waitFor);
  const label = `${viewport.width}×${viewport.height}`;
  const width = viewport.width;

  await checkNoOverflow(runner, page, label);
  // §T661：768 也落在 ≤900 的窄屏外壳里 —— 两屏栈，不是 ☰ 抽屉。
  // 2026-12-13 产品口径变更：窄屏首屏落地**列表**（T822 ①），不再需要先点
  // `‹ 会话`。
  await must(
    `${label} 落地即列表屏`,
    `getComputedStyle(document.querySelector('.sessions')).visibility === 'visible'
     && getComputedStyle(document.querySelector('.chat-col')).visibility === 'hidden'`,
    4000,
  );
  runner.check(
    `${label} 窄屏顶栏（没有 ☰ 抽屉按钮）`,
    (await page.evaluate(visibleExpr('[data-testid="narrow-topbar"]'))) &&
      !(await page.evaluate(visibleExpr('.topbar-menu'))),
  );
  const listRect = await page.evaluate(rectExpr('.sessions'));
  runner.check(
    `${label} 列表页整屏（= 视口宽）`,
    Boolean(listRect) && Math.abs(listRect.w - width) <= 1 && listRect.left >= -1,
    JSON.stringify(listRect),
  );
  await checkNoOverflow(runner, page, `${label} 列表页`);
  await checkTouchTargets(runner, page, `${label} 列表页`, '.sessions .session-item');
  await page.evaluate(clickByText('.session-item', '解释事件重放机制'));
  await must(
    `${label} 点会话进入对话屏`,
    `getComputedStyle(document.querySelector('.chat-col')).visibility === 'visible'
     && getComputedStyle(document.querySelector('.sessions')).visibility === 'hidden'`,
    5000,
  );
  runner.check(
    `${label} 对话页整屏（= 视口宽）`,
    Math.abs((await page.evaluate(rectExpr('.chat-col'))).w - width) <= 1,
  );

  // 右侧面板：浮层，不挤占主区（入口在会话头部）
  await page.evaluate(clickExpression('.chat-head .chat-panel-tab[data-panel-tab="files"]'));
  await must(`${label} 右侧面板展开`, `!!document.querySelector('.right-panel')`, 3000);
  await sleep(200);
  const sheet = await page.evaluate(rectExpr('.right-panel'));
  runner.check(
    `${label} 右侧面板是浮层`,
    (await page.evaluate(`getComputedStyle(document.querySelector('.right-panel')).position`)) ===
      'fixed',
  );
  runner.check(
    `${label} 浮层贴右且不超出视口`,
    Boolean(sheet) && Math.abs(sheet.right - width) <= 1 && sheet.w <= width && sheet.w >= 300,
    JSON.stringify(sheet),
  );
  await checkNoOverflow(runner, page, `${label} 浮层展开时`);
  runner.check(`${label} 文件面板可见`, await page.evaluate(visibleExpr('.file-panel')));

  await page.evaluate(clickExpression('.right-tabs .icon-btn'));
  await must(`${label} 浮层可收起`, `!document.querySelector('.right-panel')`, 3000);

  // 输入框可见（主区不被浮层挤压）
  const composer = await page.evaluate(rectExpr('.composer'));
  const viewportHeight = await page.evaluate('window.innerHeight');
  runner.check(
    `${label} 输入框可见`,
    Boolean(composer) && composer.bottom <= viewportHeight + 1 && composer.h >= 44,
    JSON.stringify(composer),
  );
  runner.check(
    `${label} 底部浮层入口（mobile-dock）不出现`,
    !(await page.evaluate(visibleExpr('.mobile-dock'))),
  );

  // 权限沿用居中卡片
  await page.evaluate(setterExpression('.composer textarea', '请删除 tmp/build.log'));
  await page.evaluate(clickExpression('.composer-actions .btn.primary'));
  await must(
    `${label} 权限卡片出现`,
    `!!document.querySelector('.modal-actions .btn.primary')`,
    15000,
  );
  const modal = await page.evaluate(rectExpr('.modal'));
  runner.check(
    `${label} 权限卡片居中且不超出视口`,
    Boolean(modal) &&
      modal.w <= 521 &&
      Math.abs(modal.left + modal.w / 2 - width / 2) <= 2 &&
      modal.bottom <= viewportHeight,
    JSON.stringify(modal),
  );
  await checkNoOverflow(runner, page, `${label} 权限卡片`);
  await page.evaluate(clickExpression('.modal-actions .btn.primary'));
  await must(`${label} 允许后卡片关闭`, `!document.querySelector('.modal-backdrop')`, 8000);
  await sleep(300);
  await shoot(page, `responsive-${width}.png`);
}

/** 桌面：三栏不变，交互不变。 */
async function desktopScenario({ runner, page, viewport }) {
  const must = makeMust(runner, page.waitFor);
  const label = `${viewport.width}×${viewport.height}`;
  const width = viewport.width;
  const narrow = width <= 1080;

  await checkNoOverflow(runner, page, label);
  runner.check(`${label} 会话栏可见`, await page.evaluate(visibleExpr('.sessions')));
  runner.check(`${label} 主区可见`, await page.evaluate(visibleExpr('.chat-col')));
  runner.check(
    `${label} 右侧面板可见（默认展开）`,
    await page.evaluate(visibleExpr('.right-panel')),
  );
  runner.check(
    `${label} 三栏并排（无遮挡）`,
    await page.evaluate(`(() => {
      const rect = (s) => document.querySelector(s)?.getBoundingClientRect();
      const a = rect('.sessions'), b = rect('.chat-col'), c = rect('.right-panel');
      if (!a || !b || !c) return false;
      return a.right <= b.left + 1 && b.right <= c.left + 1;
    })()`),
  );
  const sessions = await page.evaluate(rectExpr('.sessions'));
  const right = await page.evaluate(rectExpr('.right-panel'));
  // ≥1024 的右栏宽度来自「拖过的宽度」（inline style，默认 400），它盖掉了
  // ≤1080 那条 340px 的 CSS —— 这是拖动功能的既有行为，不是布局回归。
  runner.check(
    `${label} 侧栏/右栏宽度与改造前一致`,
    Math.round(sessions.w) === (narrow ? 210 : 258) && Math.round(right.w) === 400,
    JSON.stringify({ sessions: sessions.w, right: right.w }),
  );
  runner.check(
    `${label} 桌面不出现移动端结构`,
    !(await page.evaluate(visibleExpr('.topbar-menu'))) &&
      !(await page.evaluate(visibleExpr('.mobile-dock'))) &&
      !(await page.evaluate(visibleExpr('.sheet-grab'))) &&
      !(await page.evaluate(visibleExpr('.session-drawer-close'))),
  );

  // 桌面交互不变：会话头部分片打开终端 → 再点同一按钮收起
  await page.evaluate(clickExpression('.chat-head .chat-panel-tab[data-panel-tab="terminal"]'));
  await must(`${label} 会话头部终端按钮可用`, `!!document.querySelector('.terminal-panel')`, 3000);
  runner.check(
    `${label} 终端面板可见`,
    await page.evaluate(visibleExpr('.terminal-panel .term-status')),
  );
  await page.evaluate(clickExpression('.chat-head .chat-panel-tab[data-panel-tab="terminal"]'));
  await must(
    `${label} 再点一次收起面板（桌面手势不变）`,
    `!document.querySelector('.right-panel')`,
    3000,
  );
  await page.evaluate(clickExpression('.chat-head .chat-panel-tab[data-panel-tab="files"]'));
  await must(`${label} 会话头部文件按钮重新展开`, `!!document.querySelector('.right-panel')`, 3000);

  const composer = await page.evaluate(rectExpr('.composer'));
  const viewportHeight = await page.evaluate('window.innerHeight');
  runner.check(
    `${label} 输入框可见`,
    Boolean(composer) && composer.bottom <= viewportHeight + 1,
    JSON.stringify(composer),
  );

  // 权限仍是居中弹窗
  await page.evaluate(setterExpression('.composer textarea', '请删除 tmp/build.log'));
  await page.evaluate(clickExpression('.composer-actions .btn.primary'));
  await must(
    `${label} 权限弹窗出现`,
    `!!document.querySelector('.modal-actions .btn.primary')`,
    15000,
  );
  const modal = await page.evaluate(rectExpr('.modal'));
  runner.check(
    `${label} 权限仍是居中弹窗`,
    Boolean(modal) &&
      modal.w <= 521 &&
      Math.abs(modal.left + modal.w / 2 - width / 2) <= 2 &&
      modal.top > 0,
    JSON.stringify(modal),
  );
  await checkNoOverflow(runner, page, `${label} 权限弹窗`);
  await page.evaluate(clickExpression('.modal-actions .btn.primary'));
  await must(`${label} 允许后弹窗关闭`, `!document.querySelector('.modal-backdrop')`, 8000);
  await sleep(300);
  await shoot(page, `responsive-${width}.png`);
}

// ---------------------------------------------------------------------------
// allowlist self-test (T1053)
// ---------------------------------------------------------------------------

/**
 * 白名单自检：**反证** + 「旧 CSS 必抓到 / 新 CSS 必为空」。
 *
 * 这不是产品页面的一部分，而是**量具的校准**：把 T1045 修掉的那条真 bug
 * 重新放回去（旧 CSS 注回页面），确认探针抓得到；再把「真 bug 容器
 * `.settings-page`」塞进白名单，确认加了也白加（证明不成立 → 照旧红）。
 *
 * 为什么这条反证成立：`.settings-page` 自己就是那个横向滚动容器
 * （`overflow-y:auto` 让 overflow-x 计算出 `auto`，旧 CSS 下 scrollWidth 576 /
 * clientWidth 390），所以 `closest('.settings-page')` 命中它自己 → 老写法一句
 * `closest()` 就能把溢出整个吞掉。现在吞不掉，因为：
 *   · 白名单里没有 `.settings-page`，`validateAllowlist` 的反向清单也拒收它；
 *   · 强行塞进来（`E2E_ALLOW_EXTRA` 这种测试注入）也没有证明：id 不存在 →
 *     `unknown-proof`；借一条真证明（`textarea-reachable`）→ `not-textarea`。
 */
async function whitelistSelfTest({ runner, cdp, base }) {
  const page = await openPage(cdp, 'about:blank');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await page.send('Page.navigate', { url: `${base}/settings?mock=1` });
  await page.waitFor(`!!document.querySelector('.settings-page')`, 20000);
  // T1045 的现场是「服务」段（配对行 + 危险块，576 vs 390），不是首屏外观段。
  await page.evaluate(clickExpression('[data-testid="settings-tab-service"]'));
  await sleep(400);

  const fresh = await page.evaluate(overflowExpr());
  runner.check(
    '白名单自检：新 CSS 下设置页(服务段) 0 个横向滚动容器（量具不误报）',
    probeOk(fresh) && (fresh.scrollers?.length ?? -1) === 0,
    JSON.stringify(fresh),
  );

  // 旧 CSS（T1045 修之前）：单列按 max-content 定宽 + 提示 nowrap。
  await page.evaluate(`(() => {
    const style = document.createElement('style');
    style.id = 't1053-old-css';
    style.textContent = '@media (max-width: 900px) {\\n' +
      '  .settings-layout { align-items: flex-start; }\\n' +
      '  .settings-danger-hint { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }\\n' +
      '}';
    document.head.append(style);
    return true;
  })()`);
  await sleep(400);
  const broken = await page.evaluate(overflowExpr());
  const brokenPage = (broken.scrollers ?? []).filter((row) => row.sel.includes('settings-page'));
  const brokenOverflow = Math.max(
    0,
    ...brokenPage.map((row) => Number(row.scroll) - Number(row.client)),
  );
  // T1066 — the negative controls rest on a fixture precondition: the injected
  // old CSS must actually make `.settings-page` overflow (`over > 0`). If a
  // future `overflow:hidden` makes the injected page stop overflowing, the
  // controls must fail loudly with `fixture-did-not-overflow`, not silently
  // degrade into "nothing to report" while only the CSS assertion stays red.
  const fixtureValid = brokenPage.length > 0 && brokenOverflow > 0;
  log(
    `· 旧 CSS 实测：${
      brokenPage
        .map(
          (row) =>
            `${row.sel} scroll=${row.scroll} client=${row.client} over=${row.scroll - row.client}`,
        )
        .join('; ') || '(没抓到)'
    }`,
  );
  runner.check(
    '白名单自检 fixture 有效：注入旧 CSS 后 .settings-page 必须真的溢出（over > 0）',
    fixtureValid,
    fixtureValid
      ? `over=${brokenOverflow} ${JSON.stringify(brokenPage)}`
      : `fixture-did-not-overflow: ${JSON.stringify(brokenPage)}`,
  );
  runner.check(
    '白名单自检：旧 CSS 必抓到（.settings-page 横向滚，overflow 数字进报告）',
    fixtureValid && !probeOk(broken) && brokenPage.length > 0,
    fixtureValid
      ? JSON.stringify(broken)
      : `fixture-did-not-overflow: ${JSON.stringify(brokenPage)}`,
  );

  // 反证 ①：把已知 bug 容器塞进白名单，但不给证明。
  const noProof = await page.evaluate(
    overflowExpr([{ selector: '.settings-page', proof: 'settings-page-is-fine' }]),
  );
  log(`· 反证①（无证明）：${JSON.stringify(noProof.scrollers?.[0] ?? null)}`);
  runner.check(
    '反证①：白名单里塞 .settings-page（无证明）仍然红（unknown-proof）',
    fixtureValid &&
      !probeOk(noProof) &&
      noProof.scrollers.some(
        (row) => row.unproven === '.settings-page' && String(row.why).startsWith('unknown-proof'),
      ),
    fixtureValid ? JSON.stringify(noProof.scrollers) : 'fixture-did-not-overflow',
  );

  // 反证 ②：借一条**真实存在**的证明（textarea 那条），证明在设置页上不成立。
  const borrowed = await page.evaluate(
    overflowExpr([{ selector: '.settings-page', proof: 'textarea-reachable' }]),
  );
  log(`· 反证②（借证明）：${JSON.stringify(borrowed.scrollers?.[0] ?? null)}`);
  runner.check(
    '反证②：借 textarea 的证明给 .settings-page 仍然红（not-textarea）',
    fixtureValid &&
      !probeOk(borrowed) &&
      borrowed.scrollers.some(
        (row) => row.unproven === '.settings-page' && String(row.why).includes('not-textarea'),
      ),
    fixtureValid ? JSON.stringify(borrowed.scrollers) : 'fixture-did-not-overflow',
  );

  // 反证 ③：白名单条目的 selector 写错了（打错 class）→ 命中不到元素本身的
  // 溢出照旧被报，说明白名单不是「按名字放行」而是「按元素+证明放行」。
  const typo = await page.evaluate(
    overflowExpr([{ selector: '.settings-page-typo', proof: 'textarea-reachable' }]),
  );
  runner.check(
    '反证③：白名单 selector 打错 → 溢出照旧被报（不是按名字放行）',
    fixtureValid &&
      !probeOk(typo) &&
      typo.scrollers.some((row) => row.sel.includes('settings-page') && !row.unproven),
    fixtureValid ? JSON.stringify(typo.scrollers) : 'fixture-did-not-overflow',
  );

  await page.evaluate(`(() => {
    document.querySelector('#t1053-old-css')?.remove();
    return true;
  })()`);
  await sleep(150);
  const restored = await page.evaluate(overflowExpr());
  runner.check(
    '白名单自检：注入的旧 CSS 移除后回到 0 个横向滚动容器（没有污染后续断言）',
    probeOk(restored) && (restored.scrollers?.length ?? -1) === 0,
    JSON.stringify(restored),
  );

  // T1064 (option B — DOM-injected positive controls). The two allowlist proofs
  // that the normal mock never exercised at runtime (`.md table` on a narrow
  // viewport and `.git-diff-body`) are run *for real* here: inject one small
  // overflowing fixture of each, assert the probe hides it **via its runtime
  // proof**, and assert the element really scrolls (`scrollWidth > clientWidth`).
  // Removed immediately afterwards; the product mock is not touched.
  await page.evaluate(`(() => {
    const old = document.getElementById('t1064-fixture');
    if (old) old.remove();
    const wrap = document.createElement('div');
    wrap.id = 't1064-fixture';
    wrap.style.cssText = 'position:absolute;left:0;top:0;width:240px;opacity:0;pointer-events:none;';
    wrap.innerHTML =
      '<div class="md" style="width:240px">' +
        '<table id="t1064-table"><thead><tr>' +
          '<th style="white-space:nowrap">' + 'col-a-' + 'x'.repeat(200) + '</th>' +
          '<th style="white-space:nowrap">' + 'col-b-' + 'y'.repeat(200) + '</th>' +
        '</tr></thead><tbody><tr>' +
          '<td style="white-space:nowrap">' + 'cell-a-' + 'x'.repeat(200) + '</td>' +
          '<td style="white-space:nowrap">' + 'cell-b-' + 'y'.repeat(200) + '</td>' +
        '</tr></tbody></table>' +
      '</div>' +
      '<div class="git-diff-window" style="width:240px">' +
        '<div class="git-diff-body" id="t1064-diff" style="height:80px;overflow:auto">' +
          '<div class="diff-lines"><div class="diff-line">' +
            'const veryLongLine = "' + 'x'.repeat(400) + '";' +
          '</div></div>' +
        '</div>' +
      '</div>';
    document.body.append(wrap);
    return true;
  })()`);
  await sleep(150);
  const injected = await page.evaluate(overflowExpr());
  const fixtureScroll = await page.evaluate(`(() => {
    const table = document.getElementById('t1064-table');
    const diff = document.getElementById('t1064-diff');
    return {
      table: table ? { scroll: table.scrollWidth, client: table.clientWidth } : null,
      diff: diff ? { scroll: diff.scrollWidth, client: diff.clientWidth } : null,
    };
  })()`);
  const tableHidden = (injected.hidden ?? []).find(
    (row) => row.via === '.md table' && row.proof === 'table-scroll-on-narrow',
  );
  const diffHidden = (injected.hidden ?? []).find(
    (row) => row.via === '.git-diff-body' && row.proof === 'diff-preformatted',
  );
  runner.check(
    'T1064 运行期正控：注入的 .md table 被 table-scroll-on-narrow 证明藏起（真的能横滚）',
    probeOk(injected) &&
      Boolean(tableHidden) &&
      Boolean(fixtureScroll.table) &&
      fixtureScroll.table.scroll > fixtureScroll.table.client,
    JSON.stringify({
      hidden: tableHidden ?? null,
      fixture: fixtureScroll.table,
      scrollers: injected.scrollers,
    }),
  );
  runner.check(
    'T1064 运行期正控：注入的 .git-diff-body 被 diff-preformatted 证明藏起（真的能横滚）',
    probeOk(injected) &&
      Boolean(diffHidden) &&
      Boolean(fixtureScroll.diff) &&
      fixtureScroll.diff.scroll > fixtureScroll.diff.client,
    JSON.stringify({
      hidden: diffHidden ?? null,
      fixture: fixtureScroll.diff,
      scrollers: injected.scrollers,
    }),
  );
  await page.evaluate(`(() => {
    document.getElementById('t1064-fixture')?.remove();
    return true;
  })()`);
  await sleep(100);
  const afterFixture = await page.evaluate(overflowExpr());
  runner.check(
    'T1064 正控 fixture 已移除（没有污染后续断言）',
    probeOk(afterFixture) && (afterFixture.scrollers?.length ?? -1) === 0,
    JSON.stringify(afterFixture),
  );
  return page;
}

// ---------------------------------------------------------------------------
// orchestration
// ---------------------------------------------------------------------------

async function main() {
  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 182;
  const runner = createRunner().expect(EXPECTED_CHECKS);
  const state = { server: null, chrome: null, cdp: null };

  const cleanup = async () => {
    try {
      state.cdp?.close();
    } catch {
      /* ignore */
    }
    if (state.chrome) {
      state.chrome.proc.kill('SIGKILL');
    }
    if (state.server) await new Promise((resolve) => state.server.close(resolve));
  };

  try {
    await mkdir(OUT, { recursive: true });
    // 白名单先过形状/证明校验：证明找不到的条目在跑之前就该红。
    const allowProblems = validateAllowlist();
    runner.check(
      '白名单合法（每项有 reason + 存在的 proof，且不命中反向清单）',
      allowProblems.length === 0,
      allowProblems.join(' | ') || `allowlist=${allowlistSelector()}`,
    );
    buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    state.server = await startStaticServer({ port, distDir: DIST });
    log(`· dist 静态服务：${base}`);

    state.chrome = await startChrome();
    state.cdp = await connectCdp(state.chrome.wsUrl);
    log(`· chrome headless on :${state.chrome.port}`);

    const selected = VIEWPORTS.filter(
      (viewport) => ONLY.length === 0 || ONLY.includes(viewport.width),
    );
    runner.check(
      '选中的视口非空',
      selected.length > 0,
      `E2E_VIEWPORTS=${process.env.E2E_VIEWPORTS ?? '(all)'}`,
    );

    for (const viewport of selected) {
      const label = `${viewport.width}×${viewport.height} (${viewport.kind})`;
      log('');
      log(`▶ ${label}`);
      let page;
      try {
        page = await openMockPage(state.cdp, base, viewport);
        if (SHOTS_ONLY.has(viewport.width)) {
          await checkNoOverflow(runner, page, label);
          await shoot(page, `responsive-${viewport.width}.png`);
          continue;
        }
        if (viewport.kind === 'phone') await phoneScenario({ runner, page, viewport, base });
        else if (viewport.kind === 'tablet') await tabletScenario({ runner, page, viewport });
        else await desktopScenario({ runner, page, viewport });
      } catch (error) {
        if (page) await captureFailure(state.cdp, page.sessionId);
        if (!(error instanceof Error && /step failed/.test(error.message))) {
          runner.check(
            `${label} 场景执行无异常`,
            false,
            error instanceof Error ? error.message : String(error),
          );
        }
      }
    }

    log('');
    log('▶ 白名单自检（反证 + 旧 CSS / 新 CSS 复验）');
    try {
      await whitelistSelfTest({ runner, cdp: state.cdp, base });
    } catch (error) {
      runner.check(
        '白名单自检无异常',
        false,
        error instanceof Error ? error.message : String(error),
      );
    }
  } catch (error) {
    runner.check(
      '环境准备（dist / chrome）',
      false,
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    await cleanup();
  }

  const failed = runner.summary('E2E responsive web');
  process.exit(failed === 0 && runner.results.length > 0 ? 0 : 1);
}

void main();
