import clsx from 'clsx';
import { useCallback, useMemo, useRef, useState } from 'react';

import { timeAgo } from '../lib/format';
import { t } from '../lib/i18n';
import type { Session } from '../lib/types';
import { useStore } from '../store/useStore';
import { SessionDeleteDialog } from './SessionDeleteDialog';

export function SessionList({
  onPick,
  onClose,
}: {
  /** Called after a session is selected (the phone drawer closes itself). */
  onPick?: () => void;
  /** Drawer-only close affordance; omitted on the desktop sidebar. */
  onClose?: () => void;
}) {
  const sessions = useStore((state) => state.sessions);
  const order = useStore((state) => state.sessionOrder);
  const activeId = useStore((state) => state.activeSessionId);
  const selectSession = useStore((state) => state.selectSession);
  const newSession = useStore((state) => state.newSession);
  const deleteSession = useStore((state) => state.deleteSession);
  const loadMoreSessions = useStore((state) => state.loadMoreSessions);
  const hasMore = useStore((state) => state.sessionHasMore);
  const loadingMore = useStore((state) => state.loadingMoreSessions);
  const connected = useStore((state) => state.status === 'connected');

  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState('');
  /** The row awaiting the second confirmation (the dialog is the only way in). */
  const [pending, setPending] = useState<Session | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  /** Element that opened the dialog; focus goes back there on cancel. */
  const triggerRef = useRef<HTMLElement | null>(null);

  const sorted = useMemo(
    () =>
      order
        .map((id) => sessions[id])
        .filter((session): session is Session => Boolean(session))
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at)),
    [order, sessions],
  );

  const create = async () => {
    await newSession(title);
    setTitle('');
    setCreating(false);
  };

  const openDelete = (session: Session, trigger: HTMLElement) => {
    triggerRef.current = trigger;
    setDeleteError(null);
    setDeleting(false);
    setPending(session);
  };

  const closeDelete = useCallback(() => {
    setPending(null);
    setDeleteError(null);
    setDeleting(false);
    const trigger = triggerRef.current;
    triggerRef.current = null;
    // The row may be gone after a successful delete; only refocus a live node.
    if (trigger && document.body.contains(trigger)) trigger.focus();
  }, []);

  const confirmDelete = async () => {
    if (!pending || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    const outcome = await deleteSession(pending.id);
    if (outcome.ok) {
      closeDelete();
      return;
    }
    // Keep the dialog open with a readable line; nothing was deleted.
    setDeleting(false);
    setDeleteError(
      t('session.deleteFailed', { message: outcome.message ?? outcome.code ?? '' }),
    );
  };

  return (
    <div className="session-list">
      <div className="session-list-head">
        <span>{t('session.title')}</span>
        <span className="spacer" />
        <button
          type="button"
          className="icon-btn"
          title={t('action.newSession')}
          disabled={!connected}
          onClick={() => setCreating((value) => !value)}
        >
          +
        </button>
        {onClose && (
          <button
            type="button"
            className="icon-btn session-drawer-close"
            title={t('session.collapse')}
            aria-label={t('session.collapse')}
            onClick={onClose}
          >
            ×
          </button>
        )}
      </div>

      {creating && (
        <div className="session-create">
          <input
            autoFocus
            value={title}
            placeholder={t('session.newTitle')}
            onChange={(event) => setTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void create();
              if (event.key === 'Escape') setCreating(false);
            }}
          />
          <button type="button" className="btn small primary" onClick={() => void create()}>
            {t('action.create')}
          </button>
        </div>
      )}

      <ul
        className="session-items"
        onScroll={(event) => {
          const element = event.currentTarget;
          // Only a user scroll at the bottom pulls the next page; nothing
          // loads ahead of time.
          if (!hasMore || loadingMore) return;
          if (element.scrollTop + element.clientHeight >= element.scrollHeight - 24) {
            void loadMoreSessions();
          }
        }}
      >
        {sorted.map((session) => (
          <li key={session.id}>
            <button
              type="button"
              className={clsx('session-item', session.id === activeId && 'is-active')}
              onClick={() => {
                void selectSession(session.id);
                onPick?.();
              }}
            >
              <span className={clsx('dot', `dot-${session.status}`)} aria-hidden="true" />
              <span className="session-text">
                <span className="session-title">{session.title}</span>
                <span className="session-meta">{timeAgo(session.updated_at)}</span>
              </span>
            </button>
            <button
              type="button"
              className="session-delete"
              title={t('session.delete')}
              aria-label={t('session.deleteAria', { title: session.title })}
              data-testid={`session-delete-${session.id}`}
              onClick={(event) => openDelete(session, event.currentTarget)}
            >
              <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
                <path
                  d="M6.2 2.2h3.6M2.8 4.4h10.4M4.3 4.4l.6 8.2a1.2 1.2 0 0 0 1.2 1.1h3.8a1.2 1.2 0 0 0 1.2-1.1l.6-8.2M6.6 6.8v4.2M9.4 6.8v4.2"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          </li>
        ))}
        {sorted.length === 0 && (
          <li className="muted small empty-hint">{t('empty.sessions.title')}</li>
        )}
        {hasMore && (
          <li className="session-more">
            <button
              type="button"
              className="btn small ghost"
              disabled={loadingMore}
              onClick={() => void loadMoreSessions()}
              data-testid="session-more"
            >
              {loadingMore ? t('common.loading') : t('session.loadMore')}
            </button>
          </li>
        )}
      </ul>

      {pending && (
        <SessionDeleteDialog
          session={pending}
          deleting={deleting}
          error={deleteError}
          onCancel={closeDelete}
          onConfirm={() => void confirmDelete()}
        />
      )}
    </div>
  );
}
