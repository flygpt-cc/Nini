/**
 * `@nini/client-data` — storage + event-apply skeleton for the multi-client data
 * layer (design: `docs/arch-design/architecture/20261210-client-data-architecture.md`).
 *
 * Layering (manifest `20261210-client-data-manifest.json`):
 *   domain/          data-model, event-log, ports            (order 1)
 *   application/     event-apply                             (order 2)
 *   infrastructure/  storage-memory, storage-indexeddb       (order 0)
 *
 * Nothing here is wired into `apps/web` yet: this slice only proves the
 * invariants with tests (single global cursor, dedupe, gap buffering, shared
 * frames, snapshot waterline, rebuild epoch, atomic commit).
 */

export type {
  AccountScope,
  BaseDoc,
  CursorDoc,
  CursorMode,
  HostId,
  Mutation,
  PartIdentityStats,
  ScanQuery,
  SessionBodyAggregate,
  SessionBundle,
  SessionPageQuery,
  SessionPageResult,
  StoreName,
} from './domain/types';
export {
  DEFAULT_SESSION_PAGE_LIMIT,
  HOST0,
  KEY_PATHS,
  STORE_NAMES,
  STREAM_ID,
  docKey,
  emptyPartIdentityStats,
  isTombstone,
  keepAliasIds,
  mergePartIdentity,
  partIdentityKey,
  withoutIdentityKey,
} from './domain/types';

/* ------------------------------------------------------ domain/agent-class */
export type { AgentClassMap } from './domain/agent-class';
export { isNonCoreAgentRow } from './domain/agent-class';

export type { HostStorage, StoragePort } from './domain/ports';
export type {
  ChannelPort,
  LeaderLockPort,
  ResyncSignal,
  TransportHandlers,
  TransportPort,
  TransportState,
} from './domain/ports';

export type { CursorState, SeqPosition } from './domain/cursor';
export {
  advanceCursorDoc,
  clampCursorDoc,
  classifySeq,
  createCursorState,
  emptyCursorDoc,
} from './domain/cursor';

export type { DedupeParts, FrameClass, RawFrame, SharedFrameType, ValidationResult } from './domain/events';
export {
  HELLO_FRAME,
  SHARED_FRAME_TYPES,
  classifyFrame,
  dedupeKey,
  epochFor,
  isSharedFrame,
  validateFrame,
} from './domain/events';

export { applyLimit, matchesQuery } from './domain/scan';

export type {
  ApplierStats,
  ApplyResult,
  DocResolver,
  EventApplierOptions,
  Gap,
  ProjectionInput,
} from './application/event-apply';
export {
  EventApplier,
  KNOWN_EVENT_TYPES,
  cursorFromDoc,
  projectEvent,
} from './application/event-apply';

export type {
  FlushResult,
  TimerPort,
  WriteBehindOptions,
  WriteBehindStats,
} from './application/write-behind';
export { SYSTEM_TIMER, WRITE_BEHIND_DEFAULTS, WriteBehind } from './application/write-behind';

export type {
  ApplierInit,
  BackfillPage,
  FeedOutcome,
  LoadOlderFn,
  RebuildFn,
  RebuildReason,
  RebuildRequest,
  RebuildResult,
  RebuildSnapshot,
  RecoveryStrategy,
  ReplayFn,
  ReplayRequest,
  ResyncInfo,
  SyncEngineOptions,
  SyncEngineStore,
  SyncStartResult,
  SyncStats,
  WriteSink,
} from './application/sync-engine';
export { SYNC_DEFAULTS, SyncEngine } from './application/sync-engine';

export type {
  EnqueueInput,
  OutboxEntry,
  OutboxErrorCode,
  OutboxKind,
  OutboxOptions,
  OutboxStatus,
  PendingWrite,
} from './application/outbox';
export {
  MAX_CLIENT_REQUEST_ID_LENGTH,
  OUTBOX_DEFAULTS,
  OUTBOX_KINDS,
  OUTBOX_STATUSES,
  Outbox,
  OutboxError,
} from './application/outbox';

export type { MemoryStorageOptions } from './infrastructure/storage-memory';
export { MemoryStorage, sortMessages, sortParts } from './infrastructure/storage-memory';

/* ---------------------------------------------------- kernel/schema-version */
// The one schema number all three adapters stamp (§14.11). Re-exported here
// because `src/index.ts` is the barrel the test suites and `apps/` load.
export { SCHEMA_VERSION } from './kernel/schema-version';

/* --------------------------------------------------------- kernel/timestamps */
// The one place a `*_at` value becomes a comparable string (§4.4). Exported so
// a caller (and the tests) can canonicalize a value before comparing it, and so
// the rejection carries the field + original value.
export type {
  TimestampNormalization,
  TimestampRejection,
  TimestampSource,
} from './kernel/timestamps';
export {
  InvalidTimestampError,
  isTimestampField,
  normalizeTimestamp,
  normalizeTimestamps,
} from './kernel/timestamps';

export type { IndexedDbStorageOptions } from './infrastructure/storage-indexeddb';
export { DB_VERSION, IndexedDbStorage } from './infrastructure/storage-indexeddb';

export type { WebLocksLike } from './infrastructure/lock-weblocks';
export { createWebLocksLeaderLock, defaultWebLocks } from './infrastructure/lock-weblocks';

