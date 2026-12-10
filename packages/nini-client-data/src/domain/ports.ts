import type {
  AccountScope,
  CursorDoc,
  Mutation,
  ScanQuery,
  SessionBundle,
  StoreName,
} from './types';

/**
 * The one persistence port every platform implements (§6.1).
 *
 * The invariant this slice exists to prove: a batch of event-derived mutations
 * and `persisted_seq = upToSeq` are written **in one transaction** (I7). A crash
 * therefore leaves either both visible or neither — never "cursor ahead of the
 * data it claims to describe".
 */
export interface StoragePort {
  /** Open (and, on first use, create) the account-scoped database. */
  open(scope: AccountScope): Promise<void>;

  get<T = Record<string, unknown>>(store: StoreName, key: string): Promise<T | undefined>;

  getMany<T = Record<string, unknown>>(
    store: StoreName,
    keys: string[],
  ): Promise<Array<T | undefined>>;

  scan<T = Record<string, unknown>>(store: StoreName, query?: ScanQuery): Promise<T[]>;

  /** Key is taken from the store's key path (`KEY_PATHS`). */
  put<T extends Record<string, unknown>>(store: StoreName, docs: T[]): Promise<void>;

  remove(store: StoreName, keys: string[]): Promise<void>;

  /**
   * Atomically write every mutation of the batch **and** the global cursor at
   * `persisted_seq = upToSeq` (§6.1, §6.4 P0-2).
   */
  commitEvents(mutations: Mutation[], upToSeq: number): Promise<void>;

  getCursor(): Promise<CursorDoc | undefined>;

  /**
   * Non-event cursor writes only (rebuild start/finish, mode changes). Event
   * data must go through `commitEvents`, never through `setCursor` + `put`.
   */
  setCursor(patch: Partial<Omit<CursorDoc, 'stream_id'>>): Promise<CursorDoc>;

  /** Session row + transcript, tombstones filtered (§9.4 step 2). */
  loadSession(sessionId: string): Promise<SessionBundle | undefined>;

  count(store: StoreName, query?: ScanQuery): Promise<number>;

  quota(): Promise<{ usageBytes: number; quotaBytes: number }>;

  /** Purge every store for the open account (§6.6 step 3). */
  wipeScope(): Promise<void>;

  close(): Promise<void>;
}
