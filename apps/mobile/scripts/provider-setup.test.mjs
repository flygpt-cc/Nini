#!/usr/bin/env node
/**
 * Provider setup (contract §26) — pure rules the phone's provider screen shares
 * with the web console.
 *
 *   node apps/mobile/scripts/provider-setup.test.mjs
 *
 * `apps/mobile/src/providers/setup.ts` is a line-for-line port of
 * `apps/web/src/lib/providerSetup.ts`, so the assertions below are the web
 * suite's (same inputs, same expectations) plus the phone-only transport rules:
 *
 *   1. base_url must be an absolute http(s) URL with no query/fragment, and is
 *      trimmed of trailing slashes exactly like `normalize_base_url`;
 *   2. the form blocks a blank name / missing key / empty model list before any
 *      request, and a stored key makes a blank field legal while editing;
 *   3. model ids are trimmed and deduped; discovered ids never overwrite a name;
 *   4. payloads: create keeps `refresh_models`, update drops a blank `api_key`
 *      (never `""`, which the service reads as "clear the key");
 *   5. service codes (`provider_exists`, `key_required`, `invalid_provider_id`,
 *      `http_401`, `timeout`, a scrubbed `ConnectError: …`) map to readable
 *      copy — the raw message never reaches the screen;
 *   6. test connection: a saved row probes its own id; an unsaved form gets a
 *      namespaced throw-away row that is always deleted again;
 *   7. deleting needs an explicit second tap, and deleting the default leaves a
 *      named fallback (env model, or the echo demo).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-provider-'));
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
      files: [
        path.join(srcDir, 'providers', 'setup.ts'),
        path.join(srcDir, 'i18n.ts'),
        path.join(srcDir, 'api', 'types.ts'),
      ],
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
const setup = require(path.join(buildRoot, 'apps/mobile/src/providers/setup.js'));
const { setLang, t } = require(path.join(buildRoot, 'apps/mobile/src/i18n.js'));

setLang('zh');

const values = (patch = {}) => ({
  name: 'DeepSeek',
  baseUrl: 'https://api.deepseek.com/v1',
  apiKey: 'sk-test',
  models: [{ id: 'deepseek-chat' }],
  refreshModels: false,
  ...patch,
});

const context = (patch = {}) => ({
  apiKeyRequired: false,
  editing: false,
  hasKey: false,
  ...patch,
});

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

/* ------------------------------------------------------------------ base url */

test('Base URL: required, absolute http(s), no query or fragment', () => {
  assert.equal(
    setup.validateProviderForm(values({ baseUrl: '  ' }), context()).baseUrl,
    t('mobile.providers.error.baseUrlRequired'),
  );
  for (const bad of [
    'api.openai.com/v1',
    'ftp://example.com/v1',
    'https://',
    'https://api.example.com/v1?key=1',
    'https://api.example.com/v1#frag',
    'not a url',
  ]) {
    assert.equal(
      setup.validateProviderForm(values({ baseUrl: bad }), context()).baseUrl,
      t('mobile.providers.error.baseUrlInvalid'),
      bad,
    );
  }
  for (const good of [
    'https://api.deepseek.com/v1',
    'http://127.0.0.1:11434/v1/',
    'https://gateway.test/openai/v1',
  ]) {
    assert.equal(
      setup.validateProviderForm(values({ baseUrl: good }), context()).baseUrl,
      undefined,
      good,
    );
  }
});

test('normalizeBaseUrl trims blanks and every trailing slash, nothing else', () => {
  assert.equal(setup.normalizeBaseUrl('  https://gw.test/v1///  '), 'https://gw.test/v1');
  assert.equal(setup.normalizeBaseUrl('http://127.0.0.1:11434/v1/'), 'http://127.0.0.1:11434/v1');
  assert.equal(setup.normalizeBaseUrl('https://gw.test'), 'https://gw.test');
  assert.equal(setup.normalizeBaseUrl('   '), '');
});

/* --------------------------------------------------------------- validation */

test('name is required', () => {
  const errors = setup.validateProviderForm(values({ name: '   ' }), context());
  assert.equal(errors.name, t('mobile.providers.error.nameRequired'));
  assert.equal(setup.formHasErrors(errors), true);
});

