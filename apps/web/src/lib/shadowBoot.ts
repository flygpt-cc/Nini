/**
 * Shadow data layer — the web boot (slice 6).
 *
 * §11.1 P0 shadow phase: a second, purely-observational data layer is fed the
 * **same** frames the zustand store consumes, persists them into
 * `nini-shadow-<accountKey>`, and publishes a metrics sheet on
 * `window.__niniShadow`. It must never render, never be on the request path and
 * never be switched on by accident.
 *
 * Layout of the slice:
 *
 *   - `./shadowFrame.ts` — switch, frame whitelist and metrics sheet (pure, zero
 *     imports, unit-tested in `scripts/shadow-boot.test.mjs`).
 *   - `./shadowTap.ts` — the one call `useStore.handleEvent` makes (zero
 *     dependencies, so no store test has to resolve this package).
 *   - `./shadowReadOld.ts` — **the old read path**: `DataState` → the §11.2
 *     snapshot the gate compares against the shadow DB. Without it the gate
 *     never samples (`compared` stays 0), so slice 8 wires it here.
 *   - this file — the wiring. Everything the outside world owns (`localStorage`,
 *     IndexedDB, the composition root, `window`, the console) is injectable, so
 *     the node test can prove the `off` contract without a browser.
 *
 * Two hard rules, both demonstrated rather than asserted:
 *
 *   1. **`off` costs nothing.** The switch is read first; an off boot returns
 *      before any IndexedDB handle, dynamic import or frame buffer exists, and
 *      the tap in `./shadowTap.ts` never has a sink to call.
 *   2. **Nothing here can break the console.** Every async edge (import, open,
 *      start, feed) is caught, reported with `console.warn`, and ends in
 *      `status: 'degraded'` + the layer stopped + the tap detached. The tap's
 *      `publishShadowFrame` returns void; it cannot throw.
 *
 * The composition root is imported **dynamically** on purpose: a shadow that is
 * off must not pull `@nini/client-data` into the initial bundle, and the package
 * is only resolvable at runtime (vite alias / tsconfig path), which keeps this
 * module loadable by plain `node` in tests.
 */

import type {
  AccountScope,
  CursorDoc,
  HostId,
  HostStorage,
  Mutation,
  ScanQuery,
  SessionBundle,
  StoragePort,
  StoreName,
  WebDataLayer,
  WebDataLayerOptions,
} from '@nini/client-data';

import { attachShadowSink, detachShadowTap } from './shadowTap';
import { createShadowReadOld, type ShadowOldState } from './shadowReadOld';
import {
  SHADOW_METRICS_KEY,
  SHADOW_USER_ID,
  createShadowMetrics,
  shadowAccountOverride,
  shadowExitFields,
  shadowRequested,
  toShadowFrame,
  type ShadowMetricsDoc,
  type ShadowVerdict,
  type ShadowFlagStore,
} from './shadowFrame';

/** The composition root, narrowed to what the boot uses (one seam for tests). */
export interface ShadowComposition {
  createWebDataLayer(options: WebDataLayerOptions): WebDataLayer;
  /** `new IndexedDbStorage({ databaseName })` — the shadow DB only. */
  createStorage(databaseName: string): StoragePort;
  /** `sha256Hex` from the package (account key derivation). */
  sha256Hex(text: string): string;
}

export interface ShadowLifecycle {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener?(type: string, listener: () => void): void;
}