export type {
  BroadcastChannelFactory,
  BroadcastChannelLike,
} from './infrastructure/channel-broadcast';
export {
  BROADCAST_CHANNEL_NAME,
  createBroadcastChannelPort,
  defaultBroadcastChannelFactory,
} from './infrastructure/channel-broadcast';

export type {
  MismatchDoc,
  MismatchSample,
  MismatchStoreWriter,
  MismatchWriterOptions,
} from './infrastructure/mismatch-indexeddb';
export {
  MISMATCH_STORE,
  createIndexedDbMismatchWriter,
  digest16,
  mismatchId,
} from './infrastructure/mismatch-indexeddb';

export type {
  DecodedCursor,
  OrderBy,
  PendingRow,
  QueryResult,
  QuerySpec,
  QueryStore,
  TranscriptResult,
} from './domain/query-model';
export {
  QUERY_HYDRATE_STORES,
  compareByOrder,
  comparePartSeq,
  compareParts,
  comparePending,
  compareTranscript,
  decodeCursor,
  defaultComparator,
  defaultOrderBy,
  encodeCursor,
  encodePartsCursor,
  matchesWhere,
  partsRowsAfter,
  rowsAfter,
  specKey,
} from './domain/query-model';

export type {
  LoadMoreResult,
  QueryEngineOptions,
  QueryEngineStats,
  QueryLoadOlderFn,
  QueryPage,
  QuerySessionPage,
  QueryWriteSink,
  SearchHit,
  SearchInput,
} from './application/query-engine';
export { QueryEngine } from './application/query-engine';

export { projectPendingRows } from './application/outbox';

export type {
  CrossTabOptions,
  DataLayerMode,
  EventFrameSource,
  WebDataLayer,
  WebDataLayerOptions,
  WebDataLayerStatus,
} from './composition/web';
export { createWebDataLayer, shadowDatabaseName } from './composition/web';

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
} from './composition/local-web';
export {
  LOCAL_WRITE_KINDS,
  LOCAL_WRITE_META_KEY,
  createLocalWebLayer,
  isLocalWritableStore,
  localDatabaseName,
} from './composition/local-web';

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
} from './application/sync-policy';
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
} from './application/sync-policy';

export type {
  ControllableStats,
  ControllableTransportOptions,
  TransportTimer,
} from './infrastructure/transport-controllable';
export { CONTROLLABLE_DEFAULTS, ControllableTransport } from './infrastructure/transport-controllable';

export type {
  WebSocketLike,
  WebSocketTransportOptions,
  WebSocketTransportStats,
} from './infrastructure/transport-websocket';
export { WEBSOCKET_DEFAULTS, WebSocketTransport } from './infrastructure/transport-websocket';

export type {
  MismatchEvidence,
  MismatchWriter,
  PromotionDecision,
  PromotionEvidence,
  PromotionOptions,
  PromotionVerdict,
  ShadowCollection,
  ShadowCompareOptions,
  ShadowCompareSummary,
  ShadowRow,
  ShadowSkipReason,
  ShadowSnapshot,
  ShadowSoakEvidence,
  ShadowWindowContext,
  ShadowWindowMetric,
  Unavailable,
  UncomparableReason,
} from './application/shadow-compare';
export {
  SHADOW_COLLECTIONS,
  SHADOW_FIELDS,
  SHADOW_GATE_DEFAULTS,
  ShadowCompareGate,
  candidateSamples,
  memoryMismatchWriter,
  promotionVerdict,
  sha256Hex,
  stableSerialize,
  unavailable,
} from './application/shadow-compare';

export type {
  CoordinatorMessage,
  CoordinatorStats,
  CoordinatorTimer,
  TabCoordinatorOptions,
  TabRole,
} from './application/tab-coordinator';
export { TAB_COORDINATOR_DEFAULTS, TabCoordinator } from './application/tab-coordinator';

export type {
  GatewayCoordinator,
  GatewayTimer,
  WriteCommand,
  WriteGatewayOptions,
  WriteGatewayStats,
  WriteReceipt,
  WriteReceiptStatus,
  WriteRefusalReason,
} from './application/write-gateway';
export { WRITE_GATEWAY_DEFAULTS, WriteGateway } from './application/write-gateway';

export type {
  OpsDataLayerMode,
  OpsGateOptions,
  OpsGateStatus,
  PurgingState,
  ShadowMetricsExit,
} from './application/ops-gate';
export { OPS_DATA_LAYER_MODES, OPS_META_KEYS, OpsGate } from './application/ops-gate';

export type {
  SyncEngineLike,
  TransportBridge,
  TransportBridgeOptions,
} from './composition/transport-bridge';
export { attachTransport } from './composition/transport-bridge';

/**
 * §14.13 #1: the consent copy a settings screen renders **verbatim** — enabling
 * semantic search sends conversation body text to a model service. Exported
 * from the package so every shell shows the one reviewed string instead of
 * paraphrasing it. See `application/semantic-disclosure.ts`.
 */
export type { SemanticDisclosureLocale } from './application/semantic-disclosure';
export { SEMANTIC_PRIVACY_DISCLOSURE } from './application/semantic-disclosure';
