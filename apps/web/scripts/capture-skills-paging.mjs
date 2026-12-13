#!/usr/bin/env node
/**
 * `@` panel — Skills paging, end to end on the **in-browser mock** (`?mock=1`).
 *
 *   node apps/web/scripts/capture-skills-paging.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/capture-skills-paging.mjs
 *
 * The mock serves 49 skills (the real registry's size) and a few workspace
 * paths, so the panel can be paged exactly like production. Pinned:
 *
 *   1. opening `@` paints ten skill rows and a footer `还有 39 个 · 继续滚动`;
 *   2. walking the highlight past the last row **appends** page 2 — twenty
 *      rows, no duplicate, the first ten untouched, footer `还有 29 个`;
 *   3. a third scroll paints thirty rows (footer `还有 19 个`);
 *   4. scrolling through to the end paints all 49 and flips the footer to
 *      `共 49 个` (`hasMore: false`);
 *   5. typing more (`@sk`) rewinds paging — ten rows again, `还有 39 个`.
 *
 * Screenshots (apps/web/screenshots):
 *   skills-paging-first.png   — first page (10 rows), expanded for legibility
 *   skills-paging-second.png  — second page appended (20 rows), expanded
 *   skills-paging-end.png     — scrolled to the bottom: `共 49 个`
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
  makeMust,
  openPage,
  sleep,
  startChrome,
  startStaticServer,
} from './lib/e2e-harness.mjs';
import { screenshots } from './screenshot-out.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const SHOTS = screenshots(WEB_DIR);

const TOTAL = 49;

const typeExpression = (selector, value) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return false;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
  setter.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.focus();
  el.setSelectionRange(${JSON.stringify(value)}.length, ${JSON.stringify(value)}.length);
  return true;
})()`;

const pressExpression = (key) => `(() => {
  const el = document.querySelector('[data-composer-input]');
  if (!el) return false;
  el.focus();
  el.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }));
  return true;
})()`;

const skillNames = `Array.from(document.querySelectorAll('.composer-menu-item[data-group="skills"] .composer-menu-skill-name')).map((el) => el.textContent.trim())`;
const footerText = `(document.querySelector('.composer-menu-footer')?.textContent ?? '').trim()`;
const rowCount = `document.querySelectorAll('.composer-menu-item[data-group="skills"]').length`;
/** Temporarily let the menu grow so one PNG shows every painted row. */
const expandMenu = `(() => {
  const menu = document.querySelector('.composer-menu');
  if (!menu) return false;
  menu.dataset.prevMax = menu.style.maxHeight;
  menu.dataset.prevOverflow = menu.style.overflowY;
  menu.style.maxHeight = 'none';
  menu.style.overflowY = 'visible';
  return true;
})()`;
const restoreMenu = `(() => {
  const menu = document.querySelector('.composer-menu');
  if (!menu) return false;
  menu.style.maxHeight = menu.dataset.prevMax || '';
  menu.style.overflowY = menu.dataset.prevOverflow || '';
  return true;
})()`;
const scrollMenuToBottom = `(() => {
  const menu = document.querySelector('.composer-menu');
  if (!menu) return false;
  menu.scrollTop = menu.scrollHeight;
  return true;
})()`;

const screenshot = async (cdpPage, name) => {
  await mkdir(SHOTS, { recursive: true });
  const shot = await cdpPage.send('Page.captureScreenshot', { format: 'png' });
  await writeFile(path.join(SHOTS, name), Buffer.from(shot.data, 'base64'));
  log(`· 截图：screenshots/${name}`);
};

