/**
 * Local data layer — the web boot (slice 1 of the read path).
 *
 * The production-database sibling of `./shadowBoot.ts`:
 *
 *   `nini-shadow-<accountKey>`  shadow layer, comparison evidence only
 *   `nini-client-<accountKey>`  **this file**, the console's local read source
 *
 * The two layers share the frame stream and nothing else. Each one is handed
 * its own database name by the package (`shadowDatabaseName` /
 * `localDatabaseName`), so "the local layer wrote the shadow database" is not a
 * mistake a caller can make — the name comes from the factory that owns it.
 *
 * Layout of the slice — and why each piece is separate:
 *
 *   - `./shadowFrame.ts` — the envelope → frame mapping. Reused verbatim: the
 *     two layers consume the *same* stream, and a second hand-written mapping
 *     would be a second place for `seq: 0` / `server.hello` rules to drift.
 *   - `./localTap.ts` — the switch, the frame sink and the read seam. Zero
 *     imports, so the store (and its node tests) never resolve the package.
 *   - this file — the wiring. Everything the outside world owns
 *     (`localStorage`, IndexedDB, the composition root, the console) is
 *     injectable, so the node test proves both the `off` contract and the
 *     degraded path without a browser.
 *
 * ### One writer across windows/tabs (T1393)
 *
 * The desktop shell runs one app process with several windows, and a browser
 * can open several tabs; all of them share the same local database file. The
 * package's `TabCoordinator` (Web Locks `nini-db-writer` + `BroadcastChannel
 * ('nini-db')`) decides which one is the **single writer**:
 *
 *   - the leader installs the read provider, the frame sink (`feed`), the
 *     write provider and the write-capable read seam — the pre-T1393 behaviour;
 *   - a follower keeps reading from the shared database but installs **no**
 *     frame sink, exposes **no** write provider (`localWrite()` is `null`, so
 *     the store falls back to the network path) and its storage-mutating seam
 *     methods (`writeSession` / `writeSummaries` / `markReplicas` /
 *     `touchSession` / `evictBodies` / `requestIndex`) resolve neutral without
 *     touching the database;
 *   - `onRoleChange` toggles the seams at runtime (follower → leader attaches
 *     the sink fresh, leader → follower drops the held frames). `stopLocal()`
 *     stops the coordinator and releases the lock;
 *   - no Web Locks, no `BroadcastChannel`, a missing coordinator export in an
 *     older package/test fake, or a coordinator that throws on start all fall
 *     back to the **degraded single writer** (this tab is the writer) — never a
 *     crash, and at most one warn when the coordinator itself failed.
 *
 * Two hard rules, both demonstrated by `scripts/local-read.test.mjs`:
 *
 *   1. **Only an explicit `off` costs nothing.** The switch is read first; with
 *      `localStorage['nini.dataLayer'] === 'off'` (or `'shadow'`) the boot
 *      returns before any dynamic import, IndexedDB handle or frame buffer
 *      exists. **It is otherwise on by default** — and default-on does not mean
 *      default-crash: the database is opened only after the console connected,
 *      and every failure below degrades to the old read path.
 *   2. **Nothing here can break the console.** Every async edge (import, open,
 *      feed) is caught, reported with one `console.warn`, and ends in
 *      `status: 'degraded'` with the layer stopped and the read seam removed —
 *      the store then keeps its old network-only behaviour.
 *
 * A feed failure is **not** retried here: the composition has no replay/rebuild
 * callback (repair belongs to the store, which owns the transport), so a gap it
 * cannot close degrades the layer on purpose rather than letting it grow stale
 * silently.
 *
 * ## Which store (T648, T653)
 *
 * The desktop shell runs this same file (`apps/web/dist` inside the Tauri
 * webview), so the platform is detected here and **only the `StoragePort`
 * changes**. There is exactly one selection point (this file), never a second:
 *
 *   desktop  `SqliteStorage` + `./tauriSqlExecutor` (`db_*` over IPC, SQLCipher,
 *            file path and keychain item owned by the Rust side) — T648; no
 *            fallback (an unencrypted store must not be used).
 *   browser  `SqliteStorage` + `./sqliteWasm` (wasm + OPFS, one worker) — T653;
 *            `IndexedDbStorage` (`nini-client-<accountKey>`) is the fallback.
 *
 * Everything above the port — `createLocalWebLayer`, the outbox, the T647 read
 * seam and the T650 write seam — is identical, so a feature can never work on
 * one platform and silently take a different path on the other. Before the
 * desktop store is opened, `db_cipher` is read once: an empty version (not
 * SQLCipher) or a rejected open (legacy plaintext file / changed keychain item)
 * degrades to the network path with one warn instead of running unencrypted.
 *
 * ### The browser order, and why nothing here can white-screen (T653)
 *
 *   1. `detect()` the environment — **no worker is created** (`sqliteWasm/
 *      environment.ts`). Only a missing `Worker` / OPFS root is unsupported;
 *      cross-origin isolation and `SharedArrayBuffer` are diagnostics.
 *   2. Supported → build the wasm executor + `SqliteStorage` and `open()` the
 *      layer. The first statement (`ensureSchema`) is what proves the worker
 *      booted, so a dead worker surfaces here, not later.
 *   3. Anything in step 2 throws (worker fatal, `installOpfsSAHPoolVfs` refused,
 *      OPFS quota) → **one** warn, close what was built, and open the layer over
 *      IndexedDB instead. Same layer options, same seams: only the port differs.
 *   4. Neither store exists (no OPFS/Worker *and* no IndexedDB) → `degraded`
 *      with `no-local-store`, one warn, the console keeps the network path.
 *
 * ### Multi-tab (deliberate, temporary)
 *
 * `opfs-sahpool` holds the pool's files with synchronous handles, so a **second
 * tab** on the same pool directory gets a `fatal` from
 * `installOpfsSAHPoolVfs`. That is step 3 above: the second tab runs on
 * IndexedDB and warns once — it does not break, and it does not corrupt the
 * first tab's database. Writer coordination (T1393, above) makes sure only one
 * tab feeds/writes the shared local database; the store choice itself is
 * unchanged, and `localBootStats().wasm.used` still says which one this tab
 * opened.
 *
 * ### The local database is a materialised cache, not a second source of truth
 *
 * Switching the browser's store does **not** copy anything between stores. A
 * fresh SQLite database opens empty, `readSessions()`/`readSession()` answer
 * `[]`/`undefined` (= 需同步), and the store hydrates from the service exactly
 * like a first install — then back-fills what it fetched (T647). The event
 * stream (`feed`) keeps it warm from the attach position onward. So the storage
 * choice is a *cache implementation* detail: no migration, no dual-read, no
 * "which database has the newer row" question.
 */

import type {
  AccountScope,
  AgentClassMap,
  LocalWebLayer,
  LocalWebLayerOptions,
  StoragePort,
  SyncPolicyInput,
} from '@nini/client-data';

