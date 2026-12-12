/**
 * Provider setup — pure form logic (no React, no transport plumbing).
 *
 * The phone's provider screen is the same wizard the web console runs
 * (`apps/web/src/lib/providerSetup.ts`): preset → form → save, plus the
 * management rows behind it. Every rule that can decide something without
 * rendering is ported here **name for name, semantic for semantic**, because
 * the three clients (web / phone / TUI) share one contract (§26):
 *
 * - URL / name / key validation, mirroring the service's `normalize_base_url`
 *   and `key_required` rules, so a bad form never reaches the daemon just to
 *   bounce back as a 422;
 * - error-code → copy mapping. The service deliberately returns machine codes
 *   (`http_401`, `timeout`, `ConnectError: …`); the screen must never print the
 *   raw message, which can carry an endpoint URL or a scrubbed network error;
 * - the two-step delete confirmation, so a stray tap can never remove a provider
 *   (deleting the default switches the app back to the demo / env model);
 * - the test-connection target. `POST /api/providers/{id}/test` only accepts a
 *   **saved** id, so unsaved form values are probed through a throw-away row
 *   (namespaced `nini-probe-…`) that is always removed again — the same trick
 *   the web store uses, and the reason a typed-but-unsaved form can still be
 *   tested without pretending it has an id.
 *
 * Dependency-free apart from `t()` (like `sessions/model.ts`), so the node test
 * compiles this file on its own.
 */

import { t } from '../i18n';
import type {
  ProviderCreatePayload,
  ProviderInfo,
  ProviderModelInfo,
  ProviderModelInput,
  ProviderTestResult,
  ProviderUpdatePayload,
} from '../api/types';

export interface ProviderFormValues {
  name: string;
  baseUrl: string;
  apiKey: string;
  models: ProviderModelInput[];
  refreshModels: boolean;
}

export interface ProviderFormContext {
  /** True for a hosted preset (OpenAI / DeepSeek / …), false for custom/Ollama. */
  apiKeyRequired: boolean;
  /** Editing an existing provider: a stored key means blank keeps it. */
  editing: boolean;
  /** The edited provider already has a key (or an env var) configured. */
  hasKey?: boolean;
}

export interface ProviderFormErrors {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  models?: string;
}

export const EMPTY_PROVIDER_ERRORS: ProviderFormErrors = {};

/** `https://example.com/v1`, host required, no query/fragment (contract §26). */
export function isValidBaseUrl(value: string): boolean {
  const raw = value.trim();
  if (!raw) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (!parsed.hostname) return false;
  if (parsed.search || parsed.hash) return false;
  return true;
}

/** Trim and drop trailing slashes the same way `normalize_base_url` does. */
export function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

/** Trim ids, drop blanks and dedupe by id while keeping the first name. */
export function sanitizeModels(models: readonly ProviderModelInput[]): ProviderModelInput[] {
  const seen = new Set<string>();
  const out: ProviderModelInput[] = [];
  for (const item of models) {
    const id = item.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = item.name?.trim();
    out.push(name && name !== id ? { id, name } : { id });
  }
  return out;
}

/** Append discovered ids without overwriting a model the user already named. */
export function mergeModels(
  current: readonly ProviderModelInput[],
  discovered: readonly string[],
): ProviderModelInput[] {
  const known = new Set(current.map((model) => model.id.trim()));
  const added: ProviderModelInput[] = [];
  for (const raw of discovered) {
    const id = raw.trim();
    if (!id || known.has(id)) continue;
    known.add(id);
    added.push({ id });
  }
  return added.length === 0 ? [...current] : [...current, ...added];
}

/** Used by the form's add-model input (submit / the 添加 button). */
export function addModelValue(
  current: readonly ProviderModelInput[],
  raw: string,
): ProviderModelInput[] {
  return mergeModels(current, [raw]);
}

/** Preset suggestions → the form's editable list. */
export function modelsFromPreset(models: readonly ProviderModelInfo[]): ProviderModelInput[] {
  return sanitizeModels(models.map((model) => ({ id: model.id, name: model.name ?? undefined })));
}

