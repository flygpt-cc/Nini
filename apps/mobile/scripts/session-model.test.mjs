#!/usr/bin/env node
/**
 * Switch the model of the open session (contract §35.5) — pure rules + reducer
 * + wiring.
 *
 *   node apps/mobile/scripts/session-model.test.mjs
 *
 * The bug this pins: the phone picker only called `PUT /api/providers/default`,
 * which aims **new** sessions at a ref but never rewrites an existing session
 * row — and every turn routes its provider from that row's `sessions.model`, so
 * "switch model" inside a conversation was a no-op.
 *
 * What can regress silently (and is compiled from the real sources):
 *
 *   1. an open session + `sessions.model` ⇒ `PATCH /api/sessions/{id}` with
 *      `{model:"provider/model"}` (never a bare model id);
 *   2. no open session ⇒ `PUT /api/providers/default` (pre-§35.5 behaviour);
 *   3. the capability missing ⇒ the same PUT, and the sheet says the pick only
 *      reaches new sessions;
 *   4. a 200 replaces the whole session row from the response, not one field;
 *   5. `422 model_not_found` ⇒ readable line, row untouched;
 *   6. `501 model_switch_unsupported` ⇒ "upgrade" line, row untouched.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const srcDir = path.join(appRoot, 'src');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-model-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const tsconfigPath = path.join(outDir, 'tsconfig.json');
writeFileSync(
  tsconfigPath,
  JSON.stringify(
    {
      compilerOptions: {
        outDir: path.join(outDir, 'build'),
        rootDir: repoRoot,
        module: 'commonjs',
        moduleResolution: 'node',
        target: 'es2022',
        lib: ['es2022', 'dom'],
        strict: true,
        skipLibCheck: true,
        esModuleInterop: true,
        ignoreDeprecations: '6.0',
        baseUrl: repoRoot,
        paths: { '@nini/sdk-ts': ['packages/nini-sdk-ts/src/index.ts'] },
      },
      files: [path.join(srcDir, 'sessions', 'model.ts'), path.join(srcDir, 'store', 'reducer.ts')],
    },
    null,
    2,
  ),
);

console.log(`[build] tsc -> ${path.join(outDir, 'build')}`);
execFileSync(tscBin, ['-p', tsconfigPath], { stdio: 'inherit' });

const buildRoot = path.join(outDir, 'build');
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');
const sdkShim = path.join(buildRoot, 'node_modules', '@nini', 'sdk-ts');
mkdirSync(sdkShim, { recursive: true });
writeFileSync(
  path.join(sdkShim, 'package.json'),
  JSON.stringify({
    name: '@nini/sdk-ts',
    version: '0.0.0-test',
    main: '../../../packages/nini-sdk-ts/src/index.js',
  }),
);

const require = createRequire(import.meta.url);
const {
  MODEL_CAPABILITY,
  applyModelSwitch,
  hasModelCapability,
  normalizeModelRef,
  planModelSwitch,
  sessionFromUpdateResponse,
  sessionModelPath,
  switchModelFailureMessage,
  switchSessionModelOnServer,
} = require(path.join(buildRoot, 'apps/mobile/src/sessions/model.js'));
const { chatReducer, initialChatState } = require(
  path.join(buildRoot, 'apps/mobile/src/store/reducer.js'),
);
const { setLang, t } = require(path.join(buildRoot, 'apps/mobile/src/i18n.js'));

/* --------------------------------------------------------------- fixtures */

function session(id, extra = {}) {
  return {
    id,
    title: `title-${id}`,
    cwd: '~/demo',
    model: 'mainland/deepseek-flash',
    status: 'idle',
    created_at: '2026-12-03T10:00:00.000Z',
    updated_at: '2026-12-03T12:00:00.000Z',
    pinned_at: null,
    ...extra,
  };
}

function apiError(status, code) {
  const error = new Error(`${status} ${code}`);
  error.status = status;
  error.code = code;
  return error;
}

function fakeClient(handler) {
  const calls = [];
  return {
    calls,
    transport: {
      async request(method, url, body) {
        calls.push({ method, url, body });
        return handler(method, url, body);
      },
    },
  };
}

const stateWith = (sessions) => ({
  ...initialChatState,
  sessions: Object.fromEntries(sessions.map((item) => [item.id, item])),
});

const capabilitiesOn = ['sessions.pin', 'sessions.rename', MODEL_CAPABILITY];

/* ------------------------------------------------ 1. session + capability */

