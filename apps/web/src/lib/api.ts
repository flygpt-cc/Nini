/**
 * Public entry point for the console's transport layer. Kept as a barrel so
 * views and the store import one stable module; the actual work lives in
 * `transport.ts` (interface + shared config), `http.ts` (direct mode) and
 * `relay.ts` (relay mode).
 *
 * TODO(N8): swap to @nini/sdk-ts once packages/nini-sdk-ts ships a real client.
 * `Transport` here is deliberately the same surface the SDK is expected to
 * expose, so the swap should only touch this folder.
 */

import { HttpTransport } from './http';
import { RelayTransport, type RelayHooks } from './relay';
import type { ConnectionConfig, Transport } from './transport';

export {
  HttpError,
  DEFAULT_BASE_URL,
  DEFAULT_RELAY_URL,
  RELAY_CODE_LENGTH,
  loadConnection,
  loadConnectionForm,
  saveConnection,
  clearConnection,
  isRelayCode,
  messageForError,
  encodeUtf8Base64,
  decodeUtf8Base64,
} from './transport';
export type {
  ConnectionConfig,
  ConnectionMode,
  DirectConfig,
  RelayConfig,
  ConnectionHandle,
  PtyHandle,
  PtyHandlers,
  StreamHandlers,
  Transport,
} from './transport';
export { HttpTransport, LiveTransport, NiniSocket } from './http';
export { RelayTransport, RelayChannel, relayClientUrl } from './relay';
export type { RelayHooks } from './relay';

/** Build the transport for a connection config; business code stays mode-blind. */
export function createTransport(config: ConnectionConfig, hooks: RelayHooks = {}): Transport {
  if (config.mode === 'relay') return new RelayTransport(config, hooks);
  return new HttpTransport(config.baseUrl, config.token);
}
