/**
 * 收藏 window: the turns the user kept, each exportable as Markdown.
 *
 * 用户要求（2026-12-09）：「每个回合会话文本结果的收藏和 md 下载」；2026-12-12
 * （T711）起列表改由守护进程持有（`/api/favorites`，契约 §38），同一个 daemon 的
 * 浏览器与 App 共享一份，另一端的写入由 `favorites.changed` 实时推过来。没有
 * 该能力位的老 daemon 仍读本地 `localStorage` —— 这里只消费 `state.favorites`，
 * 两种来源对它是透明的；`localStorage` 退化为离线可读的缓存。
 */

import { useEffect } from 'react';

import { FAVORITES_LIMIT } from '../lib/favorites';
import { favoriteLimitHintDue } from '../lib/favoritesApi';
import { t } from '../lib/i18n';
import { downloadTurn, stamp } from '../lib/messageExport';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';

export function FavoritesWindow() {
  useLang();
  const open = useStore((state) => state.favoritesOpen);
  const favorites = useStore((state) => state.favorites);
  const setOpen = useStore((state) => state.setFavoritesOpen);
  const remove = useStore((state) => state.removeFavorite);
  const revealMessage = useStore((state) => state.revealMessage);
  const notify = useStore((state) => state.notify);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, setOpen]);

  if (!open) return null;

  /** Clicking a favorite jumps to the turn; the action buttons opt out. */
  const jump = (item: (typeof favorites)[number]) => {
    if (!item.sessionId) {
      notify(t('favorites.sessionGone'), 'error');
      return;
    }
    void revealMessage(item.sessionId, item.id);
  };

  const download = (item: (typeof favorites)[number]) => {
    const ok = downloadTurn({
      text: item.text,
      role: item.role,
      model: item.model,
      createdAt: item.at,
      title: item.sessionTitle,
      sessionId: item.sessionId,
    });
    notify(t(ok ? 'favorites.downloaded' : 'favorites.downloadFailed'), ok ? 'success' : 'error');
  };

  return (
    <div
      className="modal-backdrop favorites-backdrop"
      role="presentation"
      onMouseDown={(event) => event.target === event.currentTarget && setOpen(false)}
    >
      <div
        className="modal favorites-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t('favorites.title')}
        data-testid="favorites-window"
      >
        <header className="favorites-head">
          <h2>{t('favorites.title')}</h2>
          <span className="muted small">
            {t('favorites.count', { n: favorites.length, max: FAVORITES_LIMIT })}
          </span>
          <button
            type="button"
            className="icon-btn"
            onClick={() => setOpen(false)}
            aria-label={t('action.close')}
          >
            ×
          </button>
        </header>
        {favoriteLimitHintDue(favorites) && (
          // 契约 §38.6：第 201 条会**静默**淘汰最旧一条，所以提示放在这里，
          // 而不是让用户事后发现少了一条。
          <p className="muted small favorites-limit" data-testid="favorites-limit-hint">
            {t('favorites.limitHint', { max: FAVORITES_LIMIT })}
          </p>
        )}
        {favorites.length === 0 ? (
          <p className="muted small favorites-empty">{t('favorites.empty')}</p>
        ) : (
          <ul className="favorites-list">
            {favorites.map((item) => (
              <li
                key={item.id}
                data-testid="favorite-item"
                className="favorites-item"
                role="button"
                tabIndex={0}
                title={t('favorites.jump')}
                onClick={() => jump(item)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    jump(item);
                  }
                }}
              >
                <div className="favorites-item-head">
                  <span className="favorites-title" title={item.sessionTitle ?? undefined}>
                    {item.sessionTitle || item.sessionId || item.id}
                  </span>
                  <span className="muted small">{stamp(item.at)}</span>
                  {item.model && <span className="muted small">{item.model}</span>}
                  <button
                    type="button"
                    className="btn small ghost"
                    onClick={(event) => {
                      event.stopPropagation();
                      download(item);
                    }}
                    data-testid="favorite-download"
                  >
                    {t('favorites.download')}
                  </button>
                  <button
                    type="button"
                    className="btn small ghost"
                    onClick={(event) => {
                      event.stopPropagation();
                      remove(item.id);
                    }}
                    data-testid="favorite-remove"
                  >
                    {t('favorites.remove')}
                  </button>
                </div>
                <p className="favorites-snippet">{item.text.slice(0, 240)}</p>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
