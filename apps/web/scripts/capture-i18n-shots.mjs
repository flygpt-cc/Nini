#!/usr/bin/env node
/**
 * Copy/i18n screenshots (CDP). Two states that show the new copy layer:
 *
 *   i18n-web-empty-zh.png     first connect to an empty service — 「暂无会话」+
 *                             「还没有选中的会话」 (empty.sessions / empty.chat)
 *   i18n-web-approval-zh.png  the approval sheet in Chinese (mock, 删除 triggers it)
 *   i18n-web-empty-en.png     the same empty console with `?lang=en`
 *
 * The empty console comes from a **real** service with a throwaway `--home`, so
 * nothing seeded by the mock hides the empty states.
 *
 *   node apps/web/scripts/capture-i18n-shots.mjs
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  clickExpression,
  connectCdp,
  freePort,
  httpJson,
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
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const OUT = screenshots(WEB_DIR);
const PYTHON = path.join(REPO_ROOT, '.venv', 'bin', 'python');

const WIDTH = 1360;
const HEIGHT = 900;

const shoot = async (page, name) => {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}`);
  return file;
};

async function startEmptyService(home, workspace, port) {
  if (!existsSync(PYTHON)) throw new Error(`找不到 ${PYTHON}：先 uv sync`);
  const proc = spawn(
    PYTHON,
    [
      '-m',
      'nini_service',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--home',
      home,
      '--workspace',
      workspace,
      '--no-watch',
      '--log-level',
      'warning',
    ],
    {
      cwd: REPO_ROOT,
      // Hermetic: no developer providers, no relay, echo model only.
      env: { ...process.env, NINI_HOME: home, NO_PROXY: '127.0.0.1,localhost' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const output = [];
  proc.stdout.on('data', (part) => output.push(part.toString()));
  proc.stderr.on('data', (part) => output.push(part.toString()));
  const deadline = Date.now() + 60000;
  for (;;) {
    if (proc.exitCode !== null)
      throw new Error(`service 启动失败：${output.join('').slice(-1500)}`);
    try {
      const { status } = await httpJson(`http://127.0.0.1:${port}/health`);
      if (status === 200) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error('service 60s 内没起来');
    await sleep(150);
  }
  const token = (await readFile(path.join(home, 'token'), 'utf8')).trim();
  return { proc, token };
}

const main = async () => {
  await mkdir(OUT, { recursive: true });
  const home = await mkdtemp(path.join(os.tmpdir(), 'nini-shots-home-'));
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'nini-shots-ws-'));
  const servicePort = await freePort();
  const service = await startEmptyService(home, workspace, servicePort);

  const port = await freePort();
  const server = await startStaticServer({ port, distDir: DIST });
  const base = `http://127.0.0.1:${port}`;
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);

  try {
    // 1) empty console, Chinese (the default)
    const page = await openPage(cdp, `${base}/connect`);
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: WIDTH,
      height: HEIGHT,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await page.waitFor(`!!document.querySelector('.mode-switch')`, 20000);
    await page.evaluate(
      setterExpression('input[name="baseUrl"]', `http://127.0.0.1:${servicePort}`),
    );
    await page.evaluate(setterExpression('input[name="token"]', service.token));
    await page.evaluate(clickExpression('button[type="submit"]'));
    const connected = await page.waitFor(`!!document.querySelector('.topbar')`, 25000);
    if (!connected) throw new Error('直连没进入控制台');
    await page.waitFor(`document.body.textContent.includes('暂无会话')`, 10000);
    await sleep(400);
    await shoot(page, 'i18n-web-empty-zh.png');

    // 2) the same console with ?lang=en (proves the language switch is copy-only)
    await page.evaluate(`window.location.href = '/?lang=en'`);
    await page.waitFor(`!!document.querySelector('.topbar')`, 25000);
    await page.waitFor(`document.body.textContent.includes('No sessions yet')`, 15000);
    await sleep(400);
    await shoot(page, 'i18n-web-empty-en.png');

    // 3) the approval sheet, Chinese, from the mock demo
    const mock = await openPage(cdp, `${base}/?mock=1`);
    await mock.send('Emulation.setDeviceMetricsOverride', {
      width: WIDTH,
      height: HEIGHT,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await mock.waitFor(`!!document.querySelector('.session-item')`, 25000);
    await mock.evaluate(
      setterExpression('.composer textarea', '请删除 tmp/build.log，然后告诉我结果'),
    );
    await mock.evaluate(clickExpression('.composer-actions .btn.primary'));
    const opened = await mock.waitFor(
      `!!document.querySelector('.modal-actions .btn.primary')`,
      15000,
    );
    if (!opened) throw new Error('权限弹窗没出现（mock 需要 prompt 含「删除」）');
    await sleep(350);
    await shoot(mock, 'i18n-web-approval-zh.png');

    log('· 完成');
  } finally {
    cdp.close();
    chrome.proc.kill('SIGTERM');
    server.close();
    if (service.proc.exitCode === null) service.proc.kill('SIGTERM');
    await rm(home, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
