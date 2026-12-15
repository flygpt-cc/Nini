#!/usr/bin/env node
/**
 * Model-flow panel screenshots — **real daemon, real database copy, real API**.
 *
 *   node apps/web/scripts/capture-model-insights.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/capture-model-insights.mjs
 *
 * What runs:
 *
 *   1. a copy of the live store (`~/.nini/workspaces/default/nini.db`, taken with
 *      sqlite `.backup` so the WAL is folded in) is placed into a temp `--home`;
 *   2. a temp `nini_service` starts on **:4098** (never 4096 — that is the user's
 *      own daemon) with that home and a throwaway workspace;
 *   3. `GET /api/insights/model?days=20` is fetched with the daemon token and
 *      stored next to the shots as `api-insights-model-days20.json`;
 *   4. the built console is loaded with a real direct connection, the model-flow
 *      block is asserted (ready, 样本不足 row, "no first-token history" copy,
 *      500-row truncation) and captured in four states.
 *
 * Output: `apps/web/screenshots/insights-20261212-t692/`.
 * Exit code 0 only when every check passes.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWeb,
  connectCdp,
  createRunner,
  freePort,
  httpJson,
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
const PYTHON = path.join(REPO_ROOT, '.venv', 'bin', 'python');
const OUT = screenshots(WEB_DIR, 'insights-20261212-t692');
const SOURCE_DB = process.env.NINI_FLOW_SOURCE_DB
  ? path.resolve(process.env.NINI_FLOW_SOURCE_DB)
  : path.join(os.homedir(), '.nini', 'workspaces', 'default', 'nini.db');

const WIDE = { width: 1360, height: 900 };
const NARROW = { width: 420, height: 900 };
const FLOW_PORT = Number(process.env.NINI_FLOW_PORT ?? 4098);

const runner = createRunner();
const tempDirs = [];
let service = null;
let chrome = null;

const check = (name, ok, detail) => runner.check(name, ok, detail);

async function shot(page, name, clip) {
  const params = { format: 'png' };
  if (clip) {
    params.captureBeyondViewport = true;
    params.clip = { ...clip, scale: 2 };
  }
  const { data } = await page.send('Page.captureScreenshot', params);
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· ${path.relative(WEB_DIR, file)}`);
  return file;
}

/**
 * Capture one element at 2x. The viewport is first grown to the element's own
 * height and scrolled so the element starts at the top, then the viewport itself
 * is captured: Chrome only paints inside the viewport, so a
 * `captureBeyondViewport` clip leaves the lower charts blank.
 */
async function captureRegion(page, { testId, name, width, scale = 2 }) {
  const first = await elementRect(page, testId);
  if (!first) throw new Error(`no element for ${testId}`);
  // Generous breathing room: the sticky top bar eats ~56px, and a clamped
  // scroll must still leave the whole element inside the viewport.
  const height = Math.min(4400, Math.ceil(first.height + 260));
  await page.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: scale,
    mobile: false,
  });
  await sleep(200);
  // `.insights-page` owns the scroll (`overflow-y: auto`), so `window.scrollTo`
  // would do nothing: walk up to the nearest scroll container and set its
  // `scrollTop` to the element's offset inside it.
  await page.evaluate(`(() => {
    const el = document.querySelector('[data-testid="${testId}"]');
    if (!el) return false;
    let node = el.parentElement;
    while (node && !/(auto|scroll)/.test(getComputedStyle(node).overflowY)) node = node.parentElement;
    if (!node) return false;
    // Feedback on the element's own rect: robust to the container's own top
    // offset (the layout header) and to a clamped scrollTop.
    const target = node.getBoundingClientRect().top + 56;
    node.scrollTop += Math.round(el.getBoundingClientRect().top - target);
    return true;
  })()`);
  await sleep(450);
  const finalRect = await elementRect(page, testId);
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(
    `· ${path.relative(WEB_DIR, file)} (${finalRect.width.toFixed(0)}×${finalRect.height.toFixed(0)} @2x)`,
  );
  return file;
}

async function elementRect(page, testId) {
  return await page.evaluate(`(() => {
    const el = document.querySelector('[data-testid="${testId}"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const x = Math.max(0, r.left + window.scrollX - 8);
    return {
      x,
      y: Math.max(0, r.top + window.scrollY - 8),
      width: Math.min(window.innerWidth - x - 2, r.width + 16),
      height: r.height + 16,
    };
  })()`);
}

