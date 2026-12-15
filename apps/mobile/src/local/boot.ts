/**
 * The phone's local data runtime: key → encrypted SQLite → `SqliteStorage` →
 * `MobileLocalSeam` (the read + write rules on top of the package's `Outbox`) →
 * one small surface the store can use.
 *
 * ## The one rule that is not negotiable
 *
 * Every failure below ends in `status: 'failed'` with the handle **closed** and
 * nothing written. There is no path, flag or option that opens a plaintext
 * database or silently substitutes one: `openEncryptedDatabase` refuses an
 * empty `PRAGMA cipher_version`, and a wrong key throws before any statement.
 * Local-first is an optimisation on top of the network; it is never allowed to
 * become a second, weaker data path.
 *
 * ## Cursor
 *
 * The seam itself does not consume the event stream; the **projection** does
 * (`src/sync/projection.ts`). It owns `stream_cursors.applied_seq`, detects a
 * gap against the server's replay window, asks for a snapshot through the
 * injected `rebuild` callback (the same `GET /api/sessions[/:id/snapshot]` read
 * the screen uses), writes it atomically with the new anchor and resumes live.
 * A gap therefore rebuilds instead of freezing the cache — the one defect this
 * slice exists to remove.
 *
 * ## What this file does **not** do
 *
 * No UI, no transport, no retry loop. `readSession`/`writeSession` are the
 * layer's own; the store decides when to call them. The projection is created
 * by the store *after* boot (its rebuild callback needs a connection), through
 * `startProjection`.
 */

import { HOST0, type AgentClassMap, type SyncPolicyInput, type SyncRetention, type SessionBundle } from '@nini/client-data';
import {
  SQLITE_SCHEMA_VERSION,
  SqliteStorage,
  readSchemaVersion,
  type SearchCapability,
  type SearchResult,
  type SearchScope,
} from '@nini/client-data/sqlite-core';

import { createExpoSqlExecutor } from './executor';
import { openEncryptedDatabase, readCipherVersion } from './cipher';
import { loadOrCreateDbKey, type SecureKeyValueStore } from './vault';
import { expoSecureStore } from './secureStore';
import { mobileAccountScope, mobileDatabaseName } from './scope';
import { createMobileSqliteStorage } from './store';
import { createMobileLocalSeam, type MobileLocalSeam } from './seam';
import {
  previewMobileRetention,
  readCacheCapSetting,
  readRetentionSetting,
  runMobileRetention,
  type MobileRetentionPreview,
  type MobileRetentionReport,
  type RetentionLog,
  type RetentionSettingStorage,
} from './retention';
import { mobileRetentionStorage } from './retentionRuntime';
import {
  LocalProjection,
  type LocalProjectionOptions,
  type ProjectionLogSink,
  type ProjectionRebuildFn,
} from '../sync/projection';

export interface MobileLocalBootOptions {
  /** `server.hello.server_id` — the database name is derived from it. */
  serverId: string;
  userId?: string;
  searchScope?: SearchScope;
  /** Diagnostics sink; defaults to `console.warn`. */
  warn?: (message: string, detail?: unknown) => void;
  /** `console.log`-shaped info line (opened / closed). */
  info?: (message: string, detail?: unknown) => void;
  /**
   * T665 — the retention in force for this run. Omitted ⇒ read from
   * AsyncStorage (`nini.localRetention.mobile`), and the package default (6
   * months) when nothing is stored. Tests / the self-check inject it directly.
   */
  retention?: SyncRetention | null;
  /** The settings store the retention is read from (defaults to AsyncStorage). */
  retentionSetting?: RetentionSettingStorage | null;
  /**
   * T677 — the local **body cap** for this run, in bytes. Omitted ⇒ read from
   * the same settings store (`nini.localCacheMb`), and the package default
   * (the package default, 1 GiB) when nothing is stored. Tests inject it directly.
   */
  cacheCapBytes?: number | null;
  /** The store the cap is read from (defaults to the retention store). */
  cacheCapSetting?: RetentionSettingStorage | null;
  /** Where the one structured sweep line goes (defaults to `console.log`). */
  retentionLog?: RetentionLog;
  /**
   * T737 — the **agent directory** the summary plan needs (which ids are
   * non-core). A getter because the catalogue is fetched *after* the store
   * opens: an early sweep answers `null` (no summary deletions), a later one
   * (settings change) sees the directory. Omitted ⇒ `null` for every sweep.
   */
  agentClasses?: () => AgentClassMap | null;
  /* ---------------------------------------------------- test / self-check seams */
  secureStore?: SecureKeyValueStore;
  openDatabase?: (name: string) => Promise<Parameters<typeof createExpoSqlExecutor>[0]>;
  /** Overrides the vault (self-check: a deliberately wrong key). */
  keyHex?: string;
}

