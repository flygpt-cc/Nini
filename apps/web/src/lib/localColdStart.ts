/**
 * P1 cold start — open the local database **before** `/api/info` answers.
 *
 * The local layer's identity is `sha256('<server_id>:web')`, so the old boot
 * could only open it after `/api/info` returned. That put the database open
 * (dynamic import, wasm boot, schema check) strictly behind the first network
 * round trip. This module keeps the last confirmed `server_id` per connection
 * scope (`./localServerId`) and uses it to start the layer in parallel with the
 * connect; `/api/info` then either confirms the identity or reconciles it:
 *
 *   - **early** (`earlyLocalBoot`): no cache → no-op (the old behaviour: start
 *     after info); cache hit → `startLocal({ serverId: cached, anchorSeq: 0 })`;
 *     kill switch `localStorage['nini.dataLayer'] = 'off' | 'shadow'` → no-op;
 *   - **confirmed** (`confirmLocalBoot`, called when the console is connected):
 *     persist the real id, and if the running layer was opened for a different
 *     server (switched host) `stopLocal()` then `startLocal()` with the real id
 *     — a cached id can never write a row into the wrong account;
 *   - **identity sync** (`LocalBootControl.syncIdentity`): the same reconcile
 *     called from `bootstrap()` right after `/api/info`, *before* the active
 *     session is read from the local database; a matching id returns at once
 *     (never blocks the first page), a mismatch reopens the layer;
 *   - **cursor align** (`LocalBootControl.alignCursor`): a layer opened early
 *     with `anchorSeq: 0` may sit behind the network snapshot's `last_seq`;
 *     before the event stream attaches its cursor is moved forward to that
 *     position (coverage marker, same contract as `anchorSeq` in the package),
 *     so the first live frame is not a gap.
 *
 * Every step is serialised through one promise chain and degrades to the
 * network read path; nothing here throws into the console.
 */

import {
  localBootIdentity,
  localLayer,
  startLocal,
  stopLocal,
  type LocalBootDeps,
  type LocalBootResult,
} from './localBoot';
import {
  localRequested,
  setLocalBootControl,
  type LocalFlagStore,
  type LocalIdentitySync,
} from './localTap';
import { readCachedServerId, rememberServerId } from './localServerId';

type BootDepsExtra = Partial<
  Omit<LocalBootDeps, 'serverId' | 'anchorSeq' | 'syncPolicy' | 'agentClasses' | 'store'>
>;

export interface LocalColdBootInput {
  /** Connection scope (`direct:<baseUrl>` / `relay:<relayUrl>`). */
  scope: string | null | undefined;
  /** Confirmed `/api/info.server_id` (only for `confirmLocalBoot`). */
  serverId?: string | null;
  /** Console attach position (`store.lastSeq`); early boot always uses 0. */
  anchorSeq?: number;
  /** Same policy the console passes to `startLocal` (retention / size cap). */
  syncPolicy?: LocalBootDeps['syncPolicy'];
  /** Same getter the console passes to `startLocal` (agent directory). */
  agentClasses?: LocalBootDeps['agentClasses'];
  /** `localStorage`-like; defaults to `globalThis.localStorage`. */
  store?: LocalFlagStore | null;
  /** Remaining `startLocal` deps (host wiring, or test seams). */
  boot?: BootDepsExtra;
}

interface BootContext {
  store: LocalFlagStore | null | undefined;
  syncPolicy: LocalBootDeps['syncPolicy'];
  agentClasses: LocalBootDeps['agentClasses'];
  boot: BootDepsExtra;
}

let context: BootContext | null = null;
/** The server id the current early boot / layer is meant for. */
let intentServerId: string | null = null;
/** The early boot promise currently in flight (awaited by `bootstrap`). */
let earlyPending: Promise<LocalBootResult | null> | null = null;
/** One chain: early start → identity sync → cursor align → confirm. */
let chain: Promise<unknown> = Promise.resolve();

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = chain.then(task, task);
  chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function defaultLocalStorage(): LocalFlagStore | null {
  if (typeof window === 'undefined') return null;
  try {
    const env = globalThis as {
      window?: { localStorage?: LocalFlagStore };
      localStorage?: LocalFlagStore;
    };
    return env.window?.localStorage ?? env.localStorage ?? null;
  } catch {
    return null;
  }
}

function resolveStore(store: LocalFlagStore | null | undefined): LocalFlagStore | null {
  return store === undefined ? defaultLocalStorage() : store;
}

function cleanScope(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function cleanServerId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128) return null;
  return trimmed;
}

function toSeq(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.trunc(value);
}

/** Keep the latest options; later calls without a field do not wipe it. */
function rememberContext(input: LocalColdBootInput): BootContext {
  const prev = context;
  context = {
    store: input.store !== undefined ? input.store : prev?.store,
    syncPolicy: input.syncPolicy !== undefined ? input.syncPolicy : prev?.syncPolicy,
    agentClasses: input.agentClasses !== undefined ? input.agentClasses : prev?.agentClasses,
    boot: { ...(prev?.boot ?? {}), ...(input.boot ?? {}) },
  };
  return context;
}

function startDeps(serverId: string, ctx: BootContext, anchorSeq: number): LocalBootDeps {
  return {
    ...(ctx.boot ?? {}),
    store: resolveStore(ctx.store),
    serverId,
    anchorSeq,
    syncPolicy: ctx.syncPolicy ?? null,
    agentClasses: ctx.agentClasses,
  };
}

/**
 * Start (or keep) the layer for `serverId`. A running layer bound to a
 * **different** server id is stopped first: writing into the wrong account is
 * the one failure this file must make impossible. Same id is idempotent
 * (`startLocal` returns the running layer).
 */
