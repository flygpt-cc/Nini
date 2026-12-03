import { t } from './i18n';

export interface ErrorCopy {
  /** Headline (`error.*.title`). */
  title: string;
  /** What to do about it (`error.*.body`). */
  body: string;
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