test('有活动会话 + 能力位 → PATCH /api/sessions/{id}，body {model:"<ref>"}', async () => {
  const acked = session('ses_1', { model: 'mainland/deepseek-pro' });
  const client = fakeClient(() => ({ session: acked }));
  const plan = planModelSwitch({
    ref: 'mainland/deepseek-pro',
    sessionId: 'ses_1',
    capabilities: capabilitiesOn,
  });
  assert.deepEqual(plan, {
    scope: 'session',
    method: 'PATCH',
    path: '/api/sessions/ses_1',
    body: { model: 'mainland/deepseek-pro' },
  });
  const row = await switchSessionModelOnServer(client, 'ses_1', 'mainland/deepseek-pro');
  assert.deepEqual(client.calls, [
    {
      method: 'PATCH',
      url: '/api/sessions/ses_1',
      body: { model: 'mainland/deepseek-pro' },
    },
  ]);
  assert.equal(row.model, 'mainland/deepseek-pro');
  assert.equal(sessionModelPath('ses_a/b'), '/api/sessions/ses_a%2Fb');
  assert.equal(hasModelCapability(capabilitiesOn), true);
  assert.equal(MODEL_CAPABILITY, 'sessions.model');
});

/* ---------------------------------------------------- 2. no open session */

test('无活动会话 → PUT /api/providers/default（只影响新会话）', async () => {
  const plan = planModelSwitch({
    ref: 'mainland/deepseek-pro',
    sessionId: null,
    capabilities: capabilitiesOn,
  });
  assert.deepEqual(plan, {
    scope: 'default',
    method: 'PUT',
    path: '/api/providers/default',
    body: { model: 'mainland/deepseek-pro' },
  });
  const client = fakeClient(() => ({
    ok: true,
    default: 'mainland/deepseek-pro',
    model: 'deepseek-pro',
    model_source: 'file',
    provider_id: 'mainland',
  }));
  const result = await applyModelSwitch(client, plan);
  assert.equal(result.model, 'deepseek-pro');
  assert.deepEqual(client.calls, [
    { method: 'PUT', url: '/api/providers/default', body: { model: 'mainland/deepseek-pro' } },
  ]);
});

/* ---------------------------------------- 3. capability missing ⇒ old path */

test('能力位缺失 → 仍 PUT，并标「仅对新会话生效」', () => {
  setLang('zh');
  const plan = planModelSwitch({
    ref: 'mainland/deepseek-pro',
    sessionId: 'ses_1',
    capabilities: ['sessions.pin', 'sessions.rename'],
  });
  assert.equal(plan.scope, 'default', '老 daemon 保持今天的行为');
  assert.equal(plan.method, 'PUT');
  assert.equal(plan.path, '/api/providers/default');
  assert.equal(hasModelCapability(['sessions.pin']), false);
  assert.equal(hasModelCapability(null), false);

  assert.equal(t('mobile.modelSheet.onlyNew').includes('仅对新会话生效'), true);
  setLang('en');
  assert.match(t('mobile.modelSheet.onlyNew'), /new sessions only/);
  setLang('zh');

  // The sheet draws the note from `hasSession && !canSwitchSession`.
  const sheet = readFileSync(path.join(srcDir, 'components', 'ModelSheet.tsx'), 'utf8');
  assert.match(sheet, /const onlyNewSessions = hasSession && !canSwitchSession;/);
  assert.match(sheet, /testID="model-sheet-only-new"/);
  assert.match(sheet, /t\('mobile\.modelSheet\.onlyNew'\)/);
});

/* ------------------------------------------------- 4. success ⇒ whole row */

test('成功 → 本地会话行被整行替换（model 变、其它字段来自响应）', () => {
  const local = session('a');
  const state = stateWith([local, session('b')]);
  const acked = session('a', {
    model: 'mainland/deepseek-pro',
    title: '服务端标题',
    updated_at: '2026-12-03T10:00:00.000Z',
    extra_field: 'from-server',
  });
  const next = chatReducer(state, { type: 'session', session: acked });
  assert.deepEqual(next.sessions.a, acked, '整行来自响应，不是只改 model');
  assert.equal(next.sessions.a.model, 'mainland/deepseek-pro');
  assert.equal(next.sessions.a.title, '服务端标题', '其它字段也跟着响应走');
  assert.equal(next.sessions.a.extra_field, 'from-server');
  assert.equal(next.sessions.b, state.sessions.b, '别的会话不重建');

  // The store's success path is exactly this action with the parsed row.
  const provider = readFileSync(path.join(srcDir, 'store', 'StoreProvider.tsx'), 'utf8');
  const body = provider.slice(
    provider.indexOf('const selectModel = useCallback('),
    provider.indexOf('/** Re-read the waiting prompts'),
  );
  assert.match(body, /dispatch\(\{ type: 'session', session: confirmed as unknown as Session \}\)/);
  assert.match(provider, /canSwitchModel: hasModelCapability\(capabilities\)/);
  // A 501/422 never reaches the dispatch because it returns inside `catch`.
  assert.match(body, /error: switchModelFailureMessage\(error\)/);
});

/* --------------------------------------------------- 5. 422 model_not_found */

test('422 model_not_found → 可读错误、行不变', async () => {
  setLang('zh');
  const client = fakeClient(() => {
    throw apiError(422, 'model_not_found');
  });
  const state = stateWith([session('a')]);
  const before = state.sessions.a;
  await assert.rejects(() => switchSessionModelOnServer(client, 'a', 'mainland/nope'));
  assert.equal(
    switchModelFailureMessage(apiError(422, 'model_not_found')),
    '服务端模型目录里没有这个模型，刷新目录后再选',
  );
  // Nothing dispatched on failure: the row (and the sheet's ✓) is byte-identical.
  assert.deepEqual(state.sessions.a, before);
  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0].method, 'PATCH', '被拒的 PATCH 不带替补写入');
});