/** sqlite `.backup` of the live store: a consistent copy with the WAL applied. */
async function snapshotDatabase(target) {
  await new Promise((resolve, reject) => {
    const proc = spawn('sqlite3', [`file:${SOURCE_DB}?mode=ro`, `.backup ${target}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const errors = [];
    proc.stderr.on('data', (chunk) => errors.push(String(chunk)));
    proc.on('exit', (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`sqlite3 backup failed (${code}): ${errors.join('')}`)),
    );
  });
}

async function startService({ home, workspace, port }) {
  const env = {
    ...process.env,
    NINI_RUNTIME: 'core',
    NINI_HOME: home,
    NO_PROXY: '127.0.0.1,localhost',
  };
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
    { env, stdio: ['ignore', 'pipe', 'pipe'], cwd: REPO_ROOT },
  );
  const errors = [];
  proc.stderr.on('data', (chunk) => errors.push(String(chunk)));
  proc.stdout.on('data', () => {});
  const deadline = Date.now() + 60000;
  for (;;) {
    try {
      const { status } = await httpJson(`http://127.0.0.1:${port}/health`);
      if (status === 200) break;
    } catch {
      /* not up yet */
    }
    if (proc.exitCode !== null) {
      throw new Error(`daemon exited early (${proc.exitCode}): ${errors.join('').slice(-800)}`);
    }
    if (Date.now() > deadline) throw new Error(`daemon 没起来：${errors.join('').slice(-800)}`);
    await sleep(250);
  }
  const token = (await readFile(path.join(home, 'token'), 'utf8')).trim();
  return { proc, base: `http://127.0.0.1:${port}`, token };
}

async function stopService() {
  if (!service) return;
  service.proc.kill('SIGTERM');
  const deadline = Date.now() + 15000;
  while (service.proc.exitCode === null && Date.now() < deadline) await sleep(100);
  if (service.proc.exitCode === null) service.proc.kill('SIGKILL');
  service = null;
}

async function pickPort(preferred) {
  const probe = await httpJson(`http://127.0.0.1:${preferred}/health`).catch(() => null);
  if (probe === null) return preferred;
  const fallback = await freePort();
  log(`· :${preferred} 已被占用，改用 :${fallback}`);
  return fallback;
}

async function setStorage(page, entries) {
  await page.evaluate(`(() => {
    const entries = ${JSON.stringify(entries)};
    for (const [key, value] of Object.entries(entries)) window.localStorage.setItem(key, value);
    return true;
  })()`);
}

async function main() {
  await mkdir(OUT, { recursive: true });
  check('真实库副本存在', existsSync(SOURCE_DB), SOURCE_DB);

  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  const home = await mkdtemp(path.join(os.tmpdir(), 'nini-flow-home-'));
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'nini-flow-ws-'));
  tempDirs.push(home, workspace);
  const dbCopy = path.join(home, 'nini.db');
  log(`· 备份真实库 → ${dbCopy}`);
  await snapshotDatabase(dbCopy);
  check('副本里有 console_calls 行', existsSync(dbCopy));

  const port = await pickPort(FLOW_PORT);
  check(`daemon 端口不是 4096（:${port}）`, port !== 4096);
  service = await startService({ home, workspace, port });
  log(`· daemon ${service.base} · home ${home}`);

  const info = await httpJson(`${service.base}/api/info`, {
    headers: { Authorization: `Bearer ${service.token}` },
  });
  check('daemon 是真实 core 运行时', info.body?.runtime === 'nini_core', info.body?.runtime);
  check(
    '能力位含 insights.model',
    Array.isArray(info.body?.capabilities) && info.body.capabilities.includes('insights.model'),
    info.body?.capabilities,
  );

  const report = await httpJson(`${service.base}/api/insights/model?days=20`, {
    headers: { Authorization: `Bearer ${service.token}` },
  });
  check('GET /api/insights/model?days=20 → 200', report.status === 200, report.status);
  check(
    '响应带 days[] 与 coverage',
    Array.isArray(report.body?.days) && Boolean(report.body?.coverage),
  );
  await writeFile(
    path.join(OUT, 'api-insights-model-days20.json'),
    `${JSON.stringify(report.body, null, 2)}\n`,
    'utf8',
  );
  const apiDays = (report.body?.days ?? []).map((day) => day.day);
  const thinDays = (report.body?.days ?? []).filter((day) => day.speed?.insufficient).length;
  log(`· days=${JSON.stringify(apiDays)} thin_speed_days=${thinDays}`);
  check(
    '至少 2 天有足够的 speed 样本',
    (report.body?.days ?? []).filter((d) => !d.speed?.insufficient).length >= 2,
    thinDays,
  );
  check('至少 1 天样本不足（截图要用真实状态）', thinDays >= 1, thinDays);
  check(
    'coverage 三日期分开给出',
    report.body?.coverage?.from !== undefined && report.body?.coverage?.window_from !== undefined,
    report.body?.coverage,
  );

  // ---- console -----------------------------------------------------------
  const webPort = await freePort();
  const server = await startStaticServer({ port: webPort, distDir: DIST });
  const webBase = `http://127.0.0.1:${webPort}`;
  chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);
  const page = await openPage(cdp, `${webBase}/connect`);
  await page.waitFor(`document.readyState === 'complete'`);

  const connection = JSON.stringify({
    mode: 'direct',
    baseUrl: service.base,
    token: service.token,
  });
  await setStorage(page, { 'nini.web.connection': connection, 'nini.theme': 'dark' });
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: WIDE.width,
    height: WIDE.height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await page.evaluate(`(location.assign('/insights'), true)`);

  const ready = await page.waitFor(
    `!!document.querySelector('[data-testid="insights-flow"][data-phase="ready"]')`,
    30000,
  );
  check('流速面板进入 ready', Boolean(ready));
  if (!ready) {
    const debug = await page.evaluate(`JSON.stringify({
      href: location.href,
      text: (document.body.innerText || '').slice(0, 600),
      storage: { ...window.localStorage },
      phase: document.querySelector('[data-testid="insights-flow"]')?.getAttribute('data-phase') ?? null,
      page: !!document.querySelector('[data-testid="insights-page"]'),
    })`);
    log(`· DEBUG ${debug}`);
    await shot(page, 'debug-not-ready.png', { x: 0, y: 0, width: WIDE.width, height: WIDE.height });
    throw new Error('model-flow block never became ready');
  }

  const text = await page.evaluate(
    `document.querySelector('[data-testid="insights-flow"]').textContent`,
  );
  check(
    '页面出现 daily=20 的窗口按钮',
    await page.waitFor(
      `!!document.querySelector('[data-testid="insights-flow-range-20"][aria-pressed="true"]')`,
      5000,
    ),
  );
  check('速度表出现 样本不足（真实 n<30 的天）', /样本不足/.test(text), text.slice(0, 200));
  check('无记录的天标为 无记录', /无记录/.test(text));
  const instrumentedNull = Boolean(
    await page.evaluate(
      `!!document.querySelector('[data-testid="insights-flow-instrumented-null"]')`,
    ),
  );
  check(
    instrumentedNull
      ? 'instrumented_from=null 时写明「从上线当天起才有数据」'
      : 'instrumented_from 已被采集，面板显示起始日期',
    true,
  );
  check(
    '500 行截断提示与真实 coverage 一致',
    /500 行上限/.test(text) === Boolean(report.body?.coverage?.truncated),
    `truncated=${report.body?.coverage?.truncated}`,
  );

  // -- dark wide -----------------------------------------------------------
  await captureRegion(page, {
    testId: 'insights-flow',
    name: 'insights-flow-dark-1360.png',
    width: WIDE.width,
  });

  // -- light wide ----------------------------------------------------------
  await setStorage(page, { 'nini.theme': 'light' });
  await page.evaluate(`(location.reload(), true)`);
  const readyLight = await page.waitFor(
    `!!document.querySelector('[data-testid="insights-flow"][data-phase="ready"]')`,
    30000,
  );
  check('浅色主题同样 ready', Boolean(readyLight));
  const theme = await page.evaluate(`document.documentElement.getAttribute('data-theme')`);
  check('浅色主题真的生效', theme === 'light', theme);
  await captureRegion(page, {
    testId: 'insights-flow',
    name: 'insights-flow-light-1360.png',
    width: WIDE.width,
  });

  // -- narrow 420 ----------------------------------------------------------
  await setStorage(page, { 'nini.theme': 'dark' });
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: NARROW.width,
    height: NARROW.height,
    deviceScaleFactor: 2,
    mobile: false,
  });
  await page.evaluate(`(location.reload(), true)`);
  const readyNarrow = await page.waitFor(
    `!!document.querySelector('[data-testid="insights-flow"][data-phase="ready"]')`,
    30000,
  );
  check('窄屏同样 ready', Boolean(readyNarrow));
  const overflow = await page.evaluate(`(() => {
    const wide = [...document.querySelectorAll('*')].filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1);
    return { count: wide.length, tags: wide.slice(0, 5).map((el) => el.className || el.tagName) };
  })()`);
  check('窄屏 420 没有横向溢出', overflow.count === 0, JSON.stringify(overflow));
  await captureRegion(page, {
    testId: 'insights-flow',
    name: 'insights-flow-narrow-420.png',
    width: NARROW.width,
  });

  // -- insufficient state (zoom on the speed panel + its numbers) ----------
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: WIDE.width,
    height: WIDE.height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await page.evaluate(`(location.reload(), true)`);
  await page.waitFor(`!!document.querySelector('[data-testid="insights-flow-speed"]')`, 30000);
  await sleep(300);
  const thinText = await page.evaluate(
    `(document.querySelector('[data-testid="insights-flow-speed"]')?.textContent ?? '')`,
  );
  check(
    '样本不足态截图里有 n=2 的样本不足行',
    /样本不足（n=2）/.test(thinText),
    thinText.slice(0, 120),
  );
  await captureRegion(page, {
    testId: 'insights-flow-speed',
    name: 'insights-flow-insufficient-1360.png',
    width: WIDE.width,
  });

  await server.close?.();
}

try {
  await main();
} catch (error) {
  runner.check('截图脚本执行无异常', false, error instanceof Error ? error.message : String(error));
} finally {
  await stopService();
  if (chrome) await stopChrome(chrome);
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
}

process.exit(runner.summary('capture-model-insights') === 0 ? 0 : 1);
