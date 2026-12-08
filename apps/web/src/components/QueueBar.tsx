/**
 * The prompt queue strip (contract §28).
 *
 * Shown directly above the composer whenever the open session has prompts
 * waiting behind a running turn. It is a *compact* list: at most three rows are
 * visible and the rest scroll, so a full FIFO never eats the transcript.
 *
 * Every action here is an optimistic server round-trip that the service
 * broadcasts back as `queue.reordered` / `queue.cleared`; the reducer already
 * listens, so this component only fires the call and lets the store re-render.
 */

import { t } from '../lib/i18n';
import { truncateQueueText } from '../lib/queue';
import type { QueueItem } from '../lib/types';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';

const EMPTY: QueueItem[] = [];

export function QueueBar() {
  const sessionId = useStore((state) => state.activeSessionId);
  const items = useStore((state) =>
    state.activeSessionId ? (state.queues[state.activeSessionId] ?? EMPTY) : EMPTY,
  );
  const promoteQueueItem = useStore((state) => state.promoteQueueItem);
  const removeQueueItem = useStore((state) => state.removeQueueItem);
  // Language is an external store: subscribe so the copy flips in place.
  useLang();

  if (!sessionId || items.length === 0) return null;
  const title = t('queue.title', { n: items.length });

  return (
    <section className="queue-bar" data-queue-count={items.length} aria-label={title}>
      <div className="queue-bar-head">
        <span className="queue-bar-title">{title}</span>
      </div>
      <ul className="queue-list">
        {items.map((item) => {
          const preview = truncateQueueText(item.text);
          return (
            <li
              key={item.queue_id}
              className="queue-row"
              data-queue-id={item.queue_id}
              data-position={item.position}
            >
              <span className="queue-pos" aria-hidden="true">
                #{item.position}
              </span>
              <span className="queue-text" title={item.text}>
                {preview}
              </span>
              {item.position <= 1 ? (
                // Already first: there is nothing to promote, so this is a
                // *label*, not a disabled button — a greyed-out control still
                // reads as "clickable, maybe I should try again".
                <span className="queue-at-head" data-queue-head="1">
                  {t('queue.atHead')}
                </span>
              ) : (
                <button
                  type="button"
                  className="queue-btn queue-promote"
                  title={t('queue.promote')}
                  onClick={() => void promoteQueueItem(sessionId, item.queue_id)}
                >
                  {t('queue.promote')}
                </button>
              )}
              <button
                type="button"
                className="queue-btn queue-remove"
                aria-label={t('queue.removeAria', { text: preview })}
                onClick={() => void removeQueueItem(sessionId, item.queue_id)}
              >
                {t('queue.remove')}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
