import type { FeedOutcome, WriteSink } from '../application/sync-engine';
import { SyncEngine } from '../application/sync-engine';
import type { ApplierInit } from '../application/sync-engine';
import { EventApplier } from '../application/event-apply';
import type {
  AccountScope,
  CursorDoc,
  HostId,
  Mutation,
  ScanQuery,
  SessionBundle,
  StoreName,
} from '../domain/types';
import { HOST0 } from '../domain/types';
import { WriteBehind, SYSTEM_TIMER, type TimerPort } from '../application/write-behind';
import { Outbox } from '../application/outbox';
import { IndexedDbStorage } from '../infrastructure/storage-indexeddb';
import type { QueryEngineOptions, QueryLoadOlderFn } from '../application/query-engine';
import { QueryEngine } from '../application/query-engine';
import type { ChannelPort, HostStorage, LeaderLockPort, StoragePort } from '../domain/ports';
import type { ShadowMetricsExit } from '../application/ops-gate';
import { OpsGate } from '../application/ops-gate';
import { TabCoordinator } from '../application/tab-coordinator';
import type { WriteCommand, WriteReceipt } from '../application/write-gateway';
import { WriteGateway } from '../application/write-gateway';
import type { OutboxEntry, OutboxKind } from '../application/outbox';
import { OUTBOX_KINDS } from '../application/outbox';
import { createBroadcastChannelPort } from '../infrastructure/channel-broadcast';
import { createWebLocksLeaderLock } from '../infrastructure/lock-weblocks';
import { createIndexedDbMismatchWriter } from '../infrastructure/mismatch-indexeddb';
import { STORE_NAMES } from '../domain/types';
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

/**
 * §11.3 cross-tab wiring. The composition root owns it (§10.1) so no
 * application module ever imports `navigator.locks` or `BroadcastChannel`.
 *
 * Defaults are the browser adapters. In an environment without Web Locks the
 * coordinator degrades to a single writer (`coordinator.degraded === true`) and
 * nothing throws; without `BroadcastChannel` the coordinator simply has no
 * peers to talk to.
 */
export interface CrossTabOptions {
  /** `false` disables the coordinator/gateway entirely (tests, SSR). */
  enabled?: boolean;
  /** Stable per-tab name stamped on every cross-tab message. */
  tabId?: string;
  /** Override the lock port (`null` = no Web Locks → degraded single writer). */
  lock?: LeaderLockPort | null;
  /** Override the channel port (`null` = single tab). */
  channel?: ChannelPort | null;
  heartbeatMs?: number;
  leaderLostMs?: number;
  /** No ack within this window → the command resolves 「未发送」 and requeues. */
  ackTimeoutMs?: number;
  /** A follower was told `(stores, keys)` changed; the app re-reads them. */
  onInvalidate?: (stores: string[], keys: string[]) => void;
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
  /**
   * §11.3 single-writer wiring (`TabCoordinator` + `WriteGateway`). Defaults to
   * the browser adapters; pass `false` to run without a coordinator.
   */
  crossTab?: CrossTabOptions | false;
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
    writeMismatch?: MismatchWriter | null;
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
  /** §11.3 single writer; `null` when `crossTab: false` or before `start()`. */
  readonly coordinator: TabCoordinator | null;
  /** §11.3 command gateway; `null` when `crossTab: false` or before `start()`. */
  readonly gateway: WriteGateway | null;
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
  /**
   * §11.3 user intent through the single writer. Always resolves with an
   * explicit receipt; an un-acked command comes back as `not-sent` (「未发送」)
   * and is handed back to the outbox, never silently dropped.
   */
  request(command: WriteCommand): Promise<WriteReceipt>;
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
  let coordinator: TabCoordinator | null = null;
  let gateway: WriteGateway | null = null;
  /** Set when this layer created the channel (so `stop()` closes it). */
  let ownedChannel: ChannelPort | null = null;

  const crossTab = options.crossTab === false ? null : (options.crossTab ?? {});
  const tabId = crossTab?.tabId ?? `${databaseName}#${Math.random().toString(36).slice(2, 8)}`;

  /** One channel for the coordinator, the gateway and the ops gate (§6.2). */
  function resolveChannel(): ChannelPort | null {
    if (!crossTab) return options.channel ?? null;
    if (crossTab.channel !== undefined) return crossTab.channel;
    if (options.channel !== undefined) return options.channel;
    const created = createBroadcastChannelPort();
    if (created) ownedChannel = created;
    return created;
  }

  function resolveLock(): LeaderLockPort | null {
    if (!crossTab) return null;
    return crossTab.lock !== undefined ? crossTab.lock : createWebLocksLeaderLock();
  }