async function startWithIdentity(
  serverId: string,
  ctx: BootContext,
  anchorSeq: number,
): Promise<LocalBootResult | null> {
  try {
    const running = localLayer();
    const identity = localBootIdentity();
    if (running && identity && identity.serverId && identity.serverId !== serverId) {
      await stopLocal();
    }
    intentServerId = serverId;
    return await startLocal(startDeps(serverId, ctx, anchorSeq));
  } catch {
    return null;
  }
}

/**
 * Open the local database from the cached `server_id` for this scope.
 *
 * Returns `null` (no-op, nothing imported, nothing opened) when the switch is
 * off, the scope has no cached id, or the layer is already running for it.
 */
export function earlyLocalBoot(input: LocalColdBootInput): Promise<LocalBootResult | null> {
  const ctx = rememberContext(input);
  const scope = cleanScope(input.scope);
  if (!scope) return Promise.resolve(null);
  const store = resolveStore(ctx.store);
  if (!localRequested(store)) return Promise.resolve(null);
  const cached = readCachedServerId(scope, store);
  if (!cached) return Promise.resolve(null);
  if (earlyPending && intentServerId === cached) return earlyPending;
  intentServerId = cached;
  const task = enqueue(async () => {
    if (!localRequested(resolveStore(ctx.store))) return null;
    const result = await startWithIdentity(cached, ctx, 0);
    if (result?.status !== 'running' && intentServerId === cached) intentServerId = null;
    return result;
  });
  earlyPending = task;
  void task.finally(() => {
    if (earlyPending === task) earlyPending = null;
  });
  return task;
}

/**
 * Persist the real `server_id` and make sure the layer is open for it.
 * Called when the console is `connected`; also the first start when there was
 * no cached id (the pre-P1 behaviour).
 */
export function confirmLocalBoot(input: LocalColdBootInput): Promise<LocalBootResult | null> {
  const ctx = rememberContext(input);
  const scope = cleanScope(input.scope);
  const serverId = cleanServerId(input.serverId);
  if (!scope || !serverId) return Promise.resolve(null);
  const store = resolveStore(ctx.store);
  if (!localRequested(store)) return Promise.resolve(null);
  rememberServerId(scope, serverId, store);
  const anchorSeq = toSeq(input.anchorSeq);
  return enqueue(async () => {
    if (!localRequested(resolveStore(ctx.store))) return null;
    const result = await startWithIdentity(serverId, ctx, anchorSeq);
    intentServerId = result?.status === 'running' ? serverId : null;
    return result;
  });
}

/**
 * Reconcile an early layer with the real `/api/info.server_id`.
 * A matching id (or nothing started early) returns immediately without
 * waiting on the database open — the first session page must not block.
 */
async function syncIdentity(serverId: string): Promise<LocalIdentitySync | undefined> {
  const clean = cleanServerId(serverId);
  const ctx = context;
  if (!clean || !ctx) return;
  if (!localRequested(resolveStore(ctx.store))) return;
  if (intentServerId === clean) return;
  const running = localLayer();
  if (!running && !earlyPending) return;
  // P2: remember the identity we are switching away from so the console can
  // tell the user once (the old local database is closed, never deleted).
  let previousServerId: string | null = null;
  await enqueue(async () => {
    if (!localRequested(resolveStore(ctx.store))) return;
    const current = localLayer();
    const identity = localBootIdentity();
    if (current && identity) {
      if (!identity.serverId || identity.serverId === clean) {
        intentServerId = identity.serverId ?? clean;
        return;
      }
      // Cached id ≠ /api/info: never read/write the wrong account.
      previousServerId = identity.serverId;
      await stopLocal();
      intentServerId = null;
    }
    const result = await startWithIdentity(clean, ctx, 0);
    intentServerId = result?.status === 'running' ? clean : null;
  });
  return previousServerId ? { switched: true, previousServerId } : undefined;
}

/**
 * Move a running layer's cursor forward to `seq` (the snapshot's `last_seq`).
 * Needed when an early boot opened with `anchorSeq: 0` and the network snapshot
 * is ahead: the first live frame would otherwise be a seq gap the layer cannot
 * close (no replay callback). A layer already at/ahead of `seq` is left alone.
 */
async function alignCursor(seq: number): Promise<void> {
  const target = toSeq(seq);
  const ctx = context;
  if (!ctx || target <= 0) return;
  if (!localRequested(resolveStore(ctx.store))) return;
  if (!localLayer()) return;
  await enqueue(async () => {
    if (!localRequested(resolveStore(ctx.store))) return;
    const running = localLayer();
    const identity = localBootIdentity();
    if (!running || !identity || !identity.serverId) return;
    const status = running.status as { persisted_seq?: number };
    const persisted =
      typeof status.persisted_seq === 'number' && Number.isFinite(status.persisted_seq)
        ? Math.trunc(status.persisted_seq)
        : 0;
    if (persisted >= target) return;
    await stopLocal();
    intentServerId = null;
    const result = await startWithIdentity(identity.serverId, ctx, target);
    intentServerId = result?.status === 'running' ? identity.serverId : null;
  });
}

const control = {
  pending: () => earlyPending,
  syncIdentity,
  alignCursor,
};

setLocalBootControl(control);

/** Test seam: forget the module's context/intent so one process can replay boots. */
export function resetLocalColdStartForTest(): void {
  context = null;
  intentServerId = null;
  earlyPending = null;
  chain = Promise.resolve();
  setLocalBootControl(control);
}