export interface ShadowBootDeps {
  /** `server.server_id` from `/api/info`; half of the account key. */
  serverId?: string | null;
  /**
   * Stream position the console attached at (`store.lastSeq`, i.e. the
   * snapshot's `last_seq`). A brand-new shadow DB is anchored here — see
   * `anchoringStorage`.
   */
  anchorSeq?: number;
  /**
   * **The old read path** — `useStore.getState` (a `DataState`).
   *
   * Given: the layer gets `shadow.readOld` (`./shadowReadOld.ts`) and the §11.2
   * gate starts sampling silent windows. Omitted: there is nothing to compare
   * the shadow DB against, so the layer runs observe-only and `compared` stays
   * 0 — an honest "not measured yet", never a fake green window.
   */
  readOldState?: (() => ShadowOldState) | null;
  /** Test seam (ops): the gate's quiet window, default 500ms. */
  shadowQuietMs?: number;
  /** Test seam (ops): the gate's absolute `M`, default 1000 compared units. */
  shadowMinCompared?: number;
  /**
   * The `pagehide` host; defaults to `globalThis` when it can register a
   * listener. Closing the page detaches the tap and flushes the write-behind
   * tail by calling `stopShadow()` — the ≤200ms window slice 6 left open.
   */
  lifecycle?: ShadowLifecycle | null;
  /** `localStorage`-like. Defaults to `globalThis.localStorage`. */
  store?: ShadowFlagStore | null;
  /** Where `window.__niniShadow` lands. Defaults to `globalThis`. */
  target?: Record<string, unknown> | null;
  /** Defaults to `console.warn('[nini-shadow] …')`. */
  warn?: (message: string, detail?: unknown) => void;
  /** Test seam; defaults to a lazy `import('@nini/client-data')`. */
  loadModule?: () => Promise<ShadowComposition>;
  /** Test seam for the platform check; defaults to `typeof indexedDB !== 'undefined'`. */
  hasIndexedDb?: () => boolean;
  now?: () => string;
}

export type ShadowBootStatus = 'disabled' | 'running' | 'degraded';

export interface ShadowBootResult {
  status: ShadowBootStatus;
  /** Set when `status: 'degraded'` — a short machine-readable cause. */
  reason?: string;
  /** Present once the layer started (also on a repeated call). */
  layer?: WebDataLayer;
  accountKey?: string;
  metrics?: ShadowMetricsDoc;
}

/**
 * The sheet is a live debug read-out: it is refreshed on every frame, mutating
 * the same object (no allocation per event, and devtools keeps watching one
 * reference). `window_index / compared / …` only move when a window is sampled.
 */

interface ShadowRuntime {
  layer: WebDataLayer;
  accountKey: string;
  anchorSeq: number;
  target: Record<string, unknown>;
  warn: (message: string, detail?: unknown) => void;
  now: () => string;
  /** Frames handed to `feed()`, serialised so the cursor cannot interleave. */
  chain: Promise<void>;
  fed: number;
  skipped: number;
  rejected: number;
}

let running: ShadowRuntime | null = null;
let lastMetrics: ShadowMetricsDoc | null = null;
/** The `pagehide` subscription the current boot owns (removed on stop). */
let pageHide: { lifecycle: ShadowLifecycle; listener: () => void } | null = null;

/* --------------------------------------------------------------- frame tap */

/**
 * The sink `./shadowTap` installs once the layer runs. Frames arrive from
 * `useStore.handleEvent` (via `publishShadowFrame`), i.e. from the **same**
 * stream the old store consumes.
 *
 * Not `options.events` on the composition root: that path does
 * `void feed(frame)` internally, so an unrecoverable-gap rejection would surface
 * as an unhandled promise rejection nobody owns. Here the chain owns it.
 */
function dispatch(event: unknown): void {
  const current = running;
  if (!current) return;

  const mapped = toShadowFrame(event);
  if (!mapped.ok) {
    current.rejected += 1;
    if (current.rejected === 1) {
      current.warn(`影子层丢弃了无法映射的帧（${mapped.reason}）：后续 seq 会出现空洞`, event);
    }
    return;
  }
  const frame = mapped.frame;
  current.fed += 1;
  current.chain = current.chain
    .then(async () => {
      const outcome = await current.layer.feed(frame);
      if (outcome === 'skipped') current.skipped += 1;
      // After the await: the cursor the sheet reports has just moved.
      refreshMetrics(current);
    })
    .catch((error: unknown) => {
      // A gap the engine cannot recover from (no `rebuild` callback in this
      // slice) or a storage fault: stop, say so, leave the console alone.
      degrade(current, describe(error), error);
    });
}

/* -------------------------------------------------------------------- boot */

/**
 * Start the shadow layer if, and only if, the switch is on.
 *
 * Idempotent: a second call while running returns the same layer, so a
 * reconnect (which re-runs `connectLive`) cannot open a second database handle.
 */
