#!/usr/bin/env node
/**
 * Role layout capture (CDP, mock, no backend) — the visual proof of role
 * differentiation on desktop: a user message is a bubble on the right, a Nini
 * message is bare text on the left.
 *
 *   node apps/web/scripts/capture-role-layout.mjs
 *
 * Writes `apps/web/screenshots/role-layout-dark.png` (2x, 1360×900) and logs the
 * measured numbers (bubble width / radius / padding / fill, and the two rows'
 * left/right edges) so a reviewer can compare them against the spec instead of
 * eyeballing the PNG. Also shoots the light theme for the same comparison.
 *
 * Exit code 0 only when the two roles are actually distinguishable:
 *   - the user row's right edge is near the column's right edge,
 *   - the assistant row's left edge is near the column's left edge,
 *   - the user frame paints a fill + border + radius, the assistant frame does not.
 */

import { mkdir, writeFile } from 'node:fs/promises';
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
import { screenshots } from './screenshot-out.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const OUT = screenshots(WEB_DIR);

const WIDTH = 1360;
const HEIGHT = 900;

const shoot = async (page, name) => {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}`);
  return file;
};

/** Geometry + paint of the two role rows, straight from the live DOM. */
const PROBE = `(() => {
  const pick = (sel) => {
    const row = document.querySelector(sel);
    if (!row) return null;
    const frame = row.querySelector('.msg-frame');
    const cs = getComputedStyle(frame);
    const rr = row.getBoundingClientRect();
    const fr = frame.getBoundingClientRect();
    return {
      rowLeft: Math.round(rr.left),
      rowRight: Math.round(rr.right),
      frameLeft: Math.round(fr.left),
      frameRight: Math.round(fr.right),
      frameWidth: Math.round(fr.width),
      radius: cs.borderTopLeftRadius,
      padding: cs.padding,
      background: cs.backgroundColor,
      border: cs.borderTopWidth + ' ' + cs.borderTopStyle + ' ' + cs.borderTopColor,
      label: row.querySelector('.msg-role')?.textContent ?? null,
    };
  };
  const col = document.querySelector('.msg');
  const cr = col.getBoundingClientRect();
  return {
    column: { left: Math.round(cr.left), right: Math.round(cr.right), width: Math.round(cr.width) },
    user: pick('.msg-user'),
    assistant: pick('.msg-assistant'),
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
  const failures = [];
  const check = (name, ok, detail) => {
    log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
    if (!ok) failures.push(name);
  };

  try {
    for (const theme of ['dark', 'light']) {
      const page = await openPage(cdp, `${base}/?mock=1`);
      await page.send('Emulation.setDeviceMetricsOverride', {
        width: WIDTH,
        height: HEIGHT,
        deviceScaleFactor: 2,
        mobile: false,
      });
      await page.waitFor(`!!document.querySelector('.topbar .theme-toggle')`, 20000);
      await page.evaluate(`localStorage.setItem('nini.theme', ${JSON.stringify(theme)})`);
      await page.send('Page.reload', {});
      await page.waitFor(`!!document.querySelector('.session-item')`, 20000);
      await page.waitFor(`!!document.querySelector('.msg-user')`, 20000);
      await page.waitFor(`!!document.querySelector('.msg-assistant')`, 20000);
      await sleep(400);

      const probe = await page.evaluate(PROBE);
      const { column, user, assistant } = probe;
      log(`· ${theme}: ${JSON.stringify(probe)}`);

      // The user row hugs the right side of the 880px column; the assistant
      // row starts at the left side. Tolerance = the 2px row padding + rounding.
      check(
        `${theme}: 用户行靠右（右缘贴内容列右缘）`,
        Math.abs(user.rowRight - column.right) <= 4 && user.rowRight > column.left + column.width * 0.5,
        `user.right=${user.rowRight} column.right=${column.right}`,
      );
      check(
        `${theme}: Nini 行靠左（左缘贴内容列左缘）`,
        Math.abs(assistant.rowLeft - column.left) <= 4,
        `assistant.left=${assistant.rowLeft} column.left=${column.left}`,
      );
      check(
        `${theme}: 用户气泡有填充 + 边框 + 12px 圆角 + 内边距`,
        user.background !== 'rgba(0, 0, 0, 0)' &&
          user.border.startsWith('1px solid') &&
          user.radius === '12px' &&
          user.padding !== '0px',
        `bg=${user.background} border=${user.border} radius=${user.radius} padding=${user.padding}`,
      );
      check(
        `${theme}: Nini 行没有气泡（无填充/无边框/无圆角）`,
        assistant.background === 'rgba(0, 0, 0, 0)' && assistant.border.startsWith('0px'),
        `assistant.bg=${assistant.background} border=${assistant.border}`,
      );
      check(
        `${theme}: 用户行无角色标签，Nini 行是「Nini」`,
        user.label === null && assistant.label === 'Nini',
        `user=${user.label} assistant=${assistant.label}`,
      );
      check(
        `${theme}: 气泡宽度 ≤ 内容列 78%`,
        user.frameWidth <= Math.ceil(column.width * 0.78) + 2,
        `frame=${user.frameWidth} cap=${Math.ceil(column.width * 0.78)}`,
      );

      await shoot(page, `role-layout-${theme}.png`);
    }

    // 390px phone: same rule, 88% cap, and the row must not overflow.
    {
      const page = await openPage(cdp, `${base}/?mock=1`);
      await page.send('Emulation.setDeviceMetricsOverride', {
        width: 390,
        height: 844,
        deviceScaleFactor: 2,
        mobile: true,
      });
      await page.waitFor(`!!document.querySelector('.topbar .theme-toggle')`, 20000);
      await page.evaluate(`localStorage.setItem('nini.theme', 'dark')`);
      await page.send('Page.reload', {});
      await page.waitFor(`!!document.querySelector('.msg-user')`, 20000);
      await page.waitFor(`!!document.querySelector('.msg-assistant')`, 20000);
      await sleep(400);
      const probe = await page.evaluate(PROBE);
      log(`· 390: ${JSON.stringify(probe)}`);
      check(
        '390: 气泡上限 88%，且用户行右边不越界',
        probe.user.frameWidth <= Math.ceil(probe.column.width * 0.88) + 2 &&
          probe.user.rowRight <= 390 &&
          Math.abs(probe.user.rowRight - probe.column.right) <= 4,
        `frame=${probe.user.frameWidth} cap=${Math.ceil(probe.column.width * 0.88)} rowRight=${probe.user.rowRight}`,
      );
      check(
        '390: 无横向溢出（documentElement 宽度 = 视口）',
        (await page.evaluate(
          `document.documentElement.scrollWidth <= window.innerWidth`,
        )) === true,
        'scrollWidth > innerWidth',
      );
      await shoot(page, 'role-layout-phone.png');
    }
  } finally {
    await stopChrome(chrome).catch(() => {});
    try {
      await server.close();
    } catch {
      /* already closed */
    }
  }

  if (failures.length > 0) {
    log(`\nrole layout capture: ${failures.length} failed`);
    process.exitCode = 1;
    return;
  }
  log('\nrole layout capture: all checks passed');
};

await main();
