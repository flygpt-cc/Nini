#!/usr/bin/env node
/**
 * Provider setup — pure form/validation/error-copy regression (no browser).
 *
 *   node apps/web/scripts/provider-setup.test.mjs
 *
 * Contract §26 lets the service answer machine codes (`key_required`,
 * `http_401`, `timeout`, a scrubbed `ConnectError: …`). The dialog must turn
 * those into readable sentences *without* echoing the raw message, and it must
 * never let a bad URL / missing key / empty model list reach the daemon. Both
 * are pure functions in `src/lib/providerSetup.ts`, compiled with the workspace
 * `tsc` (same trick as `error-copy.test.mjs`).
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const build = await compileForNode(
  [path.join(webDir, 'src/lib/providerSetup.ts'), path.join(webDir, 'src/lib/i18n.ts')],
  'nini-provider-',
);
const setup = await build.load('lib/providerSetup.js');
const { setLang, t } = await build.load('lib/i18n.js');

test.after(() => build.cleanup());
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

test('Base URL: required, absolute http(s), no query or fragment', () => {
  assert.equal(
    setup.validateProviderForm(values({ baseUrl: '  ' }), context()).baseUrl,
    t('provider.error.baseUrlRequired'),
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
      t('provider.error.baseUrlInvalid'),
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

test('name is required', () => {
  const errors = setup.validateProviderForm(values({ name: '   ' }), context());
  assert.equal(errors.name, t('provider.error.nameRequired'));
  assert.equal(setup.formHasErrors(errors), true);
});

test('hosted presets require a key; Ollama/custom do not; edit keeps a stored key', () => {
  assert.equal(
    setup.validateProviderForm(values({ apiKey: '' }), context({ apiKeyRequired: true })).apiKey,
    t('provider.error.apiKeyRequired'),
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
  // Editing with a stored key: blank means "keep it".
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
    t('provider.error.apiKeyRequired'),
  );
});

test('models: empty list is blocked unless auto-fetch is on', () => {
  const empty = values({ models: [] });
  assert.equal(
    setup.validateProviderForm(empty, context()).models,
    t('provider.error.modelsRequired'),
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
  assert.equal(errors.apiKey, t('provider.error.apiKeyRequired'));
  assert.equal(
    setup.validateProviderProbe(values({ models: [], baseUrl: 'nope' }), context()).baseUrl,
    t('provider.error.baseUrlInvalid'),
  );
});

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
  assert.deepEqual(setup.mergeModels([{ id: 'a', name: 'Alpha' }], ['a', 'b']), [
    { id: 'a', name: 'Alpha' },
    { id: 'b' },
  ]);
});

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

  const patched = setup.buildProviderUpdatePayload(values({ apiKey: '' }));
  assert.equal('api_key' in patched, false);
  assert.equal(patched.base_url, 'https://api.deepseek.com/v1');
  assert.deepEqual(patched.models, [{ id: 'deepseek-chat' }]);
  assert.equal(
    setup.buildProviderUpdatePayload(values({ apiKey: 'sk-rotated' })).api_key,
    'sk-rotated',
  );
});

test('service codes map to copy, never to the raw message', () => {
  assert.equal(setup.providerErrorReason('provider_exists'), t('provider.err.providerExists'));
  assert.equal(setup.providerErrorReason('provider_not_found'), t('provider.err.providerNotFound'));
  assert.equal(setup.providerErrorReason('invalid_base_url'), t('provider.err.invalidBaseUrl'));
  assert.equal(setup.providerErrorReason('key_required'), t('provider.err.keyRequired'));
  assert.equal(setup.providerErrorReason('key_conflict'), t('provider.err.keyConflict'));
  assert.equal(setup.providerErrorReason('model_not_found'), t('provider.err.modelNotFound'));
  assert.equal(setup.providerErrorReason('validation_error'), t('provider.err.validation'));
  assert.equal(setup.providerErrorReason('provider_incomplete'), t('provider.err.incomplete'));

  assert.equal(setup.providerErrorReason('timeout'), t('provider.err.timeout'));
  assert.equal(setup.providerErrorReason('http_401'), t('provider.err.unauthorized'));
  assert.equal(setup.providerErrorReason('http_403'), t('provider.err.forbidden'));
  assert.equal(setup.providerErrorReason('http_404'), t('provider.err.notFound'));
  assert.equal(setup.providerErrorReason('http_429'), t('provider.err.rateLimited'));
  assert.equal(setup.providerErrorReason('http_503'), t('provider.err.server', { status: 503 }));
  assert.equal(setup.providerErrorReason(null, 401), t('provider.err.unauthorized'));
  assert.equal(setup.providerErrorReason('invalid_response'), t('provider.err.invalidResponse'));

  const network = setup.providerErrorReason('ConnectError: [Errno 61] Connection refused');
  assert.equal(network, t('provider.err.network'));
  assert.doesNotMatch(network, /ConnectError|Errno|refused/i);

  const unknown = setup.providerErrorReason('internal_detail sk-live-secret');
  assert.equal(unknown, t('provider.err.unknown'));
  assert.doesNotMatch(unknown, /internal_detail|sk-live-secret/);
});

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
  assert.equal(bad.text, t('provider.test.fail', { reason: t('provider.err.unauthorized') }));
  assert.doesNotMatch(bad.text, /http_401/);
});

test('delete needs an explicit second click', () => {
  const pending = setup.requestProviderDelete({ id: 'gw', name: 'Gateway' });
  assert.deepEqual(pending, { id: 'gw', name: 'Gateway' });
  // Cancel / Escape: no target, nothing is deleted.
  assert.deepEqual(setup.settleProviderDelete(pending, false), { pending: null, target: null });
  // Even a "confirmed" call without an armed row cannot delete anything.
  assert.deepEqual(setup.settleProviderDelete(null, true), { pending: null, target: null });
  // Explicit confirm is the only path that yields an id.
  assert.deepEqual(setup.settleProviderDelete(pending, true), { pending: null, target: 'gw' });
});

test('default ref uses the first listed model; empty rows cannot become default', () => {
  assert.equal(
    setup.providerDefaultRef({ id: 'ds', models: [{ id: 'deepseek-chat', name: 'Chat' }] }),
    'ds/deepseek-chat',
  );
  assert.equal(setup.providerDefaultRef({ id: 'ds', models: [] }), null);
});

test('deleting the default says "demo model" when the runtime fell back to echo', () => {
  assert.equal(setup.deletedDefaultToast('echo', 'echo'), t('provider.toast.deletedDefaultDemo'));
  assert.equal(setup.deletedDefaultToast(null, null), t('provider.toast.deletedDefaultDemo'));
  assert.equal(
    setup.deletedDefaultToast('nini-e2e', 'env'),
    t('provider.toast.deletedDefaultEnv', { model: 'nini-e2e' }),
  );
});

test('English copy is not the Chinese copy (new keys are translated)', () => {
  setLang('en');
  const english = setup.providerErrorReason('key_required');
  assert.equal(english, t('provider.err.keyRequired'));
  assert.notEqual(english, '该端点需要 API Key');
  setLang('zh');
});
