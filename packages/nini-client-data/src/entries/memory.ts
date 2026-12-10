/**
 * `@nini/client-data/memory` → `MemoryStorage`, the in-process `StoragePort`.
 *
 * Pure JavaScript (Map + array sorts): no `indexedDB`, no `BroadcastChannel`,
 * no `navigator`. Safe for Node tests (this package's own `scripts/*.test.mjs`)
 * and for React Native / Hermes.
 */

export type { MemoryStorageOptions } from '../infrastructure/storage-memory';
export { MemoryStorage, sortMessages, sortParts } from '../infrastructure/storage-memory';
