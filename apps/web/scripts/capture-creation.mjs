#!/usr/bin/env node
/**
 * T775 —— 窄屏创作 v1 的真实浏览器证据（`?mock=1`，没有 daemon）。
 *
 *   node apps/web/scripts/capture-creation.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/capture-creation.mjs
 *
 * 七张图：
 *
 *   t775-creation-narrow-home.png     390 我的作品：三件作品 + 段控计数 + FAB + 外壳
 *   t775-creation-narrow-work.png     390 作品详情·素材：封面 + 4 格分镜走 files.raw
 *   t775-creation-narrow-running.png  390 进行中（已提交 · 正在写）
 *   t775-creation-narrow-run.png      390 停止之后：真实用量口径 + 保留章节的文案
 *   t775-creation-narrow-degraded.png 390 `?files.raw=off`：文件名 + 大小 + 不支持预览
 *   t775-creation-narrow-new.png      390 新建后第一回合（雾港手记 · 大纲）
 *   t775-creation-wide-deeplink.png   1360 `?tab=creation`：不出现创作页，仍是原桌面控制台
 *
 * 盒子级断言（截图不能只说「看着还行」）：
 *   1. 三件作品都在，段控三段各有计数；空态不存在（有作品时不该出现）；
 *   2. 390 下 `documentElement.scrollWidth === clientWidth`，每个盒子都不越界；
 *   3. 首页是列表页（窄屏顶栏 + 底栏在）；进详情 / 进行中后两者都收起；
 *   4. 详情·素材：`files.raw` 在 → 有 `<img src="data:…">`；
 *      `?files.raw=off` → 只有文件名 + 大小 + 「此服务不支持预览」，**没有 `<img>`**；
 *   5. 进行中：用量写「未获取到用量」（mock 没有 console-log），停止后写
 *      「已停止 … 已生成的章节保留」，全文没有货币符号；
 *   6. 宽屏 1360：创作 DOM 一个节点都没有，`?tab=creation` 回落对话。
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWeb,
  clickExpression,
  connectCdp,
  freePort,
  log,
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
const OUT = screenshots(WEB_DIR);

const NARROW = { width: 390, height: 844 };
const WIDE = { width: 1360, height: 900 };

const checks = [];
const check = (name, pass, detail) => {
  checks.push({ name, pass, detail });
  log(`${pass ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
};

const shoot = async (page, name) => {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}`);
  return file;
};

const setViewport = async (page, size) => {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: size.width,
    height: size.height,
    deviceScaleFactor: 2,
    mobile: size === NARROW,
  });
  if (size === NARROW) {
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  }
  await sleep(500);
};

/** Document + every creation box: nothing may stick out horizontally. */
const overflowReport = (page) =>
  page.evaluate(`(() => {
    const doc = document.documentElement;
    const boxes = [...document.querySelectorAll(
      '.cr-page, .cr-scroll, .cr-row, .cr-segment, .cr-chapter-main, .cr-estimate, .cr-cost, .cr-media, .cr-media-fallback',
    )].map((element) => {
      const rect = element.getBoundingClientRect();
      return {
        cls: element.className,
        left: Math.round(rect.left),
        right: Math.round(rect.right),
        width: Math.round(rect.width),
      };
    });
    return {
      docScroll: doc.scrollWidth,
      docClient: doc.clientWidth,
      widest: boxes.reduce((acc, box) => (box.width > acc.width ? box : acc), { width: 0, cls: '' }),
      overflowing: boxes.filter((box) => box.right > window.innerWidth + 1 || box.left < -1),
    };
  })()`);

