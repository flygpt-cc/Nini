import { useEffect, useRef, useState } from 'react';

import { t } from '../lib/i18n';
import { canSubmitSessionTitle, normalizeSessionTitle } from '../lib/sessionRename';

/**
 * Rename dialog (contract §35) — `PATCH /api/sessions/{id}` with `{title}`.
 *
 * A dialog rather than `window.prompt` because the console must be able to:
 *  - keep 保存 **disabled** while the field trims to an empty title (§35: a
 *    title is 1..200 characters after `strip()`), so Enter cannot blank a name;
 *  - say what a rename does *not* do (no reorder, no reset, no abort);
 *  - render a failure in place, with the old title still on the row.
 *
 * Keyboard contract mirrors `SessionDeleteDialog`: Esc closes, a backdrop click
 * closes, Enter submits, and the input is focused with its text selected so a
 * typed replacement is one keystroke away.
 */
export function SessionRenameDialog({
  session,
  saving,
  error,
  onCancel,
  onConfirm,
}: {
  session: { id: string; title: string };
  saving: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: (title: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(session.title ?? '');
  const canSave = canSubmitSessionTitle(value);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, []);

  const submit = () => {
    if (saving) return;
    const clean = normalizeSessionTitle(value);
    if (clean === null) return;
    onConfirm(clean);
  };

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (saving) return;
        onCancel();
      }}
    >
      <div
        className="modal session-rename-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="session-rename-title"
        data-testid="session-rename-dialog"
        onKeyDown={(event) => {
          // Esc is owned here so the drawer's own handler cannot close it first.
          if (event.key === 'Escape' && !saving) {
            event.stopPropagation();
            onCancel();
          }
        }}
      >
        <div className="modal-eyebrow">{t('session.renameTitle')}</div>
        <h2 id="session-rename-title">{session.title || session.id}</h2>
        <label className="session-rename-label" htmlFor="session-rename-input">
          {t('session.renameLabel')}
        </label>
        <input
          ref={inputRef}
          id="session-rename-input"
          className="session-rename-input"
          data-testid="session-rename-input"
          value={value}
          maxLength={200}
          disabled={saving}
          placeholder={t('session.renamePlaceholder')}
          aria-invalid={canSave ? undefined : true}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              submit();
            }
          }}
        />
        {!canSave && (
          <p className="session-rename-hint" data-testid="session-rename-empty">
            {t('session.renameEmpty')}
          </p>
        )}
        <p className="session-rename-hint muted">{t('session.renameHint')}</p>
        {error && (
          <p className="session-delete-error" role="alert" data-testid="session-rename-error">
            {error}
          </p>
        )}

        <div className="modal-actions">
          <button
            type="button"
            className="btn ghost"
            disabled={saving}
            onClick={onCancel}
            data-testid="session-rename-cancel"
          >
            {t('action.cancel')}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={!canSave || saving}
            aria-busy={saving}
            onClick={submit}
            data-testid="session-rename-confirm"
          >
            {saving && <span className="btn-spinner" aria-hidden="true" />}
            {saving ? t('session.renameSaving') : t('session.renameSave')}
          </button>
        </div>
      </div>
    </div>
  );
}