import {
  attachLocalSink,
  detachLocalTap,
  setLocalReadProvider,
  setLocalWriteProvider,
  localRequested,
  type LocalFlagStore,
  type LocalReadProvider,
  type LocalEvictionLike,
  type LocalEvictionPolicyLike,
  type LocalSyncStatsLike,
  type LocalWriteAckLike,
  type LocalWriteCommandLike,
  type LocalWriteProvider,
  type LocalReplayOutcomeLike,
} from './localTap';
import { toShadowFrame } from './shadowFrame';
import {
  createTauriSqlExecutor,
  isTauriRuntime,
  tauriDbCipher,
  tauriInvokeBridge,
} from './tauriSqlExecutor';

/** The composition root, narrowed to what the boot uses (one seam for tests). */
export interface LocalComposition {
  createLocalWebLayer(options: LocalWebLayerOptions): LocalWebLayer;
  /** `new IndexedDbStorage({ databaseName })` — handed the production name only. */
  createStorage(databaseName: string): StoragePort;
  /** `sha256Hex` from the package (account key derivation). */
  sha256Hex(text: string): string;
  /**
   * Desktop only: a `SqliteStorage` over the Tauri IPC executor (T648).
   *
   * Absent in a test fake and in older packages, in which case the boot keeps
   * `createStorage` (IndexedDB) even on the desktop shell. Async because the
   * SQLite half is imported lazily: the browser bundle must never resolve it.
   */
  createSqliteStorage?(): Promise<StoragePort>;
  /**
   * The package's own `localDatabaseName(scope)` — `nini-client-<accountKey>`.
   *
   * Optional only so a test fake (and an older package) can omit it; the wasm
   * executor needs the name **before** the layer is created, and this is the
   * package's formula rather than a second copy of it here.
   */
  localDatabaseName?(scope: AccountScope): string;
  /**
   * T1393 — the cross-window single-writer wiring, injected from the package
   * so this file never imports the coordinator at runtime (the node tests
   * compile this file with no package resolution).
   *
   * All three are optional: an older package (or a test fake) that lacks them
   * is treated as a **degraded single writer** — the pre-T1393 behaviour.
   */
  createCoordinator?(options: LocalCoordinatorOptionsLike): LocalCoordinatorLike;
  /** `createWebLocksLeaderLock()` — `null` when the platform has no Web Locks. */
  createLeaderLock?(): LocalLeaderLockLike | null;
  /** `createBroadcastChannelPort()` — `null` when there is no BroadcastChannel. */
  createChannel?(): LocalChannelLike | null;
}

/* ------------------------------------------- T1393: single-writer coordination */

/** Structural mirrors of the package's `LeaderLockPort` / `ChannelPort`. */
export interface LocalLeaderLockLike {
  request(lockName: string, onGranted: (release: () => void) => void): void;
}

export interface LocalChannelLike {
  post(message: unknown): void;
  subscribe(handler: (message: unknown) => void): () => void;
  close(): void;
}

/** The subset of `TabCoordinatorOptions` the boot passes. */
export interface LocalCoordinatorOptionsLike {
  tabId: string;
  lock: LocalLeaderLockLike | null;
  channel: LocalChannelLike | null;
  lockName?: string;
  heartbeatMs?: number;
  leaderLostMs?: number;
}

/** Structural mirror of the package's `TabCoordinator` (role + lifecycle). */
export interface LocalCoordinatorLike {
  readonly role: string;
  readonly degraded: boolean;
  readonly writable: boolean;
  start(): Promise<unknown>;
  stop(): void;
  onRoleChange?(handler: (role: string, previous: string) => void): () => void;
}

/** Injectable coordination options (`coordination: false` disables it). */
export interface LocalCoordinationOptions {
  enabled?: boolean;
  tabId?: string;
  /** Override the lock port (`null` = no Web Locks → degraded single writer). */
  lock?: LocalLeaderLockLike | null;
  /** Override the channel port (`null` = single tab). */
  channel?: LocalChannelLike | null;
  lockName?: string;
  heartbeatMs?: number;
  leaderLostMs?: number;
}

/** What `localBootStats().coordination` reports. */
export interface LocalCoordinationState {
  role: 'idle' | 'electing' | 'follower' | 'leader';
  /** True when this tab writes alone (no Web Locks / missing exports / fallback). */
  degraded: boolean;
  tabId: string;
}

/**
 * A loaded package module (or a fake shaped like it) may expose the coordinator
 * and its adapters directly instead of through the `LocalComposition`
 * factories. Accepting both keeps `loadModule: () => pkg` (real package) and
 * older/fake compositions on the same path.
 */
type CompositionWithCoordinationExports = LocalComposition & {
  TabCoordinator?: new (options: LocalCoordinatorOptionsLike) => LocalCoordinatorLike;
  createWebLocksLeaderLock?: () => LocalLeaderLockLike | null;
  createBroadcastChannelPort?: () => LocalChannelLike | null;
};

/* ------------------------------------------------- browser store (T653) */

/**
 * The (cheap, worker-free) answer to "can this page do wasm SQLite?".
 * Mirrors `sqliteWasm/environment.ts` without importing it — a test can answer
 * it directly, and `localBoot` never has to load the executor's chunk to ask.
 */
export interface LocalWasmEnvironmentReport {
  readonly supported: boolean;
  /** Hard failures (`no-worker` / `no-opfs`). */
  readonly reasons: readonly string[];
  /** Reported, never blocking (`not-cross-origin-isolated` / `no-shared-array-buffer`). */
  readonly diagnostics: readonly string[];
}

/** What a successful `create()` hands back: the port, plus one measured fact. */
export interface LocalWasmSelection {
  readonly storage: StoragePort;
  /** `select sqlite_version()` against the live connection (diagnostics only). */
  version?(): Promise<string | null>;
}

/**
 * The browser's SQLite store (wasm + OPFS). Injected whole so the node test can
 * drive every branch — supported, unsupported, and "booted then died" — without
 * a worker, a browser or a wasm binary.
 */
export interface LocalWasmStore {
  /** Static check: **must not** create a worker. */
  detect(): Promise<LocalWasmEnvironmentReport>;
  /** Build the executor + `SqliteStorage`. Throws when the worker cannot boot. */
  create(databaseName: string): Promise<LocalWasmSelection>;
}

export interface LocalLifecycle {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener?(type: string, listener: () => void): void;
}

