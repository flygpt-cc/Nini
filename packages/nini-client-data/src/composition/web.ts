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
import type { ChannelPort, StoragePort } from '../domain/ports';
import type { ShadowMetricsExit } from '../application/ops-gate';
import { OpsGate } from '../application/ops-gate';
import type {
  MismatchWriter,
  ShadowSnapshot,
  ShadowSoakEvidence,
  ShadowWindowContext,
  ShadowWindowMetric,
} from '../application/shadow-compare';
import { SHADOW_GATE_DEFAULTS, ShadowCompareGate } from '../application/shadow-compare';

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
 * Shadow evidence is produced by the full §11.2 gate (`ShadowCompareGate`:
 * quiet window + flush gate + entity×field denominator + `uncomparable` = fail)
 * and folded into the §12 metrics exit by `OpsGate`, which also owns the
 * §11.3 kill switch and the §6.6 purge freeze. The chain is deliberately one
 * line: every window the gate records is handed to `OpsGate.recordWindow()` as
 * the *same* object, and both verdicts come from the same pure
 * `promotionVerdict()` — two counters never exist.
 *
 * Kill switch (§11.3): `dataLayer = 'off'` means the engine is never started —
 * no storage is opened, no subscriber is registered, `feed()` is a no-op.
 * Flipping the switch requires `stop()` first; changing it while running would
 * leave half a wiring behind, so it throws instead. The runtime switch is the
 * ops gate's (`opsGate.killShadow()` / persisted `meta['nini.dataLayer']`):
 * `off` stops sampling and makes `feed()` skip, so the shadow DB stops growing
 * while the old store keeps working.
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
  /** Monotonic millisecond clock for the quiet window; defaults to `timer.now()`. */
  now?: () => number;
  nowIso?: () => string;
  loadOlder?: QueryLoadOlderFn;
  /** Notification batching clock (default `queueMicrotask`); a 16ms frame scheduler fits §9.1. */
  scheduler?: QueryEngineOptions['scheduler'];
  /** `BroadcastChannel('nini-db')` for the ops gate (§11.3); `null` = single tab. */
  channel?: ChannelPort | null;
  /** Present in every cross-tab message this layer emits (`tab_id`). */
  tabId?: string;
  /** Metrics sink for the §12 shadow exit (anonymous counters only). */
  onShadowMetrics?: (exit: ShadowMetricsExit) => void;
  /**
   * §11.2 shadow comparison. Windows are produced only when `readOld` is given
   * — without the old store's read model there is nothing to compare against,
   * and a one-sided "window" would be a lie.
   */
  shadow?: {
    quietMs?: number;
    minCompared?: number;
    requiredWindows?: number;
    /** New engine's read model; defaults to a scan of the shadow DB. */
    readNew?: (context: ShadowWindowContext) => ShadowSnapshot | Promise<ShadowSnapshot>;
    /** The existing store's read model — the other half of every comparison. */
    readOld: (context: ShadowWindowContext) => ShadowSnapshot | Promise<ShadowSnapshot>;
    /** Desensitised divergence evidence (§11.2: recorded, never auto-adopted). */
    writeMismatch?: MismatchWriter;
    onWindow?: (window: ShadowWindowMetric) => void;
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
  /** §11.2 gate; `null` when no `shadow.readOld` was supplied. */
  readonly shadow: ShadowCompareGate | null;
  /** §11.2 metrics + §11.3 switch + §6.6 freeze; `null` until `start()`. */
  readonly opsGate: OpsGate | null;
  setMode(mode: DataLayerMode): void;
  /**
   * §11.2 out-of-band proofs. Recorded on the gate **and** the ops exit in one
   * call, so the promotion verdict cannot differ between the two.
   */
  noteRestartReadback(passed: boolean): void;
  noteMigrationDrill(passed: boolean): void;
  noteSoak(soak: ShadowSoakEvidence): void;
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
  const now = options.now ?? (() => timer.now());

  let mode: DataLayerMode = options.dataLayer ?? 'off';
  let unsubscribe: (() => void) | null = null;
  let storage: StoragePort | null = null;
  let query: QueryEngine | null = null;
  let sync: SyncEngine | null = null;
  let writeBehind: WriteBehind | null = null;
  let outbox: Outbox | null = null;
  let applier: EventApplier | null = null;
  let shadow: ShadowCompareGate | null = null;
  let opsGate: OpsGate | null = null;

  const status = (): WebDataLayerStatus => ({
    mode,
    started: sync !== null,
    database_name: databaseName,
    applied_seq: sync?.applier?.cursor.applied_seq ?? 0,
    persisted_seq: sync?.applier?.cursor.persisted_seq ?? 0,
  });

  const isFlushed = (): boolean =>
    (writeBehind?.stats.pending ?? 0) === 0 && !(writeBehind?.stats.degraded ?? false);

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

      const shadowConfig = options.shadow;
      const quietMs = shadowConfig?.quietMs ?? SHADOW_GATE_DEFAULTS.quietMs;
      const minCompared = shadowConfig?.minCompared ?? SHADOW_GATE_DEFAULTS.minCompared;
      const requiredWindows = shadowConfig?.requiredWindows ?? SHADOW_GATE_DEFAULTS.requiredWindows;

      // §11.2 exit + §11.3 switch + §6.6 freeze. The ops gate reads the
      // persisted `meta` flags before anything samples, so a tab that reloaded
      // after a kill switch never takes a single window.
      const gate = new OpsGate({
        storage: opened,
        channel: options.channel ?? null,
        accountKey: options.scope.account_key,
        tabId: options.tabId,
        minCompared,
        requiredWindows,
        onMetrics: options.onShadowMetrics,
        // A purge is about to delete keys and wipe the scope (§6.6): comparing
        // a half-wiped database is not evidence, so sampling stops.
        onPurge: () => shadow?.stop(),
        onKillSwitch: (next) => {
          if (next === 'off') shadow?.stop();
          else shadow?.start();
        },
      });
      opsGate = gate;
      await gate.start();

      if (shadowConfig && gate.shadowEnabled) {
        const compare = new ShadowCompareGate({
          readNew: shadowConfig.readNew ?? (() => readShadowSnapshot(opened)),
          readOld: shadowConfig.readOld,
          quietMs,
          minCompared,
          requiredWindows,
          timer,
          now,
          isFlushed,
          flush: () => writeBehind?.flushNow() ?? Promise.resolve({ kind: 'idle' }),
          writeMismatch: shadowConfig.writeMismatch,
          // One chain, one metric: the gate counts the window, this callback
          // hands the *same object* to the ops exit (§11.2/§12).
          onWindow: (window) => {
            gate.recordWindow(window);
            shadowConfig.onWindow?.(window);
          },
        });
        shadow = compare;
        compare.start();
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
      opsGate = null;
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
    opsGate?.stop();
    opsGate = null;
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
    // §11.3 kill switch: `off` stops the new engine, not the old store.
    if (opsGate && !opsGate.shadowEnabled) return 'skipped';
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

  // Both gates derive their verdict from the same `promotionVerdict()`; feeding
  // both from one call keeps the evidence they judge identical too.
  function noteRestartReadback(passed: boolean): void {
    shadow?.recordRestartReadback(passed);
    opsGate?.noteRestartReadback(passed);
  }

  function noteMigrationDrill(passed: boolean): void {
    shadow?.recordMigrationDrill(passed);
    opsGate?.noteMigrationDrill(passed);
  }

  function noteSoak(soak: ShadowSoakEvidence): void {
    shadow?.recordSoak(soak);
    opsGate?.noteSoak(soak);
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
    get opsGate() {
      return opsGate;
    },
    setMode,
    noteRestartReadback,
    noteMigrationDrill,
    noteSoak,
    start,
    stop,
    feed,
    status,
  };
}

/**
 * The new engine's side of the comparison: the five §11.2 collections as
 * persisted in the shadow DB. The gate has already waited for write-behind to
 * flush, so this reads exactly what a reopen would read — comparing memory
 * would skip the persistence path the gate must also prove (§11.2).
 */
async function readShadowSnapshot(storage: StoragePort): Promise<ShadowSnapshot> {
  const [sessions, messages, parts, session_runtime, stream_cursors] = await Promise.all([
    storage.scan('sessions'),
    storage.scan('messages'),
    storage.scan('parts'),
    storage.scan('session_runtime'),
    storage.scan('stream_cursors'),
  ]);
  return { sessions, messages, parts, session_runtime, stream_cursors };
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