/** `off` never opened · `open` usable · `failed` refused (nothing written). */
export type MobileLocalStatus = 'off' | 'open' | 'failed';

export interface MobileLocalSearchOptions {
  limit?: number;
  sessionId?: string;
}

/** What the store must supply to project the event stream into the cache. */
export interface MobileProjectionOptions {
  rebuild: ProjectionRebuildFn;
  log?: ProjectionLogSink;
  now?: () => string;
  maxConsecutiveRebuilds?: number;
  accountId?: string;
}

export interface MobileLocalRuntime {
  readonly status: MobileLocalStatus;
  readonly reason: string | null;
  readonly databaseName: string | null;
  readonly cipherVersion: string | null;
  readonly schemaVersion: number | null;
  readonly searchCapability: SearchCapability;
  readonly layer: MobileLocalSeam | null;
  readonly storage: SqliteStorage | null;
  /**
   * The event-stream projection, once the store has started it (it needs a
   * connection for the rebuild callback). `null` before then and after close.
   */
  readonly projection: LocalProjection | null;
  /** True when this open generated a fresh key (first launch on this device). */
  readonly keyCreated: boolean;
  open(): Promise<MobileLocalStatus>;
  close(): Promise<void>;
  readSession(sessionId: string): Promise<SessionBundle | undefined>;
  /** Local FTS5 search (`MOBILE_SEGMENT` budget); `unsupported` when off. */
  search(text: string, options?: MobileLocalSearchOptions): Promise<SearchResult>;
  /**
   * Build (and start) the event projection over this open database. Idempotent;
   * `null` when the store is not open. Does not fetch anything itself — a
   * rebuild only happens when a gap is observed.
   */
  startProjection(options: MobileProjectionOptions): Promise<LocalProjection | null>;
  /**
   * T665 — run one **whole-session** retention sweep now (age + size cap), with
   * the stored setting unless `retention` is given. `null` when the store is
   * not open. The boot runs this once; the settings screen calls it again so a
   * new number takes effect without reopening the database.
   */
  evictBodies(options?: {
    retention?: SyncRetention | null;
    /** T677 — wall-clock-free cap override (bytes); omitted ⇒ the stored cap. */
    maxBytes?: number | null;
    nowMs?: number;
    signal?: AbortSignal;
  }): Promise<MobileRetentionReport | null>;
  /**
   * T777 — read-only estimate for the settings confirm dialog: the same
   * policy/planner as {@link evictBodies}, with nothing deleted. `null` when
   * the store is not open.
   */
  previewEvictBodies(options?: {
    retention?: SyncRetention | null;
    maxBytes?: number | null;
    nowMs?: number;
  }): Promise<MobileRetentionPreview | null>;
  minChars(scope: 'session' | 'all'): number;
}

const DEFAULT_WARN = (message: string, detail?: unknown): void => {
  console.warn(message, detail === undefined ? '' : detail);
};

/**
 * The open/close line is informational but **always on**: "did the phone open its
 * local database, and with which cipher/schema" is the one question a release
 * build has to be able to answer from its own log. It never carries the key.
 */
const DEFAULT_INFO = (message: string, detail?: unknown): void => {
  console.log(message, detail === undefined ? '' : detail);
};