export async function startShadow(deps: ShadowBootDeps = {}): Promise<ShadowBootResult> {
  const store = deps.store === undefined ? defaultLocalStorage() : deps.store;
  const warn = deps.warn ?? defaultWarn;

  // 1. The switch, before anything else. `off` = this function is over.
  if (!shadowRequested(store)) return { status: 'disabled' };

  if (running) {
    return {
      status: 'running',
      layer: running.layer,
      accountKey: running.accountKey,
      metrics: lastMetrics ?? undefined,
    };
  }

  // 2. Platform + identity. Both are "no" more often than "yes".
  const hasIndexedDb = deps.hasIndexedDb ?? (() => typeof indexedDB !== 'undefined');
  if (!hasIndexedDb()) {
    return degradedOnly(warn, 'no-indexeddb', '影子数据层未启动：当前环境没有 IndexedDB');
  }
  const serverId =
    typeof deps.serverId === 'string' && deps.serverId.trim() ? deps.serverId.trim() : null;
  const override = shadowAccountOverride(store);
  if (!serverId && !override) {
    return degradedOnly(
      warn,
      'no-account',
      '影子数据层未启动：还没有 server_id，也没有 nini.shadowAccount',
    );
  }
  const anchorSeq = toSeq(deps.anchorSeq ?? 0);
  const target = deps.target ?? (globalThis as unknown as Record<string, unknown>);
  const now = deps.now ?? (() => new Date().toISOString());
  // The old read path. `createShadowReadOld` captures the store once per sample,
  // so the snapshot cannot be half-old / half-new (see `./shadowReadOld.ts`).
  const readOld =
    typeof deps.readOldState === 'function' ? createShadowReadOld(deps.readOldState) : null;
  const lifecycle = deps.lifecycle === undefined ? defaultLifecycle() : deps.lifecycle;

  // 3. From here on `./shadowTap` holds every frame (it was armed at module
  //    load); attaching the sink below drains them in arrival order.
  let layer: WebDataLayer | null = null;
  try {
    const module = await (deps.loadModule ?? loadComposition)();
    const accountKey = override ?? module.sha256Hex(`${serverId}:${SHADOW_USER_ID}`).slice(0, 16);
    const scope: AccountScope = {
      server_id: serverId ?? 'unknown',
      user_id: SHADOW_USER_ID,
      account_key: accountKey,
    };

    layer = module.createWebDataLayer({
      scope,
      // §11.3: the layer starts in `shadow`; `off` is the ops gate's kill switch
      // (`meta['nini.dataLayer']`, read from the shadow DB at `start()`).
      dataLayer: 'shadow',
      // §11.1 P0: the only database this boot may open is the shadow one. The
      // factory is handed the layer's own name (`nini-shadow-<key>`), which is
      // then wrapped to anchor a brand-new database at the attach position.
      storage: (databaseName) => anchoringStorage(module.createStorage(databaseName), anchorSeq),
      // §11.2: without `readOld` the gate cannot sample, so the comparison only
      // exists when the caller handed us the store. `readNew` stays the default
      // (a scan of the shadow DB), i.e. both sides read the same event position:
      // the store's `DataState` and the shadow DB it was fed from.
      ...(readOld
        ? {
            shadow: {
              readOld,
              ...(deps.shadowQuietMs !== undefined ? { quietMs: deps.shadowQuietMs } : {}),
              ...(deps.shadowMinCompared !== undefined
                ? { minCompared: deps.shadowMinCompared }
                : {}),
            },
          }
        : {}),
      onShadowMetrics: (exit) => {
        const current = running;
        if (!lastMetrics) lastMetrics = baseDoc(current);
        Object.assign(
          lastMetrics,
          shadowExitFields({
            window_index: exit.window_index,
            compared: exit.shadow_compared,
            mismatch: exit.shadow_mismatch,
            uncomparable: exit.shadow_uncomparable,
            verdict: exit.verdict as ShadowVerdict,
          }),
          { updated_at: now() },
        );
        // The window was taken at this cursor (the gate flushed before reading);
        // without this the sheet would pair a fresh `compared` with the cursor
        // from the last frame — a number nobody measured together.
        if (current) Object.assign(lastMetrics, safeStatus(current.layer));
        if (current) publishDoc(current.target, lastMetrics);
      },
    });

    await layer.start();

    running = {
      layer,
      accountKey,
      anchorSeq,
      target,
      warn,
      now,
      chain: Promise.resolve(),
      fed: 0,
      skipped: 0,
      rejected: 0,
    };
    lastMetrics = baseDoc(running);
    publishDoc(target, lastMetrics);

    // 4. Attach last, so the drain feeds a running layer (frames held during the
    //    import / IDB open land here, in arrival order; anything at or below the
    //    anchor is dropped by the layer's own cursor as stale — that is its
    //    dedupe, not ours).
    attachShadowSink(dispatch);
    // 5. A closing page must not lose the ≤200ms write-behind tail (slice 6
    //    left this open). `stopShadow()` detaches the tap first, so no frame can
    //    arrive between the flush and the close, then flushes, then closes.
    attachPageHide(lifecycle);

    return { status: 'running', layer, accountKey, metrics: lastMetrics };
  } catch (error) {
    detachPageHide();
    detachShadowTap();
    const reason = describe(error) || 'start-failed';
    warn('影子数据层启动失败，已降级（主应用不受影响）', error);
    if (layer) await layer.stop().catch(() => undefined);
    const doc = createShadowMetrics({
      mode: 'off',
      database: layer?.databaseName ?? 'nini-shadow-unknown',
      anchor_seq: anchorSeq,
      applied_seq: 0,
      persisted_seq: 0,
      fed: 0,
      skipped: 0,
      rejected: 0,
      degraded: reason,
      verdict: 'continue',
      window_index: 0,
      compared: 0,
      mismatch: 0,
      uncomparable: 0,
      now: now(),
    });
    lastMetrics = doc;
    try {
      publishDoc(target, doc);
    } catch {
      // A locked-down `window` is not worth failing the console over.
    }
    return { status: 'degraded', reason, metrics: doc };
  }
}