/** Required-field / format rules; an empty object means the form may submit. */
export function validateProviderForm(
  values: ProviderFormValues,
  context: ProviderFormContext,
): ProviderFormErrors {
  const errors: ProviderFormErrors = {};
  if (!values.name.trim()) errors.name = t('mobile.providers.error.nameRequired');
  if (!values.baseUrl.trim()) errors.baseUrl = t('mobile.providers.error.baseUrlRequired');
  else if (!isValidBaseUrl(values.baseUrl)) {
    errors.baseUrl = t('mobile.providers.error.baseUrlInvalid');
  }

  const keyTyped = Boolean(values.apiKey.trim());
  const keyAlreadyStored = context.editing && Boolean(context.hasKey);
  if (context.apiKeyRequired && !keyTyped && !keyAlreadyStored) {
    errors.apiKey = t('mobile.providers.error.apiKeyRequired');
  }

  if (sanitizeModels(values.models).length === 0 && !values.refreshModels) {
    errors.models = t('mobile.providers.error.modelsRequired');
  }
  return errors;
}

export function formHasErrors(errors: ProviderFormErrors): boolean {
  return Object.values(errors).some(Boolean);
}

/**
 * Test-connection rules: the probe does need a name (the temporary row requires
 * one) and the key rule, but the model list is irrelevant to connectivity.
 */
export function validateProviderProbe(
  values: ProviderFormValues,
  context: ProviderFormContext,
): ProviderFormErrors {
  const errors = validateProviderForm({ ...values, refreshModels: true }, context);
  return { name: errors.name, baseUrl: errors.baseUrl, apiKey: errors.apiKey };
}

/** `POST /api/providers` body; a blank key is omitted, not sent as "". */
export function buildProviderCreatePayload(values: ProviderFormValues): ProviderCreatePayload {
  const payload: ProviderCreatePayload = {
    name: values.name.trim(),
    base_url: normalizeBaseUrl(values.baseUrl),
    models: sanitizeModels(values.models),
    refresh_models: values.refreshModels,
  };
  const key = values.apiKey.trim();
  if (key) payload.api_key = key;
  return payload;
}

/**
 * `PATCH /api/providers/{id}` body. The key is only sent when the user typed a
 * new one — a blank field means "keep the stored key", never "clear it".
 */
export function buildProviderUpdatePayload(values: ProviderFormValues): ProviderUpdatePayload {
  const payload: ProviderUpdatePayload = {
    name: values.name.trim(),
    base_url: normalizeBaseUrl(values.baseUrl),
    models: sanitizeModels(values.models),
  };
  const key = values.apiKey.trim();
  if (key) payload.api_key = key;
  return payload;
}

/**
 * Map a service/test error to a user sentence. Known codes win; the raw text is
 * only inspected for a *kind* so a scrubbed `ConnectError: …` becomes the
 * network sentence instead of being printed.
 */
export function providerErrorReason(code?: string | null, status?: number | null): string {
  const raw = (code ?? '').trim();
  const text = raw.toLowerCase();

  if (text === 'provider_exists') return t('mobile.providers.err.providerExists');
  if (text === 'provider_not_found' || text === 'invalid_model_ref') {
    return t('mobile.providers.err.providerNotFound');
  }
  if (text === 'invalid_base_url') return t('mobile.providers.err.invalidBaseUrl');
  if (text === 'invalid_provider_id') return t('mobile.providers.err.invalidProviderId');
  if (text === 'key_required') return t('mobile.providers.err.keyRequired');
  if (text === 'key_conflict') return t('mobile.providers.err.keyConflict');
  if (text === 'model_not_found') return t('mobile.providers.err.modelNotFound');
  if (text === 'validation_error') return t('mobile.providers.err.validation');
  if (text === 'provider_incomplete') return t('mobile.providers.err.incomplete');
  if (text === 'invalid_response') return t('mobile.providers.err.invalidResponse');
  if (text === 'timeout' || text.includes('timed out') || text.includes('timeout')) {
    return t('mobile.providers.err.timeout');
  }

  const httpFromCode = /^http_(\d{3})$/.exec(text);
  const httpStatus = httpFromCode ? Number(httpFromCode[1]) : (status ?? null);
  if (httpStatus !== null) {
    if (httpStatus === 401) return t('mobile.providers.err.unauthorized');
    if (httpStatus === 403) return t('mobile.providers.err.forbidden');
    if (httpStatus === 404) return t('mobile.providers.err.notFound');
    if (httpStatus === 429) return t('mobile.providers.err.rateLimited');
    if (httpStatus >= 500) return t('mobile.providers.err.server', { status: httpStatus });
  }

  // Server-scrubbed transport failures (`ConnectError: …`, DNS, TLS, refused).
  if (
    /connect|network|refused|resolve|dns|socket|ssl|tls|unreachable|econn|enotfound|httpx/.test(
      text,
    )
  ) {
    return t('mobile.providers.err.network');
  }
  return t('mobile.providers.err.unknown');
}