export interface LocalBootDeps {
  /** `server.server_id` from `/api/info`; half of the account key. */
  serverId?: string | null;
  /** Console attach position (`store.lastSeq`) — see `anchorSeq` in the package. */
  anchorSeq?: number;
  /**
   * Optional override for the account suffix (`scope.account_key`), for an
   * operator debugging against a pinned database. Defaults to
   * `sha256('<server_id>:web').slice(0, 16)`, the same formula the shadow boot
   * uses, so both layers agree on "which account" without sharing a database.
   */
  accountKey?: string | null;
  /** `localStorage`-like. Defaults to `globalThis.localStorage`. */
  store?: LocalFlagStore | null;
  /** Defaults to `console.warn('[nini-local] …')`. */
  warn?: (message: string, detail?: unknown) => void;
  /** Test seam; defaults to a lazy `import('@nini/client-data')`. */
  loadModule?: () => Promise<LocalComposition>;
  /**
   * Test seam for the IndexedDB check; defaults to `typeof indexedDB !==
   * 'undefined'`. The browser still needs *some* local store, so this is only
   * consulted when the wasm store is unsupported or failed (T653).
   */
  hasIndexedDb?: () => boolean;
  /**
   * T653: the browser's SQLite store (wasm + OPFS). Defaults to the real
   * executor (`./sqliteWasm` + `@nini/client-data/storage-sqlite`); `null`
   * disables it, which is what a test that only cares about IndexedDB passes.
   * Ignored on the desktop shell, whose store is fixed by T648.
   */
  wasm?: LocalWasmStore | null;
  /**
   * Which local store this shell should use. Defaults to `isTauriRuntime()`:
   * the desktop shell gets SQLite (encrypted, `db_*` commands), a browser gets
   * wasm SQLite with IndexedDB as the fallback (T653). **Only the `StoragePort`
   * changes** — the local composition, the outbox and the read/write seams are
   * the same on both.
   */
  isDesktopRuntime?: () => boolean;
  /**
   * Desktop self-check at boot: `db_cipher` → the SQLCipher version, `null` only
   * when there is no desktop bridge. A blank version or a reject means "do not
   * run the local layer over a store whose encryption is not proven" and the
   * boot degrades to the network path (one warn, never a crash).
   */
  cipherProbe?: () => Promise<string | null>;
  /** The `pagehide` host; defaults to `globalThis` when it can register one. */
  lifecycle?: LocalLifecycle | null;
  now?: () => string;
  /**
   * T654 — the sync/eviction policy (partial: the package fills the defaults).
   * T655 is the only future writer (it reads the user's setting and passes it
   * here); the boot itself never invents a second default.
   */
  syncPolicy?: SyncPolicyInput | null;
  /**
   * T729 — the agent directory the package's rebuild gate needs (§9.3): a
   * rebuild may not tombstone a row that belongs to a non-core agent, and only
   * `/api/agents` can say which ids those are. A getter, not a snapshot: the
   * catalogue usually arrives *after* this boot, and each rebuild asks again.
   * `null` ⇒ unknown ⇒ the package refuses the rebuild rather than assume
   * "everything is core".
   */
  agentClasses?: () => AgentClassMap | null;
  /**
   * T1393 — single-writer coordination across windows/tabs sharing the local
   * database. Defaults to on with the package adapters; `false` (or
   * `{ enabled: false }`) keeps the pre-T1393 single-writer behaviour, and the
   * port overrides exist for node tests.
   */
  coordination?: LocalCoordinationOptions | false;
}

export type LocalBootStatus = 'disabled' | 'running' | 'degraded';

export interface LocalBootResult {
  status: LocalBootStatus;
  /** Set when `status: 'degraded'` — a short machine-readable cause. */
  reason?: string;
  /** Present once the layer started (also on a repeated call). */
  layer?: LocalWebLayer;
  accountKey?: string;
  databaseName?: string;
}

interface LocalRuntime {
  layer: LocalWebLayer;
  accountKey: string;
  /** The `server_id` this layer was opened for (`null` for an account override). */
  serverId: string | null;
  anchorSeq: number;
  /** Which `StoragePort` the layer opened — diagnostics, never a branch. */
  storage: LocalStorageKind;
  /** The storage's own probed capability (`'fts5'` on SQLite, `'none'` on IDB). */
  searchCapability: LocalSearchCapability | null;
  warn: (message: string, detail?: unknown) => void;
  now: () => string;
  /** Frames handed to `feed()`, serialised so the cursor cannot interleave. */
  chain: Promise<void>;
  fed: number;
  rejected: number;
  skipped: number;
  /** T1393: true while this tab owns the local writer role. */
  writable: boolean;
  /** T1393: whether the boot currently has a frame sink attached. */
  sinkAttached: boolean;
  /** T1393: coordination wiring, `null` when disabled. */
  coordination: LocalCoordinationRuntime | null;
}

interface LocalCoordinationRuntime {
  tabId: string;
  coordinator: LocalCoordinatorLike | null;
  channel: LocalChannelLike | null;
  ownedChannel: boolean;
  unsubscribe: (() => void) | null;
}

/** The platform stores: IndexedDB (browser fallback) and SQLite (desktop/wasm). */
export type LocalStorageKind = 'indexeddb' | 'sqlite';

/**
 * A storage's probed search capability (mirrors the package's `SearchCapability`,
 * which the barrel does not export). `'fts5'` is what a SQLite store reports when
 * its probe created the FTS table; IndexedDB reports `'none'`.
 */
export type LocalSearchCapability = 'fts5' | 'linear' | 'none';

/** What `localBootStats().wasm` reports (T653) — measured, never assumed. */
export interface LocalWasmDiagnostics {
  /** `worker && opfs` at boot (`environment.ts`); isolation is a diagnostic. */
  supported: boolean;
  readonly reasons: readonly string[];
  readonly diagnostics: readonly string[];
  /** `select sqlite_version()` — `null` unless the wasm store actually opened. */
  sqliteVersion: string | null;
  /** True when **this** console's store is the wasm one (false on a fallback). */
  used: boolean;
}

let running: LocalRuntime | null = null;
/** Set after a degrade so a reconnect cannot loop on the same failure. */
let degradedReason: string | null = null;
/** The `pagehide` subscription the current boot owns (removed on stop). */
let pageHide: { lifecycle: LocalLifecycle; listener: () => void } | null = null;
/**
 * The last boot's wasm environment/measurement, kept after `stopLocal()` so the
 * debug surface can still answer "why IndexedDB?".
 */
let wasmDiagnostics: LocalWasmDiagnostics | null = null;
/**
 * One warning per boot attempt for "wasm died, using IndexedDB". A reconnect
 * while the layer runs cannot reach the warning again (the boot is idempotent),
 * and an explicit `stopLocal()` starts a fresh attempt — so a genuine retry may
 * warn once more, while a reconnect storm cannot.
 */
let wasmFailureWarned = false;

/* --------------------------------------------------------------- frame tap */

/**
 * The sink `./localTap` installs once the layer runs. Frames arrive from
 * `useStore.handleEvent` through `publishLocalFrame`, i.e. from the same stream
 * the console renders — the local database is fed exactly what the store saw.
 */
function dispatch(event: unknown): void {
  const current = running;
  // T1393: a follower never feeds the database; the sink is detached on role
  // change, and this guard closes the synchronous window around the toggle.
  if (!current || !current.writable) return;

  const mapped = toShadowFrame(event);
  if (!mapped.ok) {
    current.rejected += 1;
    if (current.rejected === 1) {
      current.warn(`本地数据层丢弃了无法映射的帧（${mapped.reason}）：后续 seq 会出现空洞`, event);
    }
    return;
  }
  current.fed += 1;
  current.chain = current.chain
    .then(async () => {
      const outcome = await current.layer.feed(mapped.frame);
      if (outcome === 'skipped') current.skipped += 1;
    })
    .catch((error: unknown) => {
      // No replay/rebuild callback: a gap this layer cannot close would leave
      // the local database silently stale, which is worse than not reading from
      // it at all. Degrade once, and the store goes back to the network.
      degrade(current, describe(error) || 'feed-failed', error);
    });
}

