import { t } from '../lib/i18n';
import type { EchoNoticeKey } from '../lib/echoNotice';
import { useLang } from '../lib/useLang';

/**
 * T1284 — the Web counterpart of the App's `chat-echo-notice` (T826).
 *
 * Presentational: `ChatView` decides the key (`echoNoticeKey`), this renders
 * the one quiet line above the composer. `useLang()` keeps a language switch
 * live even though the text is not inside the composer.
 */
export function EchoNotice({ notice }: { notice: EchoNoticeKey | null }) {
  useLang();
  if (!notice) return null;
  return (
    <div className="chat-echo-notice" data-testid="chat-echo-notice" role="status">
      {t(notice)}
    </div>
  );
}
