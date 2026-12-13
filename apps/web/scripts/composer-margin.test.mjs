#!/usr/bin/env node
/**
 * Composer breathing room — the frozen box from `docs/brand/COMPOSER.md`
 * § Layout. Two layers, one file:
 *
 *   node apps/web/scripts/composer-margin.test.mjs          # CSS + doc drift guard
 *   node apps/web/scripts/composer-margin.test.mjs --e2e    # + real DOM geometry
 *
 * User report (2026-12-04): 「输入框外面边界尽量留有 margin，各端设计都要这样
 * 设计…一处更改，所有对齐」. The card was flush with the left window edge and
 * the bottom. Pinned here:
 *
 *   1. the CSS carries the contract numbers (16px / 12px inline gutter, bottom
 *      `max(16px, env(safe-area-inset-bottom) + 8px)`, max-width 940px, 12px
 *      gap to the transcript) and the queue strip shares the card's gutter;
 *   2. the *document* carries the same numbers and all nine parity items — so
 *      the spec and the implementation cannot drift apart silently;
 *   3. `--e2e`: at 1280 / 1100 / 768 / 390 the DOM agrees — gutter =
 *      max(16, (column − 940) / 2) (12 below 768), card ≤ 940px, bottom gap
 *      16px (12px on phones). Screenshots in both themes.
 *
 * Screenshots: `apps/web/screenshots/composer-margin-{1280,1100,768,390}.png`
 * (+ `-dark` variants).
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { screenshots } from './screenshot-out.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const CSS = readFileSync(path.join(WEB_DIR, 'src', 'index.css'), 'utf8');
const DOC = readFileSync(path.join(REPO_ROOT, 'docs', 'brand', 'COMPOSER.md'), 'utf8');
const OUT = screenshots(WEB_DIR);

const NARROW_QUERY = '@media (max-width: 767px)';

/** Normalise a declaration block so `a:b` and `a: b;` compare the same. */
const norm = (text) =>
  text
    .replace(/\s+/g, ' ')
    .replace(/\s*;\s*/g, ';')
    .trim();

function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Body of the first `selector { … }` rule at or after `from`. */
function ruleBody(css, selector, from = 0, { topLevel = false } = {}) {
  const re = new RegExp(`(?:^|\\n)[ \\t]*${escapeRe(selector)} \\{`, 'g');
  re.lastIndex = from;
  let match;
  while ((match = re.exec(css))) {
    // Rules nested in `@media` also match the selector; the desktop contract
    // lives at the top level (`topLevel: true`), breakpoints are looked up
    // inside their own block instead.
    if (topLevel && depthAt(css, match.index) !== 0) continue;
    const open = css.indexOf('{', match.index);
    let depth = 0;
    for (let i = open; i < css.length; i += 1) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') {
        depth -= 1;
        if (depth === 0) return css.slice(open + 1, i);
      }
    }
    return null;
  }
  return null;
}

/** Brace depth before `index` (0 = top level, 1 = inside one `@media`). */
function depthAt(css, index) {
  let depth = 0;
  for (let i = 0; i < index; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') depth = Math.max(0, depth - 1);
  }
  return depth;
}

/** Every `@media (…) { … }` body, so a rule inside the right breakpoint is found. */
function mediaBodies(css, query) {
  const out = [];
  let from = 0;
  for (;;) {
    const at = css.indexOf(`${query} {`, from);
    if (at < 0) return out;
    const open = css.indexOf('{', at);
    let depth = 0;
    for (let i = open; i < css.length; i += 1) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          out.push(css.slice(open + 1, i));
          from = i;
          break;
        }
      }
    }
  }
}

/** The first narrow-screen block that styles the composer. */
function narrowBlock() {
  const block = mediaBodies(CSS, NARROW_QUERY).find((body) => ruleBody(body, '.composer'));
  assert.ok(block, `找不到 ${NARROW_QUERY} 里的 .composer 规则`);
  return block;
}

/** A markdown table row beginning with `| label |`. */
function docRow(label) {
  const line = DOC.split('\n').find((row) => row.startsWith(`| ${label} |`));
  assert.ok(line, `规范文档缺少「${label}」这一行`);
  return line;
}

// --------------------------------------------------------------------------
// 1. CSS = contract
// --------------------------------------------------------------------------