/* ----------------------------------------------------- T1393 coordination */

function resolveTabId(explicit?: string): string {
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  const random = Math.random().toString(36).slice(2, 10);
  return `local-${Date.now().toString(36)}-${random}`;
}

/**
 * Build + start the per-boot `TabCoordinator` through the composition seam.
 *
 * Never throws: a missing factory (older package / test fake), a missing
 * adapter (no Web Locks / no BroadcastChannel) or a start failure all return
 * a `coordinator: null` runtime so the caller falls back to the degraded
 * single writer. Only an actual construction/start failure warns.
 */
async function startCoordination(
  option: LocalBootDeps['coordination'],
  module: LocalComposition,
  warn: (message: string, detail?: unknown) => void,
): Promise<LocalCoordinationRuntime | null> {
  if (option === false) return null;
  const config = option ?? {};
  if (config.enabled === false) return null;
  const tabId = resolveTabId(config.tabId);
  const exportsModule = module as CompositionWithCoordinationExports;
  const CoordinatorCtor =
    typeof exportsModule.TabCoordinator === 'function' ? exportsModule.TabCoordinator : null;
  const create =
    module.createCoordinator ??
    (CoordinatorCtor
      ? (options: LocalCoordinatorOptionsLike): LocalCoordinatorLike =>
          new CoordinatorCtor(options)
      : null);
  if (typeof create !== 'function') {
    // Older package / fake without coordination exports: pre-T1393 behaviour,
    // reported as degraded single writer. No extra warn.
    return { tabId, coordinator: null, channel: null, ownedChannel: false, unsubscribe: null };
  }

  let channel: LocalChannelLike | null = null;
  let ownedChannel = false;
  let coordinator: LocalCoordinatorLike | null = null;
  try {
    const lock =
      config.lock !== undefined
        ? config.lock
        : typeof module.createLeaderLock === 'function'
          ? module.createLeaderLock()
          : typeof exportsModule.createWebLocksLeaderLock === 'function'
            ? exportsModule.createWebLocksLeaderLock()
            : null;
    if (config.channel !== undefined) {
      channel = config.channel;
    } else if (typeof module.createChannel === 'function') {
      channel = module.createChannel();
      ownedChannel = channel !== null;
    } else if (typeof exportsModule.createBroadcastChannelPort === 'function') {
      channel = exportsModule.createBroadcastChannelPort();
      ownedChannel = channel !== null;
    }
    const options: LocalCoordinatorOptionsLike = { tabId, lock, channel };
    if (config.lockName !== undefined) options.lockName = config.lockName;
    if (config.heartbeatMs !== undefined) options.heartbeatMs = config.heartbeatMs;
    if (config.leaderLostMs !== undefined) options.leaderLostMs = config.leaderLostMs;
    coordinator = create(options);
    await coordinator.start();
    return { tabId, coordinator, channel, ownedChannel, unsubscribe: null };
  } catch (error) {
    try {
      coordinator?.stop();
    } catch {
      // A failed construction may leave nothing to stop.
    }
    if (ownedChannel && channel) {
      try {
        channel.close();
      } catch {
        // A broken channel must not mask the original failure.
      }
    }
    warn('本地写者协调器启动失败，回退为单写者（仅本窗口写本地库）', error);
    return { tabId, coordinator: null, channel: null, ownedChannel: false, unsubscribe: null };
  }
}

/** Apply the coordinator's current role to this boot's seams. Idempotent. */
function applyCoordinatedRole(runtime: LocalRuntime, coordinator: LocalCoordinatorLike): void {
  if (coordinator.writable) {
    applyLeader(runtime);
    return;
  }
  // Not the writer: drop the write provider and gate every mutator now.
  runtime.writable = false;
  setLocalWriteProvider(null);
  if (coordinator.role === 'electing' && !runtime.sinkAttached) {
    // Initial election can be granted a task later: leave `./localTap` as it
    // is (armed and holding a bounded tail of frames) so the leader that wins
    // the lock still gets what arrived during the open. After a follower it is
    // already detached/disabled, so nothing is queued here.
    return;
  }
  applyFollower(runtime);
}

function applyLeader(runtime: LocalRuntime): void {
  if (runtime.writable && runtime.sinkAttached) return;
  runtime.writable = true;
  setLocalWriteProvider(writeSeam(runtime.layer, () => runtime.writable));
  if (!runtime.sinkAttached) {
    attachLocalSink(dispatch);
    runtime.sinkAttached = true;
  }
}

function applyFollower(runtime: LocalRuntime): void {
  runtime.writable = false;
  runtime.sinkAttached = false;
  // Drops the sink, the held frames and the local write provider (localTap's
  // `detachLocalTap` clears all three); the read provider is left installed.
  detachLocalTap();
  setLocalWriteProvider(null);
}

function stopCoordination(current: LocalRuntime | null): void {
  const coord = current?.coordination;
  if (!coord || !current) return;
  const coordinator = coord.coordinator;
  coord.coordinator = null;
  try {
    coord.unsubscribe?.();
  } catch {
    // A torn-down channel is not worth an exception on the way out.
  }
  coord.unsubscribe = null;
  try {
    coordinator?.stop();
  } catch {
    // Already stopped.
  }
  if (coord.ownedChannel && coord.channel) {
    try {
      coord.channel.close();
    } catch {
      // Best-effort channel cleanup.
    }
  }
  coord.channel = null;
  current.coordination = null;
}

function coordinationState(current: LocalRuntime): LocalCoordinationState | null {
  const coord = current.coordination;
  if (!coord) return null;
  const coordinator = coord.coordinator;
  if (!coordinator) return { role: 'leader', degraded: true, tabId: coord.tabId };
  return {
    role: asCoordRole(coordinator.role),
    degraded: coordinator.degraded === true,
    tabId: coord.tabId,
  };
}

function asCoordRole(value: unknown): LocalCoordinationState['role'] {
  return value === 'leader' || value === 'follower' || value === 'electing' || value === 'idle'
    ? value
    : 'idle';
}

/* -------------------------------------------------------------------- boot */

/**
 * Start the local read layer. **On by default**; only an explicit
 * `localStorage['nini.dataLayer'] === 'off'` (kill switch) or `'shadow'`
 * (shadow-only debugging) turns it off. Idempotent: a second call while running
 * returns the same layer, so a reconnect cannot open a second database handle.
 */