  /**
   * The single real write path: §7.2 "validate → outbox (strict) → then send".
   * The outbox is the only module allowed to write a user intent, so both the
   * leader's `execute` and the follower's requeue land here — with the same
   * `client_request_id`, which is what makes a retry idempotent.
   */
  async function persistWrite(command: WriteCommand): Promise<OutboxEntry> {
    if (!outbox) throw new Error('composition-web: the write path is not started');
    const kind = String(command.kind);
    if (!(OUTBOX_KINDS as readonly string[]).includes(kind)) {
      throw new Error(`composition-web: "${kind}" is not an outbox kind`);
    }
    return outbox.enqueue({
      kind: kind as OutboxKind,
      payload: command.payload,
      session_id: command.session_id ?? null,
      client_request_id: command.client_request_id ?? command.id,
    });
  }

  async function executeWrite(command: WriteCommand): Promise<unknown> {
    const entry = await persistWrite(command);
    return {
      client_request_id: entry.client_request_id,
      kind: entry.kind,
      status: entry.status,
    };
  }

  /** Follower side of §6.2: the leader says these rows changed, re-read them. */
  async function refreshInvalidated(stores: string[], keys: string[]): Promise<void> {
    const opened = storage;
    const engine = query;
    if (!opened || !engine) return;
    // r1: one host; a follower re-read is always the only host this layer owns.
    const view = opened.for(HOST0);
    for (const store of stores) {
      if (!(STORE_NAMES as readonly string[]).includes(store)) continue;
      const name = store as StoreName;
      for (const key of keys) {
        const doc = await view.get<Record<string, unknown>>(name, key).catch(() => undefined);
        if (doc) engine.applyDocs(name, [doc]);
        else engine.removeDocs(name, [key]);
      }
    }
  }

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
    // r1: a single shadow host. Every read/write below goes through this view,
    // which is what makes "forgot to pass host" unrepresentable. Slice 2b: the
    // applier and the writer are bound to the *same* host by construction, so
    // one instance can never carry another machine's cursor/watermark.
    const host = opened.for(HOST0);

