/**
 * T730 — the two places a local copy says so, as dumb components.
 *
 * Both take the row and ask `../lib/localStateUi` for the words; neither reads
 * the store, so `apps/web/scripts/local-state-ui.test.mjs` can render them with
 * `react-dom/server` and assert what the user would actually see. The rule they
 * encode (ADR §8.1): a badge **only** for `local_state === 'replicas'`, and the
 * truncated half **only** when the stored body also says it stops short.
 */

import { replicaBadgeCopy, replicaNoticeCopy } from '../lib/localStateUi';
import type { Session } from '../lib/types';

/** The sidebar pill (goes in the row's meta line — never inside the title). */
export function SessionReplicaBadge({ session }: { session: Session }) {
  const copy = replicaBadgeCopy(session);
  if (!copy) return null;
  return (
    <span
      className="session-replica"
      data-testid="session-replica-badge"
      // The tooltip is the requirement: 「这是本机副本，可能不是最新」.
      title={copy.title}
      aria-label={copy.title}
    >
      {copy.label}
    </span>
  );
}

/**
 * The conversation page's status bar, rendered right under the header.
 *
 * A `role="status"` region (not `alert`): nothing failed — the copy is simply
 * older than the authority, and it is announced to a screen reader once.
 */
export function ChatReplicaNotice({ session }: { session: Session }) {
  const copy = replicaNoticeCopy(session);
  if (!copy) return null;
  return (
    <div className="chat-copy-notice" data-testid="chat-replica-banner" role="status">
      <span className="chat-copy-badge">{copy.title}</span>
      {copy.truncated && (
        <span className="chat-copy-detail" data-testid="chat-replica-truncated">
          {copy.truncated}
        </span>
      )}
    </div>
  );
}
