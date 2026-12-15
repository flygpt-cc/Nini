#!/usr/bin/env node
/**
 * T839 — generic same-viewport interactive-element overlap audit.
 *
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/audit-hotzone-overlap.mjs
 *
 * T832 checked four hand-picked pairs (＋↔输入框 / ↵↔输入框 / ＋↔↵ /
 * 复制↔操作组) and re-ran the same set at other widths; the top bar, bottom
 * tabs, drawer close and everything else were never scanned. This script is
 * the generic observer: on each of 390 / 430 / 768 / 1024 / 1280 it collects
 * every visible on-screen `[role=button], button, a[href], [tabindex]` rect and
 * reports every pair whose rectangles intersect (`area > 0`), with area and
 * the full ancestor/nesting relation.
 *
 * It is an **audit** first: it exits 0 after printing the list unless
 * `--strict` is passed, and it is deliberately NOT in `npm test` / e2e-suite
 * until the allowlist below covers every existing pair and has been reviewed.
 * Report: ~/aitest/reports/20261213-web-hotzone-overlap-audit.md.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWeb,
  connectCdp,
  freePort,
  log,
  openPage,
  sleep,
  startChrome,
  startStaticServer,
  stopChrome,
} from './lib/e2e-harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');

/**
 * 合理重叠允许列表（每条带理由）。只有命中这里的相交对才算「设计如此」；
 * `--strict` 下任何未列出的相交对都会让脚本 exit 1。检查器进 CI 前必须先有
 * 这份允许列表（T839 的要求），目前还不进 npm test / e2e-suite。
 */
const ALLOWED_OVERLAPS = [
  {
    id: 'session-row-overlay-action',
    reason:
      '行尾 ⋯ 操作按钮（T822「行尾唯一入口」）绝对定位叠在整行 .session-item button 的右缘：' +
      '两个都是真实 button（兄弟节点，非嵌套），⋯ 自己 stopPropagation 开菜单、行其余区域点行；' +
      '叠放范围就是行尾 26/44 的操作槽，不是误盖住别的控件。',
    match: (a, b) =>
      (a.includes('button.session-item') && b.includes('button.session-action.session-dots')) ||
      (b.includes('button.session-item') && a.includes('button.session-action.session-dots')),
  },
];

function allowedReason(pair) {
  const hit = ALLOWED_OVERLAPS.find((rule) => rule.match(pair.a.desc, pair.b.desc));
  return hit ? `${hit.id}: ${hit.reason}` : null;
}

const VIEWPORTS = [
  { width: 390, height: 844, mobile: true, label: '390×844' },
  { width: 430, height: 932, mobile: true, label: '430×932' },
  { width: 768, height: 1024, mobile: true, label: '768×1024' },
  { width: 1024, height: 768, mobile: false, label: '1024×768' },
  { width: 1280, height: 900, mobile: false, label: '1280×900' },
];

const SELECTOR = '[role="button"], button, a[href], [tabindex]';

/** Runs in the page: collect visible on-screen interactive rects and all pairs. */
const SCAN = `(() => {
  const round = (n) => Math.round(n * 100) / 100;
  const describe = (el) => {
    const id = el.id ? '#' + el.id : '';
    const cls = typeof el.className === 'string' && el.className.trim()
      ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.')
      : '';
    const testid = el.getAttribute('data-testid');
    const text = (el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 24);
    const aria = el.getAttribute('aria-label');
    return [
      el.tagName.toLowerCase() + id + cls,
      testid ? '[data-testid="' + testid + '"]' : '',
      aria ? 'aria="' + aria + '"' : '',
      text ? 'text="' + text + '"' : '',
    ].filter(Boolean).join(' ');
  };
  /**
   * The on-screen box of an element: its border box clipped by the viewport and
   * by every ancestor whose overflow is not visible (.main is
   * overflow: hidden on narrow, so a list row scrolled under the bottom tabs
   * is not on screen there and must not count as overlapping them).
   */
  const visibleRect = (el) => {
    const r = el.getBoundingClientRect();
    let left = Math.max(0, r.left);
    let top = Math.max(0, r.top);
    let right = Math.min(innerWidth, r.right);
    let bottom = Math.min(innerHeight, r.bottom);
    let p = el.parentElement;
    while (p) {
      const style = getComputedStyle(p);
      if (style.overflowX !== 'visible' || style.overflowY !== 'visible') {
        const pr = p.getBoundingClientRect();
        if (style.overflowX !== 'visible') {
          left = Math.max(left, pr.left);
          right = Math.min(right, pr.right);
        }
        if (style.overflowY !== 'visible') {
          top = Math.max(top, pr.top);
          bottom = Math.min(bottom, pr.bottom);
        }
      }
      p = p.parentElement;
    }
    if (right - left <= 0.5 || bottom - top <= 0.5) return null;
    return { left, top, right, bottom };
  };
  const raw = [...document.querySelectorAll(${JSON.stringify(SELECTOR)})];
  const nodes = raw.filter((el) => {
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    if (Number(style.opacity) === 0) return false;
    // Disabled controls are still rendered touch targets (T832 measured them):
    // keep them in the audit.
    return visibleRect(el) !== null;
  });
  const items = nodes.map((el, index) => {
    const r = visibleRect(el);
    return {
      index,
      el,
      desc: describe(el),
      x: round(r.left), y: round(r.top),
      w: round(r.right - r.left), h: round(r.bottom - r.top),
      right: round(r.right), bottom: round(r.bottom),
    };
  });
  const pairs = [];
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      const a = items[i];
      const b = items[j];
      const w = Math.min(a.right, b.right) - Math.max(a.x, b.x);
      const h = Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y);
      if (w <= 0 || h <= 0) continue;
      const area = round(w * h);
      if (area <= 0.05) continue;
      const nested = a.el.contains(b.el) || b.el.contains(a.el);
      pairs.push({
        area,
        w: round(w),
        h: round(h),
        nested,
        a: { desc: a.desc, rect: { x: a.x, y: a.y, w: a.w, h: a.h } },
        b: { desc: b.desc, rect: { x: b.x, y: b.y, w: b.w, h: b.h } },
      });
    }
  }
  pairs.sort((p, q) => q.area - p.area);
  return {
    viewport: { w: innerWidth, h: innerHeight },
    scanned: nodes.length,
    descs: items.map((item) => item.desc + ' @' + item.x + ',' + item.y + ' ' + item.w + 'x' + item.h),
    pairs,
  };
})()`;

