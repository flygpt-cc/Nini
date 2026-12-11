#!/usr/bin/env node
/**
 * Session-level model switch (contract §35.5) — pure logic, the store, and the
 * wiring the console needs.
 *
 *   node apps/web/scripts/session-model.test.mjs
 *
 * Pinned here:
 *
 *   1. with an open conversation + the `sessions.model` capability, a pick is
 *      `PATCH /api/sessions/{id}` with `{model: "provider/model"}` — never
 *      `PUT /api/providers/default` (that only aims *new* sessions);
 *   2. the new-session state still writes the default (`PUT`);
 *   3. an older daemon (no capability) keeps the default behaviour and says
 *      "new sessions only" instead of faking a switch;
 *   4. a success replaces the cached row with the acknowledged dump (model from
 *      the response, `updated_at` / `pinned_at` from the response too);
 *   5. `422 model_not_found` → readable line, the row is untouched;
 *   6. `501 model_switch_unsupported` → says the service cannot switch, row
 *      untouched;
 *   7. a bare model id never reaches the wire (`invalid_model_ref` is local).
 *
 * Two harnesses, like the rest of the suite: `compileForNode` for the pure
 * module, and the request-hygiene-style tsc program for the store (fake
 * `fetch` + fake `WebSocket`).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { compileForNode } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const SRC = path.join(webDir, 'src');

/* -------------------------------------------------------------------------- */
/* harness A: the pure module (lib/sessionModel.ts)                           */
/* -------------------------------------------------------------------------- */

const build = await compileForNode(
  [path.join(SRC, 'lib', 'sessionModel.ts')],
  'nini-session-model-',
);
const {
  SESSION_MODEL_CAPABILITY,
  hasSessionModelCapability,
  modelSwitchFailureMessage,
  modelSwitchTarget,
  normalizeModelRef,
  sessionFromModelResponse,
  sessionModelPath,
  switchSessionModelOnServer,
} = await build.load('sessionModel.js');
const i18n = await import(new URL(`file://${path.join(build.outDir, 'apps/web/src/lib/i18n.js')}`).href);

test.after(() => build.cleanup());

/* -------------------------------------------------------------------------- */
/* harness B: the real store (fake fetch + fake WebSocket)                    */
/* -------------------------------------------------------------------------- */

const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-web-session-model-'));
const buildDir = path.join(outDir, 'build');
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');

const tsconfigPath = path.join(outDir, 'tsconfig.test.json');
writeFileSync(
  tsconfigPath,
  JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        module: 'commonjs',
        moduleResolution: 'node10',
        outDir: buildDir,
        rootDir: repoRoot,
        baseUrl: repoRoot,
        paths: { '@nini/sdk-ts': ['packages/nini-sdk-ts/src/index.ts'] },
        skipLibCheck: true,
        esModuleInterop: true,
        strict: true,
        noCheck: true,
        ignoreDeprecations: '6.0',
        types: [],
      },
      include: [
        path.join(webDir, 'src/store/useStore.ts'),
        path.join(webDir, 'src/store/events.ts'),
        path.join(webDir, 'src/lib/diff.d.ts'),
      ],
    },
    null,
    2,
  ),
);
execFileSync(path.join(repoRoot, 'node_modules', '.bin', 'tsc'), ['-p', tsconfigPath], {
  stdio: ['ignore', 'ignore', 'inherit'],
});

// tsc keeps `@nini/sdk-ts` verbatim; point the emitted requires at the compiled
// SDK source from the same program, exactly like request-hygiene.test.mjs.
const sdkOut = path.join(buildDir, 'packages/nini-sdk-ts/src/index.js');
const rewrite = (dir) => {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      rewrite(full);
      continue;
    }
    if (!entry.endsWith('.js')) continue;
    const source = readFileSync(full, 'utf8');
    if (!source.includes('@nini/sdk-ts')) continue;
    writeFileSync(full, source.split('"@nini/sdk-ts"').join(JSON.stringify(sdkOut)));
  }
};
rewrite(path.join(buildDir, 'apps'));