/** Close the shadow database. Safe to call when nothing is running. */
export async function stopShadow(): Promise<void> {
  detachPageHide();
  const current = running;
  running = null;
  detachShadowTap();
  if (!current) return;
  // Land what the engine already applied before the 200ms write-behind window
  // closes: the sheet below reports `persisted_seq` and must not lie about it.
  await current.layer.writeBehind?.flushNow().catch(() => undefined);
  await current.chain;
  const status = current.layer.status();
  const doc = createShadowMetrics({
    mode: 'off',
    database: current.layer.databaseName,
    anchor_seq: current.anchorSeq,
    applied_seq: status.applied_seq,
    persisted_seq: status.persisted_seq,
    fed: current.fed,
    skipped: current.skipped,
    rejected: current.rejected,
    degraded: lastMetrics?.degraded ?? null,
    verdict: verdictOf(current.layer),
    window_index: lastMetrics?.window_index ?? 0,
    compared: lastMetrics?.compared ?? 0,
    mismatch: lastMetrics?.mismatch ?? 0,
    uncomparable: lastMetrics?.uncomparable ?? 0,
    now: current.now(),
  });
  lastMetrics = doc;
  try {
    publishDoc(current.target, doc);
  } catch {
    // ignore
  }
  await current.layer.stop().catch(() => undefined);
}

/** The sheet on `window.__niniShadow` (also handy in tests / the console). */
export function shadowMetrics(): ShadowMetricsDoc | null {
  return lastMetrics;
}

/** Resolves once every frame handed to `feed()` has settled (tests, teardown). */
export function shadowIdle(): Promise<void> {
  return running?.chain ?? Promise.resolve();
}

/* --------------------------------------------------------------- internals */

/**
 * Anchor a **brand-new** shadow database at the console's attach position.
 *
 * The old store attaches at `snapshot.last_seq`; a fresh shadow DB would
 * therefore see its first frame as `seq = last_seq + 1` over an empty cursor — a
 * gap of `last_seq` frames it can never replay (there is no `rebuild` callback
 * in this slice). Anchoring says, truthfully: *this database's coverage starts
 * here*. An existing database keeps its cursor, so a reload continues where the
 * previous page stopped and a real gap still surfaces as one.
 */
