#!/usr/bin/env node
/**
 * 编辑页「未保存改动」diff 的真实截图（真实 build + headless Chrome + `?mock=1`）。
 *
 *   node apps/web/scripts/capture-unsaved-diff.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/capture-unsaved-diff.mjs
 *
 * 证据链（不只是截图）：
 *   1. 编辑态改 3 行、删 1 行 ⇒ 工具条出现「未保存改动 +3 −1」；
 *   2. 展开后 `<DiffView>` 渲染出 3 条 `is-add` + 1 条 `is-del`；
 *   3. 未保存前「工作区 diff」是空的（服务端看到的是 HEAD vs 已保存文件），
 *      而「未保存改动」已经有 +3 −1 —— 两个 diff 确实是不同来源；
 *   4. 保存后 hash 更新、徽标消失；此后「工作区 diff」才出现这次改动
 *      （HEAD vs 已保存内容）。mock 是内存 transport，不经过 HTTP 层，
 *      所以这里不统计网络请求；「本地 diff 不发请求」钉在单测里。
 *
 * 输出 `apps/web/screenshots/`：
 *   unsaved-diff-edit-1280.png      编辑态 + 「未保存改动 +3 −1」入口
 *   unsaved-diff-expanded-1280.png  展开的未保存改动 unified diff
 *   unsaved-diff-saved-1280.png     保存后（hash 更新、入口消失）
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  assertMemoryHeadroom,
  buildWeb,
  clickExpression,
  connectCdp,
  freePort,
  log,
  openPage,
  setterExpression,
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

const WIDTH = 1280;
const HEIGHT = 900;

const DARK = `(() => {
  try { localStorage.setItem('nini.theme', 'dark'); } catch (error) {}
  return true;
})()`;

const TAB = (index) => `document.querySelectorAll('.file-tabs .tab')[${index}].click()`;
const text = (selector) => `document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`;
const count = (selector) => `document.querySelectorAll(${JSON.stringify(selector)}).length`;

async function main() {
  assertMemoryHeadroom();
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
  await mkdir(OUT, { recursive: true });

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = await startStaticServer({ port, distDir: DIST });
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);

  try {
    const page = await openPage(cdp, 'about:blank');
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: DARK });
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: WIDTH,
      height: HEIGHT,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await page.send('Page.navigate', { url: `${base}/?mock=1&lang=zh` });

    await page.waitFor(`!!document.querySelector('.topbar')`, 25000);
    await page.waitFor(`!!document.querySelector('.tree-row[title="src"]')`, 20000);
    await sleep(400);

    // 文件面板 → src/app.ts
    await page.evaluate(clickExpression('.tree-row[title="src"]'));
    await page.waitFor(`!!document.querySelector('.tree-row[title="src/app.ts"]')`, 8000);
    await page.evaluate(clickExpression('.tree-row[title="src/app.ts"]'));
    await page.waitFor(`!!document.querySelector('.file-editor')`, 8000);
    const footBefore = await page.evaluate(text('.file-foot'));

    // 编辑态：把 `handle:` 那 1 行换成 3 行 ⇒ +3 −1
    await page.evaluate(TAB(1));
    await page.waitFor(`!!document.querySelector('.file-textarea')`, 5000);
    const content = await page.evaluate(`document.querySelector('.file-textarea').value`);
    const lines = content.split('\n');
    const at = lines.findIndex((line) => line.includes('handle:'));
    if (at < 0) throw new Error('mock 的 src/app.ts 里找不到 handle: 行，fixture 变了');
    lines.splice(
      at,
      1,
      '    handle: (path: string) =>',
      "      path === '/health' ? { ok: true } : { ok: false, path },",
      '    meta: { ready: true },',
    );
    await page.evaluate(setterExpression('.file-textarea', lines.join('\n')));

    const badge = await page.waitFor(`document.querySelector('.diff-badge')?.textContent`, 5000);
    if (badge !== '+3 −1') throw new Error(`徽标不是 +3 −1，而是 ${JSON.stringify(badge)}`);
    const label = await page.evaluate(text('.file-toolbar .btn'));
    if (!label.startsWith('未保存改动')) throw new Error(`入口文案不对：${label}`);
    await sleep(300);
    await shot(page, 'unsaved-diff-edit-1280.png');

    // 展开本地 diff
    await page.evaluate(clickExpression('.file-toolbar .btn'));
    await page.waitFor(`!!document.querySelector('.file-body .diff .diff-line.is-add')`, 5000);
    const adds = await page.evaluate(count('.file-body .diff-line.is-add'));
    const dels = await page.evaluate(count('.file-body .diff-line.is-del'));
    if (adds !== 3 || dels !== 1) throw new Error(`渲染行数不对：+${adds} −${dels}`);
    await sleep(250);
    await shot(page, 'unsaved-diff-expanded-1280.png');

    // 「工作区 diff」= 服务端语义：还没保存，它必须是空的。
    await page.evaluate(TAB(2));
    await page.waitFor(`document.body.innerText.includes('没有未提交的改动')`, 8000);
    await sleep(200);
    await shot(page, 'unsaved-diff-workspace-1280.png');

    // 保存：hash 更新、未保存入口归零
    await page.evaluate(TAB(1));
    await page.waitFor(`!!document.querySelector('.file-tabs .btn.primary:not(:disabled)')`, 5000);
    await page.evaluate(clickExpression('.file-tabs .btn.primary'));
    await page.waitFor(`document.body.innerText.includes('已保存')`, 8000);
    const badgeGone = await page.evaluate(`!document.querySelector('.diff-badge')`);
    if (!badgeGone) throw new Error('保存成功后「未保存改动」入口还在');
    const footAfter = await page.evaluate(text('.file-foot'));
    if (footAfter === footBefore) throw new Error(`保存后 hash 没变：${footAfter}`);
    await sleep(300);
    await shot(page, 'unsaved-diff-saved-1280.png');

    // 保存之后，同一个改动才出现在「工作区 diff」里（HEAD vs 已保存内容）。
    await page.evaluate(TAB(2));
    await page.waitFor(`!!document.querySelector('.file-body .diff .diff-line.is-add')`, 8000);
    const savedAdds = await page.evaluate(count('.file-body .diff-line.is-add'));
    if (savedAdds !== 3) throw new Error(`保存后工作区 diff 行数 ${savedAdds} ≠ 3`);

    log(
      `· 证据：badge=${badge}；本地渲染 +${adds} −${dels}；保存后工作区 diff +${savedAdds}；hash 已更新`,
    );
    await page.send('Page.close');
  } finally {
    cdp.close();
    await stopChrome(chrome);
    server.close();
  }
}

async function shot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
