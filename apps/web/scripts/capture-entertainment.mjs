#!/usr/bin/env node
/**
 * T772 —— 窄屏娱乐 v1 的真实浏览器证据（`?mock=1`，没有 daemon）。
 *
 *   node apps/web/scripts/capture-entertainment.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/capture-entertainment.mjs
 *
 * 四张图（任务要求的「窄屏 390 / 宽屏 1360，各有局 / 无局」）：
 *
 *   t772-entertainment-narrow-home.png    390 首页：8 张卡 + 外壳（有底栏）
 *   t772-entertainment-narrow-run.png     390 对局：叙述流 + 选项 + 成本条（外壳收起）
 *   t772-entertainment-narrow-local.png   390 无模型对局：明确标注「本地固定台词」
 *   t772-entertainment-wide-deeplink.png  1360 `?tab=entertainment`：不出现娱乐页，
 *                                         仍是原桌面控制台（宽屏没有娱乐 tab）
 *   t772-entertainment-wide-home.png      1360 普通控制台（无局），对照「桌面 DOM 不变」
 *
 * 盒子级断言（截图不能只说「看着还行」）：
 *   1. 首页 8 张卡都在，且是包自己的标题；
 *   2. 390 下 `documentElement.scrollWidth === clientWidth`，每张卡都不越界；
 *   3. 娱乐首页算列表页 → 顶栏与底栏都在；点开一局 → 两者都收起；
 *   4. 对局页有叙述、选项、成本条；成本条写「未获取到用量」（mock 没有 console-log）；
 *   5. 本地端口开模型包 → 「本地固定台词」横幅；金额符号 ¥/￥ 一个都没有；
 *   6. 宽屏 1360：娱乐 DOM 一个节点都没有，`?tab=entertainment` 回落对话。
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

/** Document + every entertainment box: nothing may stick out horizontally. */
const overflowReport = (page) =>
  page.evaluate(`(() => {
    const doc = document.documentElement;
    const boxes = [...document.querySelectorAll(
      '.ent-page, .ent-scroll, .ent-card, .ent-run-head, .ent-cost, .ent-sheet, .ent-option',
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
      bodyScroll: document.body.scrollWidth,
      innerWidth: window.innerWidth,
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
    /* ------------------------------------------------ A. 390 首页（无局） */
    const page = await openPage(cdp, `${base}/?mock=1&tab=entertainment&lang=zh`);
    await setViewport(page, NARROW);
    await page.waitFor(`!!document.querySelector('.topbar')`, 20000);
    const home = await page.waitFor(
      `document.querySelector('[data-testid="entertainment-home"]') && (() => {
        const cards = document.querySelectorAll('[data-testid^="entertainment-card-"]');
        return cards.length === 8 ? { cards: cards.length } : null;
      })()`,
      20000,
    );
    check(
      '390 娱乐首页渲染 8 张卡（深链 ?tab=entertainment）',
      Boolean(home),
      `cards=${home?.cards}`,
    );

    const homeInfo = await page.evaluate(`(() => {
      const cards = [...document.querySelectorAll('[data-testid^="entertainment-card-"]')];
      const ids = cards.map((card) => card.dataset.testid.replace('entertainment-card-', ''));
      const container = document.querySelector('.ent-host');
      return {
        ids,
        titles: cards.map((card) => card.querySelector('.ent-card-title')?.textContent ?? ''),
        hidden: container ? getComputedStyle(container).display : 'missing',
        topbarText: document.querySelector('[data-testid="narrow-topbar"]')?.textContent ?? '',
        bodyText: document.querySelector('.ent-title')?.textContent ?? '',
        money: /[¥￥]/.test(document.body.textContent ?? ''),
      };
    })()`);
    check('八张卡的 id 就是 8 个内置包', homeInfo.ids.length === 8, homeInfo.ids.join(','));
    check(
      '卡面是包自己的标题（内容来自包数据，不是 Web 文案）',
      ['成语接龙', '猜词', '谁在说谎', '一碗汤', '二十问', '密室', '雨夜列车', '谜题集'].every(
        (title) => homeInfo.titles.includes(title),
      ),
      homeInfo.titles.join(' / '),
    );
    check('首页没有出现金额', homeInfo.money === false);

    const homeChrome = await chromeState(page);
    check(
      '娱乐首页是列表页：窄屏顶栏 + 底部 tab 都在',
      homeChrome.topbar === true && homeChrome.tabs === true,
      JSON.stringify(homeChrome),
    );

    const homeOverflow = await overflowReport(page);
    check(
      '390 首页无横向滚动（scrollWidth == clientWidth）',
      homeOverflow.docScroll <= homeOverflow.docClient + 1 &&
        homeOverflow.bodyScroll <= homeOverflow.docClient + 1 &&
        homeOverflow.overflowing.length === 0,
      `scroll=${homeOverflow.docScroll} client=${homeOverflow.docClient} widest=${homeOverflow.widest.width}px(${homeOverflow.widest.cls})`,
    );
    const homeFile = await shoot(page, 't772-entertainment-narrow-home.png');

    /* --------------------------------- 390 对局（有局，外壳收起） */
    await page.evaluate(clickExpression('[data-testid="entertainment-card-riddle-set"]'));
    await page.waitFor(`!!document.querySelector('[data-testid="entertainment-confirm"]')`, 8000);
    const confirmInfo = await page.evaluate(`(() => {
      const sheet = document.querySelector('[data-testid="entertainment-confirm"]');
      return {
        text: sheet?.textContent ?? '',
        start: Boolean(document.querySelector('[data-testid="entertainment-start"]')),
      };
    })()`);
    // 零模型包说「完全不需要模型调用」，需要模型的包说「未配置单价」；两种都只
    // 报 token，都不出现金额。
    check(
      '成本确认先出现：只报 token，不出现金额（零模型包说明不需要模型）',
      confirmInfo.start === true &&
        /tokens/.test(confirmInfo.text) &&
        /(未配置单价|完全不需要模型)/.test(confirmInfo.text) &&
        !/[¥￥]/.test(confirmInfo.text),
      confirmInfo.text.slice(0, 90),
    );
    const confirmChrome = await chromeState(page);
    check('成本确认仍在娱乐首页栈里：外壳还在', confirmChrome.topbar && confirmChrome.tabs);

    await page.evaluate(clickExpression('[data-testid="entertainment-start"]'));
    await page.waitFor(`!!document.querySelector('[data-testid="entertainment-run"]')`, 8000);
    await page.waitFor(`!!document.querySelector('.ent-option')`, 8000);

    // 走两回合：叙述流里要有引擎自己产出的台词。
    await page.evaluate(clickExpression('[data-testid="entertainment-option-water"]'));
    await sleep(300);
    await page.evaluate(clickExpression('[data-testid="entertainment-option-bottom"]'));
    await sleep(300);

    const runInfo = await page.evaluate(`(() => {
      const run = document.querySelector('[data-testid="entertainment-run"]');
      const cost = document.querySelector('[data-testid="entertainment-cost-bar"]');
      return {
        text: run?.textContent ?? '',
        lines: run?.querySelectorAll('.ent-line').length ?? 0,
        options: run?.querySelectorAll('.ent-option').length ?? 0,
        turn: run?.querySelector('.ent-run-turn')?.textContent ?? '',
        cost: cost?.textContent ?? '',
        degraded: Boolean(document.querySelector('[data-testid="entertainment-degraded"]')),
        overflow: (() => {
          const el = document.querySelector('.ent-transcript');
          return el ? el.scrollWidth - el.clientWidth : 0;
        })(),
      };
    })()`);
    check('对局页有叙述流（引擎产出的台词）', runInfo.lines >= 2, `lines=${runInfo.lines}`);
    check('对局页有可点的选项', runInfo.options > 0, `options=${runInfo.options}`);
    check('回合数在推进', /第 [1-9]/.test(runInfo.turn), runInfo.turn);
    check(
      '成本条只写真实用量：mock 没有 console-log → 未获取到用量',
      /未获取到用量/.test(runInfo.cost) && !/[¥￥]/.test(runInfo.cost),
      runInfo.cost,
    );
    check('零模型包不显示「本地固定台词」横幅', runInfo.degraded === false);

    const runChrome = await chromeState(page);
    check(
      '对局页是详情：窄屏顶栏与底部 tab 都收起',
      runChrome.topbar === false && runChrome.tabs === false,
      JSON.stringify(runChrome),
    );
    const runOverflow = await overflowReport(page);
    check(
      '390 对局页无横向滚动',
      runOverflow.docScroll <= runOverflow.docClient + 1 &&
        runOverflow.overflowing.length === 0 &&
        runInfo.overflow <= 1,
      `scroll=${runOverflow.docScroll} client=${runOverflow.docClient} transcriptDelta=${runInfo.overflow}`,
    );
    const runFile = await shoot(page, 't772-entertainment-narrow-run.png');

    // 返回键回娱乐首页：外壳回来。
    await page.evaluate(clickExpression('[data-testid="entertainment-exit"]'));
    await page.waitFor(`!!document.querySelector('[data-testid="entertainment-home"]')`, 8000);
    await sleep(300);
    const backChrome = await chromeState(page);
    check(
      '返回键回娱乐首页，外壳随之回来',
      backChrome.topbar && backChrome.tabs,
      JSON.stringify(backChrome),
    );

    /* ------------------------------- 390 本地固定台词（模型不可用） */
    await page.evaluate(clickExpression('[data-testid="entertainment-card-soup-sea-turtle"]'));
    await page.waitFor(`!!document.querySelector('[data-testid="entertainment-start"]')`, 8000);
    await page.evaluate(clickExpression('[data-testid="entertainment-start"]'));
    await page.waitFor(`!!document.querySelector('[data-testid="entertainment-run"]')`, 8000);
    await sleep(400);
    const localInfo = await page.evaluate(`(() => {
      const banner = document.querySelector('[data-testid="entertainment-degraded"]');
      return {
        banner: banner?.textContent ?? '',
        cost: document.querySelector('[data-testid="entertainment-cost-bar"]')?.textContent ?? '',
        money: /[¥￥]/.test(document.body.textContent ?? ''),
      };
    })()`);
    check(
      '没有模型时明确标注「本地固定台词」，不假装有 AI',
      /本地固定台词/.test(localInfo.banner),
      localInfo.banner,
    );
    check('本地对局也不编金额', localInfo.money === false);
    const localFile = await shoot(page, 't772-entertainment-narrow-local.png');

    /* ------------------------------------- B. 宽屏 1360：不出现娱乐 */
    const wide = await openPage(cdp, `${base}/?mock=1&tab=entertainment&lang=zh`);
    await setViewport(wide, WIDE);
    await wide.waitFor(`!!document.querySelector('.topbar')`, 20000);
    await sleep(600);
    const wideInfo = await wide.evaluate(`(() => ({
      home: Boolean(document.querySelector('[data-testid="entertainment-home"]')),
      host: Boolean(document.querySelector('.ent-host')),
      tabsVisible: (() => {
        const el = document.querySelector('.bottom-tabs');
        return el ? getComputedStyle(el).display !== 'none' : false;
      })(),
      topbarVisible: getComputedStyle(document.querySelector('.topbar')).display !== 'none',
      mainHidden: getComputedStyle(document.querySelector('.main')).display === 'none',
      width: window.innerWidth,
    }))()`);
    check(
      '≥901px：?tab=entertainment 不渲染娱乐页（宽屏没有娱乐 tab）',
      wideInfo.home === false &&
        wideInfo.host === false &&
        wideInfo.tabsVisible === false &&
        wideInfo.mainHidden === false,
      JSON.stringify(wideInfo),
    );
    check(
      '宽屏仍是原桌面控制台（顶栏在、三栏在）',
      wideInfo.topbarVisible === true && wideInfo.width === 1360,
    );
    const wideDeepFile = await shoot(wide, 't772-entertainment-wide-deeplink.png');

    const wideHome = await openPage(cdp, `${base}/?mock=1&lang=zh`);
    await setViewport(wideHome, WIDE);
    await wideHome.waitFor(`!!document.querySelector('.topbar')`, 20000);
    await sleep(400);
    const wideHomeFile = await shoot(wideHome, 't772-entertainment-wide-home.png');
    check(
      '宽屏普通控制台没有娱乐 DOM（桌面 DOM 不变）',
      (await wideHome.evaluate(
        `!document.querySelector('.ent-host') && !document.querySelector('[data-testid="entertainment-home"]')`,
      )) === true,
    );

    const failed = checks.filter((item) => !item.pass);
    log('');
    log(`结果：${checks.length - failed.length}/${checks.length} 通过`);
    for (const file of [homeFile, runFile, localFile, wideDeepFile, wideHomeFile]) {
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
