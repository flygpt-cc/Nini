/**
 * `@nini/sdk-ts` — the only SDK the web and mobile apps consume.
 *
 * Protocol shapes mirror `packages/nini-protocol` (single source of truth);
 * see `docs/nini/protocol/20261202-nini-contract-v1.md`.
 */

export {
  NiniClient,
  NiniApiError,
  messageForError,
  type DirectClientOptions,
  type FileTreeQuery,
  type NiniClientOptions,
  type RelayClientOptions,
  type UploadPreview,
} from './client.js';

export { HttpTransport, type HttpTransportOptions } from './http-transport.js';
export {
  normalizeSearchRecentPage,
  type SearchDegradedReason,
  type SearchRecentAnchor,
  type SearchRecentHit,
  type SearchRecentPage,
  type SearchRecentQuery,
} from './search-recent.js';
export {
  CURSOR_MAX_CHARS,
  decodeCursor,
  digestOf,
  emptyCursor,
  encodeCursor,
  FEDERATED_CURSOR_VERSION,
  FEDERATED_MAX_LIMIT,
  federatedSearch,
  mapHostError,
  mergePage,
  parseInstant,
  searchRecentSupport,
  SEEN_LIMIT,
  STALL_LIMIT,
  type FederatedCursor,
  type FederatedFailure,
  type FederatedHit,
  type FederatedHost,
  type FederatedPage,
  type FederatedSearchOptions,
  type FederatedStatus,
  type HostPage,
  type HostReport,
  type MergeOptions,
  type MergeResult,
  type RestartReason,
  type SearchRecentCapable,
  type SearchRecentSupport,
  type SkippedWindow,
  type SubState,
  type Unanswered,
} from './federated-search.js';
export { E2EError, E2ESession, normalizePairingCode } from './e2e.js';
export {
  cacheTtlFor,
  isAbortError,
  requestKey,
  RequestAbortedError,
  RequestCoalescer,
  type CoalesceOptions,
  type RequestOptions,
} from './request-cache.js';
export { bumpStat, requestStats, resetRequestStats, type RequestStats } from './stats.js';
export {
  isRetrySafe,
  isTimeoutLike,
  RETRY_POLICY,
  retryOnTimeout,
  type RetryOptions,
} from './retry.js';
export {
  createStoreBusyHooks,
  isStoreBusyError,
  retryAfterSeconds,
  retryOnStoreBusy,
  STORE_BUSY_CODE,
  STORE_BUSY_FALLBACK_DELAY_MS,
  STORE_BUSY_MAX_RETRIES,
  storeBusyRetryAfterMs,
  type StoreBusyExhaustedEvent,
  type StoreBusyHooks,
  type StoreBusyNoticeState,
  type StoreBusyRetryEvent,
  type StoreBusyRetryOptions,
} from './store-busy.js';
export {
  RelayTransport,
  relayClientUrl,
  RPC_MAX_BODY_BYTES,
  RPC_TIMEOUT_MS,
  type RelayTransportOptions,
} from './relay-transport.js';

export type {
  ConnState,
  EventOptions,
  PtyHandle,
  PtyOptions,
  PtyStatus,
  Transport,
  TransportKind,
} from './transport.js';

export {
  base64ToUtf8,
  newRequestId,
  SEQ_SHARED_FRAMES,
  utf8ByteLength,
  utf8ToBase64,
} from './util.js';

export * from './types.js';