test('desktop: 16px inline gutter, 940px cap, bottom max(16px, safe-area + 8px)', () => {
  const body = ruleBody(CSS, '.composer', 0, { topLevel: true });
  assert.ok(body, '找不到 .composer 规则');

  // width: calc(100% - 32px) = 100% − 2 × 16px, then centred by auto margins.
  assert.match(norm(body), /width: calc\(100% - 32px\)/);
  assert.match(norm(body), /max-width: 940px/);
  // auto inline margins ⇒ centred; the gutter is the hard 16px floor.
  assert.match(norm(body), /margin: 0 auto max\(16px, env\(safe-area-inset-bottom, 0px\) \+ 8px\)/);
  // Card padding is part of the frozen box — now tokenised (14 / 14 / 10).
  assert.match(
    norm(body),
    /padding: var\(--dock-pad\) var\(--dock-pad\) var\(--dock-pad-bottom\)/,
  );
});

test('narrow (<768px): 12px inline gutter and 12px bottom floor', () => {
  const body = ruleBody(narrowBlock(), '.composer');
  assert.ok(body, '窄屏块里没有 .composer');

  assert.match(norm(body), /width: calc\(100% - 24px\)/);
  assert.match(norm(body), /margin: 0 auto max\(12px, env\(safe-area-inset-bottom, 0px\) \+ 8px\)/);
  assert.match(norm(body), /max-width: none/);
});

test('the queue strip shares the card gutter (same width, 8px above the card)', () => {
  const desktop = ruleBody(CSS, '.queue-bar', 0, { topLevel: true });
  assert.ok(desktop, '找不到 .queue-bar 规则');
  assert.match(norm(desktop), /width: calc\(100% - 32px\)/);
  assert.match(norm(desktop), /max-width: 940px/);
  assert.match(norm(desktop), /margin: 0 auto 8px/);

  const narrow = ruleBody(narrowBlock(), '.queue-bar');
  assert.ok(narrow, '窄屏块里没有 .queue-bar');
  assert.match(norm(narrow), /width: calc\(100% - 24px\)/);
  assert.match(norm(narrow), /margin: 0 auto 8px/);
});

test('transcript reserves the dock height + a 12px gap, on both layouts', () => {
  // 2026-12-07: 底栏是覆盖层，消息流要自己让出「卡片 + 12px」的高度。
  assert.match(
    norm(ruleBody(CSS, '.chat-scroll', 0, { topLevel: true })),
    /padding: 18px 24px calc\(var\(--composer-dock-h, var\(--composer-h, 84px\)\) \+ 12px\)/,
  );
  assert.match(
    norm(ruleBody(narrowBlock(), '.chat-scroll')),
    /padding: 14px 14px calc\(var\(--composer-dock-h, var\(--composer-h, 84px\)\) \+ 12px\)/,
  );
});

test('card anatomy: 22px radius, 32px circle inside a 44px hit box, 56px chip', () => {
  assert.match(
    norm(ruleBody(CSS, '.composer', 0, { topLevel: true })),
    /border-radius: var\(--dock-radius\)/,
  );

  // 2026-12-13 T835：宽屏（≥901px）也是 44 命中区 / 32 视觉 —— 盒放大、圆由
  // `::after` 画，负边距把多出的 12 收回去，布局占位仍是 32。
  const send = norm(ruleBody(CSS, '.composer .composer-send', 0, { topLevel: true }));
  assert.match(send, /width: 44px/);
  assert.match(send, /height: 44px/);
  assert.match(send, /margin: -6px/);
  assert.match(send, /border-radius: 8px/, '命中形状是方形（hitSlop），不是 50%');
  const ring = norm(ruleBody(CSS, '.composer .composer-send::after', 0, { topLevel: true }));
  assert.match(ring, /width: 32px/, '视觉圆仍是 32（由 ::after 画）');
  assert.match(ring, /border-radius: 50%/);

  const chip = norm(ruleBody(CSS, '.attach-chip', 0, { topLevel: true }));
  assert.match(chip, /min-height: 56px/);
  assert.match(chip, /border-radius: 8px/);

  // Phones: same numbers, but the box fills the 44px input row (no vertical inset).
  const row = mediaBodies(CSS, '@media (max-width: 900px)').find((body) =>
    ruleBody(body, '.composer-body'),
  );
  assert.ok(row, '找不到 ≤900 的输入行规则块');
  const phoneSend = norm(ruleBody(row, '.composer .composer-send'));
  assert.match(phoneSend, /width: 44px/, '窄屏发送圆的可点区域 = 元素盒 = 44');
  assert.match(phoneSend, /height: 44px/);
  assert.match(phoneSend, /margin: 0 -6px/, '44 盒 / 32 占位：负边距把多出的 12 收回去');
});

