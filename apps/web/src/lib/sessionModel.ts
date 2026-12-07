/**
 * Session-level model switch — the pure part (contract §35.5).
 *
 * `PUT /api/providers/default` only aims **new** sessions at a model; every turn
 * routes its provider from the `model` recorded on its own session row. So
 * switching the model of the conversation that is already open has to write that
 * row: `PATCH /api/sessions/{id}` with `{"model": "provider/model"}`.
 *
 *   - the capability `sessions.model` decides whether that entry exists at all.
 *     An older daemon simply does not advertise it, and the console keeps the
 *     old "default model" behaviour (clearly labelled as *new sessions only*);
 *     a runtime that is there but has no hook answers
 *     `501 model_switch_unsupported`;
 *   - the ref is always `provider/model` (the `ref` of `GET /api/providers/models`),
 *     never the bare model id from `GET /api/info` — a bare id is ambiguous and
 *     the service rejects it with `422 invalid_model_ref`;
 *   - the success payload is the same dump as `GET /api/sessions/{id}`, so the
 *     caller **replaces** its cached row with it (`updated_at` / `pinned_at` /
 *     `status` come from the service, unchanged by the write).
 *
 * Dependency-free (only `i18n`) so the node tests import it directly.
 */

import { t } from './i18n';

/** `/api/info.capabilities` entry that advertises `PATCH … {model}` (§35.5). */
export const SESSION_MODEL_CAPABILITY = 'sessions.model';

/** The fields the switch needs; the store's `Session` is structurally compatible. */
export interface SwitchableSessionLike {
  id: string;
  model?: string | null;
  [key: string]: unknown;
}

/** Where a model pick lands: the open conversation, or the default for new ones. */
export type ModelSwitchTarget = 'session' | 'default';

/** Does `/api/info` advertise session-level model switching? */
export function hasSessionModelCapability(capabilities: unknown): boolean {
  return (
    Array.isArray(capabilities) && capabilities.some((item) => item === SESSION_MODEL_CAPABILITY)
  );
}

/**
 * The routing decision both entries (top-bar picker, provider dialog) share.
 *
 * `session` only when the daemon advertises the capability **and** a conversation
 * is open; everything else falls back to `PUT /api/providers/default`, which is
 * exactly the pre-§35.5 behaviour (and the only write an older daemon has).
 */
export function modelSwitchTarget(
  capabilities: unknown,
  activeSessionId: string | null | undefined,
): ModelSwitchTarget {
  if (!hasSessionModelCapability(capabilities)) return 'default';
  return typeof activeSessionId === 'string' && activeSessionId ? 'session' : 'default';
}

/** `PATCH /api/sessions/{id}`, encoded exactly like the other session calls. */
export function sessionModelPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}`;
}

/**
 * The ref as it goes on the wire, or `null` when it cannot be submitted.
 *
 * `provider/model` — the first segment names the provider, the rest is the model
 * id verbatim (a model id may itself contain `/`, e.g. `openrouter/vendor/model`).
 * A bare id (no `/`, empty side) never reaches the service: the user would only
 * earn `422 invalid_model_ref`, and a bare id is ambiguous across providers.
 */
export function normalizeModelRef(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim();
  if (!clean || /\s/.test(clean)) return null;
  const slash = clean.indexOf('/');
  if (slash <= 0 || slash === clean.length - 1) return null;
  return clean;
}

/**
 * The authoritative row from a `PATCH` acknowledgement. The service answers
 * `{"session": {...}}`; a bare session object is accepted too, and anything
 * without an id is "no row" so the cached row stands.
 */
export function sessionFromModelResponse(raw: unknown): SwitchableSessionLike | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const candidate = record.session ?? raw;
  if (!candidate || typeof candidate !== 'object') return null;
  const session = candidate as Record<string, unknown>;
  if (typeof session.id !== 'string' || !session.id) return null;
  return candidate as SwitchableSessionLike;
}

/** The slice of `NiniClient` the switch needs (easy to fake in tests). */
export interface SessionModelClient {
  transport: {
    request<T = unknown>(method: string, path: string, body?: unknown): Promise<T>;
  };
}

/**
 * `PATCH /api/sessions/{id}` with `{"model": <ref>}`.
 *
 * Resolves with the acknowledged row, or `null` when the ref is malformed (it is
 * never sent — the store keeps the old row and says why). Transport errors are
 * thrown so the store can turn the machine code into one readable line.
 */
export async function switchSessionModelOnServer(
  client: SessionModelClient,
  sessionId: string,
  ref: string,
): Promise<SwitchableSessionLike | null> {
  const clean = normalizeModelRef(ref);
  if (clean === null) return null;
  const raw = await client.transport.request<unknown>('PATCH', sessionModelPath(sessionId), {
    model: clean,
  });
  return sessionFromModelResponse(raw);
}

/**
 * One readable line per §35.5 failure code (never a bare `HTTP 422`).
 *
 * `invalid_model_ref` / `model_not_found` are the same two codes
 * `PUT /api/providers/default` uses; `model_switch_unsupported` is the 501 a
 * runtime without the hook answers.
 */
export function modelSwitchFailureMessage(error: unknown): string {
  const record =
    typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : null;
  const code = typeof record?.code === 'string' ? record.code : '';
  if (code === 'invalid_model_ref') return t('model.invalidRef');
  if (code === 'model_not_found') return t('model.notFound');
  if (code === 'model_switch_unsupported') return t('model.switchUnsupported');
  if (code === 'not_found' || record?.status === 404) return t('model.sessionMissing');
  const message = typeof record?.message === 'string' ? record.message : '';
  return message ? t('model.switchFailed', { message }) : t('model.switchFailedFallback');
}