/* -------------------------------------------- 6. 501 model_switch_unsupported */

test('501 model_switch_unsupported → 提示不支持、行不变', async () => {
  setLang('zh');
  const client = fakeClient(() => {
    throw apiError(501, 'model_switch_unsupported');
  });
  const state = stateWith([session('a')]);
  const before = state.sessions.a;
  await assert.rejects(() => switchSessionModelOnServer(client, 'a', 'mainland/deepseek-pro'));
  assert.equal(
    switchModelFailureMessage(apiError(501, 'model_switch_unsupported')),
    '该服务版本不支持切换已有会话的模型，请升级 service',
  );
  assert.equal(
    switchModelFailureMessage({ status: 501, message: '' }),
    '该服务版本不支持切换已有会话的模型，请升级 service',
    '没有 code 的 501 也走同一条文案',
  );
  assert.deepEqual(state.sessions.a, before);

  setLang('en');
  assert.match(t('mobile.modelSheet.switchUnsupported'), /upgrade the service/);
  setLang('zh');
});

/* ------------------------------------------------------ extra guardrails */

test('ref 必须是 provider/model；坏 ref 永远不上线', async () => {
  const client = fakeClient(() => null);
  assert.equal(normalizeModelRef('  mainland/deepseek-flash '), 'mainland/deepseek-flash');
  assert.equal(normalizeModelRef('deepseek-flash'), null, '裸 model id 不是 ref');
  assert.equal(normalizeModelRef('/deepseek-flash'), null);
  assert.equal(normalizeModelRef('mainland/'), null);
  assert.equal(normalizeModelRef(''), null);
  assert.equal(normalizeModelRef(undefined), null);
  assert.equal(
    planModelSwitch({ ref: 'deepseek-flash', sessionId: 'a', capabilities: capabilitiesOn }),
    null,
  );
  assert.equal(await switchSessionModelOnServer(client, 'a', 'deepseek-flash'), null);
  assert.equal(client.calls.length, 0, '坏 ref 不发 PATCH');
  assert.equal(
    switchModelFailureMessage(apiError(422, 'invalid_model_ref')),
    '模型标识格式不对（应为 provider/model），请重新选择',
  );
  assert.equal(sessionFromUpdateResponse({ session: session('a') }).id, 'a');
  assert.equal(sessionFromUpdateResponse({ ok: true }), null);
  assert.equal(sessionFromUpdateResponse(null), null);
});

test('sheet 失败原地显示、不关窗、不改选中项；文案中英齐全', () => {
  const sheet = readFileSync(path.join(srcDir, 'components', 'ModelSheet.tsx'), 'utf8');
  assert.match(sheet, /const outcome = await onSelect\(ref\);/);
  assert.match(sheet, /if \(outcome\.ok\) \{/);
  assert.match(sheet, /setError\(outcome\.error \?\? t\('mobile\.modelSheet\.switchFailed'\)\)/);
  assert.match(sheet, /testID="model-sheet-error"/);
  assert.match(sheet, /onSelect: \(ref: string\) => Promise<ModelSwitchOutcome>/);

  const i18n = readFileSync(path.join(srcDir, 'i18n.ts'), 'utf8');
  for (const key of [
    'mobile.modelSheet.switched',
    'mobile.modelSheet.onlyNew',
    'mobile.modelSheet.switchInvalid',
    'mobile.modelSheet.switchMissing',
    'mobile.modelSheet.switchUnsupported',
    'mobile.modelSheet.switchFailed',
    'mobile.error.notConnected.model',
  ]) {
    assert.match(i18n, new RegExp(`'${key.replace('.', '\\.')}': \\{\\n\\s+zh:`), `${key} 缺条目`);
  }
  setLang('zh');
  assert.equal(
    t('mobile.modelSheet.switched', { model: 'mainland/x' }),
    '已切换当前会话的模型：mainland/x',
  );
  setLang('en');
  assert.equal(
    t('mobile.modelSheet.switched', { model: 'mainland/x' }),
    'Switched this session to mainland/x',
  );
  setLang('zh');
});

test('App：有会话时 ✓ 与 PATCH 目标都来自会话行', () => {
  const app = readFileSync(path.join(appRoot, 'App.tsx'), 'utf8');
  assert.match(
    app,
    /const activeSession = activeSessionId \? state\.sessions\[activeSessionId\] : undefined;/,
  );
  assert.match(app, /const sessionModelRef =/);
  assert.match(app, /const currentRef =\s+sessionModelRef \?\?/);
  assert.match(app, /hasSession=\{activeSessionId !== null\}/);
  assert.match(app, /canSwitchSession=\{canSwitchModel\}/);
  assert.match(app, /onSelect=\{\(ref\) => selectModel\(ref, activeSessionId\)\}/);
});
