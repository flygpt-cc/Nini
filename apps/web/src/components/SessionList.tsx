import clsx from 'clsx';
import { useMemo, useState } from 'react';

import { timeAgo } from '../lib/format';
import type { Session } from '../lib/types';
import { useStore } from '../store/useStore';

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

  return (
    <div className="session-list">
      <div className="session-list-head">
        <span>会话</span>
        <span className="spacer" />
        <button
          type="button"
          className="icon-btn"
          title="新建会话"
          disabled={!connected}
          onClick={() => setCreating((value) => !value)}
        >
          +
        </button>
        {onClose && (
          <button
            type="button"
            className="icon-btn session-drawer-close"
            title="收起会话列表"
            aria-label="收起会话列表"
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
            placeholder="会话标题（可留空）"
            onChange={(event) => setTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void create();
              if (event.key === 'Escape') setCreating(false);
            }}
          />
          <button type="button" className="btn small primary" onClick={() => void create()}>
            创建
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
              title="删除会话"
              onClick={() => {
                if (window.confirm(`删除会话「${session.title}」？`))
                  void deleteSession(session.id);
              }}
            >
              ×
            </button>
          </li>
        ))}
        {sorted.length === 0 && <li className="muted small empty-hint">暂无会话</li>}
        {hasMore && (
          <li className="session-more">
            <button
              type="button"
              className="btn small ghost"
              disabled={loadingMore}
              onClick={() => void loadMoreSessions()}
              data-testid="session-more"
            >
              {loadingMore ? '加载中…' : '加载更多'}
            </button>
          </li>
        )}
      </ul>
    </div>
  );
}
