import { useCallback, useEffect, useRef } from 'react';

import { t } from '../lib/i18n';
import { sessionDeleteCopy, type SessionDeleteTarget } from '../lib/sessionDelete';

/** Elements the focus trap cycles through. */
const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Second confirmation for a permanent session delete.
 *
 * A `window.confirm` was too easy to dismiss and said nothing about what is
 * destroyed. This dialog spells out the loss, warns about a running turn, and
 * keeps 「取消」 as the default focus so Enter never destroys a conversation.
 *
 * Keyboard / pointer contract:
 *  - Esc closes (ignored while the request is in flight);
 *  - a click on the backdrop closes, a click inside does not;
 *  - Tab / Shift+Tab are trapped inside the dialog;
 *  - 「永久删除」 disables itself and shows a spinner while deleting, and a
 *    failure is rendered in place (the dialog stays open with the error).
 */
export function SessionDeleteDialog({
  session,
  deleting,
  error,
  onCancel,
  onConfirm,
}: {
  session: SessionDeleteTarget;
  deleting: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const copy = sessionDeleteCopy(session);

  // Default focus: the safe action. A stray Enter keeps the session.
  useEffect(() => {
    cancelRef.current?.focus();
  }, []);

  const onKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (deleting) return;
        event.preventDefault();
        onCancel();
        return;
      }
      if (event.key !== 'Tab') return;
      const root = dialogRef.current;
      if (!root) return;
      const focusable = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (element) => element.offsetParent !== null || element === document.activeElement,
      );
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (event.shiftKey && (active === first || !root.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    },
    [deleting, onCancel],
  );

  useEffect(() => {
    // Capture phase: the drawer / console may also listen for Esc.
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onKeyDown]);

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (deleting) return;
        onCancel();
      }}
    >
      <div
        ref={dialogRef}
        className="modal session-delete-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="session-delete-title"
        aria-describedby="session-delete-desc"
        data-testid="session-delete-dialog"
      >
        <div className="modal-eyebrow modal-eyebrow-danger">{t('session.deleteEyebrow')}</div>
        <h2 id="session-delete-title">{copy.title}</h2>
        <p id="session-delete-desc" className="session-delete-body">
          {copy.body}
        </p>
        {copy.running && (
          <p className="session-delete-warning" role="alert" data-testid="session-delete-running">
            <span aria-hidden="true">⚠</span> {copy.running}
          </p>
        )}
        {error && (
          <p className="session-delete-error" role="alert" data-testid="session-delete-error">
            {error}
          </p>
        )}

        <div className="modal-actions">
          <button
            ref={cancelRef}
            type="button"
            className="btn ghost"
            disabled={deleting}
            onClick={onCancel}
            data-testid="session-delete-cancel"
          >
            {t('action.cancel')}
          </button>
          <button
            type="button"
            className="btn danger-solid"
            disabled={deleting}
            aria-busy={deleting}
            onClick={onConfirm}
            data-testid="session-delete-confirm"
          >
            {deleting && <span className="btn-spinner" aria-hidden="true" />}
            {deleting ? t('session.deleteDeleting') : t('session.deleteDanger')}
          </button>
        </div>
      </div>
    </div>
  );
}