test('hosted presets require a key; Ollama/custom do not; edit keeps a stored key', () => {
  assert.equal(
    setup.validateProviderForm(values({ apiKey: '' }), context({ apiKeyRequired: true })).apiKey,
    t('mobile.providers.error.apiKeyRequired'),
  );
  assert.equal(
    setup.validateProviderForm(values({ apiKey: 'sk-new' }), context({ apiKeyRequired: true }))
      .apiKey,
    undefined,
  );
  assert.equal(
    setup.validateProviderForm(values({ apiKey: '' }), context({ apiKeyRequired: false })).apiKey,
    undefined,
  );
  // Editing with a stored key: blank means "keep it" (`has_key` is the only bit
  // the service ships — the key itself never comes back).
  assert.equal(
    setup.validateProviderForm(
      values({ apiKey: '' }),
      context({ apiKeyRequired: true, editing: true, hasKey: true }),
    ).apiKey,
    undefined,
  );
  // Editing a key-less endpoint with the form still marked required must ask.
  assert.equal(
    setup.validateProviderForm(
      values({ apiKey: '' }),
      context({ apiKeyRequired: true, editing: true, hasKey: false }),
    ).apiKey,
    t('mobile.providers.error.apiKeyRequired'),
  );
});

test('models: an empty list is blocked unless auto-fetch is on', () => {
  const empty = values({ models: [] });
  assert.equal(
    setup.validateProviderForm(empty, context()).models,
    t('mobile.providers.error.modelsRequired'),
  );
  assert.equal(
    setup.validateProviderForm({ ...empty, refreshModels: true }, context()).models,
    undefined,
  );
  assert.equal(
    setup.validateProviderForm(values({ models: [{ id: 'm1' }] }), context()).models,
    undefined,
  );
});

test('the probe ignores the model list but still checks URL and key', () => {
  const errors = setup.validateProviderProbe(
    values({ models: [], apiKey: '' }),
    context({ apiKeyRequired: true }),
  );
  assert.equal(errors.models, undefined);
  assert.equal(errors.apiKey, t('mobile.providers.error.apiKeyRequired'));
  assert.equal(
    setup.validateProviderProbe(values({ models: [], baseUrl: 'nope' }), context()).baseUrl,
    t('mobile.providers.error.baseUrlInvalid'),
  );
});

/* ------------------------------------------------------------------- models */

test('model ids are trimmed and deduped; discovered ids never overwrite names', () => {
  assert.deepEqual(
    setup.sanitizeModels([
      { id: ' a ' },
      { id: 'a', name: 'A again' },
      { id: '   ' },
      { id: 'b', name: 'Bee' },
    ]),
    [{ id: 'a' }, { id: 'b', name: 'Bee' }],
  );
  assert.deepEqual(setup.addModelValue([{ id: 'a' }], ' a '), [{ id: 'a' }]);
  assert.deepEqual(setup.addModelValue([], ' b '), [{ id: 'b' }]);
  assert.deepEqual(setup.mergeModels([{ id: 'a', name: 'Alpha' }], ['a', 'b']), [
    { id: 'a', name: 'Alpha' },
    { id: 'b' },
  ]);
  assert.deepEqual(
    setup.modelsFromPreset([{ id: 'm1', name: 'm1' }, { id: 'm2', name: 'Model Two' }]),
    [{ id: 'm1' }, { id: 'm2', name: 'Model Two' }],
  );
});

/* ----------------------------------------------------------------- payloads */