    try {
      writeBehind = new WriteBehind({
        storage: host,
        timer,
        onPersisted: (seq) => {
          applier?.markPersisted(seq);
        },
      });

      const engine = new QueryEngine({
        storage: host,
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
        storage: mirroringStorage(opened, engine).for(HOST0),
        accountId,
      });

      const createApplier = (init: ApplierInit): EventApplier => {
        const instance = new EventApplier({
          ...init,
          // The applier serves this layer's one host (H=1); a multi-host layer
          // builds one applier per `for(host)` view, never a shared instance.
          host: host.host,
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
        store: host,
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
      const channel = resolveChannel();
      const gate = new OpsGate({
        storage: host,
        channel,
        accountKey: options.scope.account_key,
        tabId: options.tabId ?? tabId,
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
        // A sample that is only kept in memory disappears with the tab. Unless
        // the caller explicitly opts out (`writeMismatch: null`), the gate gets
        // the account-scoped IndexedDB writer so divergence survives a reopen.
        const writeMismatch =
          shadowConfig.writeMismatch === null
            ? undefined
            : (shadowConfig.writeMismatch ??
              createIndexedDbMismatchWriter({ storage: host, accountId }).write);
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
          writeMismatch,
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

      // §11.3 single writer. Order matters: the ops gate exists first (the
      // gateway's freeze predicate reads it), then the coordinator takes the
      // lease, then the gateway wraps it with command/ack semantics.
      if (crossTab) {
        const tab = new TabCoordinator({
          tabId,
          lock: resolveLock(),
          channel,
          ...(crossTab.heartbeatMs !== undefined ? { heartbeatMs: crossTab.heartbeatMs } : {}),
          ...(crossTab.leaderLostMs !== undefined ? { leaderLostMs: crossTab.leaderLostMs } : {}),
        });
        coordinator = tab;
        await tab.start();

        const writes = new WriteGateway({
          coordinator: tab,
          execute: executeWrite,
          // A command that never reached the write path goes back to the
          // outbox under the same key, so the user can retry it (§11.3).
          requeue: (command) => persistWrite(command),
          isFrozen: () => !gate.isWritable(),
          ...(crossTab.ackTimeoutMs !== undefined ? { ackTimeoutMs: crossTab.ackTimeoutMs } : {}),
          onInvalidate: (stores, keys) => {
            crossTab.onInvalidate?.(stores, keys);
            void refreshInvalidated(stores, keys);
          },
        });
        gateway = writes;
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
      gateway?.stop();
      gateway = null;
      coordinator?.stop();
      coordinator = null;
      ownedChannel?.close();
      ownedChannel = null;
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
    // Writer first (it answers in-flight commands), then the lease, then the
    // channel this layer owns.
    gateway?.stop();
    gateway = null;
    coordinator?.stop();
    coordinator = null;
    shadow?.stop();
    shadow = null;
    opsGate?.stop();
    opsGate = null;
    ownedChannel?.close();
    ownedChannel = null;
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

  async function request(command: WriteCommand): Promise<WriteReceipt> {
    if (!gateway) {
      return {
        status: 'not-sent',
        command_id: command.id ?? '',
        reason: 'no-leader',
        message: '未发送：数据层未启动（crossTab 关闭或 start() 未调用）',
        requeued: false,
      };
    }
    return gateway.request(command);
  }

  async function feed(frame: unknown): Promise<FeedOutcome | 'skipped'> {
    if (mode === 'off' || !sync) return 'skipped';
    // §11.3 kill switch: `off` stops the new engine, not the old store.
    if (opsGate && !opsGate.shadowEnabled) return 'skipped';
    shadow?.noteEvent();
    // `messages`/`parts` are not hydrated: load the one doc a delta/completion
    // frame resolves by key before the synchronous projection runs.
    if (query) await query.prefetchFrame(frame).catch(() => undefined);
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
    get coordinator() {
      return coordinator;
    },
    get gateway() {
      return gateway;
    },
    setMode,
    noteRestartReadback,
    noteMigrationDrill,
    noteSoak,
    start,
    stop,
    feed,
    request,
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
  // r1: one host, so no fan-out — `for()` is memoised, not rebuilt per window.
  const view = storage.for(HOST0);
  const [sessions, messages, parts, session_runtime, stream_cursors] = await Promise.all([
    view.scan('sessions'),
    view.scan('messages'),
    view.scan('parts'),
    view.scan('session_runtime'),
    view.scan('stream_cursors'),
  ]);
  return { sessions, messages, parts, session_runtime, stream_cursors };
}

/**
 * A `StoragePort` decorator whose **views** mirror direct writes into the query
 * engine. Only the outbox gets one: event-derived mutations are mirrored at
 * `sink.enqueue` (before write-behind persists them) and write-behind commits
 * are already reflected, so decorating it would double-bump versions.
 *
 * The base half only forwards the DB-level lifecycle and `for()`; the write
 * mirroring lives on the view, because a `HostStorage` — not a base port — is
 * what the outbox is handed.
 */
function mirroringStorage(inner: StoragePort, engine: QueryEngine): StoragePort {
  const views = new Map<HostId, HostStorage>();
  return {
    open: (scope) => inner.open(scope),
    close: () => inner.close(),
    wipeScope: async () => {
      await inner.wipeScope();
      engine.clear();
    },
    quota: () => inner.quota(),
    hosts: () => inner.hosts(),
    deleteHost: (host) => inner.deleteHost(host),
    for: (host) => {
      const existing = views.get(host);
      if (existing) return existing;
      const view = new MirroringHostStorage(inner.for(host), engine);
      views.set(host, view);
      return view;
    },
  };
}

/**
 * A `HostStorage` view that mirrors `put`/`remove` into the query engine so the
 * read model sees a row written outside the event path without waiting for the
 * next hydrate. Everything else is passed straight through.
 */
class MirroringHostStorage implements HostStorage {
  readonly host: HostId;
  readonly #inner: HostStorage;
  readonly #engine: QueryEngine;

  constructor(inner: HostStorage, engine: QueryEngine) {
    this.#inner = inner;
    this.#engine = engine;
    this.host = inner.host;
  }

  get<T = Record<string, unknown>>(store: StoreName, key: string): Promise<T | undefined> {
    return this.#inner.get<T>(store, key);
  }

  getMany<T = Record<string, unknown>>(
    store: StoreName,
    keys: string[],
  ): Promise<Array<T | undefined>> {
    return this.#inner.getMany<T>(store, keys);
  }

  scan<T = Record<string, unknown>>(store: StoreName, query?: ScanQuery): Promise<T[]> {
    return this.#inner.scan<T>(store, query);
  }

  async put<T extends Record<string, unknown>>(store: StoreName, docs: T[]): Promise<void> {
    await this.#inner.put(store, docs);
    this.#engine.applyDocs(store, docs);
  }

  async remove(store: StoreName, keys: string[]): Promise<void> {
    await this.#inner.remove(store, keys);
    this.#engine.removeDocs(store, keys);
  }

  commitEvents(mutations: Mutation[], upToSeq: number): Promise<void> {
    return this.#inner.commitEvents(mutations, upToSeq);
  }

  getCursor(): Promise<CursorDoc | undefined> {
    return this.#inner.getCursor();
  }

  setCursor(patch: Partial<Omit<CursorDoc, 'stream_id'>>): Promise<CursorDoc> {
    return this.#inner.setCursor(patch);
  }

  loadSession(sessionId: string): Promise<SessionBundle | undefined> {
    return this.#inner.loadSession(sessionId);
  }

  count(store: StoreName, query?: ScanQuery): Promise<number> {
    return this.#inner.count(store, query);
  }
}