export async function startLocal(deps: LocalBootDeps = {}): Promise<LocalBootResult> {
  const store = deps.store === undefined ? defaultLocalStorage() : deps.store;
  const warn = deps.warn ?? defaultWarn;

  // 1. The switch, before anything else. Only the explicit opt-outs end here.
  if (!localRequested(store)) return { status: 'disabled' };

  if (running) {
    return {
      status: 'running',
      layer: running.layer,
      accountKey: running.accountKey,
      databaseName: running.layer.databaseName,
    };
  }
  // A degraded boot does not retry on every reconnect: the failure would repeat
  // (a closed IDB, a broken import) and each retry is another warn in the
  // console. `stopLocal()` is what clears it.
  if (degradedReason) return { status: 'degraded', reason: degradedReason };

  // 2. Platform + identity. Both are "no" more often than "yes".
  //
  // T648: the desktop shell stores locally in **SQLite** (encrypted, Rust side)
  // instead of IndexedDB. T653: the browser prefers **wasm SQLite over OPFS** and
  // falls back to IndexedDB. That is the only difference — the layer, the outbox
  // and the read/write seams are the same object on both platforms, so the
  // T647/T650 paths never fork by platform.
  wasmDiagnostics = null;
  const desktop = (deps.isDesktopRuntime ?? isTauriRuntime)();
  let hasIndexedDbNow = true;
  let wasmEnvironment: LocalWasmEnvironmentReport | null = null;
  if (desktop) {
    // Self-check before anything opens: an unencrypted store must not be used, and
    // a store that cannot be decrypted (legacy plaintext file / replaced keychain
    // item) must not crash the console either. Both degrade to the network path.
    const probe = deps.cipherProbe ?? (() => tauriDbCipher());
    try {
      const cipher = await probe();
      if (!cipher || !cipher.trim()) {
        return degradedOnly(
          warn,
          'sqlcipher-unavailable',
          '桌面本地库不是 SQLCipher（cipher_version 为空），已降级（控制台继续走网络读）',
        );
      }
    } catch (error) {
      const reason = describe(error) || 'db-unavailable';
      return degradedOnly(
        warn,
        `client-data-db: ${reason}`,
        `桌面本地库不可用，已降级（控制台继续走网络读）：${reason}`,
      );
    }
  } else {
    // T653: two stores, one winner. Ask the wasm side first (no worker yet);
    // only if *neither* exists is this browser unsupported.
    const hasIndexedDb = deps.hasIndexedDb ?? (() => typeof indexedDB !== 'undefined');
    hasIndexedDbNow = hasIndexedDb();
    const wasm = deps.wasm === null ? null : (deps.wasm ?? defaultWasmStore());
    if (wasm) {
      wasmEnvironment = await detectWasm(wasm);
      wasmDiagnostics = {
        supported: wasmEnvironment.supported,
        reasons: wasmEnvironment.reasons,
        diagnostics: wasmEnvironment.diagnostics,
        sqliteVersion: null,
        used: false,
      };
    }
    if (!hasIndexedDbNow && !wasmEnvironment?.supported) {
      return degradedOnly(
        warn,
        'no-local-store',
        '本地数据层未启动：当前环境既没有 OPFS/Worker（wasm SQLite），也没有 IndexedDB',
      );
    }
  }
  const serverId =
    typeof deps.serverId === 'string' && deps.serverId.trim() ? deps.serverId.trim() : null;
  const override =
    typeof deps.accountKey === 'string' && deps.accountKey.trim() ? deps.accountKey.trim() : null;
  if (!serverId && !override) {
    return degradedOnly(warn, 'no-account', '本地数据层未启动：还没有 server_id');
  }
  const anchorSeq = toSeq(deps.anchorSeq ?? 0);
  // T654: one policy for every store branch. `null` = the package's defaults.
  const syncPolicy = deps.syncPolicy ?? null;
  // T729: the rebuild gate's directory (a getter; the catalogue may arrive later).
  const agentClasses = deps.agentClasses;
  const now = deps.now ?? (() => new Date().toISOString());
  const lifecycle = deps.lifecycle === undefined ? defaultLifecycle() : deps.lifecycle;

  let layer: LocalWebLayer | null = null;
  let desktopStorage: StoragePort | null = null;
  /** The port the running layer was actually opened over (stats/diagnostics). */
  let usedStorage: StoragePort | null = null;
  /** Which store won (`'sqlite'` covers both Tauri and wasm) — stats only. */
  let storageKind: LocalStorageKind = 'indexeddb';
  let runtime: LocalRuntime | null = null;
  try {
    const module = await (deps.loadModule ?? loadComposition)();
    const accountKey = override ?? module.sha256Hex(`${serverId}:${LOCAL_USER_ID}`).slice(0, 16);
    const scope: AccountScope = {
      server_id: serverId ?? 'unknown',
      user_id: LOCAL_USER_ID,
      account_key: accountKey,
    };

    if (desktop) {
      // The desktop store is created **once** and handed to the layer as its
      // storage factory: `SqliteStorage` ignores the database name (the Rust side
      // owns the file path), so there is nothing per-name to build.
      const sqliteStorage =
        typeof module.createSqliteStorage === 'function'
          ? await module.createSqliteStorage()
          : null;
      desktopStorage = sqliteStorage;
      usedStorage = sqliteStorage;
      storageKind = sqliteStorage ? 'sqlite' : 'indexeddb';

      layer = module.createLocalWebLayer({
        scope,
        // The factory is handed the layer's own name (`nini-client-<key>`); this
        // is the only database this boot may open — for IndexedDB that means the
        // name, for SQLite it is the logical scope of the one file Rust opened.
        storage: (databaseName) => sqliteStorage ?? module.createStorage(databaseName),
        anchorSeq,
        policy: syncPolicy,
        agentClasses,
      });
      await layer.open();
    } else {
      /* ------------------------- T653: wasm SQLite, then IndexedDB ------- */
      const wasmStore = deps.wasm === null ? null : (deps.wasm ?? defaultWasmStore());
      if (wasmStore && wasmEnvironment?.supported) {
        // The executor needs the layer's own name up front: it *is* the OPFS file
        // name. The package owns that formula (`localDatabaseName`).
        const databaseName = layerDatabaseName(module, scope);
        let candidate: LocalWebLayer | null = null;
        try {
          const selection = await wasmStore.create(databaseName);
          const port = selection.storage;
          candidate = module.createLocalWebLayer({
            scope,
            anchorSeq,
            policy: syncPolicy,
            agentClasses,
            // One executor, one file: the name was fixed at `create()`, so there
            // is nothing per-name left to build.
            storage: () => port,
          });
          // `open()` runs `ensureSchema`, i.e. the first real statement: that is
          // what proves the worker booted (a second tab fails exactly here).
          await candidate.open();
          layer = candidate;
          usedStorage = port;
          storageKind = 'sqlite';
          if (wasmDiagnostics) {
            wasmDiagnostics.used = true;
            // Measured, and cosmetic: a failed version query must not undo a
            // working store (nor turn into a second warn).
            try {
              wasmDiagnostics.sqliteVersion = (await selection.version?.()) ?? null;
            } catch {
              wasmDiagnostics.sqliteVersion = null;
            }
          }
        } catch (error) {
          // One warn, then IndexedDB. A dead worker (or a second tab that cannot
          // take the pool) must not cost the console its local layer, and must
          // never blank it.
          if (candidate) await candidate.close().catch(() => undefined);
          if (wasmDiagnostics) wasmDiagnostics.used = false;
          warnWasmFallback(warn, error);
          layer = null;
          usedStorage = null;
        }
      }
      if (!layer) {
        // IndexedDB: the documented fallback (and the only store before T653).
        if (!hasIndexedDbNow) {
          // wasm was supported a moment ago but is now dead, and there is nothing
          // to fall back to — the outer catch degrades with the real reason.
          throw new Error('wasm SQLite 不可用，且当前环境没有 IndexedDB');
        }
        const created = module.createLocalWebLayer({
          scope,
          anchorSeq,
          policy: syncPolicy,
          agentClasses,
          // The factory is handed the layer's own name (`nini-client-<key>`).
          storage: (databaseName) => {
            const port = module.createStorage(databaseName);
            usedStorage = port;
            return port;
          },
        });
        await created.open();
        layer = created;
        storageKind = 'indexeddb';
      }
    }

    runtime = {
      layer,
      accountKey,
      serverId,
      anchorSeq,
      storage: storageKind,
      searchCapability: searchCapabilityOf(usedStorage),
      warn,
      now,
      chain: Promise.resolve(),
      fed: 0,
      rejected: 0,
      skipped: 0,
      writable: false,
      sinkAttached: false,
      coordination: null,
    };
    degradedReason = null;

    // 3. T1393 — single writer across windows/tabs. Decide before attaching the
    //    seams: the leader gets the pre-T1393 wiring, a follower only reads.
    const live = runtime;
    const coord = await startCoordination(deps.coordination, module, warn);
    live.coordination = coord;
    running = live;

    // The read provider is installed for both roles (reads from the shared DB
    // are always fine); its mutators check the live `writable` flag.
    setLocalReadProvider(readSeam(layer, () => live.writable));
    attachPageHide(lifecycle);

    if (coord?.coordinator) {
      applyCoordinatedRole(live, coord.coordinator);
      try {
        coord.unsubscribe =
          coord.coordinator.onRoleChange?.(() => {
            const current = coord.coordinator;
            if (running !== live || !current) return;
            applyCoordinatedRole(live, current);
          }) ?? null;
      } catch (error) {
        // A coordinator without a usable role hook stays at its initial role;
        // a later transition can never crash the console.
        warn('本地写者协调器无法监听角色变化，保持当前读写状态', error);
      }
    } else {
      // Degraded single writer (no coordination exports / disabled / failed):
      // the pre-T1393 behaviour, unchanged.
      applyLeader(live);
    }

    return {
      status: 'running',
      layer,
      accountKey,
      databaseName: layer.databaseName,
    };
  } catch (error) {
    if (runtime && running === runtime) running = null;
    stopCoordination(runtime);
    detachPageHide();
    detachLocalTap();
    setLocalReadProvider(null);
    setLocalWriteProvider(null);
    const reason = describe(error) || 'start-failed';
    warn('本地数据层启动失败，已降级（控制台继续走网络读）', error);
    if (layer) await layer.close().catch(() => undefined);
    // A storage built before `createLocalWebLayer` could see the error (a layer
    // constructor that throws) still holds a handle; close it here.
    else if (desktopStorage) await desktopStorage.close().catch(() => undefined);
    degradedReason = reason;
    return { status: 'degraded', reason };
  }
}