const SESSION_A = {
  id: 'ses_a',
  title: '现有会话',
  cwd: '/tmp/a',
  model: 'alpha/alpha-1',
  status: 'idle',
  created_at: '2026-12-02T00:00:00.000Z',
  updated_at: '2026-12-02T00:00:02.000Z',
  pinned_at: '2026-12-02T00:00:01.000Z',
};

/** What the service answers to `PATCH … {model}`; times copied, not moved. */
const ACKED_SESSION = {
  ...SESSION_A,
  model: 'beta/beta-1',
  // Deliberately different from SESSION_A: wholesale replacement is the only
  // way these values can land in the store, so it proves the row came from the
  // acknowledged dump rather than a local `{...row, model}` patch.
  updated_at: '2026-12-02T00:00:09.000Z',
  pinned_at: '2026-12-02T00:00:08.000Z',
};

class FakeWebSocket {
  static instances = [];
  readyState = 0;
  closed = false;
  sent = [];
  constructor(url) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }
  send(data) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
}

const jsonResponse = (value, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const calls = [];
/** `ok` | `model_not_found` | `model_switch_unsupported` — PATCH behaviour. */
let patchMode = 'ok';
let sessions = [SESSION_A];

async function fakeFetch(url, init) {
  const parsed = new URL(String(url), 'http://local');
  const pathname = parsed.pathname;
  const method = init?.method ?? 'GET';
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  calls.push({ path: pathname, method, body });

  if (pathname === '/api/info') {
    return jsonResponse({
      server_id: 'srv',
      name: 'nini-test',
      version: '0.1.0',
      protocol: 1,
      capabilities: ['files', 'sessions.model'],
      model: 'beta-1',
      model_source: 'file',
      provider_id: 'beta',
    });
  }
  if (pathname === '/api/sessions' && method === 'GET') {
    return jsonResponse({ items: sessions });
  }
  if (pathname === '/api/providers' && method === 'GET') {
    return jsonResponse({
      default: 'beta/beta-1',
      providers: [
        {
          id: 'beta',
          name: 'Beta',
          base_url: 'https://example.invalid/v1',
          has_key: true,
          models: [{ id: 'beta-1', name: 'Beta One' }],
        },
      ],
    });
  }
  if (pathname === '/api/providers/default' && method === 'PUT') {
    const ref = String(body?.model ?? '');
    const [providerId, ...rest] = ref.split('/');
    return jsonResponse({
      ok: true,
      default: ref,
      model: rest.join('/'),
      model_source: 'file',
      provider_id: providerId,
    });
  }
  const snapshot = /^\/api\/sessions\/([^/]+)\/snapshot$/.exec(pathname);
  if (snapshot) {
    return jsonResponse({
      session: sessions.find((item) => item.id === snapshot[1]) ?? SESSION_A,
      messages: [],
      parts: [],
      last_seq: 7,
      has_more: false,
      oldest_seq: null,
    });
  }
  if (/^\/api\/sessions\/[^/]+\/messages$/.test(pathname)) {
    return jsonResponse({ items: [], has_more: false, oldest_seq: null });
  }
  if (/^\/api\/sessions\/[^/]+\/queue$/.test(pathname)) {
    return jsonResponse({ items: [] });
  }
  if (pathname === '/api/sessions/ses_a' && method === 'PATCH') {
    if (patchMode === 'model_not_found') {
      return jsonResponse({ code: 'model_not_found', message: 'provider has no such model' }, 422);
    }
    if (patchMode === 'model_switch_unsupported') {
      return jsonResponse(
        { code: 'model_switch_unsupported', message: 'this runtime cannot switch' },
        501,
      );
    }
    sessions = [ACKED_SESSION];
    return jsonResponse({ session: ACKED_SESSION });
  }
  return jsonResponse({ code: 'not_found', message: pathname }, 404);
}

globalThis.window = {
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
};
globalThis.fetch = fakeFetch;
globalThis.WebSocket = FakeWebSocket;

const { useStore } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/store/useStore.js')).href
);
const sdk = await import(pathToFileURL(sdkOut).href);