async function setViewport(page, vp) {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: vp.width,
    height: vp.height,
    deviceScaleFactor: 2,
    mobile: vp.mobile,
  });
}

async function openMockChat(page, base, label) {
  await page.send('Page.navigate', { url: `${base}/?mock=1&lang=zh` });
  await page.waitFor(`!!document.querySelector('.composer')`, 25000);
  await sleep(350);
  // Same mock session the touch-target audit uses (has a code block + composer).
  const opened = await page.evaluate(`(() => {
    const el = [...document.querySelectorAll('.session-item')]
      .find((node) => (node.textContent || '').includes('解释事件重放机制'));
    if (el) { el.click(); return true; }
    return false;
  })()`);
  if (!opened) log(`· ${label}：没找到 mock 会话（直接量当前屏）`);
  const chatOpen = await page.waitFor(
    `(() => {
      const col = document.querySelector('.chat-col');
      if (col && col.getBoundingClientRect().width > 100) return true;
      const shell = document.querySelector('.shell');
      return Boolean(shell && shell.getAttribute('data-narrow') === 'chat');
    })()`,
    15000,
  );
  if (!chatOpen) log(`· ${label}：会话没打开（量当前屏）`);
  await sleep(500);
  await page.evaluate(`(() => {
    const close = document.querySelector('.sheet-close');
    if (close && close.getBoundingClientRect().height > 0) close.click();
    return true;
  })()`);
  await sleep(300);
}

const main = async () => {
  const strict = process.argv.includes('--strict');
  if (!process.env.E2E_SKIP_BUILD) buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = await startStaticServer({ port, distDir: DIST });
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);
  const all = [];
  try {
    for (const vp of VIEWPORTS) {
      const page = await openPage(cdp, 'about:blank');
      await setViewport(page, vp);
      await openMockChat(page, base, vp.label);
      const record = async (tag) => {
        const scan = await page.evaluate(SCAN);
        log(
          `\n== ${tag}: scanned ${scan.scanned} interactive elements, ${scan.pairs.length} overlapping pair(s)`,
        );
        if (process.env.AUDIT_VERBOSE === '1') for (const desc of scan.descs) log(`  · ${desc}`);
        for (const pair of scan.pairs) {
          const allowed = allowedReason(pair);
          log(
            `OVERLAP ${tag} area=${pair.area} (${pair.w}×${pair.h}) nested=${pair.nested} ` +
              `status=${allowed ? 'allowed' : 'UNALLOWED'}\n` +
              `  A: ${pair.a.desc} @ ${JSON.stringify(pair.a.rect)}\n` +
              `  B: ${pair.b.desc} @ ${JSON.stringify(pair.b.rect)}` +
              (allowed ? `\n  why: ${allowed}` : ''),
          );
        }
        const unallowed = scan.pairs.filter((pair) => !allowedReason(pair)).length;
        all.push({ viewport: tag, scanned: scan.scanned, pairs: scan.pairs, unallowed });
      };
      await record(vp.label);
      // Narrow: the landing/list screen owns the bottom tabs; reset to it and
      // scan once more so those buttons are in the audit too.
      const narrowList = await page.evaluate(`(() => {
        const shell = document.querySelector('.shell');
        if (!shell || shell.getAttribute('data-narrow') !== 'chat') return false;
        const back = document.querySelector('[data-testid="chat-back"]');
        if (back) back.click();
        return true;
      })()`);
      if (narrowList) {
        await page.waitFor(
          `document.querySelector('.shell')?.getAttribute('data-narrow') !== 'chat'`,
          5000,
        );
        await sleep(400);
        await record(`${vp.label} 列表/底部 tab`);
      }
    }
  } finally {
    if (typeof stopChrome === 'function') await stopChrome(chrome).catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    if (cdp && typeof cdp.close === 'function') cdp.close();
  }
  const totalPairs = all.reduce((n, row) => n + row.pairs.length, 0);
  const totalUnallowed = all.reduce((n, row) => n + row.unallowed, 0);
  log(
    `\naudit total: ${totalPairs} pair(s) across ${all.length} viewports, ` +
      `${totalUnallowed} unallowed (allowed list: ${ALLOWED_OVERLAPS.map((rule) => rule.id).join(', ') || 'empty'})`,
  );
  if (strict && totalUnallowed > 0) process.exitCode = 1;
};

main().catch((error) => {
  log(String(error));
  process.exitCode = 1;
});