const visible = (page, selector) =>
  page.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden' && el.getClientRects().length > 0;
  })()`);

const chromeState = async (page) => ({
  topbar: await visible(page, '[data-testid="narrow-topbar"]'),
  tabs: await visible(page, '.bottom-tabs'),
});

const main = async () => {
  await mkdir(OUT, { recursive: true });
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
  const port = await freePort();
  const server = await startStaticServer({ port, distDir: DIST });
  const base = `http://127.0.0.1:${port}`;
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);

  try {
    /* ------------------------------------------- A. 390 我的作品（有作品） */
    const page = await openPage(cdp, `${base}/?mock=1&tab=creation&lang=zh`);
    await setViewport(page, NARROW);
    await page.waitFor(`!!document.querySelector('.topbar')`, 20000);
    const home = await page.waitFor(
      `(() => {
        const rows = document.querySelectorAll('[data-testid^="creation-work-"]');
        return rows.length === 3 ? { rows: rows.length } : null;
      })()`,
      20000,
    );
    check('390 创作首页渲染 3 件作品（深链 ?tab=creation）', Boolean(home), `rows=${home?.rows}`);

    const homeInfo = await page.evaluate(`(() => {
      const counts = [...document.querySelectorAll('.cr-segment-count')].map((el) => el.textContent);
      const body = document.body.textContent ?? '';
      return {
        counts,
        titles: [...document.querySelectorAll('.cr-row-title')].map((el) => el.textContent),
        progress: [...document.querySelectorAll('.cr-row-meta')].map((el) => el.textContent).join(' | '),
        empty: Boolean(document.querySelector('[data-testid="creation-empty"]')),
        money: /[¥￥]/.test(body),
        newButton: Boolean(document.querySelector('[data-testid="creation-new"]')),
      };
    })()`);
    check('段控三段都有计数', homeInfo.counts.length === 3, homeInfo.counts.join(' / '));
    check(
      '三件作品是 mock 的三件（不是占位行）',
      ['雨夜书店', '雨声 FM · 第 1 集', '周报模板包'].every((title) =>
        homeInfo.titles.includes(title),
      ),
      homeInfo.titles.join(' / '),
    );
    check(
      '进度是真实章数（第 4/12 章）',
      /第 4\/12 章/.test(homeInfo.progress),
      homeInfo.progress.slice(0, 60),
    );
    check('有作品时不渲染空态', homeInfo.empty === false);
    check('首页没有金额', homeInfo.money === false);
    check('新建入口在（FAB）', homeInfo.newButton === true);

    const homeChrome = await chromeState(page);
    check(
      '创作首页是列表页：窄屏顶栏 + 底部 tab 都在',
      homeChrome.topbar === true && homeChrome.tabs === true,
      JSON.stringify(homeChrome),
    );
    const homeOverflow = await overflowReport(page);
    check(
      '390 首页无横向滚动（scrollWidth == clientWidth）',
      homeOverflow.docScroll <= homeOverflow.docClient + 1 && homeOverflow.overflowing.length === 0,
      `scroll=${homeOverflow.docScroll} client=${homeOverflow.docClient} widest=${homeOverflow.widest.width}px(${homeOverflow.widest.cls})`,
    );
    const homeFile = await shoot(page, 't775-creation-narrow-home.png');

    /* ------------------------------------------ 390 作品详情·素材（有字节） */
    await page.evaluate(clickExpression('[data-testid="creation-work-rainy-bookstore"]'));
    await page.waitFor(`!!document.querySelector('[data-testid="creation-work"]')`, 8000);
    await sleep(300);
    const detailChrome = await chromeState(page);
    check(
      '作品详情是详情页：外壳收起（返回在页面自己的头部）',
      detailChrome.topbar === false && detailChrome.tabs === false,
      JSON.stringify(detailChrome),
    );

    await page.evaluate(clickExpression('[data-testid="creation-tab-assets"]'));
    await page.waitFor(`!!document.querySelector('[data-testid="creation-assets"]')`, 8000);
    await sleep(400);
    const mediaInfo = await page.evaluate(`(() => {
      const images = [...document.querySelectorAll('.cr-media-img')];
      return {
        count: images.length,
        dataUrl: images.filter((img) => img.getAttribute('src')?.startsWith('data:')).length,
        captions: [...document.querySelectorAll('.cr-media-caption')].map((el) => el.textContent),
        fallback: document.querySelectorAll('[data-testid="creation-media-fallback"]').length,
        money: /[¥￥]/.test(document.body.textContent ?? ''),
      };
    })()`);
    check(
      'files.raw 在：封面 + 4 格分镜都挂成 <img>（data: URL，字节来自 mock）',
      mediaInfo.count >= 5 && mediaInfo.dataUrl === mediaInfo.count,
      `img=${mediaInfo.count} data=${mediaInfo.dataUrl} captions=${mediaInfo.captions.length}`,
    );
    check('有字节时不出现降级行', mediaInfo.fallback === 0);
    check('素材页没有金额', mediaInfo.money === false);
    const detailOverflow = await overflowReport(page);
    check(
      '390 详情·素材无横向滚动',
      detailOverflow.docScroll <= detailOverflow.docClient + 1 &&
        detailOverflow.overflowing.length === 0,
      `scroll=${detailOverflow.docScroll} client=${detailOverflow.docClient}`,
    );
    const workFile = await shoot(page, 't775-creation-narrow-work.png');

    /* --------------------------------------------- 390 进行中（真实用量口径） */
    await page.evaluate(clickExpression('[data-testid="creation-work-back"]'));
    await page.waitFor(`!!document.querySelector('[data-testid="creation-home"]')`, 8000);
    await page.evaluate(clickExpression('[data-testid="creation-continue-w_demo-podcast"]'));
    await page.waitFor(`!!document.querySelector('[data-testid="creation-run"]')`, 8000);
    await sleep(300);

    const runIdle = await page.evaluate(`(() => ({
      heading: document.querySelector('[data-testid="creation-run-heading"]')?.textContent ?? '',
      usage: document.querySelector('[data-testid="creation-run-usage"]')?.textContent ?? '',
      chrome: (() => {
        const tabs = document.querySelector('.bottom-tabs');
        return tabs ? getComputedStyle(tabs).display !== 'none' : false;
      })(),
      next: document.querySelector('[data-testid="creation-run-next"]')?.textContent ?? '',
    }))()`);
    check(
      '进行中页显示作品与回合（大纲）',
      /雨声 FM/.test(runIdle.heading) && /大纲/.test(runIdle.heading),
      runIdle.heading,
    );
    check('进行中页也收起外壳', runIdle.chrome === false);
    check(
      '还没有调用时用量写「未获取到用量」',
      /未获取到用量/.test(runIdle.usage),
      runIdle.usage.replace(/\s+/g, ' ').slice(0, 80),
    );

    // 真的发一次 turn（mock 的 sessions/prompt/abort 都是真的），然后停止。
    await page.evaluate(clickExpression('[data-testid="creation-run-next"]'));
    await page.waitFor(
      `document.querySelector('[data-testid="creation-run-state"]')?.dataset.phase === 'running'`,
      10000,
    );
    await sleep(300);
    const runningFile = await shoot(page, 't775-creation-narrow-running.png');
    await page.evaluate(clickExpression('[data-testid="creation-run-stop"]'));
    await page.waitFor(
      `['stopped','failed'].includes(document.querySelector('[data-testid="creation-run-state"]')?.dataset.phase)`,
      10000,
    );
    await sleep(300);
    const runStopped = await page.evaluate(`(() => {
      const body = document.body.textContent ?? '';
      return {
        phase: document.querySelector('[data-testid="creation-run-state"]')?.dataset.phase ?? '',
        stopped: document.querySelector('[data-testid="creation-stopped"]')?.textContent ?? '',
        body: body.replace(/\\s+/g, ' '),
        money: /[¥￥]/.test(body),
      };
    })()`);
    check(
      '停止后落到 stopped 状态（abort 真的发出去了）',
      /stopped|failed/.test(runStopped.phase),
      runStopped.phase,
    );
    check(
      '停止文案是「已停止 … 已生成的章节保留」，不是「未产生费用」',
      /已停止/.test(runStopped.stopped) &&
        /已生成的章节保留/.test(runStopped.stopped) &&
        !/未产生费用/.test(runStopped.body),
      runStopped.stopped.replace(/\s+/g, ' ').slice(0, 80),
    );
    check('进行中页没有金额', runStopped.money === false);
    // 停止会触发控制台的 toast（「本轮已被用户中断」，信息类是 6s 自动消失）压住页脚；
    // 等它走掉再截图，否则脚注（停止 / 继续）被盖住，图就说明不了那一行文案在哪。
    await page.waitFor(`!document.querySelector('.toast')`, 12000);
    await sleep(300);
    const runOverflow = await overflowReport(page);
    check(
      '390 进行中页无横向滚动',
      runOverflow.docScroll <= runOverflow.docClient + 1 && runOverflow.overflowing.length === 0,
      `scroll=${runOverflow.docScroll} client=${runOverflow.docClient}`,
    );
    const runFile = await shoot(page, 't775-creation-narrow-run.png');

    /* ------------------------------- 390 降级：files.raw 关掉（老 daemon） */
    const degraded = await openPage(cdp, `${base}/?mock=1&files.raw=off&tab=creation&lang=zh`);
    await setViewport(degraded, NARROW);
    await degraded.waitFor(`!!document.querySelector('[data-testid="creation-home"]')`, 20000);
    await degraded.evaluate(clickExpression('[data-testid="creation-work-rainy-bookstore"]'));
    await degraded.waitFor(`!!document.querySelector('[data-testid="creation-work"]')`, 8000);
    await degraded.evaluate(clickExpression('[data-testid="creation-tab-assets"]'));
    await degraded.waitFor(
      `document.querySelectorAll('[data-testid="creation-media-fallback"]').length > 0`,
      8000,
    );
    await sleep(300);
    const degradedInfo = await degraded.evaluate(`(() => {
      const fallback = document.querySelector('[data-testid="creation-media-fallback"]');
      return {
        count: document.querySelectorAll('[data-testid="creation-media-fallback"]').length,
        images: document.querySelectorAll('.cr-media-img').length,
        text: fallback?.textContent ?? '',
      };
    })()`);
    check(
      'files.raw 缺席：封面 / 分镜降级成「文件名 + 大小 + 此服务不支持预览」',
      degradedInfo.count >= 5 && /此服务不支持预览/.test(degradedInfo.text),
      `fallbacks=${degradedInfo.count} text=${degradedInfo.text.replace(/\\s+/g, ' ').slice(0, 60)}`,
    );
    check('降级时不挂 <img>（不画坏图）', degradedInfo.images === 0, `img=${degradedInfo.images}`);
    const degradedFile = await shoot(degraded, 't775-creation-narrow-degraded.png');

    /* --------------------------- 390 新建作品（真的写三份契约文件 + 一个 turn） */
    const created = await openPage(cdp, `${base}/?mock=1&tab=creation&lang=zh`);
    await setViewport(created, NARROW);
    await created.waitFor(`!!document.querySelector('[data-testid="creation-home"]')`, 20000);
    await created.evaluate(clickExpression('[data-testid="creation-new"]'));
    await created.waitFor(`!!document.querySelector('[data-testid="creation-new"]')`, 8000);
    await created.evaluate(`(() => {
      const set = (selector, value) => {
        const el = document.querySelector(selector);
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      set('[data-testid="creation-input-title"]', '雾港手记');
      set('[data-testid="creation-input-idea"]', '雾港的灯塔每晚多亮一格');
      return true;
    })()`);
    await sleep(200);
    await created.evaluate(clickExpression('[data-testid="creation-form-storyboard"]'));
    await created.evaluate(clickExpression('[data-testid="creation-length-short"]'));
    await sleep(200);
    await created.evaluate(clickExpression('[data-testid="creation-start"]'));
    await created.waitFor(`!!document.querySelector('[data-testid="creation-run"]')`, 15000);
    await sleep(500);
    const createdInfo = await created.evaluate(`(() => ({
      heading: document.querySelector('[data-testid="creation-run-heading"]')?.textContent ?? '',
      state: document.querySelector('[data-testid="creation-run-state"]')?.dataset.phase ?? '',
      toast: document.querySelector('.toast')?.textContent ?? '',
    }))()`);
    check(
      '新建作品：真的建出作品并进到第 1 回合（大纲）',
      /雾港手记/.test(createdInfo.heading) && /大纲/.test(createdInfo.heading),
      createdInfo.heading,
    );
    const createdOverflow = await overflowReport(created);
    check(
      '390 新建页 / 进行中页无横向滚动',
      createdOverflow.docScroll <= createdOverflow.docClient + 1 &&
        createdOverflow.overflowing.length === 0,
      `scroll=${createdOverflow.docScroll} client=${createdOverflow.docClient}`,
    );
    const newFile = await shoot(created, 't775-creation-narrow-new.png');

    /* ------------------------------------- B. 宽屏 1360：不出现创作页 */
    const wide = await openPage(cdp, `${base}/?mock=1&tab=creation&lang=zh`);
    await setViewport(wide, WIDE);
    await wide.waitFor(`!!document.querySelector('.topbar')`, 20000);
    await sleep(600);
    const wideInfo = await wide.evaluate(`(() => ({
      host: Boolean(document.querySelector('.creation-host')),
      home: Boolean(document.querySelector('[data-testid="creation-home"]')),
      tabsVisible: (() => {
        const el = document.querySelector('.bottom-tabs');
        return el ? getComputedStyle(el).display !== 'none' : false;
      })(),
      topbarVisible: getComputedStyle(document.querySelector('.topbar')).display !== 'none',
      mainHidden: getComputedStyle(document.querySelector('.main')).display === 'none',
      width: window.innerWidth,
    }))()`);
    check(
      '≥901px：?tab=creation 不渲染创作页（宽屏没有创作 tab）',
      wideInfo.host === false &&
        wideInfo.home === false &&
        wideInfo.tabsVisible === false &&
        wideInfo.mainHidden === false,
      JSON.stringify(wideInfo),
    );
    check(
      '宽屏仍是原桌面控制台（顶栏在、三栏在）',
      wideInfo.topbarVisible === true && wideInfo.width === 1360,
    );
    const wideFile = await shoot(wide, 't775-creation-wide-deeplink.png');

    const failed = checks.filter((item) => !item.pass);
    log('');
    log(`结果：${checks.length - failed.length}/${checks.length} 通过`);
    for (const file of [
      homeFile,
      workFile,
      runningFile,
      runFile,
      degradedFile,
      newFile,
      wideFile,
    ]) {
      log(`· 截图：${path.relative(WEB_DIR, file)}`);
    }
    if (failed.length > 0) {
      process.exitCode = 1;
      throw new Error(`失败 ${failed.length} 条：${failed.map((item) => item.name).join(' / ')}`);
    }
  } finally {
    cdp.close();
    chrome.proc.kill();
    server.close();
  }
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
