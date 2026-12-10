/**
 * `@nini/client-data/indexeddb` → `IndexedDbStorage`, the durable `StoragePort`.
 *
 * Browser / WebView only: reads `globalThis.indexedDB` (and `navigator.storage`
 * for `quota()`) lazily, so this module is importable but inert elsewhere.
 * It never touches `BroadcastChannel` / Web Locks — those live in
 * `@nini/client-data/web`.
 */

export type { IndexedDbStorageOptions, IndexSpec } from '../infrastructure/storage-indexeddb';
export { DB_VERSION, IndexedDbStorage } from '../infrastructure/storage-indexeddb';
