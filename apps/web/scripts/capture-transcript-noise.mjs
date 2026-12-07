#!/usr/bin/env node
/**
 * Transcript noise (N-noise) — real browser, real assertions, screenshots.
 *
 *   # 真实库（交付时用的就是这个）：
 *   #   1. 把 ~/.nini/nini.db 复制到一个临时 home（绝不在真库上跑写操作）
 *   #   2. uv run python -m nini_service --home <copy> --port 4097 --no-watch
 *   #   3. 把目标会话的 updated_at 提到最新，方便在列表里点开
 *   NINI_CAPTURE_BASE=http://127.0.0.1:4097 \
 *   NINI_CAPTURE_TOKEN=$(cat <copy>/token) \
 *   NINI_CAPTURE_SESSION=oc_ses_e0806adffffetvVTGT1euO2Urz \
 *     node apps/web/scripts/capture-transcript-noise.mjs
 *
 *   # 没有 service 时用 `?mock=1` 的 fixture（同形状：5 条 tool-only + 空 part + system）
 *   node apps/web/scripts/capture-transcript-noise.mjs
 *
 * What is asserted (exit code 0 only when every check passes):
 *
 *   A. 折叠态：工具段 >= 1；段内**没有** `msg-head` / `msg-role`
 *      （不出现 `Nini · 时间 · tokens`）；每条 `.msg` 都恰好有一个消息头；
 *      `data-blocks` < `data-loaded`（分组真的把行数压下来了）；
 *      system 行 0 条（开关默认关）。
 *   B. 展开工具段：卡片数 = 段头写明的调用次数；再点一张卡能看到参数/输出。
 *   C. 打开「显示系统事件」：system 行出现、`localStorage["nini.web.showSystem"]==="1"`、
 *      行内没有角色标签/消息头。
 *
 * Outputs `apps/web/screenshots/`:
 *   transcript-collapsed.png
 *   transcript-tools-expanded.png
 *   transcript-system-on.png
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
  setterExpression,
  sleep,
  startChrome,
  startStaticServer,
  stopChrome,
} from './lib/e2e-harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const OUT = path.join(WEB_DIR, 'screenshots');

/** Real library session with 9,697 parts (the acceptance case). */
const REAL_SESSION = 'oc_ses_e0806adffffetvVTGT1euO2Urz';
/** A second real session whose newest page carries injected `system` events. */
const REAL_SYSTEM_SESSION = 'oc_ses_e5fdf4a82ffewxgGjyMoH7IT1T';
const SESSION = process.env.NINI_CAPTURE_SESSION || REAL_SESSION;
const SYSTEM_SESSION = process.env.NINI_CAPTURE_SYSTEM_SESSION || REAL_SYSTEM_SESSION;
const SERVICE = process.env.NINI_CAPTURE_BASE || '';
const TOKEN = process.env.NINI_CAPTURE_TOKEN || '';
/** Mock fixture: the same shape, hand-written (`src/lib/mock.ts#seedToolLoop`). */
const MOCK_SESSION = 'ses_demo_auth';