/** Close the local database. Safe to call when nothing is running. */
export async function stopLocal(): Promise<void> {
  detachPageHide();
  const current = running;
  running = null;
  degradedReason = null;
  // An explicit stop means the next `startLocal` is a fresh attempt, so the
  // "wasm died, using IndexedDB" warning is allowed once more.
  wasmFailureWarned = false;
  if (current) current.writable = false;
  stopCoordination(current);
  detachLocalTap();
  setLocalReadProvider(null);
  setLocalWriteProvider(null);
  if (!current) return;
  await current.chain.catch(() => undefined);
  await current.layer.close().catch(() => undefined);
}

/** The running layer (tests / devtools); `null` when off. */
export function localLayer(): LocalWebLayer | null {
  return running?.layer ?? null;
}

/**
 * Which server/account the running layer was opened for, or `null` when off.
 *
 * P1 cold start: a layer opened early from a cached `server_id` can be checked
 * against the real `/api/info` answer before the console trusts it — a mismatch
 * (switched host) means `stopLocal()` + `startLocal()` for the real id, never
 * writing into the wrong account.
 */
export function localBootIdentity(): {
  serverId: string | null;
  accountKey: string;
  databaseName: string;
} | null {
  if (!running) return null;
  return {
    serverId: running.serverId,
    accountKey: running.accountKey,
    databaseName: running.layer.databaseName,
  };
}

/** Resolves once every frame handed to `feed()` has settled (tests, teardown). */
export function localIdle(): Promise<void> {
  return running?.chain ?? Promise.resolve();
}

/** Read-only counters for the debug surface (never invented: 0 until it runs). */
export function localBootStats(): {
  status: LocalBootStatus;
  database: string | null;
  /** Which store the running layer opened (`null` when nothing runs). */
  storage: LocalStorageKind | null;
  /**
   * The storage's own probed search capability (`'fts5'` on SQLite; `'none'` on
   * IndexedDB, which only scans). `null` until a layer runs — T651 owns the UI,
   * this is the measurement it will read.
   */
  searchCapability: LocalSearchCapability | null;
  /** T653: what the browser's wasm store could do, and whether it won. */
  wasm: LocalWasmDiagnostics | null;
  /** T1393: who this tab is in the cross-window single-writer coordination. */
  coordination: LocalCoordinationState | null;
  fed: number;
  skipped: number;
  rejected: number;
  degraded: string | null;
} {
  return {
    status: running ? 'running' : degradedReason ? 'degraded' : 'disabled',
    database: running?.layer.databaseName ?? null,
    storage: running?.storage ?? null,
    searchCapability: running?.searchCapability ?? null,
    wasm: wasmDiagnostics,
    coordination: running ? coordinationState(running) : null,
    fed: running?.fed ?? 0,
    skipped: running?.skipped ?? 0,
    rejected: running?.rejected ?? 0,
    degraded: degradedReason,
  };
}

/* --------------------------------------------------------------- internals */

/**
 * The thin interface the store sees. Every method rejects on a closed/faulty
 * database; the store catches once, warns once and falls back — that contract is
 * stated in `./localTap` so no caller assumes these are safe.
 */
