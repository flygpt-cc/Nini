/**
 * T654 — the one line that keeps an offline cache honest.
 *
 * The local database is a *subset*, so an empty search/list must never read as
 * 「没有这个会话」 when the truth is 「本地没同步到」. This module turns the
 * cache counter (`store.localSync.sessions`) into two pieces of copy the
 * sidebar can render in its empty states:
 *
 *   - the count itself — 「本地已同步 N 个会话」 / 「N sessions synced locally」;
 *   - an offline hint — 「离线中：联网后可搜索更多」, only while disconnected.
 *
 * Pure and dependency-light (only `t`) so the copy is testable in node without
 * rendering React. `null` means "say nothing": no local layer, or an empty
 * cache, both of which must not print a fabricated `0`.
 */

import { t } from './i18n';

export interface LocalSyncNotice {
  /** 「本地已同步 N 个会话」 */
  count: string;
  /** 「离线中：联网后可搜索更多」；connected ⇒ `null`. */
  offline: string | null;
}

export function localSyncNotice(input: {
  synced: number;
  connected: boolean;
}): LocalSyncNotice | null {
  const synced = Number.isFinite(input.synced) ? Math.max(0, Math.trunc(input.synced)) : 0;
  if (synced <= 0) return null;
  return {
    count: t('session.local.synced', { count: synced }),
    offline: input.connected ? null : t('session.local.offline'),
  };
}
