#!/usr/bin/env node
/**
 * Provider setup end-to-end: real `nini-service` + a local OpenAI-compatible stub.
 *
 *   node apps/web/scripts/e2e-provider-setup.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-provider-setup.mjs
 *
 * The service runs with a throw-away `NINI_HOME` and **no** model env, so the
 * starting point is the echo demo. The only fake part is the remote endpoint:
 * a local `/v1/models` stub answers both probes, so no request leaves the box.
 *
 * T1113: the echo demo keeps the model picker (`modelControlMode` = picker), and
 * that picker is the **only** entry into `ProviderDialog` — so the demo has a
 * reachable provider setup. The trigger shows the T844-masked state (选择模型 +
 * the 演示 tag); its visible copy never contains the literal "echo".
 *
 * A. preset — open the model dropdown → "+ 添加模型提供商" → DeepSeek card fills
 *    name / endpoint / suggested models → point the Base URL at the stub → key →
 *    test (ok + latency + 2 models) → save → set as default → the top bar shows
 *    `deepseek-chat`;
 * B. custom — no key, one manual model id → test against a closed port shows a
 *    readable network error (never the raw `ConnectError`) → save still works;
 * C. delete — the custom provider is the default; cancel the first confirmation,
 *    then confirm: the toast says the model fell back to the demo model and the
 *    top bar returns to the demo state (选择模型 + 演示 tag).
 *
 * Screenshots land in `apps/web/screenshots/provider-*.png`.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWeb,
  captureFailure,
  clickExpression,
  connectCdp,
  createRunner,
  freePort,
  httpJson,
  log,
  makeMust,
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
const SHOTS = screenshots(WEB_DIR);
const PYTHON = path.join(REPO_ROOT, '.venv', 'bin', 'python');

const KEY = 'sk-e2e-provider-secret';
/** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
const EXPECTED_CHECKS = 47;
const runner = createRunner().expect(EXPECTED_CHECKS);

async function startModelsStub() {
  const auth = [];
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url?.endsWith('/models')) {
      auth.push(req.headers.authorization || '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'stub-alpha' }, { id: 'stub-beta' }],
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    auth,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function startService({ home, workspace, port }) {
  if (!existsSync(PYTHON)) throw new Error(`找不到 ${PYTHON}：先 uv sync`);
  const output = [];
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
      env: {
        ...process.env,
        NINI_RUNTIME: 'core',
        NINI_HOME: home,
        NO_PROXY: '127.0.0.1,localhost',
        // Deliberately no NINI_BASE_URL / NINI_MODEL: start on the echo demo.
        NINI_BASE_URL: '',
        NINI_API_KEY: '',
        NINI_MODEL: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  proc.stdout.on('data', (part) => output.push(part.toString()));
  proc.stderr.on('data', (part) => output.push(part.toString()));
  const deadline = Date.now() + 60000;
  for (;;) {
    if (proc.exitCode !== null) {
      throw new Error(`nini-service 启动失败：\n${output.join('').slice(-2000)}`);
    }
    try {
      const { status } = await httpJson(`http://127.0.0.1:${port}/health`);
      if (status === 200) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) {
      throw new Error(`nini-service 60s 内没起来：\n${output.join('').slice(-2000)}`);
    }
    await sleep(150);
  }
  const token = (await readFile(path.join(home, 'token'), 'utf8')).trim();
  return { proc, base: `http://127.0.0.1:${port}`, token, output };
}

async function connectDirect(page, base, token) {
  const must = makeMust(runner, page.waitFor);
  await must('直连：连接页渲染', `!!document.querySelector('.mode-switch')`, 20000);
  await page.evaluate(setterExpression('input[name="baseUrl"]', base));
  await page.evaluate(setterExpression('input[name="token"]', token));
  await page.evaluate(clickExpression('button[type="submit"]'));
  await must('直连：进入控制台', `!!document.querySelector('.topbar')`, 25000);
  await must(
    '顶栏模型按钮有值',
    `document.querySelector('.model-trigger-name')?.textContent?.length > 0`,
    15000,
  );
}

async function shot(page, name) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(SHOTS, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}`);
}

async function openProviderDialog(page) {
  const must = makeMust(runner, page.waitFor);
  await page.evaluate(clickExpression('.model-trigger'));
  await must('模型下拉打开', `!!document.querySelector('.model-pop')`, 15000);
  await page.evaluate(clickExpression('.model-add-provider'));
  await must('Provider 设置对话框打开', `!!document.querySelector('.provider-dialog')`, 15000);
}

const query = (expression) => `document.querySelector(${JSON.stringify(expression)})`;
const row = (id) => `[data-provider-id="${id}"]`;

async function main() {
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
  await mkdir(SHOTS, { recursive: true });

  const tempDirs = [];
  let stub;
  let service;
  let staticServer;
  let chrome;
  let cdp;
  let page;

  try {
    stub = await startModelsStub();
    log(`· models stub  ${stub.base}`);

    const home = await mkdtemp(path.join(os.tmpdir(), 'nini-prov-home-'));
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'nini-prov-ws-'));
    tempDirs.push(home, workspace);
    const servicePort = await freePort();
    service = await startService({ home, workspace, port: servicePort });
    log(`· real service ${service.base}`);

    // The preset cards are rendered from the service catalogue, so the number of
    // cards in the dialog is derived from `GET /api/providers/presets` (+1 for the
    // custom-endpoint card) instead of a hand-maintained literal that drifts every
    // time a vendor preset is added to `nini_core.providers`.
    const presetsResponse = await httpJson(`${service.base}/api/providers/presets`, {
      headers: { Authorization: `Bearer ${service.token}` },
    });
    const presetIds = (presetsResponse.body?.presets ?? []).map((preset) => preset.id);
    if (presetIds.length === 0) throw new Error('service 没有返回任何供应商预设');
    const expectedPresetCards = presetIds.length + 1;

    const webPort = await freePort();
    staticServer = await startStaticServer({ port: webPort, distDir: DIST });
    chrome = await startChrome();
    cdp = await connectCdp(chrome.wsUrl);
    page = await openPage(cdp, `http://127.0.0.1:${webPort}/connect`);
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1360,
      height: 900,
      deviceScaleFactor: 2,
      mobile: false,
    });
    // Screenshots are the archive's default dark theme, not the host's system
    // preference (headless Chrome reports light).
    await page.evaluate(`localStorage.setItem('nini.theme', 'dark')`);
    await page.send('Page.reload', { ignoreCache: true });
    const must = makeMust(runner, page.waitFor);

    await connectDirect(page, service.base, service.token);

    // ── A. preset: DeepSeek fills the form, stub answers the probe ─────────
    await openProviderDialog(page);
    await must(
      `首次进入显示 ${presetIds.length} 个预设 + 自定义`,
      `document.querySelectorAll('.provider-preset').length === ${expectedPresetCards}`,
      15000,
    );
    const domPresetIds = JSON.parse(
      String(
        await page.evaluate(
          `JSON.stringify([...document.querySelectorAll('.provider-preset[data-preset-id]')].map((el) => el.dataset.presetId))`,
        ),
      ),
    );
    runner.check(
      '预设卡片与 service 列表一一对应（末尾是自定义）',
      JSON.stringify(domPresetIds) === JSON.stringify([...presetIds, 'custom']),
      `dom=${JSON.stringify(domPresetIds)} service=${JSON.stringify(presetIds)}`,
    );
    await must(
      '预设来自 service（DeepSeek 在列表里）',
      `!!document.querySelector('[data-preset-id="deepseek"]')`,
    );
    await shot(page, 'provider-presets.png');

    await page.evaluate(clickExpression('[data-preset-id="deepseek"]'));
    await must(
      'DeepSeek 预设进入填写步骤',
      `!!document.querySelector('input[name="providerName"]')`,
      10000,
    );
    const filled = await page.evaluate(`(() => ({
      name: document.querySelector('input[name="providerName"]')?.value,
      baseUrl: document.querySelector('input[name="providerBaseUrl"]')?.value,
      models: Array.from(document.querySelectorAll('.provider-model-chip')).map((el) => el.getAttribute('data-model-id')),
      keyType: document.querySelector('input[name="providerApiKey"]')?.type,
    }))()`);
    runner.check('预设一键填充名称', filled.name === 'DeepSeek', `name=${filled.name}`);
    runner.check(
      '预设一键填充官方 Base URL',
      filled.baseUrl === 'https://api.deepseek.com/v1',
      `baseUrl=${filled.baseUrl}`,
    );
    runner.check(
      '预设带 2 个建议模型',
      Array.isArray(filled.models) &&
        filled.models.length === 2 &&
        filled.models.includes('deepseek-chat'),
      JSON.stringify(filled.models),
    );
    runner.check('API Key 是密码框', filled.keyType === 'password', `type=${filled.keyType}`);

    // The official host is unreachable in a hermetic run: point the endpoint at
    // the stub *after* asserting the preset filled the official URL.
    await page.evaluate(setterExpression('input[name="providerBaseUrl"]', `${stub.base}/v1`));
    await page.evaluate(setterExpression('input[name="providerApiKey"]', KEY));
    await shot(page, 'provider-form.png');

    await page.evaluate(clickExpression('.provider-test'));
    await must(
      '测试连接成功（ok + 延迟 + 模型数）',
      `(() => {
        const el = document.querySelector('.provider-test-result.is-ok');
        return Boolean(el && /\\d+ ms/.test(el.textContent) && el.textContent.includes('2 个模型'));
      })()`,
      25000,
    );
    const testText = await page.evaluate(`${query('.provider-test-result')}?.textContent || ''`);
    runner.check('测试结果不回显密钥', !testText.includes(KEY), testText);
    runner.check(
      '探测请求带上了 Bearer key',
      stub.auth.at(-1) === `Bearer ${KEY}`,
      String(stub.auth.at(-1)),
    );
    await shot(page, 'provider-test-ok.png');

    await page.evaluate(clickExpression('.provider-save'));
    await must('保存后对话框关闭', `!document.querySelector('.provider-dialog')`, 15000);
    await must(
      '保存 toast 出现',
      `document.querySelector('.toast')?.textContent?.includes('已添加')`,
      10000,
    );

    await page.evaluate(clickExpression('.model-trigger'));
    await must(
      '模型下拉里出现 DeepSeek 与它的模型',
      `document.querySelector('.model-pop')?.textContent?.includes('deepseek-chat')`,
      15000,
    );
    await page.evaluate(clickExpression('.model-trigger'));

    await openProviderDialog(page);
    await must('管理列表出现 DeepSeek 行', `!!document.querySelector('${row('deepseek')}')`, 15000);
    runner.check(
      '列表只显示「已配置」而不是密钥',
      Boolean(
        await page.evaluate(
          `!!document.querySelector('${row('deepseek')} [data-provider-key="true"]')`,
        ),
      ),
    );
    runner.check(
      '列表文本不含密钥',
      !(
        await page.evaluate(`document.querySelector('.provider-dialog')?.textContent || ''`)
      ).includes(KEY),
    );
    await page.evaluate(
      `document.querySelector('${row('deepseek')} .provider-default-btn').click()`,
    );
    await must(
      '设为默认后顶栏模型名变为 deepseek-chat',
      `document.querySelector('.model-trigger-name')?.textContent === 'deepseek-chat'`,
      15000,
    );

    // The service catalogue: key is never returned, only has_key.
    const catalogue = await httpJson(`${service.base}/api/providers`, {
      headers: { Authorization: `Bearer ${service.token}` },
    });
    const deepseek = catalogue.body.providers?.find((item) => item.id === 'deepseek');
    runner.check(
      'GET /api/providers 报告 has_key 且不返回 key',
      Boolean(deepseek?.has_key) && !JSON.stringify(catalogue.body).includes(KEY),
      JSON.stringify(deepseek),
    );
    runner.check(
      '默认已写入 deepseek',
      String(catalogue.body.default).startsWith('deepseek/deepseek-chat'),
      String(catalogue.body.default),
    );

    // ── B. custom endpoint: no key, manual model, readable test failure ────
    await page.evaluate(clickExpression('.provider-add'));
    await must(
      '再次进入预设选择',
      `document.querySelectorAll('.provider-preset').length === ${expectedPresetCards}`,
      10000,
    );
    await page.evaluate(clickExpression('[data-preset-id="custom"]'));
    await must('自定义端点表单出现', `!!document.querySelector('input[name="providerName"]')`);
    await page.evaluate(setterExpression('input[name="providerName"]', 'Local Ollama'));
    const closedPort = await freePort();
    await page.evaluate(
      setterExpression('input[name="providerBaseUrl"]', `http://127.0.0.1:${closedPort}/v1`),
    );
    await page.evaluate(setterExpression('input[name="providerModelInput"]', 'qwen3'));
    await page.evaluate(clickExpression('.provider-model-add'));
    await must('手动模型 qwen3 进入清单', `!!document.querySelector('[data-model-id="qwen3"]')`);

    await page.evaluate(clickExpression('.provider-test'));
    await must(
      '不可达端点显示可读失败（不是原始 message）',
      `(() => {
        const el = document.querySelector('.provider-test-result.is-bad');
        if (!el) return false;
        const text = el.textContent || '';
        return text.includes('连不上端点') && !text.includes('ConnectError') && !text.includes('127.0.0.1');
      })()`,
      25000,
    );

    // No key required for a custom endpoint — saving must still work.
    await page.evaluate(clickExpression('.provider-save'));
    await must('无 key 也能保存自定义端点', `!document.querySelector('.provider-dialog')`, 15000);
    await must(
      '自定义端点保存 toast',
      `document.querySelector('.toast')?.textContent?.includes('Local Ollama')`,
      10000,
    );

    const afterCustom = await httpJson(`${service.base}/api/providers`, {
      headers: { Authorization: `Bearer ${service.token}` },
    });
    const local = afterCustom.body.providers?.find((item) => item.name === 'Local Ollama');
    runner.check('自定义端点已写入目录', Boolean(local), JSON.stringify(afterCustom.body));
    runner.check('自定义端点没有 key', local?.has_key === false, JSON.stringify(local));
    runner.check(
      '自定义端点带上了手动模型',
      local?.models?.some((model) => model.id === 'qwen3'),
      JSON.stringify(local?.models),
    );
    if (!local?.id) throw new Error('自定义 provider 没有被创建');

    // Make it the default so deleting it exercises the fallback path.
    await openProviderDialog(page);
    await must('管理列表出现 Local Ollama', `!!document.querySelector('${row(local.id)}')`, 15000);
    await page.evaluate(`document.querySelector('${row(local.id)} .provider-default-btn').click()`);
    await must(
      '自定义端点设为默认后顶栏变为 qwen3',
      `document.querySelector('.model-trigger-name')?.textContent === 'qwen3'`,
      15000,
    );
    await shot(page, 'provider-manage.png');

    // ── C. delete default: cancel first, then confirm the demo fallback ────
    await page.evaluate(`document.querySelector('${row(local.id)} .provider-delete').click()`);
    await must('删除需要二次确认', `!!document.querySelector('.provider-delete-confirm')`, 10000);
    await page.evaluate(clickExpression('.provider-delete-confirm-no'));
    await must('取消后行仍在', `!!document.querySelector('${row(local.id)}')`);
    const stillThere = await httpJson(`${service.base}/api/providers`, {
      headers: { Authorization: `Bearer ${service.token}` },
    });
    runner.check(
      '取消确认不会删除 provider',
      stillThere.body.providers?.some((item) => item.id === local.id),
      JSON.stringify(stillThere.body.providers?.map((item) => item.id)),
    );

    await page.evaluate(`document.querySelector('${row(local.id)} .provider-delete').click()`);
    await must('再次进入删除确认', `!!document.querySelector('.provider-delete-confirm')`, 10000);
    await page.evaluate(clickExpression('.provider-delete-confirm-yes'));
    await must(
      '删除默认 provider 后 toast 回退演示模型',
      `document.querySelector('.toast')?.textContent?.includes('演示模型')`,
      15000,
    );
    await must(
      '删除后顶栏回到演示态（选择模型 + 演示标记）',
      `document.querySelector('.model-trigger-name')?.textContent === '选择模型' &&
       Boolean(document.querySelector('.model-trigger .model-tag'))`,
      15000,
    );

    const afterDelete = await httpJson(`${service.base}/api/providers`, {
      headers: { Authorization: `Bearer ${service.token}` },
    });
    runner.check(
      '删除后目录里只剩 DeepSeek，default 已清空',
      afterDelete.body.default === null &&
        afterDelete.body.providers?.length === 1 &&
        afterDelete.body.providers[0].id === 'deepseek',
      JSON.stringify(afterDelete.body),
    );
  } catch (error) {
    if (page) await captureFailure(cdp, page.sessionId);
    runner.check(
      'Provider e2e 执行无异常',
      false,
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    if (service?.proc) service.proc.kill('SIGTERM');
    if (chrome?.proc) chrome.proc.kill('SIGTERM');
    if (staticServer) staticServer.close();
    if (stub) await stub.close();
    if (cdp) cdp.close?.();
    for (const dir of tempDirs) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  const failed = runner.summary('E2E provider setup web');
  process.exit(failed === 0 && runner.results.length > 0 ? 0 : 1);
}

void main();