test('payloads: trailing slash trimmed, blank key omitted, refresh flag kept', () => {
  const created = setup.buildProviderCreatePayload(
    values({
      name: ' My GW ',
      baseUrl: 'https://gw.test/v1///',
      apiKey: '   ',
      refreshModels: true,
    }),
  );
  assert.deepEqual(created, {
    name: 'My GW',
    base_url: 'https://gw.test/v1',
    models: [{ id: 'deepseek-chat' }],
    refresh_models: true,
  });
  assert.equal('api_key' in created, false);

  const withKey = setup.buildProviderCreatePayload(values({ apiKey: ' sk-live ' }));
  assert.equal(withKey.api_key, 'sk-live');

  // PATCH: a blank key is omitted, never sent as "" (the service would clear it).
  const patched = setup.buildProviderUpdatePayload(values({ apiKey: '' }));
  assert.equal('api_key' in patched, false);
  assert.equal(patched.base_url, 'https://api.deepseek.com/v1');
  assert.deepEqual(patched.models, [{ id: 'deepseek-chat' }]);
  assert.equal(
    setup.buildProviderUpdatePayload(values({ apiKey: 'sk-rotated' })).api_key,
    'sk-rotated',
  );
});

/* --------------------------------------------------------------- error copy */

test('service codes map to copy, never to the raw message', () => {
  assert.equal(
    setup.providerErrorReason('provider_exists'),
    t('mobile.providers.err.providerExists'),
  );
  assert.equal(
    setup.providerErrorReason('provider_not_found'),
    t('mobile.providers.err.providerNotFound'),
  );
  assert.equal(
    setup.providerErrorReason('invalid_base_url'),
    t('mobile.providers.err.invalidBaseUrl'),
  );
  assert.equal(
    setup.providerErrorReason('invalid_provider_id'),
    t('mobile.providers.err.invalidProviderId'),
  );
  assert.equal(setup.providerErrorReason('key_required'), t('mobile.providers.err.keyRequired'));
  assert.equal(setup.providerErrorReason('key_conflict'), t('mobile.providers.err.keyConflict'));
  assert.equal(setup.providerErrorReason('model_not_found'), t('mobile.providers.err.modelNotFound'));
  assert.equal(setup.providerErrorReason('validation_error'), t('mobile.providers.err.validation'));
  assert.equal(setup.providerErrorReason('provider_incomplete'), t('mobile.providers.err.incomplete'));

  assert.equal(setup.providerErrorReason('timeout'), t('mobile.providers.err.timeout'));
  assert.equal(setup.providerErrorReason('http_401'), t('mobile.providers.err.unauthorized'));
  assert.equal(setup.providerErrorReason('http_403'), t('mobile.providers.err.forbidden'));
  assert.equal(setup.providerErrorReason('http_404'), t('mobile.providers.err.notFound'));
  assert.equal(setup.providerErrorReason('http_429'), t('mobile.providers.err.rateLimited'));
  assert.equal(
    setup.providerErrorReason('http_503'),
    t('mobile.providers.err.server', { status: 503 }),
  );
  // The status survives even when the code is not an `http_*` one.
  assert.equal(setup.providerErrorReason(null, 401), t('mobile.providers.err.unauthorized'));
  assert.equal(
    setup.providerErrorReason('invalid_response'),
    t('mobile.providers.err.invalidResponse'),
  );

  const network = setup.providerErrorReason('ConnectError: [Errno 61] Connection refused');
  assert.equal(network, t('mobile.providers.err.network'));
  assert.doesNotMatch(network, /ConnectError|Errno|refused/i);

  const unknown = setup.providerErrorReason('internal_detail sk-live-secret');
  assert.equal(unknown, t('mobile.providers.err.unknown'));
  assert.doesNotMatch(unknown, /internal_detail|sk-live-secret/);
});

/* ------------------------------------------------------------ test results */

test('test result copy: latency + count on success, mapped reason on failure', () => {
  const ok = setup.providerTestCopy({
    ok: true,
    status: 200,
    latency_ms: 42.6,
    models: [{ id: 'a' }, { id: 'b' }],
  });
  assert.equal(ok.ok, true);
  assert.match(ok.text, /43 ms/);
  assert.match(ok.text, /2 个模型/);

  const bad = setup.providerTestCopy({
    ok: false,
    status: 401,
    latency_ms: 12,
    models: [],
    error: 'http_401',
  });
  assert.equal(bad.ok, false);
  assert.equal(
    bad.text,
    t('mobile.providers.test.fail', { reason: t('mobile.providers.err.unauthorized') }),
  );
  assert.doesNotMatch(bad.text, /http_401/);

  // A hosted preset probed without a key: the daemon answers 422 key_required,
  // and the strip says why instead of printing the code.
  const noKey = setup.providerTestCopy({
    ok: false,
    status: null,
    latency_ms: 0,
    models: [],
    error: 'key_required',
  });
  assert.equal(noKey.ok, false);
  assert.equal(
    noKey.text,
    t('mobile.providers.test.fail', { reason: t('mobile.providers.err.keyRequired') }),
  );
});

