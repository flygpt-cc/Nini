/**
 * The one copy affordance both surfaces use (a message row and a code block).
 *
 * Channelling both through `copyWithFeedback` keeps the semantics identical:
 * clipboard → `execCommand` ladder, success toast `已复制 · N 字`, failure
 * toast `复制失败…` (never a silent no-op). The button is `aria-label`ed with
 * the block it copies, because the visible text is just 「复制」.
 */

import clsx from 'clsx';

import { copyWithFeedback } from '../lib/clipboard';
import { t } from '../lib/i18n';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';

export function CopyButton({
  text,
  className,
  code = false,
}: {
  /** Already-trimmed source text (`messageCopyAction` / `codeCopyText`). */
  text: string;
  className?: string;
  /** Code blocks get their own aria label. */
  code?: boolean;
}) {
  // Copy: resubscribe so a language flip re-renders the label/aria.
  useLang();
  const notify = useStore((state) => state.notify);
  const label = t(code ? 'chat.copy.codeAria' : 'chat.copy.aria');
  return (
    <button
      type="button"
      className={clsx('copy-btn', className)}
      aria-label={label}
      title={label}
      data-copy={code ? 'code' : 'message'}
      onClick={(event) => {
        // A message copy lives in the header of a row that may itself be inside
        // a clickable container (`<details>` summary, lightbox trigger): never
        // let the copy bubble into a fold/expand.
        event.stopPropagation();
        void copyWithFeedback(text).then((toast) => notify(toast.text, toast.kind));
      }}
    >
      {/* The 44×44 hit box is the <button>; the 38×19 pill is this span, so the
       * touch target can grow without the visible chip growing with it. */}
      <span className="copy-btn-visual">{t('action.copy')}</span>
    </button>
  );
}
