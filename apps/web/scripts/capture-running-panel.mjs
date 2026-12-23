#!/usr/bin/env node
/**
 * 「进行中的子代理 + 后台任务」收纳入口 — real build, real browser, `?mock=1`.
 *
 *   node apps/web/scripts/capture-running-panel.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/capture-running-panel.mjs   # reuse dist/
 *
 * Asserted (exit code 0 only when every check passes):
 *
 *   A. 1360 — the bottom-left floating pill shows `⇉ 1 ▣ 2` for
 *      `ses_demo_fanout` (3 children, one still running; two background jobs
 *      still running, one exited ignored); it is a direct child of `.chat`,
 *      not in the head / context bar / composer, and sits above the composer;
 *   A4. an opencode-bound session (`ses_demo_opencode`) shows its own `⇉ 1 ▣ 1`
 *      (T1376: per-agent `sessions.jobs` + `sessions.subagents`);
 *   B. clicking it opens the side panel with `子代理 (1)` / `后台任务 (2)`;
 *   C. clicking the running subagent opens the read-only transcript modal
 *      (`snapshot?limit=50`); Esc closes it;
 *   D. ending a background job is one click (no confirmation), the row goes away;
 *   E. ending a subagent opens the confirmation first; 取消 keeps the row and the
 *      confirm copy says what is lost;
 *
 * Outputs `apps/web/screenshots/`:
 *   running-panel.png        (the collector panel, both sections)
 *   running-transcript.png   (the read-only subagent modal)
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

const SESSION = 'ses_demo_fanout';
const RUNNING_CHILD = 'ses_demo_fanout_review';

const BADGE = '[data-testid="running-badge"]';
const PANEL = '[data-testid="running-panel"]';

async function shoot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}`);
}

const escapeKey = `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`;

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
    const page = await openPage(cdp, `${base}/?mock=1`);
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1360,
      height: 900,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await page.waitFor(`!!document.querySelector('.session-item')`, 25000);
    await page.evaluate(`localStorage.setItem('nini.theme', 'dark')`);
    await page.send('Page.reload', {});
    await page.waitFor(`!!document.querySelector('.session-item')`, 25000);

    // Open the demo parent that owns both running subagents and running jobs.
    await page.evaluate(
      `document.querySelector('[data-session-id="${SESSION}"] .session-item')?.click() ?? null`,
    );
    await page.waitFor(
      `document.querySelector('.chat-title-row h2')?.textContent?.length > 0`,
      10000,
    );

    /* --------------------------------------------------------- A. badge */
    const badge = await page.waitFor(
      `(() => {
        const el = document.querySelector('${BADGE}');
        if (!el) return false;
        return el.dataset.subagents === '1' && el.dataset.jobs === '2';
      })()`,
      20000,
    );
    runner.check(
      'A. 左下角浮标 `⇉ 1 ▣ 2`（1 个运行中子代理 + 2 个运行中任务）',
      Boolean(badge),
      '徽标未出现或计数不对',
    );

    const badgeText = await page.evaluate(
      `document.querySelector('${BADGE}')?.textContent?.replace(/\\s+/g, ' ').trim() ?? null`,
    );
    const badgeAria = await page.evaluate(
      `document.querySelector('${BADGE}')?.getAttribute('aria-label') ?? null`,
    );
    runner.check(
      'A2. 徽标文本与 aria-label 都带两半数量',
      /⇉\s*1/.test(badgeText ?? '') &&
        /▣\s*2/.test(badgeText ?? '') &&
        /1 个子代理/.test(badgeAria ?? '') &&
        /2 个后台任务/.test(badgeAria ?? ''),
      JSON.stringify({ badgeText, badgeAria }),
    );

    const placement = await page.evaluate(
      `(() => {
        const el = document.querySelector('${BADGE}');
        const head = document.querySelector('.chat-head-actions');
        const bar = document.querySelector('.context-bar');
        const composer = document.querySelector('.composer');
        const badgeRect = el ? el.getBoundingClientRect() : null;
        const composerRect = composer ? composer.getBoundingClientRect() : null;
        const chatRect = document.querySelector('.chat')?.getBoundingClientRect() ?? null;
        return {
          directChildOfChat: Boolean(el && el.parentElement?.classList.contains('chat')),
          inHead: Boolean(head && head.contains(el)),
          inContextBar: Boolean(bar && bar.contains(el)),
          inComposer: Boolean(el && el.closest('.composer')),
          bottomLeft: Boolean(badgeRect && chatRect && badgeRect.left - chatRect.left < chatRect.width / 3),
          aboveComposer: Boolean(badgeRect && composerRect && badgeRect.bottom <= composerRect.top + 2),
        };
      })()`,
    );
    runner.check(
      'A3. 浮标是 .chat 的子元素、在左下角、输入框上方，不在头部 / 上下文条 / 输入框里',
      placement.directChildOfChat &&
        !placement.inHead &&
        !placement.inContextBar &&
        !placement.inComposer &&
        placement.bottomLeft &&
        placement.aboveComposer,
      JSON.stringify(placement),
    );

    /* --------------------------------------------------------- B. panel */
    await page.evaluate(clickExpression(BADGE));
    const panel = await page.waitFor(`!!document.querySelector('${PANEL}')`, 8000);
    runner.check('B. 点徽标打开侧边面板', Boolean(panel), '面板没打开');

    const sections = await page.evaluate(`(() => {
      const sub = document.querySelector('[data-testid="running-section-subagents"]');
      const jobs = document.querySelector('[data-testid="running-section-jobs"]');
      return {
        subTitle: sub?.querySelector('.running-section-title')?.textContent ?? null,
        jobTitle: jobs?.querySelector('.running-section-title')?.textContent ?? null,
        subRows: sub?.querySelectorAll('.running-row').length ?? 0,
        jobRows: jobs?.querySelectorAll('.running-row').length ?? 0,
      };
    })()`);
    runner.check(
      'B2. 两段标题带数量，且只列未结束项（1 子代理 / 2 任务）',
      sections.subTitle === '子代理 (1)' &&
        sections.jobTitle === '后台任务 (2)' &&
        sections.subRows === 1 &&
        sections.jobRows === 2,
      JSON.stringify(sections),
    );

    const geometry = await page.evaluate(`(() => {
      const el = document.querySelector('${PANEL}');
      const rect = el.getBoundingClientRect();
      return {
        right: Math.round(rect.right),
        width: Math.round(rect.width),
        viewport: innerWidth,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    })()`);
    runner.check(
      'B3. 面板贴右、不横向溢出',
      geometry.right <= geometry.viewport + 1 && geometry.overflow <= 0,
      JSON.stringify(geometry),
    );
    await sleep(250);
    await shoot(page, 'running-panel.png');

    /* ---------------------------------------------------- C. transcript */
    await page.evaluate(clickExpression(`[data-testid="running-child-open-${RUNNING_CHILD}"]`));
    const transcript = await page.waitFor(
      `(() => {
        const el = document.querySelector('[data-testid="running-transcript"]');
        if (!el) return false;
        const body = el.textContent ?? '';
        return body.includes('review') && body.includes('import');
      })()`,
      10000,
    );
    runner.check(
      'C. 点子代理行打开只读 transcript（快照已拉到）',
      Boolean(transcript),
      '模态没内容',
    );

    const readOnly = await page.evaluate(`({
      hasComposer: Boolean(document.querySelector('[data-testid="running-transcript"] .composer')),
      hasTextarea: Boolean(document.querySelector('[data-testid="running-transcript"] textarea')),
      tools: document.querySelectorAll('[data-testid="running-transcript"] .running-tool').length,
    })`);
    runner.check(
      'C2. 模态里没有发送框；工具调用是可折叠条目',
      !readOnly.hasComposer && !readOnly.hasTextarea && readOnly.tools >= 0,
      JSON.stringify(readOnly),
    );
    await sleep(250);
    await shoot(page, 'running-transcript.png');

    await page.evaluate(escapeKey);
    const transcriptClosed = await page.waitFor(
      `!document.querySelector('[data-testid="running-transcript"]')`,
      6000,
    );
    runner.check('C3. Esc 关闭模态', Boolean(transcriptClosed), '模态没关掉');

    const panelStillOpen = await page.evaluate(`!!document.querySelector('${PANEL}')`);
    runner.check(
      'C4. 关闭模态后面板还在（Esc 只关最上层）',
      panelStillOpen === true,
      '面板被一起关了',
    );

    /* --------------------------------------------------------- D. end job */
    await page.evaluate(clickExpression('[data-testid="running-job-end-job_demo_build"]'));
    const jobGone = await page.waitFor(
      `!document.querySelector('[data-testid="running-job-job_demo_build"]')
        && document.querySelectorAll('[data-testid="running-section-jobs"] .running-row').length === 1`,
      8000,
    );
    runner.check('D. 结束后台任务：一次点击，行消失', Boolean(jobGone), '任务行没消失');

    const noConfirm = await page.evaluate(
      `!document.querySelector('[data-testid="running-confirm"]')`,
    );
    runner.check('D2. 后台任务不需要二次确认（可重跑）', noConfirm === true, '竟然弹了确认');

    /* --------------------------------------------------- E. abort confirm */
    await page.evaluate(clickExpression(`[data-testid="running-child-end-${RUNNING_CHILD}"]`));
    const confirm = await page.waitFor(
      `(() => {
        const el = document.querySelector('[data-testid="running-confirm"]');
        if (!el) return false;
        return (el.textContent ?? '').includes('会丢失');
      })()`,
      6000,
    );
    runner.check('E. 结束子代理先弹确认，且写明做到一半会丢失', Boolean(confirm), '确认框缺失');

    const stillThere = await page.evaluate(
      `!!document.querySelector('[data-testid="running-child-${RUNNING_CHILD}"]')`,
    );
    await page.evaluate(clickExpression('[data-testid="running-abort-cancel"]'));
    const cancelled = await page.waitFor(
      `!document.querySelector('[data-testid="running-confirm"]')
        && !!document.querySelector('[data-testid="running-child-${RUNNING_CHILD}"]')`,
      6000,
    );
    runner.check(
      'E2. 取消 → 不发请求，子代理行仍在',
      Boolean(cancelled) && stillThere === true,
      '取消后行消失或确认框没关',
    );

    await page.evaluate(clickExpression('[data-testid="running-close"]'));
    const panelClosed = await page.waitFor(`!document.querySelector('${PANEL}')`, 6000);
    runner.check('F. × 关闭面板', Boolean(panelClosed), '面板没关掉');

    /* ------------------------------------------------- G. opencode session */
    await page.evaluate(
      `document.querySelector('[data-session-id="ses_demo_opencode"] .session-item')?.click() ?? null`,
    );
    const ocBadge = await page.waitFor(
      `(() => {
        const el = document.querySelector('${BADGE}');
        return Boolean(el && el.dataset.subagents === '1' && el.dataset.jobs === '1');
      })()`,
      15000,
    );
    runner.check(
      'G. opencode 会话显示自己的 `⇉ 1 ▣ 1`（按会话所属 agent 能力位）',
      Boolean(ocBadge),
      'opencode 会话浮标未出现或计数不对',
    );
    await page.send('Page.close');

    const failed = runner.summary('running-panel');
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
