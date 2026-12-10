import type { FeedOutcome, WriteSink } from '../application/sync-engine';
import { SyncEngine } from '../application/sync-engine';
import type { ApplierInit } from '../application/sync-engine';
import { EventApplier } from '../application/event-apply';
import type { AccountScope, Mutation, ScanQuery, StoreName } from '../domain/types';
import { WriteBehind, SYSTEM_TIMER, type TimerPort } from '../application/write-behind';
import { Outbox } from '../application/outbox';
import { IndexedDbStorage } from '../infrastructure/storage-indexeddb';
import type { QueryEngineOptions, QueryLoadOlderFn } from '../application/query-engine';
import { QueryEngine } from '../application/query-engine';
import type { StoragePort } from '../domain/ports';
import type { FieldSample } from './shadow-gate';
import { ShadowSampler } from './shadow-gate';

/**
 * composition-web (interface layer, order 3) — the only place allowed to wire
 * infrastructure implementations into application modules (§10.1).
 *
 * This slice is **shadow-read-only** (§11.1 P0): the new engine is fed the same
 * event source as the existing Web store, and it persists **only** into
 * `nini-shadow-<accountKey>`. It never opens, reads or writes
 * `nini-client-<accountKey>` (the production database name in
 * `storage-indexeddb`), and `apps/web/src/store/useStore.ts` is untouched.
 *
 * Kill switch (§11.3): `dataLayer = 'off'` means the engine is never started —
 * no storage is opened, no subscriber is registered, `feed()` is a no-op.
 * Flipping the switch requires `stop()` first; changing it while running would
 * leave half a wiring behind, so it throws instead.
 */

export type DataLayerMode = 'off' | 'shadow';

/** The transport seam: one decoded frame per callback (WebSocket adapter later). */
export interface EventFrameSource {
  subscribe(onFrame: (frame: unknown) => void): () => void;
  start?(): void | Promise<void>;
  stop?(): void | Promise<void>;
}

export interface WebDataLayerOptions {
  scope: AccountScope;
  /** Same decoded frames the existing store consumes. */
  events?: EventFrameSource | null;
  /** `off` (default) or `shadow`. */
  dataLayer?: DataLayerMode;
  /** Account id stamped on projected rows; defaults to `scope.account_key`. */
  accountId?: string;
  /** Storage factory, injected for tests. Receives the shadow DB name. */
  storage?: (databaseName: string) => StoragePort;
  timer?: TimerPort;
  nowIso?: () => string;
  loadOlder?: QueryLoadOlderFn;
  /** Notification batching clock (default `queueMicrotask`); a 16ms frame scheduler fits §9.1. */
  scheduler?: QueryEngineOptions['scheduler'];
  /** §11.2 sampler input; without it no windows are produced. */
  shadowSample?: (window: number) => FieldSample[] | Promise<FieldSample[]>;
  shadow?: {
    quietMs?: number;
    minCompared?: number;
  };
}

export interface WebDataLayerStatus {
  mode: DataLayerMode;
  started: boolean;
  database_name: string;
  applied_seq: number;
  persisted_seq: number;
}

export interface WebDataLayer {
  readonly mode: DataLayerMode;
  readonly databaseName: string;
  readonly started: boolean;
  readonly storage: StoragePort | null;
  readonly query: QueryEngine | null;
  readonly sync: SyncEngine | null;
  readonly writeBehind: WriteBehind | null;
  readonly outbox: Outbox | null;
  readonly applier: EventApplier | null;
  readonly shadow: ShadowSampler | null;
  setMode(mode: DataLayerMode): void;
  start(): Promise<WebDataLayerStatus>;
  stop(): Promise<void>;
  feed(frame: unknown): Promise<FeedOutcome | 'skipped'>;
  status(): WebDataLayerStatus;
}

export function shadowDatabaseName(scope: AccountScope): string {
  if (!scope.account_key) throw new Error('composition-web: scope.account_key is required');
  return `nini-shadow-${scope.account_key}`;
}