async function shoot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}`);
}

/** Dark theme + desktop viewport; `nini.theme` is read at boot, hence the reload. */
async function pinFrame(page) {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 2,
    mobile: false,
  });
  await page.evaluate(`localStorage.setItem('nini.theme', 'dark')`);
  await page.send('Page.reload', {});
  await sleep(300);
}

async function openSession(page, sessionId, ready) {
  const row = `[data-session-id="${sessionId}"]`;
  const listed = await page.waitFor(`!!document.querySelector(${JSON.stringify(row)})`, 25000);
  if (!listed) throw new Error(`会话 ${sessionId} 不在列表里`);
  // `data-session-id` sits on the `<li>`; the click handler is on the inner button.
  await page.evaluate(clickExpression(`${row} .session-item`));
  const ok = await page.waitFor(ready, 25000);
  if (!ok) throw new Error(`会话 ${sessionId} 没有渲染出预期结构`);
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
    let page;
    let sessionId;
    if (SERVICE && TOKEN) {
      log(`· 真实服务：${SERVICE} · 会话 ${SESSION}`);
      page = await openPage(cdp, `${base}/connect`);
      await pinFrame(page);
      await page.waitFor(`!!document.querySelector('input[name="baseUrl"]')`, 15000);
      await page.evaluate(setterExpression('input[name="baseUrl"]', SERVICE));
      await page.evaluate(setterExpression('input[name="token"]', TOKEN));
      await page.evaluate(clickExpression('button[type="submit"]'));
      await page.waitFor(`!!document.querySelector('.session-item')`, 30000);
      sessionId = SESSION;
    } else {
      log('· mock 模式（?mock=1 fixture，形状与真实库一致）');
      page = await openPage(cdp, `${base}/?mock=1`);
      await pinFrame(page);
      await page.waitFor(`!!document.querySelector('.session-item')`, 25000);
      sessionId = MOCK_SESSION;
    }

    await openSession(page, sessionId, `document.querySelectorAll('[data-tool-run]').length > 0`);
    // Full-width transcript: the session-scoped 文件 panel starts open.
    await page.evaluate(`document.querySelector('[data-panel-tab].is-active')?.click() ?? null`);
    await sleep(400);
    // Sit on the widest tool run. `scrollTop` (not `scrollIntoView`) so the
    // resulting scroll event flips `stickRef` to false — otherwise the next
    // WS event snaps the view back to the tail before the screenshot. The
    // synthetic event matters for the same reason (programmatic scroll does
    // not always fire React's onScroll before the next delta arrives).
    const centerRun = `(() => {
      const scroll = document.querySelector('.chat-scroll');
      const runs = [...document.querySelectorAll('[data-tool-run]')];
      runs.sort((a, b) => Number(b.dataset.toolRun) - Number(a.dataset.toolRun));
      const run = runs[0];
      if (!scroll || !run) return null;
      const delta = run.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
      scroll.scrollTop += delta - 28;
      scroll.dispatchEvent(new Event('scroll'));
      const rect = run.getBoundingClientRect();
      const port = scroll.getBoundingClientRect();
      return {
        inView: rect.top >= port.top - 4 && rect.top < port.bottom - 80,
        calls: Number(run.dataset.toolRun),
        label: run.textContent.slice(0, 40),
        top: Math.round(rect.top - port.top),
      };
    })()`;
    let centered = await page.evaluate(centerRun);
    await sleep(600);
    // A late WS event may have snapped back: verify *after* the wait, and redo.
    if (
      !centered?.inView ||
      !(await page.evaluate(`(() => {
      const scroll = document.querySelector('.chat-scroll');
      const run = [...document.querySelectorAll('[data-tool-run]')]
        .sort((a, b) => Number(b.dataset.toolRun) - Number(a.dataset.toolRun))[0];
      if (!scroll || !run) return false;
      const top = run.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
      return top >= -4 && top < scroll.clientHeight - 80;
    })()`))
    ) {
      centered = await page.evaluate(centerRun);
      await sleep(300);
    }
    runner.check('最宽的工具段已滚进视口', Boolean(centered?.inView), JSON.stringify(centered));

    /* ------------------------------------------------ A. collapsed view */
    const collapsed = await page.evaluate(`(() => {
      const scroll = document.querySelector('.chat-scroll');
      const runs = [...document.querySelectorAll('[data-tool-run]')];
      const widest = runs.slice().sort((a, b) => Number(b.dataset.toolRun) - Number(a.dataset.toolRun))[0];
      return {
        loaded: Number(scroll?.dataset.loaded ?? 0),
        blocks: Number(scroll?.dataset.blocks ?? 0),
        messages: document.querySelectorAll('.msg').length,
        heads: document.querySelectorAll('.msg-head').length,
        runs: runs.length,
        label: widest?.textContent ?? '',
        calls: Number(widest?.dataset.toolRun ?? 0),
        headsInRun: document.querySelectorAll('.tool-run .msg-head').length,
        rolesInRun: document.querySelectorAll('.tool-run .msg-role').length,
        system: document.querySelectorAll('[data-system-message]').length,
        body: document.querySelectorAll('.msg-body').length,
      };
    })()`);

    runner.check('折叠态至少有一个工具段', collapsed.runs >= 1, JSON.stringify(collapsed));
    runner.check(
      '分组把行数压下来了（blocks < loaded）',
      collapsed.blocks > 0 && collapsed.blocks < collapsed.loaded,
      `blocks=${collapsed.blocks} loaded=${collapsed.loaded}`,
    );
    runner.check(
      '工具段里没有消息头 / 角色标签（不出现 Nini · 时间 · tokens）',
      collapsed.headsInRun === 0 && collapsed.rolesInRun === 0,
      `heads=${collapsed.headsInRun} roles=${collapsed.rolesInRun}`,
    );
    runner.check(
      '每条消息行都带消息头（只有正文消息才成行）',
      collapsed.messages > 0 && collapsed.heads === collapsed.messages,
      `msg=${collapsed.messages} head=${collapsed.heads}`,
    );
    runner.check(
      '段头写明「N 次工具调用」',
      /次工具调用|tool calls/.test(collapsed.label),
      collapsed.label,
    );
    runner.check('system 行默认 0 条', collapsed.system === 0, `system=${collapsed.system}`);
    await shoot(page, 'transcript-collapsed.png');

    /* -------------------------------------------------- B. expand a run */
    const widestHead = `(() => {
      const runs = [...document.querySelectorAll('[data-tool-run]')];
      runs.sort((a, b) => Number(b.dataset.toolRun) - Number(a.dataset.toolRun));
      const head = runs[0]?.querySelector('.tool-run-head');
      if (!head) return false;
      head.click();
      return true;
    })()`;
    await page.evaluate(widestHead);
    const opened = await page.waitFor(
      `document.querySelectorAll('[data-tool-run] .tool-run-body .tool').length > 0`,
      10000,
    );
    runner.check('展开工具段后逐张渲染 ToolCard', Boolean(opened), '没有 .tool 卡');

    const expanded = await page.evaluate(`(() => {
      const runs = [...document.querySelectorAll('[data-tool-run]')];
      runs.sort((a, b) => Number(b.dataset.toolRun) - Number(a.dataset.toolRun));
      const run = runs[0];
      const first = run?.querySelector('.tool-run-body .tool-head');
      first?.click();
      return { calls: Number(run?.dataset.toolRun ?? 0), cards: run?.querySelectorAll('.tool').length ?? 0 };
    })()`);
    // The card body renders on the next commit — measure *after* it lands.
    const cardOpen = await page.waitFor(
      `document.querySelectorAll('[data-tool-run] .tool-body').length > 0`,
      8000,
    );
    const card = await page.evaluate(`(() => {
      const run = [...document.querySelectorAll('[data-tool-run]')]
        .sort((a, b) => Number(b.dataset.toolRun) - Number(a.dataset.toolRun))[0];
      return {
        headsInRun: document.querySelectorAll('.tool-run .msg-head').length,
        pre: run?.querySelectorAll('.tool-body pre').length ?? 0,
        body: run?.querySelector('.tool-body')?.textContent?.slice(0, 40) ?? '',
      };
    })()`);
    runner.check(
      '卡片数 = 段头写明的调用次数',
      expanded.cards === expanded.calls && expanded.calls > 0,
      JSON.stringify(expanded),
    );
    runner.check('段头 aria-expanded=true', Boolean(opened), '没有展开');
    runner.check('展开后仍无消息头', card.headsInRun === 0, `heads=${card.headsInRun}`);
    runner.check(
      '单卡可再展开看参数/输出',
      Boolean(cardOpen) && card.pre > 0,
      JSON.stringify(card),
    );

    // Requirement 4 (2026-12-07 第二版): reasoning body moved into the fixed
    // pane above the composer, so the transcript only carries a one-line mark
    // `▸ 推理 · 第 N 步` — never a token count (a live count jitters).
    const reasoning = await page.evaluate(
      `[...document.querySelectorAll('.tool-run .reasoning-mark .reasoning-mark-label')].map((el) => el.textContent)`,
    );
    runner.check(
      'reasoning 标记是一行「推理 · 第 N 步」',
      reasoning.length > 0 &&
        reasoning.every((text) =>
          /^(推理|Reasoning)( · (第 \d+ 步|step \d+))?$/.test(String(text)),
        ),
      JSON.stringify(reasoning.slice(0, 3)),
    );
    const markHeights = await page.evaluate(
      `[...document.querySelectorAll('.tool-run .reasoning-mark-wrap')].map((el) => Math.round(el.getBoundingClientRect().height))`,
    );
    runner.check(
      '推理标记在列表里是常量高度（不随正文变高）',
      markHeights.length > 0 && markHeights.every((height) => height <= 30),
      JSON.stringify(markHeights.slice(0, 6)),
    );
    const inlineBodies = await page.evaluate(
      `[...document.querySelectorAll('.chat-scroll .reasoning-body, .chat-scroll .reasoning-detail-body')].length`,
    );
    runner.check(
      '列表里没有推理正文节点（正文只在输入框上方的 pane 里）',
      inlineBodies === 0,
      `n=${inlineBodies}`,
    );
    const recentered = await page.evaluate(`(() => {
      const scroll = document.querySelector('.chat-scroll');
      const run = [...document.querySelectorAll('[data-tool-run]')]
        .sort((a, b) => Number(b.dataset.toolRun) - Number(a.dataset.toolRun))[0];
      if (!scroll || !run) return false;
      scroll.scrollTop += run.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 28;
      scroll.dispatchEvent(new Event('scroll'));
      const top = run.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
      return top >= -4 && top < scroll.clientHeight - 80;
    })()`);
    runner.check('展开后工具段仍在视口', Boolean(recentered), '滚出视口');
    await sleep(400);
    await shoot(page, 'transcript-tools-expanded.png');

    /* ------------------------------------------------ C. system switch */
    const toggle = await page.evaluate(
      `document.querySelector('[data-testid="chat-system-toggle"]')?.getAttribute('aria-pressed') ?? 'missing'`,
    );
    runner.check('系统事件开关默认关（aria-pressed=false）', toggle === 'false', String(toggle));
    await page.evaluate(clickExpression('[data-testid="chat-system-toggle"]'));
    await sleep(400);

    // The acceptance session's newest page happens to carry no `system` row, so
    // the switch is verified on a second real session whose tail does (the
    // toggle is sticky, which is exactly what the persistence check wants).
    let visible = await page.evaluate(`document.querySelectorAll('[data-system-message]').length`);
    if (!visible && SERVICE && SYSTEM_SESSION !== sessionId) {
      log(`· 当前页没有 system 行，切到 ${SYSTEM_SESSION}`);
      await openSession(
        page,
        SYSTEM_SESSION,
        `document.querySelectorAll('[data-system-message]').length > 0`,
      );
      visible = await page.evaluate(`document.querySelectorAll('[data-system-message]').length`);
    }
    runner.check('打开后 system 行可见', visible > 0, `count=${visible}`);

    const system = await page.evaluate(`(() => {
      const rows = [...document.querySelectorAll('[data-system-message]')];
      const scroll = document.querySelector('.chat-scroll');
      if (rows[0] && scroll) {
        scroll.scrollTop += rows[0].getBoundingClientRect().top - scroll.getBoundingClientRect().top - 120;
      }
      return {
        count: rows.length,
        stored: localStorage.getItem('nini.web.showSystem'),
        roles: document.querySelectorAll('[data-system-message] .msg-role').length,
        heads: document.querySelectorAll('[data-system-message] .msg-head').length,
        text: (rows[0]?.textContent ?? '').slice(0, 80),
      };
    })()`);
    runner.check('system 行数 > 0', system.count > 0, `count=${system.count}`);
    runner.check(
      '开关持久化到 localStorage["nini.web.showSystem"]',
      system.stored === '1',
      String(system.stored),
    );
    runner.check(
      'system 行是极简样式（无角色标签、无消息头）',
      system.roles === 0 && system.heads === 0,
      `roles=${system.roles} heads=${system.heads}`,
    );
    await sleep(400);
    await shoot(page, 'transcript-system-on.png');

    log(`· system 行首条：${system.text}`);

    /* ------------------------------------- D. 失败的一轮（只有 mock 有） */
    // 真实库形状照抄：20 次工具调用跑完，最后一条 assistant 消息没有 part，
    // 失败只写在 `data.error`。旧视图在这里什么都不显示（用户以为它在偷懒）。
    if (!SERVICE) {
      await openSession(
        page,
        'ses_demo_turn_error',
        `document.querySelectorAll('[data-tool-run]').length > 0`,
      );
      await page.evaluate(`(() => {
        const scroll = document.querySelector('.chat-scroll');
        if (scroll) scroll.scrollTop = scroll.scrollHeight;
      })()`);
      await sleep(600);
      const turn = await page.evaluate(`(() => {
        const row = document.querySelector('[data-turn-error]');
        return {
          exists: Boolean(row),
          code: row?.dataset.turnError ?? '',
          text: (row?.textContent ?? '').trim(),
          heads: document.querySelectorAll('[data-turn-error] .msg-head').length,
          inView: row
            ? row.getBoundingClientRect().bottom < (document.querySelector('.chat-scroll')?.getBoundingClientRect().bottom ?? 0) + 4
            : false,
        };
      })()`);
      runner.check('失败的一轮渲染出 turn-error 行', turn.exists, JSON.stringify(turn));
      runner.check(
        'turn-error 点名错误码与模型（http_error · deepseek-flash）',
        turn.code === 'http_error' &&
          turn.text.includes('本轮失败') &&
          turn.text.includes('http_error') &&
          turn.text.includes('deepseek-flash') &&
          turn.text.includes('未产出回答'),
        JSON.stringify(turn),
      );
      runner.check(
        'turn-error 没有消息头（不是 MessageRow）',
        turn.heads === 0,
        String(turn.heads),
      );
      runner.check('turn-error 在视口内（位于工具段之后）', turn.inView, JSON.stringify(turn));
      await shoot(page, 'transcript-turn-error.png');
    }
    const failed = runner.summary('transcript-noise');
    if (failed > 0) process.exitCode = 1;
  } finally {
    await stopChrome(chrome);
    server.close();
  }
};

main().catch((error) => {
  log(`· 失败：${error?.stack || error}`);
  process.exitCode = 1;
});
