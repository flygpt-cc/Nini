#!/usr/bin/env node
/**
 * 决策卡（`question`）—— 真实浏览器的视觉证据（`?mock=1`，无需后端）。
 *
 *   node apps/web/scripts/capture-question-card.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/capture-question-card.mjs
 *
 * 走的是**真实路径**：mock 服务在 runTurn 里发 `question.requested`，store
 * 落一张待答卡，内联卡片长在对话流里那个 `question` tool 调用的位置，提交
 * 走 `POST /api/questions/{id}`。所以截图里的每一个字都是组件真渲染出来的。
 *
 * 两张图（宽屏 + 窄屏各一张）：
 *   apps/web/screenshots/t787-question-card.png         1360×900 @2x
 *   apps/web/screenshots/t787-question-card-narrow.png  390×844  @2x
 *
 * 同时做几条**盒子级**断言（截图不能只说「看起来还行」）：
 *   1. 卡片是内联的：`.question-card` 在，`.modal-backdrop` / `aria-modal` 不在；
 *   2. 卡片落在 `.chat-scroll` 里（对话流内），不是浮层；
 *   3. 「N 个问题待回答」重开入口在输入坞上方（`.question-reopen`）；
 *   4. 选项数量 = 3，且第 1 行带数字键提示；
 *   5. 窄屏下选项行高度 ≥ 44（触控目标）。
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  clickExpression,
  connectCdp,
  freePort,
  log,
  openPage,
  setterExpression,
  sleep,
  startChrome,
  startStaticServer,
} from './lib/e2e-harness.mjs';
import { screenshots } from './screenshot-out.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const DIST = path.join(WEB_DIR, 'dist');
const OUT = screenshots(WEB_DIR);

const WIDE = { width: 1360, height: 900 };
const NARROW = { width: 390, height: 844 };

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

const main = async () => {
  await mkdir(OUT, { recursive: true });
  const port = await freePort();
  const server = await startStaticServer({ port, distDir: DIST });
  const base = `http://127.0.0.1:${port}`;
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);

  try {
    const page = await openPage(cdp, `${base}/?mock=1&lang=zh`);
    const viewport = async (size) => {
      await page.send('Emulation.setDeviceMetricsOverride', {
        width: size.width,
        height: size.height,
        deviceScaleFactor: 2,
        mobile: size === NARROW,
      });
    };

    await viewport(WIDE);
    await page.waitFor(`!!document.querySelector('.topbar')`, 20000);
    await page.waitFor(`!!document.querySelector('.session-item')`, 15000);
    await sleep(500);

    // 触发 mock 的决策卡分支（prompt 里提到「选」）。
    await page.evaluate(
      setterExpression('.composer textarea', '帮我选一个路由分发的写法，然后继续'),
    );
    await page.evaluate(clickExpression('.composer-actions .btn.primary'));
    const shown = await page.waitFor(`!!document.querySelector('.question-card')`, 20000);
    if (!shown) throw new Error('决策卡没出现（mock 需要 prompt 含「选」）');
    await page.evaluate(
      `document.querySelector('.question-card').scrollIntoView({ block: 'center' })`,
    );
    await sleep(500);

    const wide = await page.evaluate(`(() => {
      const card = document.querySelector('.question-card');
      const scroll = document.querySelector('.chat-scroll');
      const reopen = document.querySelector('.question-reopen');
      const options = card ? [...card.querySelectorAll('.question-option')] : [];
      return {
        inline: Boolean(card && scroll && scroll.contains(card)),
        backdrop: Boolean(document.querySelector('.modal-backdrop')),
        modal: Boolean(document.querySelector('[aria-modal="true"]')),
        reopen: Boolean(reopen),
        reopenText: reopen ? reopen.textContent : '',
        options: options.length,
        firstKey: options[0]
          ? options[0].querySelector('.question-key')?.textContent ?? ''
          : '',
        optionHeight: options[0] ? options[0].getBoundingClientRect().height : 0,
        hasConfirm: Boolean(card && card.querySelector('.question-submit')),
        cardRect: card ? card.getBoundingClientRect().toJSON() : null,
      };
    })()`);

    check('卡片是内联的（在 .chat-scroll 里）', wide.inline);
    check('没有模态遮罩 / aria-modal', !wide.backdrop && !wide.modal);
    check('重开入口「N 个问题待回答」在输入坞上方', wide.reopen, wide.reopenText.trim());
    check('3 个选项 + 数字键 1', wide.options === 3 && wide.firstKey === '1');
    check('单题单选没有确认按钮（点击即提交）', !wide.hasConfirm);

    const wideFile = await shoot(page, 't787-question-card.png');

    // ---------------------------------------------------------------- narrow
    await viewport(NARROW);
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await sleep(600);
    // 窄屏下右侧面板是一整屏 sheet（会盖住对话），先关掉它 —— 截图要的是卡片。
    await page.evaluate(clickExpression('.right-panel .sheet-close'));
    await page.waitFor(`!document.querySelector('.right-panel')`, 5000);
    await sleep(300);
    await page.evaluate(
      `document.querySelector('.question-card')?.scrollIntoView({ block: 'center' })`,
    );
    await sleep(400);

    const narrow = await page.evaluate(`(() => {
      const card = document.querySelector('.question-card');
      const options = card ? [...card.querySelectorAll('.question-option')] : [];
      const shell = document.querySelector('.shell');
      const rect = card ? card.getBoundingClientRect() : null;
      const inView =
        Boolean(rect) && rect.top >= 0 && rect.bottom <= window.innerHeight && rect.height > 0;
      // 卡片中心点上的元素必须还在卡片里 —— 没有被 sheet / scrim 盖住。
      const hit = rect
        ? document.elementFromPoint(rect.left + rect.width / 2, rect.top + 20)
        : null;
      return {
        card: Boolean(card),
        narrow: Boolean(shell && shell.dataset.narrow !== undefined),
        optionHeight: options[0] ? options[0].getBoundingClientRect().height : 0,
        width: window.innerWidth,
        inView,
        unobstructed: Boolean(card && hit && card.contains(hit)),
        panelOpen: Boolean(document.querySelector('.right-panel')),
      };
    })()`);
    check('窄屏仍是同一张卡片', narrow.card && narrow.width === NARROW.width, `${narrow.width}px`);
    check(
      '卡片完整在可视区内、没被面板盖住',
      narrow.inView && narrow.unobstructed && !narrow.panelOpen,
    );
    check(
      '窄屏选项行 ≥ 44px 触控高度',
      narrow.optionHeight >= 44,
      `${Math.round(narrow.optionHeight)}px`,
    );

    const narrowFile = await shoot(page, 't787-question-card-narrow.png');

    /* ------------------------------------------------ 交互：点击即提交（窄屏）
       截图只证明「长成这样」，下面几步证明它**真的能答**：点第 2 个选项 →
       `POST /api/questions/{id}` → `question.resolved` → 卡片变只读、重开入口消失。 */
    await page.evaluate(
      clickExpression('.question-card .question-options li:nth-child(2) .question-option'),
    );
    const answered = await page.waitFor(
      `document.querySelector('.question-card.is-resolved') && !document.querySelector('.question-reopen')`,
      15000,
    );
    const answeredState = await page.evaluate(`(() => {
      const card = document.querySelector('.question-card.is-resolved');
      const chosen = [...(card ? card.querySelectorAll('[data-chosen="1"]') : [])].map(
        (row) => row.textContent.trim(),
      );
      const status = card ? card.querySelector('.question-status')?.textContent ?? '' : '';
      return { chosen, status };
    })()`);
    check(
      '点选项即提交：卡片只读、选中项打勾、状态「已回答」',
      Boolean(answered) && answeredState.chosen.length === 1 && answeredState.status === '已回答',
      answeredState.chosen.join(' / '),
    );
    check('答完后重开入口消失', answered, '没有待答就不该再提示');

    /* ------------------------------------------------- 交互：Esc 收起 = 不提交 */
    await page.evaluate(setterExpression('.composer textarea', '再帮我选一次，这次试试键盘'));
    await page.evaluate(clickExpression('.composer-actions .btn.primary'));
    const shownAgain = await page.waitFor(
      `!!document.querySelector('.question-card[data-question-state="pending"]')`,
      20000,
    );
    if (!shownAgain) throw new Error('第二张决策卡没出现');
    // 焦点还在 composer 里：窗口监听**故意**不抢别人的输入框（Esc 在 composer
    // 是「中断」），所以先把焦点挪开，再模拟用户在页面上按 Esc。
    await page.evaluate(
      `document.activeElement instanceof HTMLElement && document.activeElement.blur()`,
    );
    for (const type of ['keyDown', 'keyUp']) {
      await page.send('Input.dispatchKeyEvent', {
        type,
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
        nativeVirtualKeyCode: 27,
      });
    }
    const collapsed = await page.waitFor(
      `!!document.querySelector('[data-question-collapsed="1"]')`,
      5000,
    );
    const afterEsc = await page.evaluate(`(() => {
      const reopen = document.querySelector('.question-reopen');
      return {
        reopen: Boolean(reopen),
        text: reopen ? reopen.textContent.trim() : '',
        // 第一张卡已经是只读记录（它必须还在），第二张才是刚被 Esc 收起的。
        resolved: document.querySelectorAll('.question-card.is-resolved').length,
        collapsed: document.querySelectorAll('[data-question-collapsed="1"]').length,
        pending: document.querySelectorAll('.question-card[data-question-state="pending"]').length,
      };
    })()`);
    check(
      'Esc 只收起卡片（不提交）',
      Boolean(collapsed) &&
        afterEsc.collapsed === 1 &&
        afterEsc.pending === 0 &&
        afterEsc.resolved === 1,
      `collapsed=${afterEsc.collapsed} pending=${afterEsc.pending} resolved=${afterEsc.resolved}`,
    );
    check(
      '收起后重开入口仍在、计数 1',
      afterEsc.reopen && afterEsc.text.includes('1 个问题待回答'),
      afterEsc.text,
    );

    // 点重开入口 → 卡片展开回来（Esc 不是「丢掉」）。
    await page.evaluate(clickExpression('.question-reopen'));
    const reopened = await page.waitFor(
      `!document.querySelector('[data-question-collapsed="1"]')`,
      5000,
    );
    check('重开入口把卡片展开回来', Boolean(reopened));

    const failed = checks.filter((item) => !item.pass);
    log('');
    log(`结果：${checks.length - failed.length}/${checks.length} 通过`);
    log(`· 宽屏：${path.relative(WEB_DIR, wideFile)}`);
    log(`· 窄屏：${path.relative(WEB_DIR, narrowFile)}`);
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
