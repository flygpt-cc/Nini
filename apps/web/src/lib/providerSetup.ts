/**
 * Provider setup — pure form logic (no React, no transport).
 *
 * The provider dialog is a wizard: preset → form → save. Everything that can
 * decide something without rendering lives here so the node-only tests can
 * cover it directly:
 *
 * - URL / name / key validation, mirroring the service's `normalize_base_url`
 *   and `key_required` rules (contract §26) so a bad form never reaches the
 *   daemon just to bounce back as a 422;
 * - error-code → copy mapping. The service deliberately returns machine codes
 *   (`http_401`, `timeout`, `ConnectError: …`); the dialog must never print the
 *   raw `message`, which can carry an endpoint URL or a scrubbed network error;
 * - the two-step delete confirmation, so a stray click can never remove a
 *   provider (deleting the default switches the app back to the demo model).
 *
 * `types.ts` owns the wire shapes; this file only derives UI values from them.
 */

import { t } from './i18n';
import type {
  ProviderCreatePayload,
  ProviderModelInfo,
  ProviderModelInput,
  ProviderTestResult,
  ProviderUpdatePayload,
} from './types';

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

/** Used by the form's add-model input (Enter / the 添加 button). */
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
  if (!values.name.trim()) errors.name = t('provider.error.nameRequired');
  if (!values.baseUrl.trim()) errors.baseUrl = t('provider.error.baseUrlRequired');
  else if (!isValidBaseUrl(values.baseUrl)) errors.baseUrl = t('provider.error.baseUrlInvalid');

  const keyTyped = Boolean(values.apiKey.trim());
  const keyAlreadyStored = context.editing && Boolean(context.hasKey);
  if (context.apiKeyRequired && !keyTyped && !keyAlreadyStored) {
    errors.apiKey = t('provider.error.apiKeyRequired');
  }

  if (sanitizeModels(values.models).length === 0 && !values.refreshModels) {
    errors.models = t('provider.error.modelsRequired');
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

  if (text === 'provider_exists') return t('provider.err.providerExists');
  if (text === 'provider_not_found' || text === 'invalid_model_ref') {
    return t('provider.err.providerNotFound');
  }
  if (text === 'invalid_base_url') return t('provider.err.invalidBaseUrl');
  if (text === 'invalid_provider_id') return t('provider.err.invalidProviderId');
  if (text === 'key_required') return t('provider.err.keyRequired');
  if (text === 'key_conflict') return t('provider.err.keyConflict');
  if (text === 'model_not_found') return t('provider.err.modelNotFound');
  if (text === 'validation_error') return t('provider.err.validation');
  if (text === 'provider_incomplete') return t('provider.err.incomplete');
  if (text === 'invalid_response') return t('provider.err.invalidResponse');
  if (text === 'timeout' || text.includes('timed out') || text.includes('timeout')) {
    return t('provider.err.timeout');
  }

  const httpFromCode = /^http_(\d{3})$/.exec(text);
  const httpStatus = httpFromCode ? Number(httpFromCode[1]) : (status ?? null);
  if (httpStatus !== null) {
    if (httpStatus === 401) return t('provider.err.unauthorized');
    if (httpStatus === 403) return t('provider.err.forbidden');
    if (httpStatus === 404) return t('provider.err.notFound');
    if (httpStatus === 429) return t('provider.err.rateLimited');
    if (httpStatus >= 500) return t('provider.err.server', { status: httpStatus });
  }

  // Server-scrubbed transport failures (`ConnectError: …`, DNS, TLS, refused).
  if (
    /connect|network|refused|resolve|dns|socket|ssl|tls|unreachable|econn|enotfound|httpx/.test(
      text,
    )
  ) {
    return t('provider.err.network');
  }
  return t('provider.err.unknown');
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
      text: t('provider.test.ok', {
        latency: Math.max(0, Math.round(result.latency_ms || 0)),
        count: result.models.length,
      }),
    };
  }
  return {
    ok: false,
    text: t('provider.test.fail', {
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

/** Two-step delete: the first click arms the confirmation. */
export function requestProviderDelete(provider: { id: string; name: string }): PendingDelete {
  return { id: provider.id, name: provider.name };
}

/**
 * Second click. Unconfirmed (cancel / Escape / another row) always yields no
 * target, so only an explicit confirm can trigger `DELETE /api/providers/{id}`.
 */
export function settleProviderDelete(
  pending: PendingDelete | null,
  confirmed: boolean,
): { pending: null; target: string | null } {
  if (!pending || !confirmed) return { pending: null, target: null };
  return { pending: null, target: pending.id };
}

/** Toast after deleting the default provider (contract §26 fallback order). */
export function deletedDefaultToast(model: string | null, modelSource: string | null): string {
  if (modelSource === 'echo' || !model) return t('provider.toast.deletedDefaultDemo');
  return t('provider.toast.deletedDefaultEnv', { model: model.split('/').pop() ?? model });
}
