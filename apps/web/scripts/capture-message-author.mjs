#!/usr/bin/env node
/**
 * T817 sender-badge screenshots (web, CDP + `?mock=1&authors=1`).
 *
 *   node apps/web/scripts/capture-message-author.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/capture-message-author.mjs
 *
 * The mock fixture `?authors=1` seeds two sessions:
 *   - 多人会话：消息发送人 — host (no badge), guest A, guest B (long label),
 *     guest A again (same hue), unknown, legacy row (no author → no badge);
 *   - 单访客会话：消息发送人 — host + one guest.
 *
 * Shoots wide (1360×900) and narrow (390×844) for both sessions into
 * `~/aitest/reports/assets/t817/` and asserts the visible rules from the live
 * DOM before saving: guest badge text, host/legacy hidden, stable hues per
 * pairing, truncated long label + full title, unknown neutral badge, badge is
 * a span (not a button), copy button keeps its 44px hit box.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWeb,
  connectCdp,
  createRunner,
  freePort,
  log,
  makeMust,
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
const OUT = process.env.T817_OUT ?? path.join(os.homedir(), 'aitest/reports/assets/t817');

const WIDE = { width: 1360, height: 900 };
const NARROW = { width: 390, height: 844 };

const runner = createRunner();

const shoot = async (page, name) => {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${file}`);
  return file;
};

const openSession = async (page, title) => {
  await page.evaluate(`(() => {
    const item = [...document.querySelectorAll('.session-item')].find((node) =>
      (node.textContent || '').includes(${JSON.stringify(title)}),
    );
    if (item) item.click();
    return Boolean(item);
  })()`);
  await page.waitFor(
    `[...document.querySelectorAll('.msg-user')].some((node) => (node.textContent || '').includes(${JSON.stringify(title.includes('多人') ? '主机' : '单个访客')}))`,
    15000,
  );
  await sleep(350);
};

const PROBE = `(() => {
  const rows = [...document.querySelectorAll('.msg')].map((row) => {
    const badge = row.querySelector('.msg-author');
    const copy = row.querySelector('.msg-copy');
    const cs = badge ? getComputedStyle(badge) : null;
    const rect = copy ? copy.getBoundingClientRect() : null;
    return {
      role: row.classList.contains('msg-user') ? 'user' : 'assistant',
      text: (row.querySelector('.msg-body')?.textContent || '').slice(0, 40),
      badge: badge
        ? {
            text: badge.textContent,
            kind: badge.dataset.authorKind,
            title: badge.getAttribute('title'),
            aria: badge.getAttribute('aria-label'),
            tag: badge.tagName,
            hue: badge.style.getPropertyValue('--author-hue'),
            color: cs.color,
            background: cs.backgroundColor,
          }
        : null,
      copy: rect ? { width: Math.round(rect.width), height: Math.round(rect.height) } : null,
    };
  });
  const badges = rows.filter((row) => row.badge).map((row) => row.badge);
  return {
    rows,
    badgeCount: badges.length,
    guestBadges: badges.filter((badge) => badge.kind === 'guest'),
    unknownBadges: badges.filter((badge) => badge.kind === 'unknown'),
    hueA: badges.find((badge) => (badge.text || '').includes('Jerry'))?.hue ?? null,
    hueB: badges.find((badge) => (badge.text || '').includes('海外'))?.hue ?? null,
    minCopySide: Math.min(
      ...rows.flatMap((row) => (row.copy ? [row.copy.width, row.copy.height] : [])),
      999,
    ),
    overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
  };
})()`;

const main = async () => {
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
  await mkdir(OUT, { recursive: true });

  const port = await freePort();
  const server = await startStaticServer({ port, distDir: DIST });
  const base = `http://127.0.0.1:${port}`;
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);

  try {
    const page = await openPage(cdp, `${base}/?mock=1&authors=1&lang=zh`);
    const must = makeMust(runner, page.waitFor);

    await page.send('Emulation.setDeviceMetricsOverride', {
      ...WIDE,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await page.waitFor(`!!document.querySelector('.session-item')`, 20000);
    await must(
      'mock authors 会话列表出现两条会话',
      `[...document.querySelectorAll('.session-item')].filter((n) => (n.textContent || '').includes('消息发送人')).length === 2`,
      15000,
    );
    // Close the default files/terminal sheet so the transcript (and badges) fill
    // the narrow viewport too.
    await page.evaluate(`(() => {
      const close = document.querySelector('.sheet-close');
      if (close) close.click();
      return true;
    })()`);
    await sleep(400);

    await openSession(page, '多人会话：消息发送人');
    await must('多人会话里出现发送人徽标', `document.querySelectorAll('.msg-author').length >= 4`);
    const wideMulti = await page.evaluate(PROBE);
    log(
      `· wide multi: ${JSON.stringify({ badgeCount: wideMulti.badgeCount, hues: [wideMulti.hueA, wideMulti.hueB], minCopySide: wideMulti.minCopySide })}`,
    );

    runner.check(
      '宽屏多人：3 条 guest 消息 + 1 条 unknown 共 4 个徽标',
      wideMulti.badgeCount === 4,
      `badges=${wideMulti.badgeCount}`,
    );
    runner.check(
      '宽屏多人：3 条 guest 消息都有徽标（A×2 + B 长名）',
      wideMulti.guestBadges.length === 3,
      JSON.stringify(wideMulti.guestBadges.map((b) => b.text)),
    );
    runner.check(
      '宽屏多人：host 与老 daemon 行没有徽标',
      wideMulti.rows.filter((row) => row.role === 'user' && !row.badge).length === 2,
      JSON.stringify(
        wideMulti.rows.filter((row) => row.role === 'user' && !row.badge).map((r) => r.text),
      ),
    );
    runner.check(
      '宽屏多人：unknown 行显示中性「未知 · 发送人」',
      wideMulti.unknownBadges.some((b) => b.text === '未知 · 发送人'),
      JSON.stringify(wideMulti.unknownBadges),
    );
    runner.check(
      '宽屏多人：两位访客色相不同且来自固定色板',
      wideMulti.hueA && wideMulti.hueB && wideMulti.hueA !== wideMulti.hueB,
      `A=${wideMulti.hueA} B=${wideMulti.hueB}`,
    );
    runner.check(
      '宽屏多人：同一访客两条消息色相一致',
      wideMulti.guestBadges.filter((b) => b.hue === wideMulti.hueA).length === 2,
      JSON.stringify(wideMulti.guestBadges.map((b) => [b.text, b.hue])),
    );
    runner.check(
      '宽屏多人：长名称截断带省略号，title/aria 是完整名',
      wideMulti.guestBadges.some(
        (b) =>
          b.text.includes('…') &&
          b.title === '由 海外合作方东京办公室访客甲 发送' &&
          b.aria === b.title,
      ),
      JSON.stringify(wideMulti.guestBadges.map((b) => [b.text, b.title])),
    );
    runner.check(
      '宽屏多人：徽标是 span（不可点）',
      wideMulti.guestBadges.every((b) => b.tag === 'SPAN'),
    );
    runner.check(
      '宽屏多人：复制按钮点击区仍 ≥44px',
      wideMulti.minCopySide >= 44,
      `min=${wideMulti.minCopySide}`,
    );
    runner.check('宽屏多人：没有横向溢出', !wideMulti.overflowX);
    await shoot(page, 't817-author-wide-multi.png');

    await page.send('Emulation.setDeviceMetricsOverride', {
      ...NARROW,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await sleep(200);
    // At narrow widths the console shows the session list as its own screen;
    // close it (pickSession) so the transcript and badges are in frame.
    await page.evaluate(`(() => {
      const close = document.querySelector('.session-drawer-close');
      if (close) close.click();
      return true;
    })()`);
    await page.waitFor(`!document.querySelector('.sessions.is-open')`, 5000).catch(() => undefined);
    await sleep(400);
    const narrowMulti = await page.evaluate(PROBE);
    runner.check(
      '窄屏多人：徽标全部渲染且不横向溢出',
      narrowMulti.badgeCount === wideMulti.badgeCount && !narrowMulti.overflowX,
      `badges=${narrowMulti.badgeCount} overflow=${narrowMulti.overflowX}`,
    );
    await shoot(page, 't817-author-narrow-multi.png');

    await page.send('Emulation.setDeviceMetricsOverride', {
      ...WIDE,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await openSession(page, '单访客会话：消息发送人');
    const single = await page.evaluate(PROBE);
    runner.check(
      '单访客会话：只有 1 条 guest 徽标，host 不显示',
      single.badgeCount === 1 &&
        single.guestBadges.length === 1 &&
        single.guestBadges[0].text === '访客小林 · 发送人',
      JSON.stringify(single.guestBadges),
    );
    runner.check(
      '单访客会话：title 是「由 X 发送」',
      single.guestBadges[0]?.title === '由 访客小林 发送',
      single.guestBadges[0]?.title,
    );
    await shoot(page, 't817-author-wide-single.png');

    await page.send('Emulation.setDeviceMetricsOverride', {
      ...NARROW,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await sleep(200);
    await page.evaluate(`(() => {
      const close = document.querySelector('.session-drawer-close');
      if (close) close.click();
      return true;
    })()`);
    await page.waitFor(`!document.querySelector('.sessions.is-open')`, 5000).catch(() => undefined);
    await sleep(400);
    const narrowSingle = await page.evaluate(PROBE);
    runner.check(
      '窄屏单访客：徽标仍在且不横向溢出',
      narrowSingle.badgeCount === 1 && !narrowSingle.overflowX,
    );
    await shoot(page, 't817-author-narrow-single.png');
  } finally {
    await stopChrome(chrome).catch(() => {});
    try {
      await server.close();
    } catch {
      /* already closed */
    }
  }

  const failed = runner.summary('T817 sender badge capture');
  process.exit(failed > 0 ? 1 : 0);
};

main().catch((error) => {
  log(`ERROR ${error?.stack || error}`);
  process.exitCode = 1;
});
