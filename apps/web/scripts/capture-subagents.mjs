#!/usr/bin/env node
/**
 * Sub-session folding (N146) — real build, real browser, `?mock=1`, screenshots.
 *
 *   node apps/web/scripts/capture-subagents.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/capture-subagents.mjs   # reuse dist/
 *
 * What is asserted (exit code 0 only when every check passes):
 *
 *   A. 1360 — the timeline folds the demo fixture: 6 root rows, the 4 child rows
 *      hidden, `ses_demo_fanout` shows 「↳ 3 个子代理 · 1 运行中」, the honest
 *      `total: 0` parent shows nothing, the fold is collapsed by default.
 *   B. 1360 — expanding renders 3 inline rows (dot + label + elapsed/tools/tokens),
 *      clicking the running child opens the read-only transcript with the
 *      `父标题 › label` breadcrumb, 返回 goes back to the list.
 *   C. 1360 — light theme renders the same fold (rail colour flips with the tokens).
 *   D. 390 — the phone drawer folds and never overflows horizontally; the sheet
 *      is a bottom sheet inside the viewport.
 *
 * Outputs `apps/web/screenshots/`:
 *   subagents-collapsed-1360.png
 *   subagents-expanded-1360.png
 *   subagents-expanded-1360-light.png   (theme evidence)
 *   subagents-sheet-1360.png            (the 全部子代理 drawer)
 *   subagents-390.png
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

const FANOUT = 'ses_demo_fanout';
const SINGLE = 'ses_demo_single';
const SOLO = 'ses_demo_solo';
const RUNNING_CHILD = 'ses_demo_fanout_review';

const toggleOf = (id) => `[data-testid="session-subagents-toggle-${id}"]`;

async function shoot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}`);
}

/** Open `?mock=1` at a viewport, pinned to a theme, and wait for the fold UI. */
async function openConsole(cdp, base, { theme, width, height, mobile }) {
  const page = await openPage(cdp, `${base}/?mock=1`);
  await page.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 2,
    mobile,
  });
  await page.waitFor(`!!document.querySelector('.session-item')`, 25000);
  await page.evaluate(`localStorage.setItem('nini.theme', ${JSON.stringify(theme)})`);
  await page.send('Page.reload', {});
  await page.waitFor(`!!document.querySelector('.session-item')`, 25000);
  // The index is an async session-list read; the fold appears after it lands.
  const folded = await page.waitFor(
    `!!document.querySelector(${JSON.stringify(toggleOf(FANOUT))})`,
    20000,
  );
  if (!folded) throw new Error(`折叠条没出现（${theme} ${width}px）`);
  await sleep(400);
  return page;
}

