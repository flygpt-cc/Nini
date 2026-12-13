#!/usr/bin/env node
/**
 * 「新建项目」 screenshots (mock service, no daemon needed).
 *
 *   node apps/web/scripts/capture-project-add.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/capture-project-add.mjs   # reuse dist/
 *
 * Produces:
 *   apps/web/screenshots/project-add-zh.png
 *   apps/web/screenshots/project-add-en.png
 *
 * The flow is the one a user takes: open the project dropdown **under the search
 * box** (it used to sit above it), click 「＋ 新建项目…」 at the bottom of the
 * menu, type a directory, and assert
 * the dialog shows the path input, the "must exist on the daemon's machine"
 * hint and the two actions. `?mock=1&projects=1` serves `projects.list` +
 * `workspaces` and `GET /api/projects` / `POST /api/workspaces` from
 * `lib/mock.ts`; `?lang=` pins the language.
 */

import { mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWeb,
  clickExpression,
  connectCdp,
  freePort,
  log,
  makeMust,
  openPage,
  setterExpression,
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

const runner = {
  passed: 0,
  failed: 0,
  check(name, ok, detail) {
    if (ok) this.passed += 1;
    else this.failed += 1;
    log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `  — ${detail}` : ''}`);
    return ok;
  },
};

const WIDTH = 1360;
const HEIGHT = 900;

async function shoot(page, lang, label) {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: WIDTH,
    height: HEIGHT,
    deviceScaleFactor: 2,
    mobile: false,
  });
  const must = makeMust(runner, page.waitFor);
  await must(`${label}: 控制台渲染`, `!!document.querySelector('.topbar')`, 30000);

  // The dropdown only exists when `projects.list` is advertised (`?projects=1`),
  // and it lives in the filter row under the search box now.
  await must(
    `${label}: 项目下拉出现`,
    `!!document.querySelector('[data-testid="session-filters"] [data-testid="project-filter-trigger"]')`,
    15000,
  );
  await page.evaluate(clickExpression('[data-testid="project-filter-trigger"]'));
  await must(
    `${label}: 菜单带「新建项目」`,
    `!!document.querySelector('[data-testid="project-add-entry"]')`,
    10000,
  );
  const entryText = await page.evaluate(
    `(document.querySelector('[data-testid="project-add-entry"]')?.textContent || '').trim()`,
  );
  runner.check(
    `${label}: 入口文案`,
    lang === 'zh' ? entryText.includes('新建项目') : entryText.includes('New project'),
    entryText,
  );

  await page.evaluate(clickExpression('[data-testid="project-add-entry"]'));
  await must(
    `${label}: 弹窗打开`,
    `!!document.querySelector('[data-testid="project-add-dialog"]')`,
    10000,
  );
  await must(
    `${label}: 路径输入框`,
    `!!document.querySelector('[data-testid="project-add-path"]')`,
  );
  await page.evaluate(setterExpression('[data-testid="project-add-path"]', '/Users/me/code/foo'));

  const dialog = await page.evaluate(`(() => {
    const box = document.querySelector('[data-testid="project-add-dialog"]');
    const text = (box?.textContent || '').replace(/\\s+/g, ' ');
    return {
      text,
      placeholder: document.querySelector('[data-testid="project-add-path"]')?.placeholder || '',
      submit: (document.querySelector('[data-testid="project-add-submit"]')?.textContent || '').trim(),
    };
  })()`);
  runner.check(
    `${label}: 说明「必须是本机已存在的目录」`,
    lang === 'zh'
      ? dialog.text.includes('已存在的目录')
      : dialog.text.includes('existing directory'),
    dialog.text.slice(0, 160),
  );
  runner.check(
    `${label}: placeholder 示例路径`,
    dialog.placeholder === '/Users/me/code/foo',
    dialog.placeholder,
  );
  runner.check(
    `${label}: 提交按钮文案`,
    lang === 'zh' ? dialog.submit.includes('添加项目') : dialog.submit.includes('Add project'),
    dialog.submit,
  );

  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, `project-add-${lang}.png`);
  await writeFile(file, Buffer.from(data, 'base64'));
  const info = await stat(file);
  runner.check(`${label}: 截图已写出`, info.size > 10_000, `${info.size} bytes`);
  log(`· 截图：${path.relative(WEB_DIR, file)}`);

  // The whole point, end to end: submit → `POST /api/workspaces` → the list is
  // re-read, the new project is selected and the toast says so.
  await page.evaluate(clickExpression('[data-testid="project-add-submit"]'));
  const added = await page.waitFor(
    `!!document.querySelector('[data-testid="project-add-dialog"]') ? false :
       (document.querySelector('[data-testid="project-filter-trigger"] .session-project-value')?.textContent || '')`,
    15000,
  );
  runner.check(
    `${label}: 提交后选中新项目`,
    typeof added === 'string' && added.includes('foo'),
    String(added),
  );
  const toast = await page.evaluate(
    `Array.from(document.querySelectorAll('[data-testid="toasts"] .toast, .toast'))
       .map((node) => (node.textContent || '').trim())
       .join(' | ')`,
  );
  runner.check(
    `${label}: toast 已添加项目`,
    lang === 'zh' ? String(toast).includes('已添加项目') : String(toast).includes('Added project'),
    String(toast).slice(0, 120),
  );
}

const main = async () => {
  await mkdir(OUT, { recursive: true });
  if (!process.env.E2E_SKIP_BUILD) buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  const port = await freePort();
  const server = await startStaticServer({ port, distDir: DIST });
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);

  try {
    const base = `http://127.0.0.1:${port}`;
    const zh = await openPage(cdp, `${base}/?mock=1&projects=1&lang=zh`);
    await shoot(zh, 'zh', '中文');

    const en = await openPage(cdp, `${base}/?mock=1&projects=1&lang=en`);
    await shoot(en, 'en', 'English');
  } finally {
    cdp.close?.();
    await stopChrome(chrome);
    server.close();
  }

  log('');
  log(`capture-project-add: ${runner.passed} passed, ${runner.failed} failed`);
  if (runner.failed > 0) process.exitCode = 1;
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
