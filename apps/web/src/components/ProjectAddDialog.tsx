/**
 * 「新建项目」 弹窗 — `POST /api/workspaces` from the switcher.
 *
 * Only reachable when `/api/info.capabilities` carries `workspaces` (each entry
 * is gated by `canAddProject` at its caller: the sidebar's filter row and the
 * composer's context bar); the wire call, the list refresh and the
 * auto-selection live in `useStore().addProject`, this file only owns the form
 * and the keyboard:
 *
 *  - **Esc** closes (ignored while the request is in flight);
 *  - **Tab / Shift+Tab** cycle inside the dialog (a modal must not leak focus);
 *  - **Enter** submits unless focus is on a button (those own Enter).
 *
 * A refusal never closes the dialog: `403 local_only` (a relay/worker peer)
 * says *why* in its own sentence, the daemon's 4xx message (path missing, `/`
 * too broad) is shown verbatim, and the input is marked when editing it is the
 * fix. Success reports `onAdded(id)` (when a caller asked for it) and closes;
 * the store has already toasted 「已添加项目 {name}」 after re-reading
 * `GET /api/projects` and (unless `keepScope`) selecting the new row.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { FolderPicker } from './FolderPicker';
import { t } from '../lib/i18n';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function ProjectAddDialog({
  onClose,
  onAdded,
  keepScope = false,
}: {
  /** Close (cancel, or after a success). Focus restoration is the caller's job. */
  onClose: () => void;
  /**
   * Success only, called **before** `onClose`: the id of the row that is now in
   * `projects` (`''` when the refreshed list could not be matched). Callers that
   * want to react — e.g. the composer's context bar re-opens its picker so the
   * new project can be clicked right away — pass it; omitting it keeps the old
   * close-only behaviour, untouched for every existing caller.
   */
  onAdded?: (id: string) => void;
  /**
   * Register **without** re-scoping the session list (`addProject({select:false})`).
   * The composer sets it: the dialog is opened from an open conversation, and a
   * brand-new project has no sessions, so selecting it would close that very
   * conversation. Default `false` = the sidebar's behaviour, unchanged.
   */
  keepScope?: boolean;
}) {
  const addProject = useStore((state) => state.addProject);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const pathRef = useRef<HTMLInputElement | null>(null);
  const [path, setPath] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [field, setField] = useState<'path' | null>(null);
  const [picking, setPicking] = useState(false);
  // Labels and placeholders are copy: a language switch must re-render them.
  useLang();

  // Focus the path on mount and hand it back to the switcher on cancel (the
  // caller's job — it owns the trigger).
  useEffect(() => {
    pathRef.current?.focus();
  }, []);

  const submit = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    setField(null);
    const outcome = await addProject({ path, name, select: !keepScope });
    setBusy(false);
    if (outcome.ok) {
      // Report first: a caller that re-opens a picker must see the new row, and
      // `onClose` (below) may reset the very state it just set.
      onAdded?.(outcome.project?.id ?? '');
      onClose();
      return;
    }
    // A refusal keeps the dialog open with the reason; an aborted request (the
    // connection dropped) says nothing — the store's own banner covers it.
    if (outcome.error) {
      setError(outcome.error);
      setField(outcome.field ?? null);
      if (outcome.field === 'path') pathRef.current?.focus();
    }
  }, [addProject, busy, keepScope, name, onAdded, onClose, path]);

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      if (busy) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === 'Enter') {
      const target = event.target as HTMLElement | null;
      if (busy || target?.tagName === 'BUTTON') return;
      event.preventDefault();
      void submit();
      return;
    }
    if (event.key !== 'Tab') return;
    const root = rootRef.current;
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
  };

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => event.target === event.currentTarget && !busy && onClose()}
    >
      <div
        ref={rootRef}
        className="modal project-add-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t('project.add.title')}
        data-testid="project-add-dialog"
        onKeyDown={onKeyDown}
      >
        <h2>{t('project.add.title')}</h2>
        <form
          className="project-add-form"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <label className="modal-label" htmlFor="project-add-path">
            {t('project.add.pathLabel')}
          </label>
          <div className="project-add-path-row">
            <input
              id="project-add-path"
              ref={pathRef}
              className={field === 'path' ? 'project-add-input is-invalid' : 'project-add-input'}
              type="text"
              value={path}
              placeholder={t('project.add.pathPlaceholder')}
              spellCheck={false}
              autoComplete="off"
              disabled={busy}
              aria-invalid={field === 'path' || undefined}
              aria-describedby="project-add-path-hint"
              data-testid="project-add-path"
              onChange={(event) => setPath(event.target.value)}
            />
            <button
              type="button"
              className="btn small ghost project-add-browse"
              data-testid="project-add-browse"
              disabled={busy}
              onClick={() => setPicking(true)}
            >
              {t('project.add.browse')}
            </button>
          </div>
          <p className="modal-hint" id="project-add-path-hint">
            {t('project.add.pathHint')}
          </p>

          <label className="modal-label" htmlFor="project-add-name">
            {t('project.add.nameLabel')}
          </label>
          <input
            id="project-add-name"
            className="project-add-input"
            type="text"
            value={name}
            placeholder={t('project.add.namePlaceholder')}
            disabled={busy}
            data-testid="project-add-name"
            onChange={(event) => setName(event.target.value)}
          />

          {error && (
            <p className="project-add-error" role="alert" data-testid="project-add-error">
              {error}
            </p>
          )}

          <div className="modal-actions">
            <button
              type="button"
              className="btn"
              data-testid="project-add-cancel"
              disabled={busy}
              onClick={onClose}
            >
              {t('action.cancel')}
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              data-testid="project-add-submit"
              disabled={busy}
            >
              {busy ? t('project.add.submitting') : t('project.add.submit')}
            </button>
          </div>
        </form>
        {picking && (
          <FolderPicker
            initial={path}
            onPick={(picked) => {
              setPath(picked);
              setPicking(false);
              pathRef.current?.focus();
            }}
            onClose={() => {
              setPicking(false);
              pathRef.current?.focus();
            }}
          />
        )}
      </div>
    </div>
  );
}
