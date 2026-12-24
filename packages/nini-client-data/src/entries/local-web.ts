/**
 * `@nini/client-data` → local read entry (slice 1 of the read path).
 *
 * The local half of the Web data layer: `nini-client-<accountKey>` (the
 * production database name) instead of the shadow one. Kept in its own entry so
 * a future `exports` map can expose it as `@nini/client-data/local`; today
 * `src/index.ts` re-exports the same names, which is how `apps/web` reaches it
 * (`@nini/client-data` → `src/index.ts`). **`package.json` is deliberately
 * untouched** — the published entry map belongs to another slice.
 *
 * See `composition/local-web.ts` for the rules this wiring keeps: one outbox
 * (never a second journal), `undefined` = 需同步, fresh database anchored at the
 * console's attach position, and optimistic rows renamed/rolled back by the ack.
 */

export type {
  LocalAckInput,
  LocalAckResult,
  LocalEvictionReport,
  LocalPendingWrite,
  LocalRejectResult,
  LocalReplayOutcome,
  LocalReplayReport,
  LocalSessionBundle,
  LocalSessionReadOptions,
  LocalSessionWrite,
  LocalSyncStats,
  LocalWebLayer,
  LocalWebLayerOptions,
  LocalWebMode,
  LocalWebStatus,
  LocalWriteHandle,
  LocalWriteInput,
  LocalWriteKind,
  LocalWriteRow,
} from '../composition/local-web';
export {
  DEFAULT_SESSION_PAGE_LIMIT,
  LOCAL_WRITE_KINDS,
  LOCAL_WRITE_META_KEY,
  createLocalWebLayer,
  isLocalWritableStore,
  localDatabaseName,
} from '../composition/local-web';

/* ------------------------------------------------------ application/sync-policy */
export type {
  BodyEvictionPlan,
  BodyEvictionReason,
  EvictionReason,
  LocalState,
  SessionBodyStat,
  SessionSummaryStat,
  SummaryClockSource,
  SummaryEvictionPlan,
  SummaryEvictionReason,
  SyncPolicy,
  SyncPolicyInput,
  SyncRetention,
  SyncScope,
} from '../application/sync-policy';
export {
  DEFAULT_SYNC_POLICY,
  SYNC_DEFAULT_MAX_BYTES,
  SYNC_DEFAULT_RETENTION_MONTHS,
  SYNC_MAX_PREFETCH_PAGES,
  SYNC_MIN_MAX_BYTES,
  SYNC_MIN_RETENTION_MONTHS,
  SYNC_MONTH_MS,
  SYNC_REPLICAS_FLOOR_RATIO,
  SYNC_SCOPE_OPEN_ONLY,
  planBodyEviction,
  planSummaryEviction,
  resolveSyncPolicy,
  summaryClockMs,
  syncRetentionCutoffMs,
} from '../application/sync-policy';