/* --------------------------------------------------------- test connection */

test('only a saved id is probed directly; unsaved values go through a throw-away row', () => {
  const saved = setup.providerTestTarget({
    values: values(),
    editingId: 'deepseek',
  });
  assert.deepEqual(saved, {
    kind: 'saved',
    id: 'deepseek',
    path: '/api/providers/deepseek/test',
  });

  const probe = setup.providerTestTarget({
    values: values({ baseUrl: 'https://gw.test/v1/', apiKey: ' sk-x ' }),
    editingId: null,
    probeId: 'nini-probe-fixed',
  });
  assert.equal(probe.kind, 'probe');
  if (probe.kind !== 'probe') throw new Error('expected a probe target');
  assert.equal(probe.id, 'nini-probe-fixed');
  assert.equal(probe.testPath, '/api/providers/nini-probe-fixed/test');
  // The temporary row carries no model list (connectivity only) and never a
  // blank key; the real name is kept so a leaked row is identifiable.
  assert.deepEqual(probe.body, {
    name: 'DeepSeek',
    base_url: 'https://gw.test/v1',
    models: [],
    refresh_models: false,
    api_key: 'sk-x',
  });

  // Without a name the probe row still needs one (the service requires it).
  const anonymous = setup.providerTestTarget({ values: values({ name: ' ' }), probeId: 'p' });
  assert.equal(anonymous.kind === 'probe' && anonymous.body.name, 'nini probe');

  // The generated id is namespaced, so a leaked row cannot be mistaken for one
  // the user created.
  const generated = setup.providerTestTarget({ values: values() });
  assert.match(generated.kind === 'probe' ? generated.id : '', /^nini-probe-[a-z0-9]+-[a-z0-9]+$/);
});

