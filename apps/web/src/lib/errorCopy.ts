import { t } from './i18n';

export interface ErrorCopy {
  /** Headline (`error.*.title`). */
  title: string;
  /** What to do about it (`error.*.body`). */
  body: string;
}

/**
 * Contract §43 capability refusal: a guest asked for something the host's
 * policy does not allow, and the service named the missing `capability`.
 *
 * T1217 — before this the console only showed the raw server sentence (or a
 * generic `403 Forbidden` when the refusal carried no `message`), and never
 * read `capability` at all. Two shapes:
 *
 *   - `code === 'agent_tools_denied'` (T1141): a session that executes host
 *     tools, said in the user's words (A);
 *   - any other `403` carrying `capability`: 「缺少权限：<capability>」 (B), so
 *     every future capability bit is covered without a client release.
 */
export interface PermissionDeniedCopy extends ErrorCopy {
  /** The capability bit the host needs to enable (`agents.tools`, …). */
  capability: string;
}

export interface PermissionDeniedInput {
  code?: string;
  status?: number;
  capability?: string;
  body?: unknown;
}

/**
 * Classify a §43 capability refusal into copy that names the capability, or
 * `null` for any other failure so callers keep their existing path.
 */
export function capabilityDeniedCopy(input: PermissionDeniedInput): PermissionDeniedCopy | null {
  const record =
    input.body && typeof input.body === 'object'
      ? (input.body as Record<string, unknown>)
      : ({} as Record<string, unknown>);
  const capability =
    typeof input.capability === 'string' && input.capability
      ? input.capability
      : typeof record.capability === 'string' && record.capability
        ? record.capability
        : '';
  const code =
    typeof input.code === 'string' && input.code
      ? input.code
      : typeof record.code === 'string' && record.code
        ? record.code
        : '';
  if (code === 'agent_tools_denied') {
    const named = capability || 'agents.tools';
    return {
      capability: named,
      title: t('error.agentToolsDenied.title'),
      body: t('error.agentToolsDenied.body', { capability: named }),
    };
  }
  // `capability` only appears on a §43 refusal; when the caller passed a status
  // it must be the 403 (a 200/500 body never becomes 「缺少权限」).
  const denied =
    input.status === undefined || input.status === 403 || code === 'guest_forbidden';
  if (!denied || !capability) return null;
  return {
    capability,
    title: t('error.capabilityDenied.title', { capability }),
    body: t('error.capabilityDenied.body', { capability }),
  };
}

/** The same classifier for a thrown transport error (`NiniApiError` or shape-only). */
export function permissionDeniedFromError(error: unknown): PermissionDeniedCopy | null {
  if (!error || typeof error !== 'object') return null;
  const record = error as Record<string, unknown>;
  return capabilityDeniedCopy({
    code: typeof record.code === 'string' ? record.code : undefined,
    status: typeof record.status === 'number' ? record.status : undefined,
    capability: typeof record.capability === 'string' ? record.capability : undefined,
    body: record.body,
  });
}

/** A prompt refused because the previous turn is still running (`409`). */
export interface BusyPromptCopy extends ErrorCopy {
  /** Whole seconds the previous turn has been running. */
  seconds: number;
  /**
   * The body reported no live turn (`running_ms` missing or `0`): a status row
   * nobody reset. The client may call `force-idle` and retry once.
   */
  stale: boolean;
}

/**
 * Classify a `409 session_busy` refusal.
 *
 * The old client printed `发送失败：oc_ses_…（HTTP 409）` because the body's
 * message *was* the session id. The service now sends
 * `{code:"session_busy", message, running_ms}`; this turns that into copy the
 * user can act on. Returns `null` for anything else, so callers keep their
 * existing error path.
 */
export function promptBusyCopy(body: unknown, code?: string): BusyPromptCopy | null {
  const record =
    body && typeof body === 'object'
      ? (body as Record<string, unknown>)
      : ({} as Record<string, unknown>);
  const rawCode = code ?? (typeof record.code === 'string' ? (record.code as string) : undefined);
  if (rawCode !== 'session_busy') return null;
  const raw =
    typeof record.running_ms === 'number'
      ? record.running_ms
      : typeof record.runningMs === 'number'
        ? record.runningMs
        : 0;
  const runningMs = Number.isFinite(raw) ? Math.max(0, raw as number) : 0;
  const seconds = Math.round(runningMs / 1000);
  return {
    seconds,
    stale: runningMs <= 0,
    title: t('error.sessionBusy.title'),
    body: t('error.sessionBusy.body', { seconds }),
  };
}