// --------------------------------------------------------------------------
// 2. Document = same numbers (one change, every client aligned)
// --------------------------------------------------------------------------

test('spec table carries the same geometry as the CSS', () => {
  const width = docRow('Card max width');
  assert.match(width, /940px/, '卡片最大宽度必须是 940px');
  assert.match(width, /940pt/, 'App 端必须是 940pt');

  const inline = docRow('Margin, inline');
  assert.match(inline, /16px/);
  assert.match(inline, /12px/, '窄屏边距必须是 12px');

  const bottom = docRow('Margin, bottom');
  assert.match(
    bottom,
    /max\(16px, env\(safe-area-inset-bottom\) \+ 8px\)/,
    '底部必须是 max(16px, safe+8px)',
  );
  assert.match(
    bottom,
    /max\(12px, env\(safe-area-inset-bottom\) \+ 8px\)/,
    '窄屏底部必须是 max(12px, safe+8px)',
  );
  assert.match(
    bottom,
    /max\(12pt, safeAreaBottom \+ 8pt\)/,
    'App 底部必须是 max(12pt, safeAreaBottom + 8pt)',
  );

  const gap = docRow('Gap to transcript');
  assert.match(gap, /12px/);

  const radius = docRow('Card radius / border');
  assert.match(radius, /22px/, '实现已是 22px 四边圆角');

  const padding = docRow('Card padding');
  assert.match(padding, /14px 14px 10px/, '实现是 上14 / 左右14 / 下10');

  const send = docRow('Send button');
  assert.match(send, /32×32/, '发送键是 32px 圆形（见 composer-state.test.mjs）');
  assert.match(send, /circle|50%/, '发送键要写清楚是圆形');
  // T662：手机档不再把**视觉**放大到 44 —— 视觉恒为 32，44 是命中区。
  assert.match(send, /44/, '触控目标仍是 44');
  assert.doesNotMatch(send, /<768px` → 44×44/, '旧的「手机放大到 44 视觉」必须删掉');

  const context = docRow('Context row (项目 · agent · 模型)');
  assert.match(context, /inside the card/, '上下文行已搬进卡片');

  const chip = docRow('Attachment chip');
  assert.match(chip, /56px/);
  assert.match(chip, /8px/);
});

test('spec describes the shipped card: four edges, in-card context row, two shadows, focus ring', () => {
  // 2026-12-07 收口：文档必须和实现同一步更新，否则「一处更改，所有对齐」
  // 这句就是空话。这些是 Web 卡片的四个结构事实。
  const border = docRow('Card radius / border');
  assert.match(border, /all four sides|four sides/i, '四边 1px 描边');

  const surface = docRow('Surface & elevation');
  assert.match(surface, /two-layer|two layers/i, '不是单层大阴影');
  assert.match(surface, /sheen/, '表面高光');

  const focus = docRow('Focus');
  assert.match(focus, /ring/, '焦点有外环，不只是改颜色');

  // 三种角色的规则必须写在文档里（user 气泡 / assistant 纯文本 / 上下文行）。
  const anatomy = DOC.slice(DOC.indexOf('## Anatomy'), DOC.indexOf('## States'));
  assert.match(anatomy, /roles are three|三种角色/, '缺「三种角色」的规则');
  assert.match(anatomy, /user\s*\nmessage|\*user\s+message\*|user message/, 'user 气泡');
  assert.match(anatomy, /assistant message/, 'assistant 纯文本');
  assert.match(anatomy, /context row/i, '上下文行');
});

test('spec lists all nine parity items (missing one = not done)', () => {
  const start = DOC.indexOf('## Feature parity');
  assert.ok(start > 0, '规范缺少 Feature parity 章节');
  const end = DOC.indexOf('\n## ', start + 1);
  const section = DOC.slice(start, end < 0 ? undefined : end);

  const items = section.split('\n').filter((line) => line.startsWith('- [ ]'));
  assert.equal(items.length, 9, `功能清单应为 9 条，实际 ${items.length} 条`);

  const required = [
    /Text input/i,
    /Send \/ stop toggle/i,
    /Image upload/i,
    /Attachment preview & delete/i,
    /Queue insert & delete/i,
    /Key hints/i,
    /Error surface/i,
    /Read-only \/ disabled state/i,
    /Overflow & growth/i,
  ];
  for (const pattern of required) {
    assert.match(section, pattern, `功能清单缺少 ${pattern}`);
  }
  // The 1–8 line growth is explicit, not "auto".
  assert.match(section, /1 to 8 lines/);
});

// --------------------------------------------------------------------------
// 3. Real DOM (opt-in: needs a build + headless Chrome)
// --------------------------------------------------------------------------

const CASES = [
  { width: 1280, height: 900, mobile: false, shell: true },
  { width: 1100, height: 800, mobile: false, shell: true },
  { width: 768, height: 1024, mobile: false, shell: false },
  { width: 390, height: 844, mobile: true, shell: false },
];

const MEASURE = `(() => {
  const card = document.querySelector('.composer');
  if (!card) return null;
  const column = card.parentElement?.parentElement ?? card.parentElement; // .composer-dock → .chat
  const cr = card.getBoundingClientRect();
  const kr = column.getBoundingClientRect();
  const cs = getComputedStyle(card);
  const bar = document.querySelector('.queue-bar');
  // 2026-12-07: 上下文行已经搬进卡片里（同一张悬浮卡），所以底部留白从卡片本身
  // 量；滚动区的底部留白 = 底栏高度 + 12px，用发布的变量核对而不是写死 12px。
  const scroll = document.querySelector('.chat-scroll');
  const dock = Number.parseFloat(
    getComputedStyle(document.documentElement).getPropertyValue('--composer-dock-h'),
  );
  return {
    viewport: window.innerWidth,
    viewportLeft: Math.round(cr.left * 10) / 10,
    columnWidth: Math.round(kr.width * 10) / 10,
    left: Math.round((cr.left - kr.left) * 10) / 10,
    right: Math.round((kr.right - cr.right) * 10) / 10,
    width: Math.round(cr.width * 10) / 10,
    bottomGap: Math.round((window.innerHeight - cr.bottom) * 10) / 10,
    barInsideCard: Boolean(card.querySelector('.context-bar-wrap')),
    radius: cs.borderTopLeftRadius,
    maxWidth: cs.maxWidth,
    marginBottom: cs.marginBottom,
    bar: bar
      ? {
          left: Math.round((bar.getBoundingClientRect().left - kr.left) * 10) / 10,
          width: Math.round(bar.getBoundingClientRect().width * 10) / 10,
        }
      : null,
    scrollBottom: scroll ? getComputedStyle(scroll).paddingBottom : null,
    dock: Number.isFinite(dock) ? dock : null,
  };
})()`;

/** Expected geometry, straight from the spec. The breakpoint is on the
 *  *viewport* (that is what the media query sees); the gutter is computed from
 *  the column the card actually lives in (sidebar + right panel included). */
function expected(viewportWidth, columnWidth) {
  const narrow = viewportWidth < 768;
  const gutter = narrow ? 12 : Math.max(16, (columnWidth - 940) / 2);
  const width = Math.min(columnWidth - (narrow ? 24 : 32), 940);
  return { gutter, width, bottomGap: narrow ? 12 : 16 };
}

async function runDomE2E() {
  const harness = await import('./lib/e2e-harness.mjs');
  const {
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
  } = harness;

  const runner = createRunner();
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
  await mkdir(OUT, { recursive: true });

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = await startStaticServer({ port, distDir: path.join(WEB_DIR, 'dist') });
  let chrome = null;
  let cdp = null;
  let sessionId = null;

  const shoot = async (page, file) => {
    const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
    const target = path.join(OUT, file);
    await writeFile(target, Buffer.from(data, 'base64'));
    log(`· 截图：${path.relative(WEB_DIR, target)}`);
  };

  try {
    chrome = await startChrome();
    cdp = await connectCdp(chrome.wsUrl);

    for (const item of CASES) {
      const page = await openPage(cdp, 'about:blank');
      sessionId = page.sessionId;
      if (item.shell) {
        // Same bootstrap the desktop shell seeds: the screenshot is the real
        // host window (badge + status pill), not a bare browser tab.
        await page.send('Page.addScriptToEvaluateOnNewDocument', {
          source: `window.__NINI_DESKTOP__ = { shell: 'tauri', mode: 'host', port: 47821,
            workspace: 'default', project: '/Users/example/nini', projectSelected: true };`,
        });
      }
      await page.send('Emulation.setDeviceMetricsOverride', {
        width: item.width,
        height: item.height,
        deviceScaleFactor: 2,
        mobile: item.mobile,
      });
      await page.send('Page.navigate', {
        url: `${base}/?mock=1${item.shell ? '&mode=host' : ''}`,
      });
      const must = makeMust(runner, page.waitFor);
      await must(`${item.width} 输入区渲染`, `!!document.querySelector('.composer')`, 25000);
      await sleep(350); // let the card settle (fonts, ResizeObserver publish)

      const metrics = await page.evaluate(MEASURE);
      const want = expected(item.width, metrics.columnWidth);
      const label = `${item.width}px`;

      runner.check(
        `${label} 卡片宽度 ${Math.round(want.width)}px（≤ 940）`,
        Math.abs(metrics.width - want.width) <= 1 && metrics.width <= 940.5,
        JSON.stringify(metrics),
      );
      runner.check(
        `${label} 左右边距各 ${Math.round(want.gutter)}px`,
        Math.abs(metrics.left - want.gutter) <= 1 && Math.abs(metrics.right - want.gutter) <= 1,
        JSON.stringify({ left: metrics.left, right: metrics.right, want: want.gutter }),
      );
      runner.check(
        `${label} 底部留白 ${want.bottomGap}px（从卡片底边量）`,
        Math.abs(metrics.bottomGap - want.bottomGap) <= 1,
        JSON.stringify({ bottomGap: metrics.bottomGap, want: want.bottomGap }),
      );
      runner.check(
        `${label} 上下文行在卡片内部（同一张悬浮卡）`,
        metrics.barInsideCard === true,
        JSON.stringify({ barInsideCard: metrics.barInsideCard }),
      );
      runner.check(
        `${label} 卡片不贴窗口左边缘`,
        metrics.viewportLeft >= 11.5,
        JSON.stringify({ viewportLeft: metrics.viewportLeft }),
      );
      runner.check(
        `${label} 转录区底部留白 = 底栏高度 + 12px（不是写死的 12px）`,
        Number.parseFloat(metrics.scrollBottom) >= 24 &&
          metrics.dock !== null &&
          Math.abs(Number.parseFloat(metrics.scrollBottom) - (metrics.dock + 12)) <= 1,
        JSON.stringify({ scrollBottom: metrics.scrollBottom, dock: metrics.dock }),
      );

      // Light first, then (1280 only) the wide-column cap proof, then dark.
      await shoot(page, `composer-margin-${item.width}.png`);

      // 1280 only: the files panel is open by default (three-column desk), so
      // the column is narrower than 940 and the 16px floor is what we measure
      // above. Close it to prove the *cap*: card 940px, gutter (column−940)/2.
      if (item.width === 1280) {
        await page.evaluate(`document.querySelector('.chat-panel-tab.is-active')?.click()`);
        await must('关闭文件面板（露出宽列）', `!document.querySelector('.right-panel')`, 5000);
        await sleep(350);
        const wide = await page.evaluate(MEASURE);
        const wantWide = expected(item.width, wide.columnWidth);
        runner.check(
          `1280px 宽列：卡片封顶 940px 且居中（左右各 ${Math.round(wantWide.gutter)}px）`,
          Math.abs(wide.width - 940) <= 1 &&
            Math.abs(wide.left - wantWide.gutter) <= 1 &&
            Math.abs(wide.right - wantWide.gutter) <= 1,
          JSON.stringify(wide),
        );
        await shoot(page, 'composer-margin-1280-wide.png');
      }

      await page.evaluate(`document.documentElement.setAttribute('data-theme', 'dark')`);
      await sleep(120);
      await shoot(page, `composer-margin-${item.width}-dark.png`);

      await page.send('Page.close');
      sessionId = null;
    }

    const failed = runner.summary('composer margin e2e');
    if (failed > 0) throw new Error(`${failed} 项几何断言失败`);
  } catch (error) {
    if (sessionId && cdp) await captureFailure(cdp, sessionId);
    throw error;
  } finally {
    cdp?.close?.();
    chrome?.proc?.kill('SIGTERM');
    server.close();
  }
}

if (process.argv.includes('--e2e')) {
  test('DOM: 1280 / 1100 / 768 / 390 geometry matches the spec', { timeout: 300000 }, async () => {
    await runDomE2E();
  });
}