function readSeam(
  layer: LocalWebLayer,
  canWrite: () => boolean = () => true,
): LocalReadProvider {
  return {
    // Reads are always served — a follower reads the shared database.
    readSessions: () => layer.readSessions(),
    readSession: (sessionId, options) => layer.readSession(sessionId, options),
    // T1393: every mutator is gated on the write role. A follower's call
    // resolves neutral (same shape as "nothing to do"), never touching storage
    // and never throwing into the console.
    writeSession: (bundle) => (canWrite() ? layer.writeSession(bundle) : Promise.resolve(0)),
    // T654: the summary half of the read path. Guarded for an older package
    // that has no policy surface — the console then behaves exactly as before.
    ...(typeof layer.writeSummaries === 'function'
      ? {
          writeSummaries: (rows: ReadonlyArray<Record<string, unknown>>) =>
            canWrite() ? layer.writeSummaries(rows) : Promise.resolve(0),
        }
      : {}),
    // T727: the one `replicas` writer. Guarded like the summary seam so an
    // older package (no `local_state` surface) simply never promotes a copy.
    ...(typeof layer.markReplicas === 'function'
      ? {
          markReplicas: (updates: ReadonlyArray<{ id: string; last_seen_at: string }>) =>
            canWrite() ? layer.markReplicas(updates) : Promise.resolve(0),
        }
      : {}),
    ...(typeof layer.touchSession === 'function'
      ? {
          touchSession: (sessionId: string, at?: string) =>
            canWrite() ? layer.touchSession(sessionId, at) : Promise.resolve(),
        }
      : {}),
    ...(typeof layer.syncStats === 'function'
      ? {
          syncStats: async (): Promise<LocalSyncStatsLike> => {
            const stats = await layer.syncStats();
            return {
              sessions: stats.sessions,
              bytes: stats.bytes,
              policy: stats.policy,
            };
          },
        }
      : {}),
    ...(typeof layer.evictBodies === 'function'
      ? {
          evictBodies: (options?: {
            signal?: AbortSignal;
            nowMs?: number;
            policy?: LocalEvictionPolicyLike | null;
          }): Promise<LocalEvictionLike> =>
            canWrite() ? layer.evictBodies(options) : Promise.resolve({ evicted: [] }),
        }
      : {}),
    // T651: search is optional too — a layer from an older build has none, and
    // the console then keeps its pre-search behaviour (no local search box).
    ...(typeof layer.search === 'function'
      ? {
          search: (query: { text: string; limit?: number; cursor?: string; sessionId?: string }) =>
            layer.search(query),
        }
      : {}),
    ...(typeof layer.requestIndex === 'function'
      ? {
          requestIndex: (sessionId: string) =>
            canWrite() ? layer.requestIndex(sessionId) : Promise.resolve(),
        }
      : {}),
    ...(typeof layer.searchProgress === 'function'
      ? { searchProgress: () => layer.searchProgress() }
      : {}),
    ...(typeof layer.searchBudget === 'function'
      ? { searchBudget: () => layer.searchBudget() }
      : {}),
    // `searchCapability` is a getter on the layer; read it structurally so an
    // older layer (no search surface) reports `null` instead of `undefined`.
    get searchCapability() {
      const value = (layer as { searchCapability?: unknown }).searchCapability;
      return typeof value === 'string' ? value : null;
    },
    get syncPolicy() {
      return layer.syncPolicy;
    },
    get status() {
      const status = layer.status as {
        open?: boolean;
        database_name?: string;
        persisted_seq?: number;
      };
      return {
        open: status.open,
        database_name: status.database_name,
        ...(typeof status.persisted_seq === 'number'
          ? { persisted_seq: status.persisted_seq }
          : {}),
      };
    },
  };
}

/**
 * The write half of the same seam. Same contract: every method may reject, the
 * store warns once and falls back to the plain network path — a broken local
 * database must never stop a message from being sent. A layer from an older
 * build (no write surface) simply yields no writer.
 */
function writeSeam(
  layer: LocalWebLayer,
  canWrite: () => boolean = () => true,
): LocalWriteProvider | null {
  if (typeof layer.enqueueWrite !== 'function') return null;
  // T1393: a follower exposes no write provider; if a caller kept a reference
  // across a step-down, every call rejects (the store's contract already
  // catches once and keeps the network path).
  const readOnly = (): Promise<never> =>
    Promise.reject(new Error('本地数据层当前窗口是只读跟随者（写者已切换）'));
  return {
    // The seam is typed structurally so `store/useStore.ts` never resolves the
    // package; the cast is the one place the two shapes meet.
    enqueueWrite: (command: LocalWriteCommandLike) =>
      canWrite()
        ? layer.enqueueWrite(command as Parameters<LocalWebLayer['enqueueWrite']>[0])
        : readOnly(),
    pendingWrites: () => (canWrite() ? layer.pendingWrites() : readOnly()),
    ackWrite: (localId: string, ack?: LocalWriteAckLike) =>
      canWrite()
        ? layer.ackWrite(localId, ack as Parameters<LocalWebLayer['ackWrite']>[1])
        : readOnly(),
    rejectWrite: (localId: string, reason?: unknown) =>
      canWrite() ? layer.rejectWrite(localId, reason) : readOnly(),
    settleWrite: (localId: string) => (canWrite() ? layer.settleWrite(localId) : readOnly()),
    replayPending: (send: (command: never) => Promise<LocalReplayOutcomeLike>) =>
      canWrite()
        ? layer.replayPending(
            send as unknown as Parameters<LocalWebLayer['replayPending']>[0],
          )
        : readOnly(),
  };
}

function degrade(current: LocalRuntime, reason: string, detail?: unknown): void {
  if (running !== current) return; // already degraded by an earlier frame
  running = null;
  degradedReason = reason;
  current.writable = false;
  stopCoordination(current);
  detachPageHide();
  detachLocalTap();
  setLocalReadProvider(null);
  setLocalWriteProvider(null);
  current.warn(`本地数据层已停用，读路径回退到网络：${reason}`, detail);
  void current.chain.catch(() => undefined);
  void current.layer.close().catch(() => undefined);
}

/**
 * `pagehide` closes the database handle. There is no flush to await here: the
 * layer's write-behind is a 200ms batch and the page is going away either way —
 * the tail is lost, and the next boot's `anchorSeq` says so honestly (coverage
 * starts at the attach position) instead of pretending the gap was covered.
 */
function attachPageHide(lifecycle: LocalLifecycle | null): void {
  detachPageHide();
  if (!lifecycle || typeof lifecycle.addEventListener !== 'function') return;
  const listener = (): void => {
    void stopLocal();
  };
  try {
    lifecycle.addEventListener('pagehide', listener);
    pageHide = { lifecycle, listener };
  } catch {
    pageHide = null;
  }
}

function detachPageHide(): void {
  const current = pageHide;
  pageHide = null;
  if (!current) return;
  try {
    current.lifecycle.removeEventListener?.('pagehide', current.listener);
  } catch {
    // A torn-down window is not worth an exception on the way out.
  }
}

function defaultLifecycle(): LocalLifecycle | null {
  const host = globalThis as unknown as Partial<LocalLifecycle>;
  if (typeof host.addEventListener !== 'function') return null;
  return host as LocalLifecycle;
}

function degradedOnly(
  warn: (message: string, detail?: unknown) => void,
  reason: string,
  message: string,
): LocalBootResult {
  warn(message);
  return { status: 'degraded', reason };
}

function defaultLocalStorage(): LocalFlagStore | null {
  // `typeof window` first: Node exposes a `localStorage` getter that warns (and
  // returns undefined) unless the process was started with `--localstorage-file`.
  if (typeof window === 'undefined') return null;
  try {
    const store = (globalThis as { localStorage?: LocalFlagStore }).localStorage;
    return store ?? null;
  } catch {
    return null;
  }
}

