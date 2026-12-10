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
  Mutation,
  ScanQuery,
  SessionBundle,
  StoreName,
} from './domain/types';
export { KEY_PATHS, STORE_NAMES, STREAM_ID, docKey, isTombstone } from './domain/types';

export type { StoragePort } from './domain/ports';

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

export type { MemoryStorageOptions } from './infrastructure/storage-memory';
export { MemoryStorage, sortMessages, sortParts } from './infrastructure/storage-memory';

export type { IndexedDbStorageOptions } from './infrastructure/storage-indexeddb';
export { DB_VERSION, IndexedDbStorage } from './infrastructure/storage-indexeddb';
