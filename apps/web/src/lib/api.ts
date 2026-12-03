/**
 * Public entry point for the console's transport layer.
 *
 * Everything wire-shaped (direct HTTP/WS, relay bridge + RPC, resume, backoff)
 * lives in `@nini/sdk-ts`; the store only ever talks to `NiniClient`. This
 * barrel exists so views import one stable module.
 */

export {
  NiniClient,
  NiniApiError,
  isAbortError,
  messageForError,
  PROTOCOL_VERSION,
  requestStats,
  type ConnState,
  type EventOptions,
  type PtyHandle,
  type PtyStatus,
  type RequestOptions,
  type RequestStats,
  type SessionsPage,
  type Transport,
  type TransportKind,
} from '@nini/sdk-ts';

export {
  DEFAULT_BASE_URL,
  DEFAULT_RELAY_HOST,
  DEFAULT_RELAY_URL,
  MAX_FILE_BYTES,
  RELAY_CODE_LENGTH,
  clearClientToken,
  clearConnection,
  createClient,
  fileTooLargeHint,
  formatRelayCode,
  isRelayCode,
  loadConnection,
  loadConnectionForm,
  normalizeRelayCode,
  saveConnection,
} from './connection';
export type {
  ConnectionConfig,
  ConnectionMode,
  DirectConfig,
  RelayConfig,
  RelayHooks,
} from './connection';