export interface ProviderTestCopy {
  ok: boolean;
  text: string;
}

/** One line for the test-connection strip: latency + model count, or the reason. */
export function providerTestCopy(result: ProviderTestResult): ProviderTestCopy {
  if (result.ok) {
    return {
      ok: true,
      text: t('mobile.providers.test.ok', {
        latency: Math.max(0, Math.round(result.latency_ms || 0)),
        count: result.models.length,
      }),
    };
  }
  return {
    ok: false,
    text: t('mobile.providers.test.fail', {
      reason: providerErrorReason(result.error, result.status ?? null),
    }),
  };
}

/** A model ref for `PUT /api/providers/default`; `null` when the row has none. */
export function providerDefaultRef(provider: {
  id: string;
  models: readonly ProviderModelInfo[];
}): string | null {
  const model = provider.models[0];
  return model ? `${provider.id}/${model.id}` : null;
}

export interface PendingDelete {
  id: string;
  name: string;
}

/** Two-step delete: the first tap arms the confirmation. */
export function requestProviderDelete(provider: { id: string; name: string }): PendingDelete {
  return { id: provider.id, name: provider.name };
}

/**
 * Second tap. Unconfirmed (cancel / another row / dismissing the sheet) always
 * yields no target, so only an explicit confirm can trigger
 * `DELETE /api/providers/{id}`.
 */
export function settleProviderDelete(
  pending: PendingDelete | null,
  confirmed: boolean,
): { pending: null; target: string | null } {
  if (!pending || !confirmed) return { pending: null, target: null };
  return { pending: null, target: pending.id };
}

/**
 * Which provider `GET /api/providers` will mark default after a delete.
 *
 * `DELETE` answers the fallback the runtime took: `default` is a
 * `provider/model` ref, or `null` when the file has no default left (the
 * runtime then runs on the env model or the echo demo). Splitting the ref here
 * keeps "the row that gets the 默认 badge" in one testable place instead of an
 * inline `.split('/')[0]` in the screen.
 */
export function providerDefaultAfterDelete(result: {
  default?: string | null;
}): string | null {
  const ref = (result.default ?? '').trim();
  if (!ref) return null;
  const provider = ref.split('/')[0] ?? '';
  return provider && provider !== ref ? provider : null;
}

/** Toast after deleting the default provider (contract §26 fallback order). */
export function deletedDefaultToast(model: string | null, modelSource: string | null): string {
  if (modelSource === 'echo' || !model) return t('mobile.providers.toast.deletedDefaultDemo');
  return t('mobile.providers.toast.deletedDefaultEnv', { model: model.split('/').pop() ?? model });
}

/* ---------------------------------------------------------------- transport */

/** The slice of `NiniClient` these helpers need (easy to fake in tests). */
export interface ProviderClient {
  transport: {
    request<T = unknown>(method: string, path: string, body?: unknown): Promise<T>;
  };
}

function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code ? code : undefined;
}

function statusOf(error: unknown): number | null {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : null;
}

