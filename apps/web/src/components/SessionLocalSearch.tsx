/**
 * T651 — the result block under the sidebar's search box: **local first**.
 *
 * Why a separate component: the search box itself is a filter over the loaded
 * list rows (`SessionList`), and that behaviour must not change. This block is
 * the other half — a message search over the **synced subset** through the local
 * index, with the two disclosures the card requires:
 *
 *   - 「本地已同步 N 个会话」 (T654's `store.localSync.sessions`) so a thin local
 *     result is never read as 「没有这条消息」;
 *   - 「联网搜索全部」 — the service read for everything the local subset does not
 *     have. It is disabled **with a reason** offline, and a failed call prints
 *     the reason instead of vanishing.
 *
 * Nothing here blocks: the index builds in background segments, and the only
 * progress UI is the `索引中 N%` line (`indexingCopy`). There is no spinner and
 * no overlay — the list above stays interactive the whole time.
 */

import { useEffect } from 'react';

import { t } from '../lib/i18n';
import {
  indexingCopy,
  remoteSearchAvailability,
  searchSubsetCopy,
  LOCAL_SEARCH_MIN_CHARS,
} from '../lib/localSearch';
import { useStore } from '../store/useStore';

/** Typing pause before a local query; the index is in-process, so this is small. */
export const LOCAL_SEARCH_DEBOUNCE_MS = 160;

export function SessionLocalSearch({
  query,
  onPick,
}: {
  /** The sidebar search box's current value (same state, one source). */
  query: string;
  /** Focus/close hook shared with a row click (optional). */
  onPick?: () => void;
}) {
  const localSearch = useStore((state) => state.localSearch);
  const localSync = useStore((state) => state.localSync);
  const sessions = useStore((state) => state.sessions);
  const status = useStore((state) => state.status);
  const searchLocal = useStore((state) => state.searchLocal);
  const resetLocalSearch = useStore((state) => state.resetLocalSearch);
  const searchAllRemote = useStore((state) => state.searchAllRemote);
  const refreshLocalIndex = useStore((state) => state.refreshLocalIndex);
  const selectSession = useStore((state) => state.selectSession);

  const text = query.trim();
  const seeded = localSearch !== null;

  // The capability is only known once the layer answered; seed it once (a
  // dependency on the object itself would re-seed on every result page, i.e. a
  // query loop — the boolean is what makes this "only while unknown").
  useEffect(() => {
    if (!seeded) void refreshLocalIndex();
  }, [seeded, refreshLocalIndex]);

  // While a build runs, poll the indicator — a timer, not a paint blocker.
  const building = localSearch?.indexing?.building === true;
  useEffect(() => {
    if (!building) return;
    const timer = setInterval(() => {
      void refreshLocalIndex();
    }, 800);
    return () => clearInterval(timer);
  }, [building, refreshLocalIndex]);

  useEffect(() => {
    if (!text) {
      resetLocalSearch();
      return;
    }
    const timer = setTimeout(() => {
      void searchLocal(text);
    }, LOCAL_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text, searchLocal, resetLocalSearch]);

  // No local layer (kill switch / degraded / IndexedDB-only): no block at all.
  // An empty block would read as 「本地没有匹配」, which is a different claim.
  if (!localSearch || !text) return null;

  const subset = searchSubsetCopy({
    synced: localSync?.sessions ?? 0,
    connected: status === 'connected',
  });
  const remote = remoteSearchAvailability({ connected: status === 'connected' });
  const indexing = indexingCopy(localSearch.indexing);
  const tooShort =
    localSearch.status === 'ok' &&
    localSearch.minChars !== null &&
    localSearch.minChars > 0 &&
    text.length < localSearch.minChars;

  return (
    <section className="session-local-search" data-testid="session-local-search">
      <header className="session-local-search-head">
        <p className="session-local-search-count" data-testid="session-local-search-count">
          {subset.count}
        </p>
        {indexing && (
          // 非阻塞指示：一行字，不遮列表、不居中画转圈。
          <span className="session-local-search-indexing" data-testid="session-local-search-indexing">
            {indexing.text}
          </span>
        )}
      </header>

      <div className="session-local-search-remote">
        <button
          type="button"
          className="btn small ghost"
          data-testid="session-local-search-remote"
          disabled={!remote.enabled || localSearch.remote.status === 'searching'}
          title={remote.reason ?? undefined}
          onClick={() => void searchAllRemote(text)}
        >
          {localSearch.remote.status === 'searching'
            ? t('session.search.allLoading')
            : t('session.search.all')}
        </button>
        {remote.reason !== null && (
          // 禁用必须带原因，不能静默失效。
          <span className="session-local-search-reason" data-testid="session-local-search-remote-reason">
            {remote.reason}
          </span>
        )}
        {localSearch.remote.error !== null && (
          <span className="session-local-search-error" data-testid="session-local-search-remote-error">
            {localSearch.remote.error}
          </span>
        )}
      </div>

      {subset.offline !== null && (
        <p className="session-local-search-offline" data-testid="session-local-search-offline">
          {subset.offline}
        </p>
      )}

      {localSearch.status === 'error' && localSearch.error !== null && (
        <p className="session-local-search-error" data-testid="session-local-search-error">
          {localSearch.error}
        </p>
      )}

      {tooShort && (
        <p className="session-local-search-hint" data-testid="session-local-search-too-short">
          {t('session.search.tooShort', { count: Math.max(localSearch.minChars ?? 0, LOCAL_SEARCH_MIN_CHARS) })}
        </p>
      )}

      {localSearch.degradedScan && (
        <p className="session-local-search-degraded" data-testid="session-local-search-degraded">
          {t('session.search.degraded')}
        </p>
      )}

      {localSearch.groups.length > 0 && (
        <div className="session-local-search-results" data-testid="session-local-search-results">
          <p className="session-local-search-heading">{t('session.search.localHeading')}</p>
          {localSearch.groups.map((group) => (
            <div
              key={group.sessionId}
              className="session-local-hit-group"
              data-testid="session-local-hit-group"
            >
              <button
                type="button"
                className="session-local-hit-session"
                onClick={() => {
                  void selectSession(group.sessionId);
                  onPick?.();
                }}
              >
                {sessions[group.sessionId]?.title ?? group.sessionId}
              </button>
              {group.hits.slice(0, 3).map((hit) => (
                <button
                  key={hit.partId}
                  type="button"
                  className="session-local-hit"
                  data-testid="session-local-hit"
                  onClick={() => {
                    void selectSession(group.sessionId);
                    onPick?.();
                  }}
                >
                  {hit.snippet ?? `…${hit.messageId}`}
                </button>
              ))}
            </div>
          ))}
        </div>
      )}

      {localSearch.remote.items.length > 0 && (
        <div className="session-local-search-remote-results" data-testid="session-local-remote-results">
          {localSearch.remote.items.map((hit) => (
            <button
              key={`${hit.sessionId}:${hit.messageId ?? hit.snippet ?? ''}`}
              type="button"
              className="session-local-hit"
              data-testid="session-local-remote-hit"
              onClick={() => {
                void selectSession(hit.sessionId);
                onPick?.();
              }}
            >
              {hit.snippet ?? sessions[hit.sessionId]?.title ?? hit.sessionId}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