/** A provider refusal because the chosen model cannot read the attached image. */
export interface ImageUnsupportedCopy extends ErrorCopy {
  /** `provider · model` when the failure named them; never the raw JSON. */
  scope?: string;
}

/** Raw fields a provider failure can hide the reason in. */
export interface ImageErrorInput {
  /** Stable error code from the event / HTTP status (`http_400`, …). */
  code?: string;
  message?: string;
  detail?: string;
  /** Parsed body (object or raw text) as delivered by the service. */
  body?: unknown;
  provider?: string;
  model?: string;
}

/**
 * Vision-capability refusals, as the gateways actually word them.
 *
 * Seen in practice: `Unsupported Image` (gateway) and DeepSeek-style
 * `400 invalid_parameter_error: The current model only supports text modality
 * and does not support image input.` The wording is vendor-specific, so the
 * match is on the *statement* — "cannot do images" — anywhere in the failure,
 * case-insensitively, including when the phrase sits inside a large JSON body.
 */
const IMAGE_UNSUPPORTED_RE =
  /does\s*n[o']?t\s+support\s+(?:image|vision)|only\s+supports?\s+text\s+modality|unsupported\s+image|image[\s_-]*input|不支持(?:图片|图像|视觉)/i;

function failureText(input: ImageErrorInput): string {
  const body =
    input.body == null
      ? ''
      : typeof input.body === 'string'
        ? input.body
        : (() => {
            try {
              return JSON.stringify(input.body);
            } catch {
              return String(input.body);
            }
          })();
  return [input.code, input.message, input.detail, body]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .join('\n');
}

/**
 * Recognise "this model cannot take image input" and turn it into copy the user
 * can act on (switch model / remove the image).
 *
 * Returns `null` for every other failure so callers keep their generic path —
 * the console never *predicts* missing vision support, it only reacts to a
 * provider that actually refused the image.
 */
export function imageUnsupportedCopy(input: ImageErrorInput): ImageUnsupportedCopy | null {
  if (!IMAGE_UNSUPPORTED_RE.test(failureText(input))) return null;
  const provider = input.provider?.trim();
  const model = input.model?.trim();
  const scope =
    provider && model
      ? t('error.providerModel', { provider, model })
      : (model ?? provider ?? undefined) || undefined;
  return {
    title: t('error.imageUnsupported.title'),
    body: t('error.imageUnsupported.body'),
    scope,
  };
}

/**
 * Classify a connect/bootstrap failure into the copy table's `error.*` entries.
 *
 * The store keeps the raw message for diagnosis; the copy table needs the
 * *kind* of failure (a rotated token is a different instruction from a refused
 * port). Known `code`s win; otherwise the message is matched, which keeps older
 * services — and the SDK's own relay codes — working.
 */
export function connectErrorCopy(message: string, code?: string): ErrorCopy {
  const text = `${code ?? ''} ${message}`.toLowerCase();
  if (code === 'invalid_code' || /invalid_code|配对码|pairing code/.test(text)) {
    return { title: t('error.invalidCode.title'), body: t('error.invalidCode.body') };
  }
  if (code === 'invalid_token' || /invalid_token|重连令牌|client token/.test(text)) {
    return { title: t('error.invalidToken.title'), body: t('error.invalidToken.body') };
  }
  if (code === 'unauthorized' || code === 'http_401' || /\b401\b|unauthorized/.test(text)) {
    return { title: t('error.unauthorized.title'), body: t('error.unauthorized.body') };
  }
  if (code === 'rate_limited' || /\b429\b|rate limit/.test(text)) {
    return { title: t('error.rateLimited.title'), body: t('error.rateLimited.body') };
  }
  if (code === 'machine_offline' || /relay|machine_offline/.test(text)) {
    return { title: t('error.relayOffline.title'), body: t('error.relayOffline.body') };
  }
  return { title: t('error.connect.title'), body: t('error.connect.body') };
}