function anchoringStorage(inner: StoragePort, anchorSeq: number): StoragePort {
  // One view per host, created once and reused (`for()` is memoised, §6.1).
  const views = new Map<HostId, HostStorage>();
  let seeded = false;
  return {
    open: async (scope) => {
      await inner.open(scope);
      if (seeded) return;
      seeded = true;
      // The anchor lives on the host's cursor, so it is read and written through
      // a view — a base port has no data methods at all. The shadow layer only
      // ever owns `HOST0` (it is the only host the composition root addresses),
      // so that is the view carrying the anchor.
      const view = inner.for(ANCHOR_HOST);
      const cursor = await view.getCursor();
      if (cursor && (cursor.applied_seq > 0 || cursor.persisted_seq > 0)) return;
      await view.setCursor({
        applied_seq: anchorSeq,
        persisted_seq: anchorSeq,
        server_id: scope.server_id,
        mode: 'live',
      });
    },
    close: () => inner.close(),
    wipeScope: () => inner.wipeScope(),
    quota: () => inner.quota(),
    hosts: () => inner.hosts(),
    deleteHost: (host) => inner.deleteHost(host),
    for: (host) => {
      const existing = views.get(host);
      if (existing) return existing;
      const view = new AnchoringHostStorage(inner.for(host));
      views.set(host, view);
      return view;
    },
  };
}

/**
 * `HOST0` from the package, restated as a literal.
 *
 * A *value* import cannot be used here: the package's `main` is TypeScript
 * source, so the `require('@nini/client-data')` a value import would emit makes
 * this module unloadable by plain `node`, which is exactly how the shadow tests
 * load it (see the header — the package is reachable only through the lazy
 * `import()` in `loadComposition`). The constant is r1's single host and the
 * composition root addresses every row as `HOST0`, so this is the same view.
 */
const ANCHOR_HOST = 'host0' as HostId;

/**
 * The view half of {@link anchoringStorage}: an explicit, hand-written forward
 * to the inner `HostStorage`.
 *
 * Not `Object.create(inner)`: both storage implementations keep their data
 * operations in `#private` methods, so a prototype-delegated object would throw
 * (`this.#get is not a function`) on the first read. A view is a real object, as
 * §6.1 requires — and `host` is taken from the inner view rather than trusted
 * from the caller, so a view can never claim another host's partition.
 *
 * Today every method is a pass-through: the anchor is seeded by the base port's
 * `open()`. The wrapper exists so the decorator owns its views (identity stays
 * stable per host) and so a later slice can observe writes here instead of in
 * every call site.
 */
class AnchoringHostStorage implements HostStorage {
  readonly host: HostId;
  readonly #inner: HostStorage;