test('a probe row is always deleted, even when the test itself throws', async () => {
  const client = fakeClient((method, url) => {
    if (method === 'POST' && url === '/api/providers') return { id: 'nini-probe-x' };
    if (method === 'POST' && url === '/api/providers/nini-probe-x/test') {
      throw apiError(500, 'http_500');
    }
    if (method === 'DELETE') return { ok: true };
    throw new Error(`unexpected ${method} ${url}`);
  });
  const result = await setup.runProviderTest(client, {
    kind: 'probe',
    id: 'nini-probe-x',
    testPath: '/api/providers/nini-probe-x/test',
    body: { name: 'probe', base_url: 'https://gw.test/v1', models: [], refresh_models: false },
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'http_500');
  assert.deepEqual(
    client.calls.map((call) => `${call.method} ${call.url}`),
    [
      'POST /api/providers',
      'POST /api/providers/nini-probe-x/test',
      'DELETE /api/providers/nini-probe-x',
    ],
  );
});

test('a saved row is tested by id and never creates anything', async () => {
  const client = fakeClient((method, url) => {
    if (method === 'POST' && url === '/api/providers/deepseek/test') {
      return { ok: true, status: 200, latency_ms: 30, models: [{ id: 'deepseek-chat' }] };
    }
    throw new Error(`unexpected ${method} ${url}`);
  });
  const result = await setup.runProviderTest(client, {
    kind: 'saved',
    id: 'deepseek',
    path: '/api/providers/deepseek/test',
  });
  assert.equal(result.ok, true);
  assert.equal(result.models.length, 1);
  assert.deepEqual(
    client.calls.map((call) => `${call.method} ${call.url}`),
    ['POST /api/providers/deepseek/test'],
  );
});

test('a refused probe row (e.g. 422 key_required) becomes a failure, not a throw', async () => {
  const client = fakeClient((method, url) => {
    if (method === 'POST' && url === '/api/providers') throw apiError(422, 'key_required');
    throw new Error(`unexpected ${method} ${url}`);
  });
  const result = await setup.runProviderTest(client, {
    kind: 'probe',
    id: 'nini-probe-y',
    testPath: '/api/providers/nini-probe-y/test',
    body: { name: 'probe', base_url: 'https://api.deepseek.com/v1', models: [], refresh_models: false },
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'key_required');
  assert.equal(result.models.length, 0);
});

test('editing with auto-fetch adds discovered ids and PATCHes once; failures keep the save', async () => {
  const provider = {
    id: 'gw',
    name: 'Gateway',
    base_url: 'https://gw.test/v1',
    models: [{ id: 'a', name: 'A' }],
    has_key: true,
  };
  const calls = [];
  const ok = fakeClient((method, url, body) => {
    calls.push(`${method} ${url}`);
    if (method === 'POST') return { ok: true, status: 200, latency_ms: 9, models: [{ id: 'a' }, { id: 'b' }] };
    if (method === 'PATCH') return { ...provider, models: body.models };
    throw new Error('unexpected');
  });
  const merged = await setup.refreshProviderModels(ok, provider);
  assert.deepEqual(merged.models, [{ id: 'a', name: 'A' }, { id: 'b' }]);
  assert.deepEqual(calls, ['POST /api/providers/gw/test', 'PATCH /api/providers/gw']);

  const bad = fakeClient((method) => {
    if (method === 'POST') throw apiError(0, 'network_error');
    throw new Error('a failed probe must not PATCH');
  });
  assert.equal(await setup.refreshProviderModels(bad, provider), provider);
});

/* ------------------------------------------------------------------ delete */

test('delete needs an explicit second tap', () => {
  const pending = setup.requestProviderDelete({ id: 'gw', name: 'Gateway' });
  assert.deepEqual(pending, { id: 'gw', name: 'Gateway' });
  // Cancel / dismissing the sheet: no target, nothing is deleted.
  assert.deepEqual(setup.settleProviderDelete(pending, false), { pending: null, target: null });
  // Even a "confirmed" call without an armed row cannot delete anything.
  assert.deepEqual(setup.settleProviderDelete(null, true), { pending: null, target: null });
  // Explicit confirm is the only path that yields an id.
  assert.deepEqual(setup.settleProviderDelete(pending, true), { pending: null, target: 'gw' });
});

test('deleting the default names the fallback the service chose', () => {
  assert.equal(
    setup.deletedDefaultToast('echo', 'echo'),
    t('mobile.providers.toast.deletedDefaultDemo'),
  );
  assert.equal(setup.deletedDefaultToast(null, null), t('mobile.providers.toast.deletedDefaultDemo'));
  assert.equal(
    setup.deletedDefaultToast('nini-e2e', 'env'),
    t('mobile.providers.toast.deletedDefaultEnv', { model: 'nini-e2e' }),
  );
});

test('after a delete the badge follows the ref in the response', () => {
  assert.equal(setup.providerDefaultAfterDelete({ default: 'backup/m1' }), 'backup');
  assert.equal(setup.providerDefaultAfterDelete({ default: null }), null);
  assert.equal(setup.providerDefaultAfterDelete({}), null);
  assert.equal(setup.providerDefaultAfterDelete({ default: '  ' }), null);
  // A malformed ref cannot invent a provider id.
  assert.equal(setup.providerDefaultAfterDelete({ default: 'no-slash' }), null);
});

test('default ref uses the first listed model; empty rows cannot become default', () => {
  assert.equal(
    setup.providerDefaultRef({ id: 'ds', models: [{ id: 'deepseek-chat', name: 'Chat' }] }),
    'ds/deepseek-chat',
  );
  assert.equal(setup.providerDefaultRef({ id: 'ds', models: [] }), null);
});

/* -------------------------------------------------------------------- copy */

test('English copy is translated (not the Chinese string)', () => {
  setLang('en');
  const english = setup.providerErrorReason('key_required');
  assert.equal(english, t('mobile.providers.err.keyRequired'));
  assert.notEqual(english, '该端点需要 API Key');
  assert.equal(setup.normalizeBaseUrl('https://gw.test/v1/'), 'https://gw.test/v1');
  setLang('zh');
});
