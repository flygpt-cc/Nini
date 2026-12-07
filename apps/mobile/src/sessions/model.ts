/**
 * Switch the model of the **open** session (contract §35.5) — the pure part.
 *
 * The old phone picker only called `PUT /api/providers/default`, which aims the
 * *next new* session at a new `provider/model` but never rewrites an existing
 * session row. Every turn routes its provider from that row's own
 * `sessions.model`, so switching inside a conversation means
 * `PATCH /api/sessions/{id}` with `{model: "provider/model"}`.
 *
 * Three rules live here, away from React so the node test can drive them:
 *
 *   1. `sessions.model` on `/api/info` gates the endpoint. Without it (older
 *      daemon) the old behaviour stays: write the default, and the sheet says
 *      the pick only applies to new sessions;
 *   2. the wire ref is always `provider/model` (the `ref` the catalogue ships),
 *      never a bare model id; a malformed ref never leaves the device;
 *   3. a refused PATCH (422 / 501) maps to a readable sentence and changes
 *      nothing locally — the caller simply does not dispatch.
 *
 * Dependency-free apart from `t()` (like `sessions/rename.ts`), so `tsc` can
 * compile this file on its own for the test.
 */

import { t } from '../i18n';

/** `/api/info.capabilities` entry that advertises `PATCH /api/sessions/{id}` `{model}`. */
export const MODEL_CAPABILITY = 'sessions.model';

/** The fields a model switch touches; the SDK `Session` is structurally compatible. */
export interface ModelSessionLike {
  id: string;
  model?: unknown;
  [key: string]: unknown;
}

/** Does `/api/info` advertise `PATCH /api/sessions/{id}` with `{model}`? */
export function hasModelCapability(capabilities: unknown): boolean {
  return Array.isArray(capabilities) && capabilities.some((item) => item === MODEL_CAPABILITY);
}

/** `PATCH /api/sessions/{id}`, encoded exactly like rename / pin / delete. */
export function sessionModelPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}`;
}

/**
 * The ref as it goes on the wire: `provider/model`, both parts non-empty.
 * `null` covers anything else (bare model id, `"/model"`, an empty string), so
 * a malformed pick is refused locally instead of costing a round trip.
 */
export function normalizeModelRef(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim();
  const slash = clean.indexOf('/');
  if (slash <= 0 || slash === clean.length - 1) return null;
  return clean;
}

/** Which row the pick writes: the open session, or the default for new ones. */
export type ModelSwitchScope = 'session' | 'default';

/** What `selectModel(ref, sessionId)` hands back to the sheet. */
export interface ModelSwitchOutcome {
  ok: boolean;
  scope?: ModelSwitchScope;
  /** Readable line when `ok` is false; the sheet shows it in place. */
  error?: string;
}

export interface ModelSwitchPlan {
  scope: ModelSwitchScope;
  method: 'PATCH' | 'PUT';
  path: string;
  body: { model: string };
}

/**
 * Decide what a pick does.
 *
 *   - an open session + the `sessions.model` bit → `PATCH` that session;
 *   - no open session (or an older daemon) → `PUT /api/providers/default`,
 *     exactly the pre-§35.5 behaviour (the sheet marks it "new sessions only").
 *
 * `null` when the ref is malformed: nothing is sent.
 */
export function planModelSwitch(input: {
  ref: unknown;
  sessionId?: string | null;
  capabilities?: unknown;
}): ModelSwitchPlan | null {
  const ref = normalizeModelRef(input.ref);
  if (ref === null) return null;
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
  if (sessionId && hasModelCapability(input.capabilities)) {
    return {
      scope: 'session',
      method: 'PATCH',
      path: sessionModelPath(sessionId),
      body: { model: ref },
    };
  }
  return {
    scope: 'default',
    method: 'PUT',
    path: '/api/providers/default',
    body: { model: ref },
  };
}

/**
 * The authoritative row from a `PATCH` acknowledgement. The service answers
 * `{"session": {...}}`; a bare session object is accepted too, and anything
 * without an id is "no row" (the caller reports a failure instead of painting
 * half a row).
 */
export function sessionFromUpdateResponse(raw: unknown): ModelSessionLike | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const candidate = record.session ?? raw;
  if (!candidate || typeof candidate !== 'object') return null;
  const session = candidate as Record<string, unknown>;
  if (typeof session.id !== 'string' || !session.id) return null;
  return candidate as ModelSessionLike;
}

/** The slice of `NiniClient` a switch needs (easy to fake in tests). */
export interface ModelSwitchClient {
  transport: {
    request<T = unknown>(method: string, path: string, body?: unknown): Promise<T>;
  };
}

/** Send the plan as-is: the plan owns method, path and body. */
export async function applyModelSwitch(
  client: ModelSwitchClient,
  plan: ModelSwitchPlan,
): Promise<unknown> {
  return client.transport.request<unknown>(plan.method, plan.path, plan.body);
}

/**
 * `PATCH /api/sessions/{id}` with `{"model": <ref>}` and the acknowledged row.
 *
 * A malformed ref never reaches the wire (`null`), and transport errors are
 * thrown so the caller shows {@link switchModelFailureMessage} and keeps the
 * old selection / row untouched.
 */
export async function switchSessionModelOnServer(
  client: ModelSwitchClient,
  sessionId: string,
  ref: string,
): Promise<ModelSessionLike | null> {
  const clean = normalizeModelRef(ref);
  if (clean === null) return null;
  const plan = planModelSwitch({ ref: clean, sessionId, capabilities: [MODEL_CAPABILITY] });
  if (plan === null) return null;
  const raw = await applyModelSwitch(client, plan);
  return sessionFromUpdateResponse(raw);
}

/**
 * A readable line for the failure toast (never a bare `HTTP 422`).
 *
 * The service uses the same two 422 codes as `PUT /api/providers/default`
 * (§26): `invalid_model_ref` (malformed ref) and `model_not_found` (the
 * catalogue cannot route it). `501 model_switch_unsupported` means the runtime
 * is there but has no `set_session_model` hook — an upgrade, not a retry.
 */
export function switchModelFailureMessage(error: unknown): string {
  const record =
    typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : null;
  const code = typeof record?.code === 'string' ? record.code : '';
  const status = typeof record?.status === 'number' ? record.status : null;
  if (code === 'invalid_model_ref') return t('mobile.modelSheet.switchInvalid');
  if (code === 'model_not_found') return t('mobile.modelSheet.switchMissing');
  if (code === 'model_switch_unsupported' || status === 501) {
    return t('mobile.modelSheet.switchUnsupported');
  }
  const message = typeof record?.message === 'string' && record.message ? record.message : '';
  return message || t('mobile.modelSheet.switchFailed');
}
