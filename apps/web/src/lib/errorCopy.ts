import { t } from './i18n';

export interface ErrorCopy {
  /** Headline (`error.*.title`). */
  title: string;
  /** What to do about it (`error.*.body`). */
  body: string;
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
