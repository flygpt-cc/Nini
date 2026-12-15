/**
 * T1147 — copy for the shared `store_busy` retry notice.
 *
 * The retry policy itself lives once in `@nini/sdk-ts` (`store-busy.ts`); this
 * file only turns the notice state into the console's two localized lines.
 */

import { retryAfterSeconds, type StoreBusyNoticeState } from '@nini/sdk-ts';

import { t } from './i18n';

/** 「正在重试（第 N 次）」 — shown while the SDK waits `retry_after_ms`. */
export function storeBusyRetryingText(state: Pick<StoreBusyNoticeState, 'attempt'>): string {
  return t('storeBusy.retrying', { n: state.attempt });
}

/**
 * The readable failure after the retry budget is spent: the existing §52
 * title/body plus the server's wait in plain words （「稍等 1 秒」）.
 */
export function storeBusyFailureText(state: Pick<StoreBusyNoticeState, 'retryAfterMs'>): string {
  return `${t('error.storeBusy.title')} · ${t('error.storeBusy.body')} ${t('storeBusy.wait', {
    seconds: retryAfterSeconds(state.retryAfterMs),
  })}`;
}

export { retryAfterSeconds };