export function createWebDataLayer(options: WebDataLayerOptions): WebDataLayer {
  const databaseName = shadowDatabaseName(options.scope);
  const accountId = options.accountId ?? options.scope.account_key;
  const timer = options.timer ?? SYSTEM_TIMER;
  const nowIso = options.nowIso ?? (() => new Date().toISOString());

  let mode: DataLayerMode = options.dataLayer ?? 'off';
  let unsubscribe: (() => void) | null = null;
  let storage: StoragePort | null = null;
  let query: QueryEngine | null = null;
  let sync: SyncEngine | null = null;
  let writeBehind: WriteBehind | null = null;
  let outbox: Outbox | null = null;
  let applier: EventApplier | null = null;
  let shadow: ShadowSampler | null = null;

  const status = (): WebDataLayerStatus => ({
    mode,
    started: sync !== null,
    database_name: databaseName,
    applied_seq: sync?.applier?.cursor.applied_seq ?? 0,
    persisted_seq: sync?.applier?.cursor.persisted_seq ?? 0,
  });

  async function start(): Promise<WebDataLayerStatus> {
    if (mode === 'off' || sync !== null) return status();

    const opened = options.storage
      ? options.storage(databaseName)
      : new IndexedDbStorage({ databaseName });
    await opened.open(options.scope);
    storage = opened;

    try {
      writeBehind = new WriteBehind({
        storage: opened,
        timer,
        onPersisted: (seq) => {
          applier?.markPersisted(seq);
        },
      });

      const engine = new QueryEngine({
        storage: opened,
        loadOlder: options.loadOlder,
        writeSink: writeBehind,
        nowIso,
        scheduler: options.scheduler,
      });
      query = engine;
      await engine.hydrate();

      // Outbox rows are written straight to storage (never through write-behind),
      // so it gets a mirroring port to keep the read model current.
      outbox = new Outbox({
        storage: mirroringStorage(opened, engine),
        accountId,
      });

      const createApplier = (init: ApplierInit): EventApplier => {
        const instance = new EventApplier({
          ...init,
          accountId,
          now: nowIso,
          resolveDoc: (store: StoreName, key: string) => engine.get(store, key),
        });
        applier = instance;
        return instance;
      };

      const sink: WriteSink = {
        enqueue: (mutations: Mutation[], seq: number) => {
          engine.apply(mutations);
          writeBehind?.enqueue(mutations, seq);
        },
        enqueueLocal: (mutations: Mutation[]) => {
          engine.apply(mutations);
          writeBehind?.enqueueLocal(mutations);
        },
        advance: (seq: number) => writeBehind?.advance(seq),
        flushNow: () => writeBehind?.flushNow() ?? Promise.resolve({ kind: 'idle' }),
      };

      const engineSync = new SyncEngine({
        accountId,
        store: opened,
        sink,
        createApplier,
        loadOlder: options.loadOlder,
        nowIso,
      });
      sync = engineSync;
      await engineSync.start();
      writeBehind.start();

      if (options.shadowSample) {
        shadow = new ShadowSampler({
          sample: options.shadowSample,
          quietMs: options.shadow?.quietMs ?? 500,
          minCompared: options.shadow?.minCompared ?? 1,
          timer,
          isFlushed: () =>
            (writeBehind?.stats.pending ?? 0) === 0 && !(writeBehind?.stats.degraded ?? false),
          flush: () => writeBehind?.flushNow() ?? Promise.resolve({ kind: 'idle' }),
        });
        shadow.start();
      }

      if (options.events) {
        const events = options.events;
        unsubscribe = events.subscribe((frame) => {
          void feed(frame);
        });
        await events.start?.();
      }
    } catch (error) {
      await opened.close().catch(() => undefined);
      storage = null;
      query = null;
      sync = null;
      writeBehind = null;
      outbox = null;
      applier = null;
      shadow = null;
      throw error;
    }

    return status();
  }

  async function stop(): Promise<void> {
    if (unsubscribe) {
      unsubscribe();
      unsubscribe = null;
    }
    await options.events?.stop?.();
    shadow?.stop();
    shadow = null;
    writeBehind?.stop();
    writeBehind = null;
    sync = null;
    outbox = null;
    applier = null;
    query = null;
    const opened = storage;
    storage = null;
    if (opened) await opened.close();
  }

  async function feed(frame: unknown): Promise<FeedOutcome | 'skipped'> {
    if (mode === 'off' || !sync) return 'skipped';
    shadow?.noteEvent();
    return sync.feed(frame);
  }

  function setMode(next: DataLayerMode): void {
    if (next !== 'off' && next !== 'shadow') {
      throw new Error(`composition-web: unknown dataLayer mode "${String(next)}"`);
    }
    if (sync !== null) {
      throw new Error('composition-web: stop() before changing dataLayer (kill switch)');
    }
    mode = next;
  }

  return {
    get mode() {
      return mode;
    },
    get databaseName() {
      return databaseName;
    },
    get started() {
      return sync !== null;
    },
    get storage() {
      return storage;
    },
    get query() {
      return query;
    },
    get sync() {
      return sync;
    },
    get writeBehind() {
      return writeBehind;
    },
    get outbox() {
      return outbox;
    },
    get applier() {
      return applier;
    },
    get shadow() {
      return shadow;
    },
    setMode,
    start,
    stop,
    feed,
    status,
  };
}

/**
 * A `StoragePort` decorator that mirrors direct writes into the query engine.
 * Only the outbox gets one: event-derived mutations are mirrored at
 * `sink.enqueue` (before write-behind persists them) and write-behind commits
 * are already reflected, so decorating it would double-bump versions.
 */
function mirroringStorage(inner: StoragePort, engine: QueryEngine): StoragePort {
  return {
    open: (scope) => inner.open(scope),
    get: <T = Record<string, unknown>>(store: StoreName, key: string) => inner.get<T>(store, key),
    getMany: <T = Record<string, unknown>>(store: StoreName, keys: string[]) =>
      inner.getMany<T>(store, keys),
    scan: <T = Record<string, unknown>>(store: StoreName, query?: ScanQuery) =>
      inner.scan<T>(store, query),
    put: async <T extends Record<string, unknown>>(store: StoreName, docs: T[]) => {
      await inner.put(store, docs);
      engine.applyDocs(store, docs);
    },
    remove: async (store: StoreName, keys: string[]) => {
      await inner.remove(store, keys);
      engine.removeDocs(store, keys);
    },
    commitEvents: (mutations, upToSeq) => inner.commitEvents(mutations, upToSeq),
    getCursor: () => inner.getCursor(),
    setCursor: (patch) => inner.setCursor(patch),
    loadSession: (sessionId) => inner.loadSession(sessionId),
    count: (store, query) => inner.count(store, query),
    quota: () => inner.quota(),
    wipeScope: async () => {
      await inner.wipeScope();
      engine.clear();
    },
    close: () => inner.close(),
  };
}