export function createMobileLocalRuntime(
  options: MobileLocalBootOptions,
): MobileLocalRuntime {
  const warn = options.warn ?? DEFAULT_WARN;
  const info = options.info ?? DEFAULT_INFO;
  const searchScope = options.searchScope ?? 'full';

  let status: MobileLocalStatus = 'off';
  let reason: string | null = null;
  let databaseName: string | null = null;
  let cipherVersion: string | null = null;
  let schemaVersion: number | null = null;
  let storage: SqliteStorage | null = null;
  let layer: MobileLocalSeam | null = null;
  let projection: LocalProjection | null = null;
  let keyCreated = false;
  let opening: Promise<MobileLocalStatus> | null = null;
  let closed = false;

  async function doOpen(): Promise<MobileLocalStatus> {
    if (status === 'open') return status;
    if (closed) throw new Error('mobile local runtime: open() after close()');
    let db: Awaited<ReturnType<typeof openEncryptedDatabase>>['db'] | null = null;
    try {
      const scope = mobileAccountScope(options.serverId, options.userId);
      const name = mobileDatabaseName(scope);
      databaseName = name;

      const store = options.secureStore ?? expoSecureStore();
      const stored =
        options.keyHex === undefined ? await loadOrCreateDbKey(store) : null;
      const keyHex = options.keyHex ?? stored!.keyHex;
      if (stored) keyCreated = stored.created;

      const opened = await openEncryptedDatabase({
        databaseName: name,
        keyHex,
        ...(options.openDatabase ? { open: options.openDatabase } : {}),
      });
      db = opened.db;
      cipherVersion = opened.cipherVersion;

      const executor = createExpoSqlExecutor(db);
      // T677 — `quota()` is diagnostics, and it must report the cap the sweeps
      // enforce (the user's setting, default 1 GiB), not the old fixed 256 MiB.
      const quotaBytes = await effectiveCacheCapBytes(options.cacheCapBytes);
      const created = createMobileSqliteStorage({
        executor,
        searchScope,
        quotaBytes,
        onClose: () => db?.closeAsync() ?? Promise.resolve(),
      });
      await created.open(scope);
      storage = created;
      schemaVersion = await readSchemaVersion(executor);

      // The one number that must match the Web/desktop/Node build: a device on
      // its own schema ladder is how "4/3/3" drift happened before.
      if (schemaVersion !== SQLITE_SCHEMA_VERSION) {
        throw new Error(
          `local schema_version is ${String(schemaVersion)}, expected ${SQLITE_SCHEMA_VERSION}`,
        );
      }

      // The seam is a thin bookkeeping layer over the same storage; nothing is
      // opened twice, so `open()` above is the only schema/migration step.
      layer = createMobileLocalSeam(created);
      status = 'open';
      reason = null;
      info('[nini-local] open', {
        database: name,
        cipherVersion,
        schemaVersion,
        searchCapability: created.searchCapability,
      });
      // T665: one whole-session sweep on open, before the first session is
      // opened — so a cache that passed its retention while the app was closed
      // is trimmed before it is read, not after. Never fails the open (see
      // `sweepRetention`).
      await sweepRetention(created);
      return status;
    } catch (error) {
      reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      status = 'failed';
      warn('[nini-local] local data refused to open; the app stays on the network path', error);
      layer = null;
      projection = null;
      const opened = storage;
      storage = null;
      if (opened) await opened.close().catch(() => undefined);
      else if (db) await db.closeAsync().catch(() => undefined);
      db = null;
      // A cipher self-check failure is the one reason worth re-surfacing: it
      // means this binary is not SQLCipher, which is a build defect.
      if (error instanceof Error && error.name === 'CipherUnavailableError') {
        warn('[nini-local] cipher self-check failed', error.message);
      }
      return status;
    }
  }

  function open(): Promise<MobileLocalStatus> {
    if (!opening) {
      opening = doOpen().finally(() => {
        opening = null;
      });
    }
    return opening;
  }

  async function close(): Promise<void> {
    closed = true;
    layer = null;
    projection = null;
    const store = storage;
    storage = null;
    if (store) await store.close().catch(() => undefined);
    status = 'off';
    cipherVersion = null;
    schemaVersion = null;
    databaseName = null;
  }

  function hostView() {
    return storage ? storage.for(HOST0) : null;
  }

  async function startProjection(
    projectionOptions: MobileProjectionOptions,
  ): Promise<LocalProjection | null> {
    const host = hostView();
    if (!host || status !== 'open') return null;
    if (projection) return projection;
    const options: LocalProjectionOptions = {
      storage: host,
      accountId: projectionOptions.accountId ?? 'mobile',
      rebuild: projectionOptions.rebuild,
      ...(projectionOptions.log === undefined ? {} : { log: projectionOptions.log }),
      ...(projectionOptions.now === undefined ? {} : { now: projectionOptions.now }),
      ...(projectionOptions.maxConsecutiveRebuilds === undefined
        ? {}
        : { maxConsecutiveRebuilds: projectionOptions.maxConsecutiveRebuilds }),
    };
    const created = new LocalProjection(options);
    await created.start();
    // `close()` may have run while the cursor was being read.
    if (status !== 'open' || hostView() !== host) return null;
    projection = created;
    return projection;
  }

  /* ------------------------------------------------- T665: local retention */

  /**
   * The settings store the retention is read from. Defaults to AsyncStorage;
   * the self-check injects a fake. `null` means "no setting store" — the
   * package default is then in force, which is still a policy.
   */
  const retentionSetting: RetentionSettingStorage | null =
    options.retentionSetting === undefined ? mobileRetentionStorage : options.retentionSetting;

  /** T677 — the same store (one AsyncStorage adapter for both preferences). */
  const cacheCapSetting: RetentionSettingStorage | null =
    options.cacheCapSetting === undefined ? retentionSetting : options.cacheCapSetting;

  /**
   * The retention to sweep with: the explicit value when given, otherwise the
   * stored one, otherwise the package default. A stored value below the floor
   * is reported once and replaced by the default (never silently raised to 3).
   */
  async function effectiveRetention(explicit?: SyncRetention | null): Promise<SyncRetention> {
    if (explicit !== undefined && explicit !== null) return explicit;
    const read = await readRetentionSetting(retentionSetting);
    if (read.fallback === 'invalid') {
      warn('[nini-local] stored local retention was invalid; using the default', {
        retentionMonths: read.retention,
      });
    }
    return read.retention;
  }

  /**
   * T677 — the body cap to sweep with, in bytes. Same rule as the retention: an
   * explicit value wins, then the stored one, then the package default (1 GiB).
   * A stored value below the 256 MiB floor reads as the default and says so.
   */
  async function effectiveCacheCapBytes(explicit?: number | null): Promise<number> {
    if (explicit !== undefined && explicit !== null) return explicit;
    const read = await readCacheCapSetting(cacheCapSetting);
    if (read.fallback === 'invalid') {
      warn('[nini-local] stored local cache cap was invalid; using the default', {
        mib: read.mib,
      });
    }
    return read.bytes;
  }

  /**
   * The **one** policy input a sweep hands to `resolveSyncPolicy`: both numbers
   * land in the same object, so the retention and the cap are resolved together
   * (never two policies that could disagree about which one is in force).
   */
  async function sweepPolicyInput(
    sweep: { retention?: SyncRetention | null; maxBytes?: number | null } = {},
  ): Promise<SyncPolicyInput> {
    return {
      retentionMonths: await effectiveRetention(sweep.retention),
      maxBytes: await effectiveCacheCapBytes(sweep.maxBytes),
    };
  }

  /** One sweep at a time: boot and a settings change share the running pass. */
  let retentionRun: Promise<MobileRetentionReport | null> | null = null;

  /**
   * Run (or join) one sweep. Reentrancy is the Web layer's `evictionRun` rule:
   * two plans must never select the same session, and the log must not count
   * the same bytes twice.
   */
  function runRetentionOnce(
    store: SqliteStorage,
    sweep: {
      retention?: SyncRetention | null;
      maxBytes?: number | null;
      nowMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<MobileRetentionReport | null> {
    if (retentionRun) return retentionRun;
    const run = (async () => {
      try {
        // T677 — retention + cap go into **one** policy input; `runMobileRetention`
        // resolves it once, so a sweep can never run with one and log the other.
        const policyInput = await sweepPolicyInput(sweep);
        return await runMobileRetention({
          view: store.for(HOST0),
          policy: policyInput,
          agentClasses: options.agentClasses?.() ?? null,
          ...(sweep.nowMs === undefined ? {} : { nowMs: sweep.nowMs }),
          ...(sweep.signal === undefined ? {} : { signal: sweep.signal }),
          ...(options.retentionLog === undefined ? {} : { log: options.retentionLog }),
        });
      } catch (error) {
        // Retention is maintenance on top of the network path: a failed sweep
        // leaves the cache exactly as it was and must not fail the open.
        warn('[nini-local] retention sweep failed; the cache is left as it is', error);
        return null;
      }
    })();
    retentionRun = run;
    return run.finally(() => {
      if (retentionRun === run) retentionRun = null;
    });
  }

  async function sweepRetention(store: SqliteStorage): Promise<MobileRetentionReport | null> {
    if (status !== 'open' || storage !== store) return null;
    return runRetentionOnce(store, {
      retention: options.retention,
      maxBytes: options.cacheCapBytes,
    });
  }

  async function search(
    text: string,
    searchOptions: MobileLocalSearchOptions = {},
  ): Promise<SearchResult> {
    const host = hostView();
    if (!host || typeof host.search !== 'function') {
      return { status: 'unsupported', reason: 'no-local-store' };
    }
    try {
      return await host.search({
        text,
        ...(searchOptions.limit === undefined ? {} : { limit: searchOptions.limit }),
        ...(searchOptions.sessionId === undefined ? {} : { sessionId: searchOptions.sessionId }),
      });
    } catch (error) {
      warn('[nini-local] search failed', error);
      return { status: 'unsupported', reason: 'search-threw' };
    }
  }

  return {
    get status() {
      return status;
    },
    get reason() {
      return reason;
    },
    get databaseName() {
      return databaseName;
    },
    get cipherVersion() {
      return cipherVersion;
    },
    get schemaVersion() {
      return schemaVersion;
    },
    get searchCapability() {
      return storage?.searchCapability ?? 'none';
    },
    get layer() {
      return layer;
    },
    get storage() {
      return storage;
    },
    get projection() {
      return projection;
    },
    get keyCreated() {
      return keyCreated;
    },
    open,
    close,
    async readSession(sessionId: string) {
      return layer?.readSession(sessionId) ?? undefined;
    },
    startProjection,
    async evictBodies(sweepOptions = {}) {
      const store = storage;
      if (!store || status !== 'open') return null;
      return runRetentionOnce(store, sweepOptions);
    },
    async previewEvictBodies(sweepOptions = {}) {
      const store = storage;
      if (!store || status !== 'open') return null;
      try {
        const policyInput = await sweepPolicyInput(sweepOptions);
        return await previewMobileRetention({
          view: store.for(HOST0),
          policy: policyInput,
          ...(sweepOptions.nowMs === undefined ? {} : { nowMs: sweepOptions.nowMs }),
        });
      } catch (error) {
        // Estimation is UI sugar on top of a sweep: a failure means "no
        // estimate", never a failed open or a failed clear.
        warn('[nini-local] retention preview failed', error);
        return null;
      }
    },
    search,
    minChars(scope: 'session' | 'all') {
      return hostView()?.minChars?.(scope) ?? 1;
    },
  };
}

/** Put them together: create and open in one call (what the store does). */
export async function bootMobileLocal(
  options: MobileLocalBootOptions,
): Promise<MobileLocalRuntime> {
  const runtime = createMobileLocalRuntime(options);
  await runtime.open();
  return runtime;
}

/** Re-exported for the self-check and the diagnostics sheet. */
export { readCipherVersion };