/** A failed write: the machine code stays available for the copy lookup. */
export interface ProviderActionFailure {
  ok: false;
  code?: string;
  status: number | null;
}

export function providerFailure(error: unknown): ProviderActionFailure {
  return { ok: false, code: codeOf(error), status: statusOf(error) };
}

/** `POST /api/providers/{id}/test` by saved id. */
export function providerTestPath(id: string): string {
  return `/api/providers/${encodeURIComponent(id)}/test`;
}

/** `PATCH` / `DELETE` a saved row; the id is always URL-encoded. */
export function providerPath(id: string): string {
  return `/api/providers/${encodeURIComponent(id)}`;
}

export function providerTestFailure(code?: string | null): ProviderTestResult {
  return { ok: false, status: null, latency_ms: 0, models: [], error: code ?? 'network' };
}

/**
 * Where a test-connection tap goes.
 *
 * - a **saved** row (editing, `id` present) → `POST /api/providers/{id}/test`;
 * - anything else → a throw-away row: `POST /api/providers` with a namespaced
 *   id, then test that id, then `DELETE` it. Contract §26 only probes a saved
 *   id, so this is the one shape that can test a form the user has not saved
 *   yet without inventing an id that never existed.
 *
 * `probeId` is injectable so the test can assert on a fixed id.
 */
export type ProviderTestTarget =
  | { kind: 'saved'; id: string; path: string }
  | {
      kind: 'probe';
      id: string;
      testPath: string;
      body: ProviderCreatePayload;
    };

export function providerTestTarget(input: {
  values: ProviderFormValues;
  editingId?: string | null;
  probeId?: string;
}): ProviderTestTarget {
  const savedId = (input.editingId ?? '').trim();
  if (savedId) return { kind: 'saved', id: savedId, path: providerTestPath(savedId) };
  const id =
    input.probeId ??
    `nini-probe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const body: ProviderCreatePayload = {
    name: input.values.name.trim() || 'nini probe',
    base_url: normalizeBaseUrl(input.values.baseUrl),
    models: [],
    refresh_models: false,
  };
  const key = input.values.apiKey.trim();
  if (key) body.api_key = key;
  return { kind: 'probe', id, testPath: providerTestPath(id), body };
}

/** Run the target; failures become `{ok:false, error}` instead of throwing. */
export async function runProviderTest(
  client: ProviderClient,
  target: ProviderTestTarget,
): Promise<ProviderTestResult> {
  if (target.kind === 'saved') {
    try {
      return await client.transport.request<ProviderTestResult>('POST', target.path);
    } catch (error) {
      return providerTestFailure(codeOf(error));
    }
  }
  try {
    await client.transport.request('POST', '/api/providers', { id: target.id, ...target.body });
  } catch (error) {
    return providerTestFailure(codeOf(error));
  }
  try {
    return await client.transport.request<ProviderTestResult>('POST', target.testPath);
  } catch (error) {
    return providerTestFailure(codeOf(error));
  } finally {
    try {
      await client.transport.request('DELETE', providerPath(target.id));
    } catch {
      /* the probe row is harmless if cleanup fails */
    }
  }
}

/**
 * Honour 「从端点自动拉取模型」 on an edit.
 *
 * `PATCH` has no `refresh_models` (contract §26), so the post-save probe is the
 * only way to make the checkbox mean something on an existing row. Failures are
 * silent by design: a broken endpoint must not undo a valid save.
 */
export async function refreshProviderModels(
  client: ProviderClient,
  provider: ProviderInfo,
): Promise<ProviderInfo> {
  try {
    const probe = await client.transport.request<ProviderTestResult>(
      'POST',
      providerTestPath(provider.id),
    );
    if (!probe.ok || !Array.isArray(probe.models)) return provider;
    const models = mergeModels(
      provider.models,
      probe.models.map((model) => model.id),
    );
    if (models.length === provider.models.length) return provider;
    return await client.transport.request<ProviderInfo>('PATCH', providerPath(provider.id), {
      models,
    });
  } catch {
    return provider;
  }
}
