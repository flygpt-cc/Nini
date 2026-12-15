/**
 * T1147 — the console-side notice for `503 store_busy` (contract §52).
 *
 * The SDK retries `store_busy` twice at `retry_after_ms` and reports each
 * attempt through the shared hooks; this component never stays silent:
 *   · retrying → 「正在重试（第 1 次）」 (role=status);
 *   · exhausted → readable copy + 「稍等 N 秒」 + 「重试」 button (role=alert).
 */

import { t } from '../lib/i18n';
import { storeBusyFailureText, storeBusyRetryingText } from '../lib/storeBusy';
import { useStore } from '../store/useStore';

export function StoreBusyNotice() {
  const busy = useStore((state) => state.storeBusy);
  if (!busy) return null;
  if (busy.phase === 'retrying') {
    return (
      <div
        className="store-busy-notice"
        role="status"
        aria-live="polite"
        data-testid="store-busy-retrying"
      >
        {storeBusyRetryingText(busy)}
      </div>
    );
  }
  // T1147 — the button replays the SDK's own `retry` closure (same request,
  // same retry policy); it is not a guessed endpoint or a page reload.
  const retry = busy.retry;
  return (
    <div className="store-busy-notice is-failed" role="alert" data-testid="store-busy-failed">
      <span className="store-busy-text">{storeBusyFailureText(busy)}</span>
      {retry ? (
        <button
          type="button"
          className="btn small"
          data-testid="store-busy-retry"
          onClick={() => {
            void retry();
          }}
        >
          {t('action.retry')}
        </button>
      ) : null}
    </div>
  );
}