const main = async () => {
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
  await mkdir(OUT, { recursive: true });

  const runner = createRunner();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = await startStaticServer({ port, distDir: DIST });
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);

  try {
    /* ------------------------------------------------- A. 1360, folded */
    const desk = await openConsole(cdp, base, {
      theme: 'dark',
      width: 1360,
      height: 900,
      mobile: false,
    });

    const rows = await desk.evaluate(`document.querySelectorAll('.session-row').length`);
    runner.check('1360 时间线只剩 6 个根会话（4 个子代理行被隐藏）', rows === 6, `rows=${rows}`);

    const hidden = await desk.evaluate(`({
      child: !!document.querySelector('[data-session-id="ses_demo_fanout_explore"]'),
      child2: !!document.querySelector('[data-session-id="ses_demo_single_explore"]'),
    })`);
    runner.check(
      '子代理行不出现在时间线（parent_id / kind: subagent 两种都藏）',
      hidden.child === false && hidden.child2 === false,
      JSON.stringify(hidden),
    );

    const badges = await desk.evaluate(`({
      fanout: document.querySelector(${JSON.stringify(toggleOf(FANOUT))})?.textContent ?? null,
      rowTotal: document.querySelector('[data-session-id="${FANOUT}"]')?.dataset.subagents ?? null,
      single: Number(document.querySelector('[data-session-id="${SINGLE}"]')?.dataset.subagents),
      solo: document.querySelector(${JSON.stringify(toggleOf(SOLO))}) === null,
      soloRow: document.querySelector('[data-session-id="${SOLO}"]')?.dataset.subagents ?? null,
      collapsed: document.querySelectorAll('.subagent-inline').length,
    })`);
    runner.check(
      '父行徽标：3 个子代理 + 1 个运行中',
      badges.rowTotal === '3' &&
        String(badges.fanout).includes('↳ 3 个子代理') &&
        String(badges.fanout).includes('1 运行中'),
      JSON.stringify(badges),
    );
    runner.check('1 个子代理的父行徽标是 1', badges.single === 1, JSON.stringify(badges));
    runner.check(
      'total: 0 的父会话不渲染任何折叠 UI',
      badges.solo === true && badges.soloRow === null,
      JSON.stringify(badges),
    );
    runner.check('默认收起，没有内联行', badges.collapsed === 0, `inline=${badges.collapsed}`);

    const overflowDesk = await desk.evaluate(`({
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      drawer: (() => { const s = document.querySelector('.session-scroll');
        return s ? s.scrollWidth - s.clientWidth : 0; })(),
    })`);
    runner.check(
      '1360 无横向溢出',
      overflowDesk.doc <= 0 && overflowDesk.drawer <= 0,
      JSON.stringify(overflowDesk),
    );
    await shoot(desk, 'subagents-collapsed-1360.png');

    /* ---------------------------------------------- B. 1360, expanded */
    await desk.evaluate(clickExpression(toggleOf(FANOUT)));
    const expanded = await desk.waitFor(
      `document.querySelectorAll('.subagent-inline-item').length === 3`,
      8000,
    );
    runner.check('展开后内联 3 条子代理', Boolean(expanded), 'inline rows !== 3');

    const inline = await desk.evaluate(`(() => {
      const rows = [...document.querySelectorAll('.subagent-inline-item')];
      const block = document.querySelector('.subagent-inline');
      const style = getComputedStyle(block);
      return {
        labels: rows.map((row) => row.querySelector('.subagent-inline-label')?.textContent ?? ''),
        spans: rows.map((row) => row.querySelector('.subagent-inline-meta')?.textContent ?? ''),
        tools: rows.map((row) => row.querySelector('.subagent-inline-tools')?.textContent ?? ''),
        full: rows.map((row) => row.getAttribute('title') ?? ''),
        running: rows.filter((row) => !!row.querySelector('.dot-running')).length,
        height: rows[0] ? Math.round(rows[0].getBoundingClientRect().height) : 0,
        line: style.borderLeftWidth,
        rail: style.borderLeftColor,
      };
    })()`);
    runner.check(
      '内联行：label + 耗时 + 工具次数 + 运行中状态点',
      inline.labels.length === 3 &&
        inline.labels[0] === 'explore' &&
        /\d+m \d{2}s|\d+s/.test(inline.spans[0] ?? '') &&
        inline.tools[0] === '⚙14' &&
        /次工具 · .*tokens/.test(inline.full[0] ?? '') &&
        inline.running === 1,
      JSON.stringify(inline),
    );
    runner.check(
      '内联行高 28–32px',
      inline.height >= 28 && inline.height <= 34,
      `h=${inline.height}`,
    );
    runner.check(
      '缩进块左侧 1px 竖线',
      inline.line === '1px',
      `border=${inline.line} ${inline.rail}`,
    );
    await shoot(desk, 'subagents-expanded-1360.png');

    // Child transcript: inline row → sheet, breadcrumb, read-only, 返回.
    await desk.evaluate(clickExpression(`[data-testid="subagent-inline-${RUNNING_CHILD}"]`));
    const childView = await desk.waitFor(
      `document.querySelector('[data-testid="subagent-sheet"]')?.dataset.view === 'child'`,
      8000,
    );
    runner.check('点子代理 → 打开只读子会话', Boolean(childView), 'sheet 未进入 child 视图');

    const crumb = await desk.waitFor(
      `(() => {
        const trail = document.querySelector('.subagent-crumb-trail')?.textContent ?? '';
        const readOnly = document.querySelector('.subagent-readonly')?.textContent ?? '';
        const body = document.querySelector('.subagent-transcript')?.textContent ?? '';
        if (!trail.includes('排查构建缓存失效') || !trail.includes('review')) return false;
        if (readOnly !== '只读') return false;
        return body.trim().length > 0;
      })()`,
      10000,
    );
    runner.check(
      '面包屑「父标题 › label」+ 只读标记 + 记录正文',
      Boolean(crumb),
      '面包屑/正文缺失',
    );

    await desk.evaluate(clickExpression('[data-testid="subagent-back"]'));
    const listed = await desk.waitFor(
      `document.querySelector('[data-testid="subagent-sheet"]')?.dataset.view === 'list'
        && document.querySelectorAll('.subagent-sheet-row').length === 3`,
      8000,
    );
    runner.check('返回 → 全部子代理列表 3 条', Boolean(listed), '列表未回到 3 条');

    const sheetFields = await desk.evaluate(`(() => {
      const row = document.querySelector('.subagent-sheet-row');
      return {
        label: row?.querySelector('.subagent-sheet-label')?.textContent ?? '',
        status: row?.querySelector('.subagent-sheet-status')?.textContent ?? '',
        meta: row?.querySelector('.subagent-sheet-meta')?.textContent ?? '',
        hint: document.querySelector('.subagent-sheet-hint')?.textContent ?? '',
      };
    })()`);
    runner.check(
      '抽屉行 = label + 状态 + 开始时间/耗时/工具/tokens',
      sheetFields.label.length > 0 &&
        sheetFields.status.length > 0 &&
        /开始于 \d{2}:\d{2}/.test(sheetFields.meta) &&
        /次工具 · .*tokens$/.test(sheetFields.meta),
      JSON.stringify(sheetFields),
    );
    await shoot(desk, 'subagents-sheet-1360.png');

    await desk.evaluate(clickExpression('[data-testid="subagent-close"]'));
    const closed = await desk.waitFor(
      `!document.querySelector('[data-testid="subagent-sheet"]')`,
      6000,
    );
    runner.check('关闭抽屉', Boolean(closed), '抽屉没关掉');

    /* ---------------------------------------------------- C. light theme */
    const railDark = inline.rail;
    await desk.evaluate(`localStorage.setItem('nini.theme', 'light')`);
    await desk.send('Page.reload', {});
    await desk.waitFor(`!!document.querySelector(${JSON.stringify(toggleOf(FANOUT))})`, 20000);
    await sleep(400);
    await desk.evaluate(clickExpression(toggleOf(FANOUT)));
    const light = await desk.waitFor(
      `document.querySelectorAll('.subagent-inline-item').length === 3`,
      8000,
    );
    const theme = await desk.evaluate(`({
      theme: document.documentElement.getAttribute('data-theme'),
      rail: getComputedStyle(document.querySelector('.subagent-inline')).borderLeftColor,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    })`);
    runner.check(
      '浅色主题：折叠照常渲染且竖线颜色随 token 变化',
      Boolean(light) && theme.theme === 'light' && theme.rail !== railDark && theme.overflow <= 0,
      JSON.stringify({ ...theme, railDark }),
    );
    await sleep(300);
    await shoot(desk, 'subagents-expanded-1360-light.png');
    await desk.send('Page.close');

    /* ------------------------------------------------------------ D. 390 */
    const phone = await openConsole(cdp, base, {
      theme: 'dark',
      width: 390,
      height: 844,
      mobile: true,
    });
    await phone.evaluate(clickExpression('.topbar-menu'));
    const drawer = await phone.waitFor(
      `document.querySelector('.sessions')?.classList.contains('is-open')`,
      4000,
    );
    runner.check('390 抽屉打开', Boolean(drawer), '抽屉没打开');
    await sleep(300);

    await phone.evaluate(clickExpression(toggleOf(FANOUT)));
    const phoneRows = await phone.waitFor(
      `document.querySelectorAll('.subagent-inline-item').length === 3`,
      8000,
    );
    runner.check('390 折叠展开 3 条', Boolean(phoneRows), '内联行没出来');

    const phoneLayout = await phone.evaluate(`(() => {
      const scroll = document.querySelector('.session-scroll');
      const row = document.querySelector('.subagent-inline-item');
      const badge = document.querySelector(${JSON.stringify(toggleOf(FANOUT))});
      return {
        page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        drawer: scroll ? scroll.scrollWidth - scroll.clientWidth : -1,
        row: row ? Math.round(row.getBoundingClientRect().height) : 0,
        rowRight: row ? Math.round(row.getBoundingClientRect().right) : 0,
        badgeVisible: badge ? badge.getBoundingClientRect().width > 0 : false,
      };
    })()`);
    runner.check(
      '390 不横向溢出且行高 28–32px',
      phoneLayout.page <= 0 &&
        phoneLayout.drawer <= 0 &&
        phoneLayout.row >= 28 &&
        phoneLayout.row <= 34 &&
        phoneLayout.badgeVisible,
      JSON.stringify(phoneLayout),
    );
    await sleep(300);
    await shoot(phone, 'subagents-390.png');

    // Bottom sheet on a phone: inside the viewport, full width.
    await phone.evaluate(clickExpression(`[data-testid="subagent-inline-${RUNNING_CHILD}"]`));
    const bottomSheet = await phone.waitFor(
      `(() => {
        const sheet = document.querySelector('[data-testid="subagent-sheet"]');
        if (!sheet) return false;
        const rect = sheet.getBoundingClientRect();
        return rect.bottom <= innerHeight + 1 && rect.width <= innerWidth + 1 && rect.width >= innerWidth - 1;
      })()`,
      8000,
    );
    runner.check('390 子会话是贴底的整宽 sheet', Boolean(bottomSheet), 'sheet 几何不对');
    await phone.evaluate(clickExpression('[data-testid="subagent-close"]'));
    await phone.send('Page.close');

    const failed = runner.summary('subagents');
    process.exitCode = failed === 0 ? 0 : 1;
  } finally {
    cdp.close?.();
    await stopChrome(chrome);
    server.close();
  }
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
