#!/usr/bin/env node
/**
 * T800 — screenshots (and DOM assertions) for the pairing console's states.
 *
 *   SCREENSHOT_DIR=~/aitest/reports/assets/20261213-t800-pairing-admin \
 *     node apps/web/scripts/capture-pairing-admin.mjs
 *
 * Real browser (CDP) + `?mock=1&relay=…`, one run per state:
 *
 *   absent     — no `relay.pairings` bit (old daemon): the block must not exist,
 *                while the renamed 「远程机器」 row stays;
 *   off        — `enabled=false`: only the status 「未启用」 + explanation;
 *   empty      — relay on, no codes: 「没有待使用的码」;
 *   ready      — two rows: 本机未记录到期（实际由中继决定）/ 到期（本机记录）, revoke, rotate, honest note;
 *   generated  — after 「生成配对码」: the 10-char code is read from the DOM and
 *                its canonical length is asserted (not eyeballed).
 *
 * Exit code 0 only when every check passes.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWeb,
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
const OUT = screenshots(WEB_DIR, 't800');

const runner = createRunner();

const SETTINGS_PAGE = `document.querySelector('[data-testid="settings-page"]') !== null`;
const ADMIN = `document.querySelector('[data-testid="settings-pairing-admin"]') !== null`;

async function click(page, selector) {
  return await page.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.click();
    return true;
  })()`);
}

async function shot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${file}`);
  return file;
}

let server;
let chrome;
let cdp;
let page;

try {
  await mkdir(OUT, { recursive: true });
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  const port = await freePort();
  server = await startStaticServer({ port, distDir: DIST });
  const webBase = `http://127.0.0.1:${port}`;

  chrome = await startChrome();
  cdp = await connectCdp(chrome.wsUrl);
  page = await openPage(cdp, 'about:blank');
  await page.send('Network.enable');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 900,
    deviceScaleFactor: 2,
    mobile: false,
  });

  const openService = async (relay) => {
    const url = `${webBase}/?mock=1${relay ? `&relay=${relay}` : ''}`;
    await page.evaluate(`window.location.assign(${JSON.stringify(url)}); true`);
    const ready = await page.waitFor(
      `document.querySelector('[data-testid="settings-open"]') !== null`,
      15000,
    );
    runner.check(`[${relay ?? 'absent'}] 控制台加载完成`, ready === true);
    await click(page, '[data-testid="settings-open"]');
    await page.waitFor(`location.pathname === '/settings' && ${SETTINGS_PAGE}`, 10000);
    await click(page, '[data-testid="settings-tab-service"]');
    await page.waitFor(
      `document.querySelector('[data-testid="settings-section-service"]') !== null`,
      5000,
    );
    // The roster request is async; give it a beat to settle.
    await sleep(500);
  };

  /* ------------------------------------------------ absent: old daemon */
  await openService(null);
  const absent = await page.evaluate(`({
    admin: ${ADMIN},
    remote: document.querySelector('[data-testid="settings-pairing-row"]') !== null,
  })`);
  runner.check(
    '缺能力位：配对管理整块不出现，远程机器入口仍在',
    absent.admin === false && absent.remote === true,
    JSON.stringify(absent),
  );
  await shot(page, 'pairing-admin-absent.png');

  /* --------------------------------------------------- off: relay off */
  await openService('off');
  const off = await page.evaluate(`(() => {
    const disabled = document.querySelector('[data-testid="settings-pairing-admin-disabled"]');
    return {
      disabled: !!disabled,
      text: disabled ? disabled.textContent : '',
      list: !!document.querySelector('[data-testid="settings-pairing-admin-list"]'),
      generate: !!document.querySelector('[data-testid="settings-pairing-admin-generate"]'),
      rotate: !!document.querySelector('[data-testid="settings-pairing-admin-rotate"]'),
    };
  })()`);
  runner.check(
    '未启用：只有「未启用」+ 说明，列表/生成/轮换不渲染',
    off.disabled === true &&
      off.text.includes('未启用') &&
      off.list === false &&
      off.generate === false &&
      off.rotate === false,
    JSON.stringify(off),
  );
  await shot(page, 'pairing-admin-off.png');

  /* ------------------------------------------------ empty: no codes */
  await openService('empty');
  const empty = await page.evaluate(`(() => {
    const el = document.querySelector('[data-testid="settings-pairing-admin-empty"]');
    return { present: !!el, text: el ? el.textContent : '' };
  })()`);
  runner.check(
    '空列表：「没有待使用的码」',
    empty.present === true && empty.text.includes('没有待使用的码'),
    JSON.stringify(empty),
  );
  await shot(page, 'pairing-admin-empty.png');

  /* -------------------------------------------- ready: rows + status */
  await openService('on');
  const ready = await page.evaluate(`(() => {
    const body = document.querySelector('[data-testid="settings-pairing-admin"]');
    return {
      status: !!document.querySelector('[data-testid="settings-pairing-admin-status"]'),
      clients: document.querySelector('[data-testid="settings-pairing-admin-clients"]')?.textContent,
      rows: body ? body.querySelectorAll('[data-testid^="settings-pairing-admin-row-"]').length : 0,
      relayDecides: body ? body.textContent.includes('本机未记录到期 · 实际由中继决定') : false,
      noForever: body ? !body.textContent.includes('长期有效') : false,
      note: !!document.querySelector('[data-testid="settings-pairing-admin-note"]'),
      rotate: !!document.querySelector('[data-testid="settings-pairing-admin-rotate"]'),
      deviceNames: body ? /device_name|设备名：/.test(body.textContent) : true,
    };
  })()`);
  runner.check(
    '就绪：状态行（在线 2）+ 两行码（含「实际由中继决定」、不含「长期有效」）+ 轮换 + 诚实说明；没有编造设备名',
    ready.status === true &&
      ready.clients === '2' &&
      ready.rows === 2 &&
      ready.relayDecides === true &&
      ready.noForever === true &&
      ready.note === true &&
      ready.rotate === true &&
      ready.deviceNames === false,
    JSON.stringify(ready),
  );
  await shot(page, 'pairing-admin-ready.png');

  /* ------------------- T1015: rename row + two-step revoke-all in the DOM */
  const t1015Ready = await page.evaluate(`(() => ({
    renameButtons: document.querySelectorAll('button[data-testid^="settings-pairing-admin-rename-"]').length,
    revokeAll: !!document.querySelector('[data-testid="settings-pairing-admin-revoke-all"]'),
    action: !!document.querySelector('[data-testid="settings-pairing-admin-revoke-all-action"]'),
    goBefore: !!document.querySelector('[data-testid="settings-pairing-admin-revoke-all-go"]'),
  }))()`);
  runner.check(
    'T1015 就绪：每行都有「改名」按钮，危险区有「全部撤销」且首屏未 arm',
    t1015Ready.renameButtons === 2 &&
      t1015Ready.revokeAll === true &&
      t1015Ready.action === true &&
      t1015Ready.goBefore === false,
    JSON.stringify(t1015Ready),
  );
  const renameBtn = await page.evaluate(
    `document.querySelector('button[data-testid^="settings-pairing-admin-rename-"]')?.getAttribute('data-testid') ?? ''`,
  );
  await click(page, `[data-testid="${renameBtn}"]`);
  const renameOpen = await page.waitFor(
    `document.querySelector('[data-testid^="settings-pairing-admin-rename-input-"]') !== null`,
    5000,
  );
  const renameForm = await page.evaluate(`(() => {
    const input = document.querySelector('[data-testid^="settings-pairing-admin-rename-input-"]');
    return {
      hasInput: !!input,
      maxLength: input?.getAttribute('maxlength') ?? null,
      hasSave: document.querySelector('[data-testid^="settings-pairing-admin-rename-save-"]') !== null,
      hasCancel: document.querySelector('[data-testid^="settings-pairing-admin-rename-cancel-"]') !== null,
    };
  })()`);
  runner.check(
    'T1015 改名：点开行内输入框（备注名，上限 64）+ 保存/取消',
    renameOpen === true &&
      renameForm.hasInput === true &&
      renameForm.maxLength === '64' &&
      renameForm.hasSave === true &&
      renameForm.hasCancel === true,
    JSON.stringify(renameForm),
  );
  await shot(page, 'pairing-admin-rename.png');
  await click(page, '[data-testid^="settings-pairing-admin-rename-cancel-"]');
  const renameClosed = await page.waitFor(
    `document.querySelector('button[data-testid="${renameBtn}"]') !== null`,
    5000,
  );
  runner.check('T1015 改名：取消回到按钮（不发请求）', renameClosed === true);

  await click(page, '[data-testid="settings-pairing-admin-revoke-all-action"]');
  const revokeAllArmed = await page.waitFor(
    `document.querySelector('[data-testid="settings-pairing-admin-revoke-all-go"]') !== null`,
    5000,
  );
  const revokeAllDom = await page.evaluate(`(() => {
    const row = document.querySelector('[data-testid="settings-pairing-admin-revoke-all"]');
    return {
      question: row?.querySelector('.settings-danger-question')?.textContent ?? '',
      go: row?.querySelector('[data-testid="settings-pairing-admin-revoke-all-go"]')?.textContent ?? '',
      actionGone: row?.querySelector('[data-testid="settings-pairing-admin-revoke-all-action"]') === null,
    };
  })()`);
  runner.check(
    'T1015 全部撤销：第一下只 arm（显示「撤销全部配对码？」+ 确认全部撤销/取消）',
    revokeAllArmed === true &&
      revokeAllDom.actionGone === true &&
      revokeAllDom.question.includes('撤销全部配对码') &&
      revokeAllDom.go.includes('确认全部撤销'),
    JSON.stringify(revokeAllDom),
  );
  await shot(page, 'pairing-admin-revoke-all-armed.png');
  await click(page, '[data-testid="settings-pairing-admin-revoke-all-cancel"]');
  const revokeAllCancelled = await page.waitFor(
    `document.querySelector('[data-testid="settings-pairing-admin-revoke-all-action"]') !== null`,
    5000,
  );
  runner.check('T1015 全部撤销：取消回到未 arm（两步确认保留）', revokeAllCancelled === true);

  /* --------------------------------------- generated: big 10-char code */
  await click(page, '[data-testid="settings-pairing-admin-mint"]');
  const minted = await page.waitFor(
    `document.querySelector('[data-testid="settings-pairing-admin-code"]') !== null`,
    8000,
  );
  const code = await page.evaluate(
    `document.querySelector('[data-testid="settings-pairing-admin-code"]').textContent.trim()`,
  );
  const canonical = code.replace(/[\s-]+/g, '').toUpperCase();
  const markup = await page.evaluate(
    `document.querySelector('[data-testid="settings-pairing-admin-generated"]').textContent`,
  );
  runner.check(
    `生成：DOM 里的码 ${JSON.stringify(code)} 是 10 位（断言，非目测）`,
    minted === true && canonical.length === 10,
    JSON.stringify({ code, canonical, length: canonical.length }),
  );
  runner.check(
    '生成：有复制按钮与「在另一台设备的 Nini 里输入这个码」提示，且不出现摘要',
    (await page.evaluate(
      `document.querySelector('[data-testid="settings-pairing-admin-copy"]') !== null`,
    )) === true &&
      markup.includes('在另一台设备的 Nini 里输入这个码') &&
      !markup.includes('demo-digest'),
    JSON.stringify({ markup }),
  );
  await page.evaluate(
    `document.querySelector('[data-testid="settings-pairing-admin-generated"]').scrollIntoView({ block: 'center' }); true`,
  );
  await sleep(200);
  await shot(page, 'pairing-admin-generated.png');
} catch (error) {
  log(`ERROR ${error instanceof Error ? error.stack : String(error)}`);
  runner.check('scripts 运行完成', false, String(error));
} finally {
  try {
    if (cdp) await cdp.close();
  } catch {
    /* socket already gone */
  }
  await stopChrome(chrome);
  if (server) await server.close();
}

process.exit(runner.summary('T800 pairing admin capture') > 0 ? 1 : 0);