const flush = () => new Promise((resolve) => setTimeout(resolve, 30));

async function connect() {
  useStore.getState().disconnect();
  calls.length = 0;
  FakeWebSocket.instances = [];
  patchMode = 'ok';
  sessions = [SESSION_A];
  sdk.resetRequestStats();
  await useStore.getState().connectLive({
    mode: 'direct',
    baseUrl: 'http://local',
    token: 't',
  });
  await flush();
}

test.after(() => {
  useStore.getState().disconnect();
  rmSync(outDir, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/* 1. open conversation + capability → PATCH, never PUT default               */
/* -------------------------------------------------------------------------- */

test('有活动会话 + 能力位 → PATCH /api/sessions/{id}，body {model: ref}', async () => {
  // The decision both entries share.
  assert.equal(SESSION_MODEL_CAPABILITY, 'sessions.model');
  assert.equal(hasSessionModelCapability(['sessions.model']), true);
  assert.equal(hasSessionModelCapability(['sessions.rename']), false);
  assert.equal(hasSessionModelCapability(undefined), false);
  assert.equal(modelSwitchTarget(['sessions.model'], 'ses_a'), 'session');
  assert.equal(sessionModelPath('ses_a/b'), '/api/sessions/ses_a%2Fb');

  // The wire call the store makes.
  const wire = [];
  const client = {
    transport: {
      async request(method, url, body) {
        wire.push({ method, url, body });
        return { session: ACKED_SESSION };
      },
    },
  };
  const acked = await switchSessionModelOnServer(client, 'ses_a', '  beta/beta-1 ');
  assert.deepEqual(wire, [
    { method: 'PATCH', url: '/api/sessions/ses_a', body: { model: 'beta/beta-1' } },
  ]);
  assert.equal(acked.model, 'beta/beta-1', '响应里的行就是权威行');
  assert.equal(
    wire.some((call) => call.url === '/api/providers/default'),
    false,
    '有活动会话时绝不再调 PUT default',
  );

  // The real store, against the fake service.
  await connect();
  const outcome = await useStore.getState().setSessionModel('ses_a', 'beta/beta-1');
  await flush();
  assert.equal(outcome.ok, true);
  const patch = calls.filter(
    (call) => call.method === 'PATCH' && call.path === '/api/sessions/ses_a',
  );
  assert.equal(patch.length, 1, '一次 PATCH');
  assert.deepEqual(patch[0].body, { model: 'beta/beta-1' });
  assert.equal(
    calls.some((call) => call.method === 'PUT' && call.path === '/api/providers/default'),
    false,
    '不是 PUT /api/providers/default',
  );

  // The component routes on the same helper and sends the store the ref.
  const picker = readFileSync(path.join(SRC, 'components/ModelPicker.tsx'), 'utf8');
  assert.match(
    picker,
    /const target = modelSwitchTarget\(server\?\.capabilities, activeSessionId\)/,
  );
  assert.match(
    picker,
    /target === 'session' && activeSessionId\s*\?\s*\(await setSessionModel\(activeSessionId, ref\)\)\.ok\s*:\s*await setDefaultModel\(ref\)/,
    '点模型时按能力位 + 活动会话分流',
  );
});

/* -------------------------------------------------------------------------- */
/* 2. new-session state → PUT default                                          */
/* -------------------------------------------------------------------------- */

test('无活动会话 → PUT /api/providers/default', async () => {
  assert.equal(modelSwitchTarget(['sessions.model'], null), 'default');
  assert.equal(modelSwitchTarget(['sessions.model'], undefined), 'default');
  assert.equal(modelSwitchTarget(['sessions.model'], ''), 'default');

  await connect();
  const ok = await useStore.getState().setDefaultModel('beta/beta-1');
  await flush();
  assert.equal(ok, true);
  const put = calls.filter(
    (call) => call.method === 'PUT' && call.path === '/api/providers/default',
  );
  assert.equal(put.length, 1);
  assert.deepEqual(put[0].body, { model: 'beta/beta-1' });
  assert.equal(
    calls.some((call) => call.method === 'PATCH'),
    false,
    '新建态不写会话行',
  );
  // `info.model` is what the picker reads back in this mode.
  assert.equal(useStore.getState().server?.model, 'beta-1');
});

/* -------------------------------------------------------------------------- */
/* 3. old daemon → PUT default + "new sessions only"                          */
/* -------------------------------------------------------------------------- */

test('能力位缺失 → PUT default，并标明仅对新会话生效', () => {
  assert.equal(hasSessionModelCapability(['files', 'providers']), false);
  assert.equal(modelSwitchTarget(undefined, 'ses_a'), 'default');

  const picker = readFileSync(path.join(SRC, 'components/ModelPicker.tsx'), 'utf8');
  // The panel says it up front …
  assert.match(picker, /const sessionSwitch = hasSessionModelCapability\(server\?\.capabilities\)/);
  assert.match(picker, /\{activeSessionId && !sessionSwitch && \(/);
  assert.match(picker, /data-testid="model-session-only"/);
  assert.match(picker, /t\('model\.sessionOnlyNote'\)/);
  // … and the success toast repeats it instead of pretending the switch landed.
  assert.match(picker, /notify\(t\('model\.defaultOnlyDone', \{ model: ref \}\), 'info'\)/);

  i18n.setLang('zh');
  assert.equal(
    i18n.t('model.sessionOnlyNote'),
    '该服务不支持在已有会话里切换模型：下面的选择只影响新建会话。',
  );
  assert.equal(
    i18n.t('model.defaultOnlyDone', { model: 'beta/beta-1' }),
    '已设为默认模型 beta/beta-1，仅对新建会话生效',
  );
  i18n.setLang('en');
  assert.match(i18n.t('model.defaultOnlyDone', { model: 'beta/beta-1' }), /new sessions only/);
  i18n.setLang('zh');
});

/* -------------------------------------------------------------------------- */
/* 4. success replaces the row with the acknowledged dump                     */
/* -------------------------------------------------------------------------- */

test('成功响应 → store 里该会话行被整行替换', async () => {
  await connect();
  assert.equal(useStore.getState().sessions.ses_a.model, 'alpha/alpha-1');
  assert.equal(useStore.getState().sessions.ses_a.updated_at, SESSION_A.updated_at);

  const outcome = await useStore.getState().setSessionModel('ses_a', 'beta/beta-1');
  await flush();
  assert.equal(outcome.ok, true);

  const row = useStore.getState().sessions.ses_a;
  assert.equal(row.model, 'beta/beta-1', 'model 变了');
  assert.equal(row.updated_at, ACKED_SESSION.updated_at, 'updated_at 来自响应');
  assert.equal(row.pinned_at, ACKED_SESSION.pinned_at, 'pinned_at 来自响应');
  assert.equal(row.title, SESSION_A.title, '其余字段原样保留');
  assert.deepEqual(
    row,
    {
      ...ACKED_SESSION,
      agent: undefined,
      kind: undefined,
      label: null,
      parent_id: null,
      path: undefined,
      project_id: undefined,
      queue_len: 0,
      subagent_summary: null,
    },
    '整行替换（parseSession 的规范形）',
  );
  // One success toast, readable.
  i18n.setLang('zh');
  assert.equal(
    useStore.getState().toasts.at(-1)?.text,
    i18n.t('model.switchDone', { model: 'beta/beta-1' }),
  );
});

/* -------------------------------------------------------------------------- */
/* 5. 422 model_not_found → readable line, row untouched                      */
/* -------------------------------------------------------------------------- */

test('422 model_not_found → 可读错误、会话行不变', async () => {
  i18n.setLang('zh');
  assert.equal(
    modelSwitchFailureMessage({ status: 422, code: 'model_not_found' }),
    '模型目录里没有这个模型（或该 provider 没有列出它）。',
  );
  assert.equal(
    modelSwitchFailureMessage({ status: 422, code: 'invalid_model_ref' }),
    '模型引用格式不对，需要 provider/model。',
  );

  await connect();
  patchMode = 'model_not_found';
  const before = useStore.getState().sessions.ses_a;
  const outcome = await useStore.getState().setSessionModel('ses_a', 'beta/no-such-model');
  await flush();

  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, 'model_not_found');
  assert.equal(outcome.message, '模型目录里没有这个模型（或该 provider 没有列出它）。');
  assert.deepEqual(useStore.getState().sessions.ses_a, before, '行一个字段都不变');
  const toast = useStore.getState().toasts.at(-1);
  assert.equal(toast?.kind, 'error');
  assert.equal(toast?.text, outcome.message, '提示的是可读文案，不是 HTTP 422');
  assert.doesNotMatch(String(toast?.text), /HTTP 4/);
});

/* -------------------------------------------------------------------------- */
/* 6. 501 model_switch_unsupported → row untouched, upgrade line              */
/* -------------------------------------------------------------------------- */

test('501 model_switch_unsupported → 提示不支持会话级切换、行不变', async () => {
  i18n.setLang('zh');
  assert.equal(
    modelSwitchFailureMessage({ status: 501, code: 'model_switch_unsupported' }),
    '该服务版本不支持在已有会话里切换模型，请升级。',
  );

  await connect();
  patchMode = 'model_switch_unsupported';
  const before = useStore.getState().sessions.ses_a;
  const outcome = await useStore.getState().setSessionModel('ses_a', 'beta/beta-1');
  await flush();

  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, 'model_switch_unsupported');
  assert.deepEqual(useStore.getState().sessions.ses_a, before, '行不变');
  const toast = useStore.getState().toasts.at(-1);
  assert.equal(toast?.kind, 'error');
  assert.match(String(toast?.text), /不支持在已有会话里切换模型/);
});

/* -------------------------------------------------------------------------- */
/* 7. a bare model id never reaches the wire                                  */
/* -------------------------------------------------------------------------- */

test('裸 model id 不上线（invalid_model_ref 在本地拦下）', async () => {
  assert.equal(normalizeModelRef('beta/beta-1'), 'beta/beta-1');
  assert.equal(normalizeModelRef(' openrouter/vendor/model '), 'openrouter/vendor/model');
  assert.equal(normalizeModelRef('deepseek-flash'), null, '裸 id 有歧义');
  assert.equal(normalizeModelRef('beta/'), null);
  assert.equal(normalizeModelRef('/beta-1'), null);
  assert.equal(normalizeModelRef('beta/beta 1'), null, '带空白');
  assert.equal(normalizeModelRef(null), null);

  let hits = 0;
  const client = {
    transport: {
      async request() {
        hits += 1;
        return { session: ACKED_SESSION };
      },
    },
  };
  assert.equal(await switchSessionModelOnServer(client, 'ses_a', 'deepseek-flash'), null);
  assert.equal(hits, 0, '裸 id 不发 PATCH');

  await connect();
  i18n.setLang('zh');
  const before = useStore.getState().sessions.ses_a;
  const outcome = await useStore.getState().setSessionModel('ses_a', 'deepseek-flash');
  await flush();
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, 'invalid_model_ref');
  assert.deepEqual(useStore.getState().sessions.ses_a, before);
  assert.equal(
    calls.some((call) => call.method === 'PATCH'),
    false,
    'store 也在本地拦下',
  );

  // Response parsing: `{session}` or a bare row; junk is "no row".
  assert.equal(sessionFromModelResponse(ACKED_SESSION).id, 'ses_a');
  assert.equal(sessionFromModelResponse({ session: ACKED_SESSION }).model, 'beta/beta-1');
  assert.equal(sessionFromModelResponse({ ok: true }), null);
  assert.equal(sessionFromModelResponse(null), null);
});
