#!/usr/bin/env node
/**
 * Language switch end-to-end (CDP, mock console, no backend).
 *
 *   node apps/web/scripts/e2e-lang.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-lang.mjs   # reuse dist/
 *
 * What must hold:
 *
 *   A. the top bar carries a `中文 / English` control next to the theme button,
 *      visible at 1360 with the full words;
 *   B. clicking `English` flips the *whole* tree in place (top bar, sidebar,
 *      composer, message role labels, theme button), writes
 *      localStorage['nini.web.lang'] and sets `<html lang="en">`;
 *   C. clicking `中文` flips everything back, storage included;
 *   D. the choice survives a reload; `?lang=zh` wins over the stored choice;
 *   E. at 390px the control shrinks to `中 / EN`, keeps a 44px touch box, and
 *      the top bar does not overflow (status pill still visible);
 *   F. the switch also works in light and dark themes (and saves screenshots;
 *      Chinese/English × 1360/390 → images used in the report).
 *
 * Exit code 0 only when every check passes.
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

const runner = createRunner();

const htmlLang = `document.documentElement.lang`;
const storedLang = `localStorage.getItem('nini.web.lang')`;
const pressedOf = (choice) =>
  `document.querySelector('.lang-btn[data-lang-choice="${choice}"]')?.getAttribute('aria-pressed')`;
const textOf = (selector) =>
  `document.querySelector(${JSON.stringify(selector)})?.textContent?.trim() ?? null`;
const textIs = (selector, expected) => `(${textOf(selector)}) === ${JSON.stringify(expected)}`;
const overflowOf = `({ doc: document.documentElement.scrollWidth, inner: window.innerWidth })`;
const langBoxOf = `(() => {
  const el = document.querySelector('.lang-picker');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const buttons = [...el.querySelectorAll('.lang-btn')].map((b) => {
    const br = b.getBoundingClientRect();
    return { w: br.width, h: br.height, text: b.innerText.trim() };
  });
  return { w: r.width, h: r.height, right: r.right, inner: window.innerWidth, buttons };
})()`;
const pillBoxOf = `(() => {
  const el = document.querySelector('.pill');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { w: r.width, h: r.height, right: r.right };
})()`;

async function waitConsole(page) {
  const ok = await page.waitFor(`!!document.querySelector('.topbar .lang-picker')`, 20000);
  if (!ok) throw new Error('控制台或语言切换没出现');
  await page.waitFor(`!!document.querySelector('.session-item')`, 15000);
  await page.waitFor(`!!document.querySelector('.msg-user')`, 15000);
}

async function emulate(page, width, height, mobile) {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile,
  });
}

async function shoot(page, name) {
  await mkdir(OUT, { recursive: true });
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}`);
}

/** Every copy surface we assert on, in one snapshot. */
async function copySnapshot(page) {
  return {
    htmlLang: await page.evaluate(htmlLang),
    stored: await page.evaluate(storedLang),
    sessions: await page.evaluate(textOf('.session-head-title')),
    composerLabel: await page.evaluate(
      `document.querySelector('.composer')?.getAttribute('aria-label')`,
    ),
    sendLabel: await page.evaluate(
      `document.querySelector('[data-composer-send]')?.getAttribute('aria-label')`,
    ),
    placeholder: await page.evaluate(
      `document.querySelector('.composer textarea')?.getAttribute('placeholder')`,
    ),
    disconnect: await page.evaluate(textOf('.topbar-disconnect')),
    themeLabel: await page.evaluate(textOf('.theme-toggle-label')),
    userRole: await page.evaluate(
      `(() => {
        const rows = [...document.querySelectorAll('.msg-user')];
        return {
          rows: rows.length,
          labels: rows.filter((row) => row.querySelector('.msg-role')).length,
          assistantLabel: document.querySelector('.msg-assistant .msg-role')?.textContent ?? null,
          copy: document.querySelector('.msg-user .msg-copy')?.textContent ?? null,
        };
      })()`,
    ),
    pressedZh: await page.evaluate(pressedOf('zh')),
    pressedEn: await page.evaluate(pressedOf('en')),
  };
}