  constructor(inner: HostStorage) {
    this.#inner = inner;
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

  put<T extends Record<string, unknown>>(store: StoreName, docs: T[]): Promise<void> {
    return this.#inner.put(store, docs);
  }

  remove(store: StoreName, keys: string[]): Promise<void> {
    return this.#inner.remove(store, keys);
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

function degrade(current: ShadowRuntime, reason: string, detail?: unknown): void {
  if (running !== current) return; // already degraded by an earlier frame
  running = null;
  detachPageHide();
  detachShadowTap();
  const status = safeStatus(current.layer);
  current.warn(`影子数据层已停用：${reason}`, detail);
  lastMetrics = createShadowMetrics({
    mode: 'off',
    database: current.layer.databaseName,
    anchor_seq: current.anchorSeq,
    applied_seq: status.applied_seq,
    persisted_seq: status.persisted_seq,
    fed: current.fed,
    skipped: current.skipped,
    rejected: current.rejected,
    degraded: reason,
    verdict: verdictOf(current.layer),
    window_index: lastMetrics?.window_index ?? 0,
    compared: lastMetrics?.compared ?? 0,
    mismatch: lastMetrics?.mismatch ?? 0,
    uncomparable: lastMetrics?.uncomparable ?? 0,
    now: current.now(),
  });
  try {
    publishDoc(current.target, lastMetrics);
  } catch {
    // ignore
  }
  void current.layer.stop().catch(() => undefined);
}

function refreshMetrics(current: ShadowRuntime): void {
  if (running !== current) return;
  if (!lastMetrics) lastMetrics = baseDoc(current);
  const status = safeStatus(current.layer);
  Object.assign(lastMetrics, {
    mode: 'shadow',
    applied_seq: status.applied_seq,
    persisted_seq: status.persisted_seq,
    fed: current.fed,
    skipped: current.skipped,
    rejected: current.rejected,
    updated_at: current.now(),
  } satisfies Partial<ShadowMetricsDoc>);
  publishDoc(current.target, lastMetrics);
}

function baseDoc(current: ShadowRuntime | null): ShadowMetricsDoc {
  const status = current ? safeStatus(current.layer) : null;
  const now = current?.now() ?? new Date().toISOString();
  return createShadowMetrics({
    mode: current ? 'shadow' : 'off',
    database: current?.layer.databaseName ?? 'nini-shadow-unknown',
    anchor_seq: current?.anchorSeq ?? 0,
    applied_seq: status?.applied_seq ?? 0,
    persisted_seq: status?.persisted_seq ?? 0,
    fed: current?.fed ?? 0,
    skipped: current?.skipped ?? 0,
    rejected: current?.rejected ?? 0,
    degraded: lastMetrics?.degraded ?? null,
    verdict: current ? verdictOf(current.layer) : 'continue',
    window_index: lastMetrics?.window_index ?? 0,
    compared: lastMetrics?.compared ?? 0,
    mismatch: lastMetrics?.mismatch ?? 0,
    uncomparable: lastMetrics?.uncomparable ?? 0,
    now,
  });
}

function safeStatus(layer: WebDataLayer): { applied_seq: number; persisted_seq: number } {
  try {
    const status = layer.status();
    return { applied_seq: status.applied_seq, persisted_seq: status.persisted_seq };
  } catch {
    return { applied_seq: 0, persisted_seq: 0 };
  }
}

/** The pure §11.2 verdict over whatever windows this tab sampled (never faked). */
function verdictOf(layer: WebDataLayer): ShadowVerdict {
  try {
    return (layer.opsGate?.verdict().verdict ?? 'continue') as ShadowVerdict;
  } catch {
    return 'continue';
  }
}

function publishDoc(target: Record<string, unknown>, doc: ShadowMetricsDoc): void {
  target[SHADOW_METRICS_KEY] = doc;
}

/**
 * `pagehide` is the last reliable point in a page's life: it fires on close,
 * navigation and bfcache entry. `stopShadow()` runs synchronously up to the
 * flush, so the write-behind transaction is created while the page is still
 * allowed to use IndexedDB (a `fetch` would be cancelled; an IDB transaction is
 * not). Best effort by design — a browser that freezes the tab mid-flush loses
 * the tail, and the next boot's read-back is what proves it.
 */
function attachPageHide(lifecycle: ShadowLifecycle | null): void {
  detachPageHide();
  if (!lifecycle || typeof lifecycle.addEventListener !== 'function') return;
  const listener = (): void => {
    void stopShadow();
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

function defaultLifecycle(): ShadowLifecycle | null {
  const host = globalThis as unknown as Partial<ShadowLifecycle>;
  if (typeof host.addEventListener !== 'function') return null;
  return host as ShadowLifecycle;
}

function degradedOnly(
  warn: (message: string, detail?: unknown) => void,
  reason: string,
  message: string,
): ShadowBootResult {
  warn(message);
  return { status: 'degraded', reason };
}

function defaultLocalStorage(): ShadowFlagStore | null {
  // `typeof window` first: Node exposes a `localStorage` getter that warns (and
  // returns undefined) unless the process was started with `--localstorage-file`.
  if (typeof window === 'undefined') return null;
  try {
    const store = (globalThis as { localStorage?: ShadowFlagStore }).localStorage;
    return store ?? null;
  } catch {
    return null;
  }
}

function defaultWarn(message: string, detail?: unknown): void {
  if (detail === undefined) console.warn(`[nini-shadow] ${message}`);
  else console.warn(`[nini-shadow] ${message}`, detail);
}

/** The only static-import-free way to reach the package (see the header). */
async function loadComposition(): Promise<ShadowComposition> {
  const module = await import('@nini/client-data');
  return {
    createWebDataLayer: (options) => module.createWebDataLayer(options),
    createStorage: (databaseName) => new module.IndexedDbStorage({ databaseName }),
    sha256Hex: (text) => module.sha256Hex(text),
  };
}

function toSeq(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.trunc(value);
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error ?? '');
}