function defaultWarn(message: string, detail?: unknown): void {
  if (detail === undefined) console.warn(`[nini-local] ${message}`);
  else console.warn(`[nini-local] ${message}`, detail);
}

/* --------------------------------------------------- browser store (T653) */

/**
 * How long the wasm worker gets to boot **and** open the database.
 *
 * Well inside the executor's 60s default because this boot is optional: a second
 * tab that cannot take the pool must degrade to IndexedDB in seconds, not hold a
 * dead attempt for a minute. A cold profile (wasm fetch + pool install) needs a
 * fraction of this.
 */
const WASM_BOOT_TIMEOUT_MS = 15_000;

/**
 * The real browser store: the OPFS executor (`./sqliteWasm`) behind the
 * package's own `SqliteStorage` — the same class the desktop uses, only the
 * `SqlExecutor` differs.
 *
 * Both halves are loaded lazily: `./sqliteWasm/executor` drags the worker chunk
 * and the `.wasm` asset, and a page that ends up on IndexedDB must not pay for
 * them.
 */
function defaultWasmStore(): LocalWasmStore {
  return {
    async detect(): Promise<LocalWasmEnvironmentReport> {
      try {
        const { detectSqliteWasmEnvironment } = await import('./sqliteWasm/environment');
        const environment = detectSqliteWasmEnvironment();
        return {
          supported: environment.supported,
          reasons: [...environment.reasons],
          diagnostics: [...environment.diagnostics],
        };
      } catch {
        // The probe chunk itself failed to load (an old cached bundle, a CSP
        // block). That is not fatal: it reads as "no wasm store here".
        return { supported: false, reasons: ['probe-failed'], diagnostics: [] };
      }
    },

    async create(databaseName: string): Promise<LocalWasmSelection> {
      const [{ createSqliteWasmExecutor }, { SqliteStorage, SEARCH_INDEX_BUDGET_BYTES }] =
        await Promise.all([
          import('./sqliteWasm/executor'),
          // The platform-neutral half (`SqlExecutor` only): the package's `./sqlite`
          // entry pulls `node:sqlite` and must never reach a browser bundle.
          import('@nini/client-data/storage-sqlite'),
        ]);
      const executor = createSqliteWasmExecutor({
        database: databaseName,
        bootTimeoutMs: WASM_BOOT_TIMEOUT_MS,
      });
      const storage = new SqliteStorage({
        executor,
        // T651: the browser is the **on-demand** end (§11). `full` would index
        // every synced transcript on open — a full-history index is exactly
        // what this slice refuses to build. `onDemand` indexes only sessions a
        // write or `requestIndex()` touched, under the 64 MB ceiling.
        searchScope: 'onDemand',
        onDemandBudgetBytes: SEARCH_INDEX_BUDGET_BYTES,
        // `SqliteStorage.close()` is what terminates the worker and gives the
        // pool's handles back — without it a reload hangs on the pool lock.
        onClose: () => executor.close(),
      });
      return {
        storage,
        async version() {
          const row = await executor.get<{ version?: string }>(
            'select sqlite_version() as version',
          );
          const value = row?.version;
          return typeof value === 'string' ? value : null;
        },
      };
    },
  };
}

/** `detect()` may never reject: a probe that throws is "unsupported". */
async function detectWasm(store: LocalWasmStore): Promise<LocalWasmEnvironmentReport> {
  try {
    return await store.detect();
  } catch {
    return { supported: false, reasons: ['probe-failed'], diagnostics: [] };
  }
}

/** The single "wasm died" warning (see `wasmFailureWarned`). */
function warnWasmFallback(warn: (message: string, detail?: unknown) => void, error: unknown): void {
  if (wasmFailureWarned) return;
  wasmFailureWarned = true;
  warn(
    `本地 SQLite(wasm/OPFS) 不可用，改用 IndexedDB（第二个标签页会走到这里）：${
      describe(error) || 'init-failed'
    }`,
    error,
  );
}

/**
 * The layer's own database name, asked of the package (`localDatabaseName`) so
 * this file does not own a second copy of the formula. The literal fallback is
 * for a test fake / an older package only.
 */
function layerDatabaseName(module: LocalComposition, scope: AccountScope): string {
  const named = module.localDatabaseName?.(scope);
  if (typeof named === 'string' && named) return named;
  return `nini-client-${scope.account_key}`;
}

/**
 * The probed search capability, read off the storage the layer opened.
 *
 * `searchCapability` is declared on `HostStorage` (documented there as
 * *storage-wide*, not per host), so it is not in `StoragePort`'s type — but every
 * adapter implements it. One structural read is honest here; inventing a
 * capability would not be.
 */
function searchCapabilityOf(port: StoragePort | null): LocalSearchCapability | null {
  const value = (port as { searchCapability?: unknown } | null)?.searchCapability;
  return value === 'fts5' || value === 'linear' || value === 'none' ? value : null;
}

/** The only static-import-free way to reach the package (see the header). */
async function loadComposition(): Promise<LocalComposition> {
  const module = await import('@nini/client-data');
  return {
    createLocalWebLayer: (options) => module.createLocalWebLayer(options),
    createStorage: (databaseName) => new module.IndexedDbStorage({ databaseName }),
    sha256Hex: (text) => module.sha256Hex(text),
    localDatabaseName: (scope) => module.localDatabaseName(scope),
    // T1393: the cross-window single-writer wiring. Guarded so an older package
    // without these exports simply keeps the degraded single-writer behaviour.
    ...(typeof module.TabCoordinator === 'function'
      ? {
          createCoordinator: (options: LocalCoordinatorOptionsLike): LocalCoordinatorLike =>
            new module.TabCoordinator(options),
        }
      : {}),
    ...(typeof module.createWebLocksLeaderLock === 'function'
      ? { createLeaderLock: () => module.createWebLocksLeaderLock() }
      : {}),
    ...(typeof module.createBroadcastChannelPort === 'function'
      ? { createChannel: () => module.createBroadcastChannelPort() }
      : {}),
    /**
     * Desktop store (T648). Imported lazily, and on purpose from the
     * platform-neutral `storage-sqlite` module rather than the package's
     * `./sqlite` entry: that entry also pulls `node:sqlite` in, which a webview
     * bundle must never resolve. The driver is the Tauri IPC executor; the file
     * path and the key stay on the Rust side.
     */
    createSqliteStorage: async () => {
      // Only the storage class is lazy (its chunk is ~160 kB); the executor is a
      // few hundred bytes and already loaded for the platform check.
      const { SqliteStorage } = await import('@nini/client-data/storage-sqlite');
      const bridge = tauriInvokeBridge();
      if (!bridge) throw new Error('composition-local-web: no Tauri bridge for the desktop store');
      return new SqliteStorage({ executor: createTauriSqlExecutor(bridge) });
    },
  };
}

/** `user_id` half of the account scope on the web (same formula as shadow). */
const LOCAL_USER_ID = 'web';

function toSeq(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.trunc(value);
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error ?? '');
}