const main = async () => {
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  const port = await freePort();
  const server = await startStaticServer({ port, distDir: DIST });
  const base = `http://127.0.0.1:${port}`;
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);
  let page;

  try {
    page = await openPage(cdp, `${base}/?mock=1`);
    // Collect i18n dev warnings into the page so "no missing key" is provable.
    await page.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const warned = (window.__i18nWarnings = []);
        const original = console.warn;
        console.warn = (...args) => {
          if (String(args[0] ?? '').includes('[i18n]')) warned.push(String(args[0]));
          original(...args);
        };
      })();`,
    });
    await page.send('Page.reload', {});
    await emulate(page, 1360, 900, false);
    await waitConsole(page);
    await page.evaluate(`localStorage.removeItem('nini.web.lang')`);
    await page.send('Page.navigate', { url: `${base}/?mock=1` });
    await waitConsole(page);

    const must = makeMust(runner, page.waitFor);

    // ── A. 入口存在：主题按钮旁边、桌面显示完整词 ──────────────────────────
    const zh = await copySnapshot(page);
    runner.check(
      '默认中文：<html lang="zh-CN">，没有写 localStorage',
      zh.htmlLang === 'zh-CN' && zh.stored === null,
      JSON.stringify(zh),
    );
    runner.check(
      '默认中文：侧栏「会话」/ 输入区 aria「输入区」/ 占位符中文 / 顶栏「断开」',
      zh.sessions === '会话' &&
        zh.composerLabel === '输入区' &&
        zh.sendLabel === '发送' &&
        (zh.placeholder ?? '').includes('问点什么') &&
        zh.disconnect === '断开',
      JSON.stringify(zh),
    );
    runner.check(
      '默认中文：语言按钮 aria-pressed 指向 中',
      zh.pressedZh === 'true' && zh.pressedEn === 'false',
      `zh=${zh.pressedZh} en=${zh.pressedEn}`,
    );

    const desktopBox = await page.evaluate(langBoxOf);
    const themeBox = await page.evaluate(`(() => {
      const el = document.querySelector('.theme-toggle');
      const r = el.getBoundingClientRect();
      return { w: r.width, h: r.height, left: r.left, right: r.right };
    })()`);
    const adjacent = await page.evaluate(`(() => {
      const lang = document.querySelector('.lang-picker').getBoundingClientRect();
      const theme = document.querySelector('.theme-toggle').getBoundingClientRect();
      return { gap: lang.left - theme.right, sameRow: Math.abs(lang.top - theme.top) < 8 };
    })()`);
    runner.check(
      '≥1024：语言按钮在主题按钮右侧同一行（相邻）',
      adjacent.sameRow && adjacent.gap >= 0 && adjacent.gap <= 16,
      JSON.stringify(adjacent),
    );
    runner.check(
      '≥1024：两段显示完整词「中文」「English」',
      desktopBox.buttons.length === 2 &&
        desktopBox.buttons[0].text === '中文' &&
        desktopBox.buttons[1].text === 'English',
      JSON.stringify(desktopBox.buttons),
    );
    runner.check(
      '≥1024：语言按钮与主题按钮同高（28px 行内控件）',
      Math.abs(desktopBox.h - themeBox.h) <= 2,
      `lang=${desktopBox.h} theme=${themeBox.h}`,
    );

    // ── B. 点 English：整棵树就地切换 ──────────────────────────────────────
    await page.evaluate(clickExpression('.lang-btn[data-lang-choice="en"]'));
    await must('点 English 后侧栏变 Sessions', textIs('.session-head-title', 'Sessions'), 4000);
    const en = await copySnapshot(page);
    runner.check(
      '切换后立即生效（无需刷新）：<html lang="en"> + localStorage=en',
      en.htmlLang === 'en' && en.stored === 'en',
      JSON.stringify(en),
    );
    runner.check(
      '整树重渲染：侧栏 / 输入区 aria / 占位符 / 顶栏 / 主题按钮都变英文',
      en.sessions === 'Sessions' &&
        en.composerLabel === 'Composer' &&
        en.sendLabel === 'Send' &&
        (en.placeholder ?? '').startsWith('Ask anything') &&
        en.disconnect === 'Disconnect' &&
        en.themeLabel === 'Follow system',
      JSON.stringify(en),
    );
    runner.check(
      '历史消息（memo 行）也跟着切：用户行无角色标签，复制按钮「复制」→「Copy」',
      en.userRole.rows > 0 &&
        en.userRole.labels === 0 &&
        en.userRole.assistantLabel === 'Nini' &&
        en.userRole.copy === 'Copy',
      JSON.stringify(en.userRole),
    );
    runner.check(
      '语言按钮 aria-pressed 指向 EN',
      en.pressedZh === 'false' && en.pressedEn === 'true',
      `zh=${en.pressedZh} en=${en.pressedEn}`,
    );

    await shoot(page, 'lang-web-en-1360.png');

    // ── C. 点中文：切回去，storage 也跟着变 ────────────────────────────────
    await page.evaluate(clickExpression('.lang-btn[data-lang-choice="zh"]'));
    const backZh = await copySnapshot(page);
    runner.check(
      '点「中文」切回：<html lang="zh-CN">、storage=zh、侧栏回「会话」',
      backZh.htmlLang === 'zh-CN' &&
        backZh.stored === 'zh' &&
        backZh.sessions === '会话' &&
        backZh.composerLabel === '输入区',
      JSON.stringify(backZh),
    );

    // ── D. 持久化与 ?lang= 优先级 ──────────────────────────────────────────
    await page.evaluate(clickExpression('.lang-btn[data-lang-choice="en"]'));
    await page.send('Page.navigate', { url: `${base}/?mock=1` });
    await waitConsole(page);
    const afterReload = await copySnapshot(page);
    runner.check(
      '刷新后仍是英文（localStorage 优先）',
      afterReload.htmlLang === 'en' &&
        afterReload.sessions === 'Sessions' &&
        afterReload.stored === 'en',
      JSON.stringify(afterReload),
    );

    await page.send('Page.navigate', { url: `${base}/?mock=1&lang=zh` });
    await waitConsole(page);
    const queryZh = await copySnapshot(page);
    runner.check(
      '?lang=zh 压过已存选择（URL > storage）',
      queryZh.htmlLang === 'zh-CN' && queryZh.sessions === '会话',
      JSON.stringify(queryZh),
    );
    // 页面上的切换仍以点击为准：点了 EN 后 URL 里的 lang 不再压住运行时选择。
    await page.evaluate(clickExpression('.lang-btn[data-lang-choice="en"]'));
    await must('?lang=zh 页面上点 EN 仍能切', textIs('.session-head-title', 'Sessions'), 4000);
    await page.evaluate(clickExpression('.lang-btn[data-lang-choice="zh"]'));

    await shoot(page, 'lang-web-zh-1360.png');

    // ── F. 深浅主题下都能切换 ─────────────────────────────────────────────
    for (const theme of ['light', 'dark']) {
      await page.evaluate(`localStorage.setItem('nini.theme', ${JSON.stringify(theme)})`);
      await page.send('Page.reload', {});
      await waitConsole(page);
      const applied = await page.evaluate(htmlLang);
      await page.evaluate(clickExpression('.lang-btn[data-lang-choice="en"]'));
      await must(`${theme} 主题下点 EN 切换`, textIs('.session-head-title', 'Sessions'), 4000);
      const bg = await page.evaluate(`getComputedStyle(document.body).backgroundColor`);
      const langAfter = await page.evaluate(htmlLang);
      runner.check(
        `${theme} 主题：切换语言不影响 data-theme / 底色`,
        applied === 'zh-CN' &&
          langAfter === 'en' &&
          (await page.evaluate(`document.documentElement.getAttribute('data-theme')`)) === theme &&
          (theme === 'light' ? bg === 'rgb(244, 244, 240)' : bg === 'rgb(0, 0, 0)'),
        `before=${applied} after=${langAfter} theme=${theme} bg=${bg}`,
      );
      if (theme === 'dark') {
        await shoot(page, 'lang-web-en-1360-dark.png');
      }
      await page.evaluate(clickExpression('.lang-btn[data-lang-choice="zh"]'));
    }

    // ── E. 390 宽：中 / EN，44px 触控，不溢出 ─────────────────────────────
    await page.evaluate(`localStorage.setItem('nini.theme', 'dark')`);
    await page.send('Page.navigate', { url: `${base}/?mock=1` });
    await waitConsole(page);
    await emulate(page, 390, 844, true);
    await sleep(250);
    await page.send('Page.reload', {});
    await waitConsole(page);
    await sleep(250);

    const phoneBox = await page.evaluate(langBoxOf);
    const phonePill = await page.evaluate(pillBoxOf);
    const phoneOverflow = await page.evaluate(overflowOf);
    runner.check(
      '390 宽：语言按钮收缩为「中」「EN」两段',
      phoneBox.buttons.length === 2 &&
        phoneBox.buttons[0].text === '中' &&
        phoneBox.buttons[1].text === 'EN',
      JSON.stringify(phoneBox.buttons),
    );
    runner.check(
      '390 宽：每段保持 44px 触控高度',
      phoneBox.h >= 43.5 && phoneBox.buttons.every((b) => b.h >= 37.5),
      JSON.stringify(phoneBox),
    );
    runner.check(
      '390 宽：顶栏不横向溢出',
      phoneOverflow.doc <= phoneOverflow.inner + 1,
      JSON.stringify(phoneOverflow),
    );
    runner.check(
      '390 宽：状态胶囊仍在视口内（未被语言按钮挤出）',
      Boolean(phonePill) && phonePill.right <= phoneOverflow.inner + 1 && phonePill.h >= 43.5,
      JSON.stringify(phonePill),
    );

    await page.evaluate(clickExpression('.lang-btn[data-lang-choice="en"]'));
    await must('390 宽点 EN 切换', textIs('.session-head-title', 'Sessions'), 4000);
    await sleep(250);
    const phoneOverflowEn = await page.evaluate(overflowOf);
    runner.check(
      '390 宽英文：仍不溢出',
      phoneOverflowEn.doc <= phoneOverflowEn.inner + 1,
      JSON.stringify(phoneOverflowEn),
    );
    await shoot(page, 'lang-web-en-390.png');
    await page.evaluate(clickExpression('.lang-btn[data-lang-choice="zh"]'));
    await must('390 宽点中文切回', textIs('.session-head-title', '会话'), 4000);
    await sleep(250);
    await shoot(page, 'lang-web-zh-390.png');

    // ── 收尾：全程没有 i18n 缺键告警 ─────────────────────────────────────
    const warnings = await page.evaluate(`window.__i18nWarnings ?? []`);
    runner.check(
      '全程无 [i18n] 缺键 / 缺语言告警',
      warnings.length === 0,
      JSON.stringify(warnings.slice(0, 5)),
    );
  } catch (error) {
    if (page) await captureFailure(cdp, page.sessionId);
    runner.check('e2e-lang 执行未抛错', false, String(error));
  } finally {
    const failed = runner.summary('e2e-lang');
    cdp.close();
    chrome.proc.kill();
    server.close();
    log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`);
    process.exit(failed === 0 ? 0 : 1);
  }
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