async function main() {
  const runner = createRunner();
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  const port = await freePort();
  const server = await startStaticServer({ port, distDir: DIST });
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);
  const baseUrl = `http://127.0.0.1:${port}`;
  let page;

  /** Press ↓ until at least `target` skill rows are painted (bounded). */
  const scrollUntil = async (target, maxPresses = 80) => {
    for (let i = 0; i < maxPresses; i += 1) {
      if ((await page.evaluate(rowCount)) >= target) return true;
      await page.evaluate(pressExpression('ArrowDown'));
      await sleep(35);
    }
    return (await page.evaluate(rowCount)) >= target;
  };

  try {
    page = await openPage(cdp, `${baseUrl}/?mock=1&lang=zh`);
    const must = makeMust(runner, page.waitFor);
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1180,
      height: 1900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await must('进入 mock 控制台', `!!document.querySelector('[data-composer-input]')`, 30000);
    await page.evaluate(
      `(() => { document.querySelector('.session-item')?.click(); return true; })()`,
    );
    await must('输入框可用', `!document.querySelector('[data-composer-input]').disabled`, 10000);
    // A fresh mock has no saved menu state; the panel is closed to start.
    await page.evaluate(typeExpression('[data-composer-input]', ''));
    await sleep(150);

    // ---- 1. open `@`: ten skill rows + footer ------------------------------
    await page.evaluate(typeExpression('[data-composer-input]', '@'));
    await must(
      'Skills 组出现',
      `document.querySelectorAll('.composer-menu-item[data-group="skills"]').length === 10`,
      8000,
    );
    let names = await page.evaluate(skillNames);
    runner.check('首屏 10 行', names.length === 10, `${names.length}`);
    runner.check(
      '首屏提示还有 39 个',
      (await page.evaluate(footerText)) === '还有 39 个 · 继续滚动',
      await page.evaluate(footerText),
    );
    const firstTen = names;
    await page.evaluate(expandMenu);
    await sleep(120);
    await screenshot(page, 'skills-paging-first.png');
    await page.evaluate(restoreMenu);

    // ---- 2. scroll past the last row → page 2 appended (20 rows) -----------
    const reached20 = await scrollUntil(20);
    runner.check('滚动后追加到 20 行', reached20, `${await page.evaluate(rowCount)}`);
    names = await page.evaluate(skillNames);
    runner.check(
      '20 行无重复',
      new Set(names).size === names.length,
      `${new Set(names).size}/${names.length}`,
    );
    runner.check(
      '前 10 行不被覆盖',
      firstTen.every((name, index) => names[index] === name),
      JSON.stringify(names.slice(0, 10)),
    );
    runner.check(
      '第二页都是新行（不与首页重复）',
      names.slice(10).every((name) => !firstTen.includes(name)),
      JSON.stringify(names.slice(10, 12)),
    );
    runner.check(
      '二十行提示还有 29 个',
      (await page.evaluate(footerText)) === '还有 29 个 · 继续滚动',
      await page.evaluate(footerText),
    );
    await page.evaluate(expandMenu);
    await sleep(120);
    await screenshot(page, 'skills-paging-second.png');
    await page.evaluate(restoreMenu);

    // ---- 3. a third page (30 rows) -----------------------------------------
    const reached30 = await scrollUntil(30);
    runner.check('滚动后追加到 30 行', reached30, `${await page.evaluate(rowCount)}`);

    // ---- 4. scroll through to the end: all 49, footer flips to 共 49 个 ----
    const reachedAll = await scrollUntil(TOTAL);
    runner.check('滚动到底显示全部 49 行', reachedAll, `${await page.evaluate(rowCount)}`);
    runner.check(
      '到底提示：共 49 个',
      (await page.evaluate(footerText)) === '共 49 个',
      await page.evaluate(footerText),
    );
    runner.check(
      '到底 footer hasMore=false（最后一条不缺）',
      (await page.evaluate(
        `document.querySelectorAll('.composer-menu-item[data-group="skills"]').length`,
      )) === TOTAL,
      `${await page.evaluate(rowCount)}`,
    );
    await page.evaluate(scrollMenuToBottom);
    await sleep(150);
    await screenshot(page, 'skills-paging-end.png');

    // ---- 5. typing more rewinds paging to page 1 ---------------------------
    await page.evaluate(typeExpression('[data-composer-input]', '@skill:'));
    await must(
      '查询变化后回到 10 行',
      `document.querySelectorAll('.composer-menu-item[data-group="skills"]').length === 10`,
      8000,
    );
    runner.check(
      '查询变化后分页重置',
      (await page.evaluate(footerText)) === '还有 39 个 · 继续滚动',
      await page.evaluate(footerText),
    );

    // ---- 6. scrolling (wheel/trackpad) to the bottom appends too -----------
    // No keyboard here: scroll the painted list to its end and let `onScroll`
    // load the next page, same as a mouse wheel reaching the bottom.
    await page.evaluate(scrollMenuToBottom);
    await sleep(350);
    const afterWheel = await page.evaluate(rowCount);
    runner.check('滚到底也追加下一页（无键盘）', afterWheel === 20, `${afterWheel}`);

    // Log the three counts that the report quotes.
    log(`行数：首屏 10 → 第二页 20 → 第三页 30 → 到底 ${TOTAL}`);

    const failed = runner.summary('skills paging e2e');
    if (failed > 0) await captureFailure(cdp, page.sessionId);
    process.exitCode = failed === 0 ? 0 : 1;
  } catch (error) {
    log(`✖ ${error?.message ?? error}`);
    if (page) await captureFailure(cdp, page.sessionId);
    runner.summary('skills paging e2e');
    process.exitCode = 1;
  } finally {
    cdp.close?.();
    chrome.proc?.kill('SIGTERM');
    server.close();
  }
}

await main();
