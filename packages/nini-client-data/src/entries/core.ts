/**
 * `@nini/client-data` → core entry (platform-neutral).
 *
 * `domain/*` + `application/*` + port types only. Nothing here reads a platform
 * global (`window`, `document`, `indexedDB`, `navigator`, `process`), so this
 * entry loads and runs unchanged on Node, RN/Hermes and the browser. The
 * infrastructure adapters live in their own sub-entries:
 *
 *   `@nini/client-data/memory`     MemoryStorage
 *   `@nini/client-data/indexeddb`  the IndexedDB storage adapter
 *   `@nini/client-data/web`        createWebDataLayer + channel/lock/mismatch
 *
 * `src/index.ts` (the historical single barrel) is untouched and still exports
 * everything; internal consumers (apps/web alias, `scripts/*.test.mjs`) keep
 * pointing at it.
 */

/* ------------------------------------------------------------ domain/types */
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
} from '../domain/types';
export {
  DEFAULT_SESSION_PAGE_LIMIT,
  HOST0,
  HOST_SCOPED_STORES,
  KEY_PATHS,
  LegacyKeyError,
  RAW_KEY_PATHS,
  STORAGE_KEY_STORES,
  STORE_NAMES,
  STREAM_ID,
  docKey,
  emptyPartIdentityStats,
  isTombstone,
  keepAliasIds,
  keyOf,
  mergePartIdentity,
  parseKey,
  partIdentityKey,
  withoutIdentityKey,
} from '../domain/types';

/* ------------------------------------------------------ domain/agent-class */
export type { AgentClassMap } from '../domain/agent-class';
export { isNonCoreAgentRow } from '../domain/agent-class';

/* --------------------------------------------------- kernel/schema-version */
/**
 * The schema version every implementation stamps into `meta.schema_version`
 * (§14.11). One number, not one per adapter: `SQLITE_SCHEMA_VERSION` and
 * `DB_VERSION` are aliases of it.
 */
export { SCHEMA_VERSION } from '../kernel/schema-version';

/* ------------------------------------------------------- kernel/timestamps */
/**
 * The one place a `*_at` value becomes a comparable string (§4.4). The three
 * storage adapters call `normalizeTimestamps` from their `#stamp`; an invalid
 * value raises `InvalidTimestampError` instead of being stored.
 */
export type {
  TimestampNormalization,
  TimestampRejection,
  TimestampSource,
} from '../kernel/timestamps';
export {
  InvalidTimestampError,
  isTimestampField,
  normalizeTimestamp,
  normalizeTimestamps,
} from '../kernel/timestamps';

/* ------------------------------------------------------------ domain/ports */
export type {
  ChannelPort,
  HostStorage,
  LeaderLockPort,
  ResyncSignal,
  StoragePort,
  TransportHandlers,
  TransportPort,
  TransportState,
} from '../domain/ports';

/* ----------------------------------------------------------- domain/cursor */
export type { CursorState, SeqPosition } from '../domain/cursor';
export {
  advanceCursorDoc,
  clampCursorDoc,
  classifySeq,
  createCursorState,
  emptyCursorDoc,
} from '../domain/cursor';

/* ----------------------------------------------------------- domain/events */
export type {
  DedupeParts,
  FrameClass,
  RawFrame,
  SharedFrameType,
  ValidationResult,
} from '../domain/events';
export {
  HELLO_FRAME,
  SHARED_FRAME_TYPES,
  classifyFrame,
  dedupeKey,
  epochFor,
  isSharedFrame,
  validateFrame,
} from '../domain/events';

/* ------------------------------------------------------------- domain/scan */
export { applyLimit, matchesQuery } from '../domain/scan';

/* ------------------------------------------------------ domain/query-model */
export type {
  DecodedCursor,
  OrderBy,
  PendingRow,
  QueryResult,
  QuerySpec,
  QueryStore,
  TranscriptResult,
} from '../domain/query-model';
export {
  QUERY_HYDRATE_STORES,
  assertLimit,
  compareByOrder,
  comparePartSeq,
  compareParts,
  comparePending,
  compareStrings,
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
} from '../domain/query-model';

/* -------------------------------------------------- application/event-apply */
export type {
  ApplierStats,
  ApplyResult,
  DocResolver,
  EventApplierOptions,
  Gap,
  ProjectionInput,
} from '../application/event-apply';
export {
  EventApplier,
  KNOWN_EVENT_TYPES,
  cursorFromDoc,
  projectEvent,
} from '../application/event-apply';

/* -------------------------------------------------- application/write-behind */
export type {
  FlushResult,
  TimerPort,
  WriteBehindOptions,
  WriteBehindStats,
} from '../application/write-behind';
export { SYSTEM_TIMER, WRITE_BEHIND_DEFAULTS, WriteBehind } from '../application/write-behind';

/* ---------------------------------------------------- application/sync-engine */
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
} from '../application/sync-engine';
export { SYNC_DEFAULTS, SyncEngine } from '../application/sync-engine';

/* --------------------------------------------------------- application/outbox */
export type {
  EnqueueInput,
  OutboxEntry,
  OutboxErrorCode,
  OutboxKind,
  OutboxOptions,
  OutboxStatus,
  PendingWrite,
} from '../application/outbox';
export {
  MAX_CLIENT_REQUEST_ID_LENGTH,
  OUTBOX_DEFAULTS,
  OUTBOX_KINDS,
  OUTBOX_STATUSES,
  Outbox,
  OutboxError,
  projectPendingRows,
} from '../application/outbox';

/* --------------------------------------------------- application/query-engine */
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
} from '../application/query-engine';
export { QueryEngine } from '../application/query-engine';

/* ------------------------------------------------- application/shadow-compare */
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
} from '../application/shadow-compare';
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
} from '../application/shadow-compare';

/* ------------------------------------------------ application/tab-coordinator */
export type {
  CoordinatorMessage,
  CoordinatorStats,
  CoordinatorTimer,
  TabCoordinatorOptions,
  TabRole,
} from '../application/tab-coordinator';
export { TAB_COORDINATOR_DEFAULTS, TabCoordinator } from '../application/tab-coordinator';

/* -------------------------------------------------- application/write-gateway */
export type {
  GatewayCoordinator,
  GatewayTimer,
  WriteCommand,
  WriteGatewayOptions,
  WriteGatewayStats,
  WriteReceipt,
  WriteReceiptStatus,
  WriteRefusalReason,
} from '../application/write-gateway';
export { WRITE_GATEWAY_DEFAULTS, WriteGateway } from '../application/write-gateway';

/* ------------------------------------------------------- application/ops-gate */
export type {
  OpsDataLayerMode,
  OpsGateOptions,
  OpsGateStatus,
  PurgingState,
  ShadowMetricsExit,
} from '../application/ops-gate';
export { OPS_DATA_LAYER_MODES, OPS_META_KEYS, OpsGate } from '../application/ops-gate';

/* --------------------------------------------- application/semantic-disclosure */
/**
 * §14.13 #1: the consent copy the settings screen must render **verbatim**.
 * Enabling semantic search sends the conversation body text to a model service;
 * the copy says exactly that, in `zh` and `en`, and is a product-visible
 * constraint rather than a suggestion.
 */
export type { SemanticDisclosureLocale } from '../application/semantic-disclosure';
export { SEMANTIC_PRIVACY_DISCLOSURE } from '../application/semantic-disclosure';
