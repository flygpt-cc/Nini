/**
 * `@nini/client-data/web` → the browser composition plus its platform adapters.
 *
 * `createWebDataLayer` wires IndexedDB storage + `BroadcastChannel` channel +
 * `navigator.locks` leader lock + the mismatch writer. Every global is read
 * lazily and degrades to `null`/single-tab when missing, so importing this
 * module on Node does not throw — but Node consumers should stay on `.` /
 * `/memory` and never pay for this code.
 *
 * The transports (`WebSocketTransport`, `ControllableTransport`) and
 * `attachTransport` ride along here on purpose: they are infrastructure /
 * composition adapters with no entry of their own in this slice. A later slice
 * can promote them to `@nini/client-data/transport`.
 */

/* --------------------------------------------------------- composition/web */
export type {
  CrossTabOptions,
  DataLayerMode,
  EventFrameSource,
  WebDataLayer,
  WebDataLayerOptions,
  WebDataLayerStatus,
} from '../composition/web';
export { createWebDataLayer, shadowDatabaseName } from '../composition/web';

/* ----------------------------------------- infrastructure/channel-broadcast */
export type {
  BroadcastChannelFactory,
  BroadcastChannelLike,
} from '../infrastructure/channel-broadcast';
export {
  BROADCAST_CHANNEL_NAME,
  createBroadcastChannelPort,
  defaultBroadcastChannelFactory,
} from '../infrastructure/channel-broadcast';

/* --------------------------------------------- infrastructure/lock-weblocks */
export type { WebLocksLike } from '../infrastructure/lock-weblocks';
export { createWebLocksLeaderLock, defaultWebLocks } from '../infrastructure/lock-weblocks';

/* ----------------------------------------- infrastructure/mismatch-indexeddb */
export type {
  MismatchDoc,
  MismatchSample,
  MismatchStoreWriter,
  MismatchWriterOptions,
} from '../infrastructure/mismatch-indexeddb';
export {
  MISMATCH_STORE,
  createIndexedDbMismatchWriter,
  digest16,
  mismatchId,
} from '../infrastructure/mismatch-indexeddb';

/* --------------------------------- infrastructure/transport-controllable */
export type {
  ControllableStats,
  ControllableTransportOptions,
  TransportTimer,
} from '../infrastructure/transport-controllable';
export {
  CONTROLLABLE_DEFAULTS,
  ControllableTransport,
} from '../infrastructure/transport-controllable';

/* ------------------------------------ infrastructure/transport-websocket */
export type {
  WebSocketLike,
  WebSocketTransportOptions,
  WebSocketTransportStats,
} from '../infrastructure/transport-websocket';
export { WEBSOCKET_DEFAULTS, WebSocketTransport } from '../infrastructure/transport-websocket';

/* ------------------------------------------ composition/transport-bridge */
export type {
  SyncEngineLike,
  TransportBridge,
  TransportBridgeOptions,
} from '../composition/transport-bridge';
export { attachTransport } from '../composition/transport-bridge';
