/**
 * T656 — the sidebar's **last known row list**, kept so the first frame after a
 * reconnect or a reload never has to draw a skeleton.
 *
 * Why this exists: the local database can only be opened *after* `/api/info`
 * handed us a `server_id` (the database name is derived from it), so the very
 * first paint of a page load has no database to read from. The alternative to a
 * spinner is not "read faster" — it is **remembering the rows we already had**
 * and painting them immediately, then reconciling with the database and the
 * network page when they land. An empty list with a skeleton is then only the
 * honest state of a truly first visit.
 *
 * Two tiers, both metadata-only:
 *
 * T822 ④: the key is the connection **and** the list's `(project, agent)` pair
 * (see {@link sessionSnapshotScope}); two filters never share a snapshot.
 *
 *   - **memory** — a module-level map keyed by that scope
 *     (`direct:<url>` / `relay:<url>` / `mock`). Survives in-app navigation,
 *     session switches, and a disconnect→reconnect in the same tab: the exact
 *     window the old `refreshSessions` painted a skeleton in.
 *   - **sessionStorage** — the same shape, so a *reload* (a new module instance)
 *     still paints rows before the console connected. `sessionStorage`, not
 *     `localStorage`: it is per-tab and goes away with the tab.
 *
 * What is stored is the console's `Session` row (id / title / cwd / model /
 * status / timestamps / project / pin / agent) — the same metadata the sidebar
 * renders and the list endpoint returns. **No message text or parts are stored
 * here**: transcripts stay in the encrypted local database, which is what keeps
 * 「别把未加密正文写 localStorage」 true. The list is capped (`SNAPSHOT_LIMIT`)
 * and a write that fails (quota, disabled storage, private mode) is swallowed —
 * this is an optimisation, never a source of truth.
 *
 * Reconciliation is the caller's job (see `useStore.bootstrap` /
 * `refreshSessions` / `reconcileLocalSessions`): the snapshot only ever *seeds*
 * the store. The network first page still merges over it (`applyPinPage` keeps
 * the pin block; local-only rows stay as `older`), and a local read merges by
 * `updated_at`. Nothing here decides which row is right.
 */

import { parseSession } from './parse';
import type { Session } from './types';

/** How many rows the snapshot may hold — one page, plus pinned rows. */
export const SNAPSHOT_LIMIT = 80;

/** `sessionStorage`-like; narrow on purpose so a fake is four methods. */
export interface SnapshotStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface SessionSnapshotData {
  /** Rows in sidebar order (`order` is the authoritative list). */
  sessions: Session[];
  pinnedIds: string[];
  order: string[];
  /** ms epoch, diagnostics only. */
  at: number;
}

const KEY_PREFIX = 'nini.sessionSnapshot:';

/**
 * T822 ④ — the snapshot key: the connection **×** the list's `(project, agent)`
 * filter pair.
 *
 * 旧 key 只有连接（`direct:<url>`），所以冷启动的首帧画的是「上一次任意过滤
 * 条件下」的列表 —— 换了项目 / 换了 agent，第一帧仍然是旧 scope 的行，直到
 * 网络首页落地把它换掉。一个 key 只能有「一个 scope」的含义：
 *
 *   `direct:http://box`                        ← 旧（不再读写）
 *   `direct:http://box\u0001p1\u0000core`        ← 新：项目 p1 + 主引擎
 *   `direct:http://box\u0001\u0000`              ← 新：全部项目 + 所有 agent
 *
 * **取舍（故意不做兼容迁移）**：旧 key 一律不读。升级后的第一次冷启动因此
 * 可能画一个空的首帧（骨架），而不是「上次任意过滤下的行」。宁可首帧空，也不
 * 画错的行 —— 错的行会被用户当成真的，空的第一帧一眼就知道还在加载。
 * 同一个 scope 的冷启动（T700「离线首帧必须有行」）不受影响：key 由同一组
 * 偏好算出，命中同一个快照。
 *
 * `\u0001` / `\u0000` 是两个控制器字符：任何真实 url / id 都不会含它们，所以
 * 「连接 + 过滤」不会被拼出歧义（`direct:a` + project `b` 与 `direct:a b` 之类）。
 */
export function sessionSnapshotScope(
  connectionScope: string,
  project: string | null | undefined,
  agent: string | null | undefined,
): string {
  const clean = (value: string | null | undefined): string =>
    typeof value === 'string' ? value.trim() : '';
  return `${clean(connectionScope)}\u0001${clean(project)}\u0000${clean(agent)}`;
}

/** Process-local tier: `${scope}` → snapshot. */
const memory = new Map<string, SessionSnapshotData>();

/**
 * Test seam: `undefined` = use the platform `sessionStorage`; `null` = no
 * persistence (memory only), which is what a node test passes.
 */
let injectedStore: SnapshotStore | null | undefined;

export function setSessionSnapshotStoreForTest(next: SnapshotStore | null | undefined): void {
  injectedStore = next;
}

function platformStore(): SnapshotStore | null {
  if (injectedStore !== undefined) return injectedStore;
  if (typeof window === 'undefined') return null;
  try {
    return (globalThis as { sessionStorage?: SnapshotStore }).sessionStorage ?? null;
  } catch {
    // Safari private mode / storage disabled: the memory tier still works.
    return null;
  }
}

function keyOf(scope: string | null | undefined): string | null {
  if (typeof scope !== 'string') return null;
  const trimmed = scope.trim();
  return trimmed ? KEY_PREFIX + trimmed : null;
}

/** Copy the rows we may keep; never mutate what the store handed us. */
function toDocs(sessions: ReadonlyArray<Session>): Array<Record<string, unknown>> {
  return sessions.map((session) => ({ ...session }));
}

/**
 * Persist the list the sidebar is showing. Called after every list the store
 * accepted (first page, older page, local fill, and the row mutations), so the
 * next cold frame paints what the user last saw.
 */
export function saveSessionSnapshot(
  scope: string | null | undefined,
  input: {
    sessions: ReadonlyArray<Session>;
    pinnedIds: ReadonlyArray<string>;
    order: ReadonlyArray<string>;
  },
): void {
  const key = keyOf(scope);
  if (!key) return;
  const byId = new Map(input.sessions.map((session) => [session.id, session]));
  const order = input.order.filter((id) => byId.has(id)).slice(0, SNAPSHOT_LIMIT);
  if (order.length === 0) {
    // An empty accepted list is 「确实 0 条」 (or a filtered scope): keeping the
    // old rows would resurrect sessions the user just deleted.
    clearSessionSnapshot(scope);
    return;
  }
  const sessions = order.map((id) => byId.get(id) as Session);
  const pinnedIds = input.pinnedIds.filter((id) => byId.has(id));
  const snapshot: SessionSnapshotData = {
    sessions,
    pinnedIds,
    order,
    at: Date.now(),
  };
  memory.set(key, snapshot);
  const store = platformStore();
  if (!store) return;
  try {
    store.setItem(key, JSON.stringify({ sessions: toDocs(sessions), pinnedIds, order, at: snapshot.at }));
  } catch {
    // Quota / disabled storage: the memory tier is enough for this tab.
  }
}

/** The last accepted list for this scope, or `null` (first visit). */
export function loadSessionSnapshot(
  scope: string | null | undefined,
): SessionSnapshotData | null {
  const key = keyOf(scope);
  if (!key) return null;
  const cached = memory.get(key);
  if (cached) return cached;
  const store = platformStore();
  if (!store) return null;
  let raw: string | null;
  try {
    raw = store.getItem(key);
  } catch {
    return null;
  }
  if (!raw) return null;
  const parsed = parseSnapshot(raw);
  if (!parsed) return null;
  // Prime the memory tier so the next call is free.
  memory.set(key, parsed);
  return parsed;
}

/**
 * Drop the snapshot for one scope (or all of them). Used when the list is known
 * to be gone: `disconnect` does not call this — a reconnect paints the last
 * rows, which is the whole point — but a delete/empty page does.
 */
export function clearSessionSnapshot(scope?: string | null): void {
  if (scope === undefined) {
    // No scope: the in-process tier only. The storage tier is keyed per scope,
    // so a caller that wants it gone must name the scope (narrow interface, no
    // key enumeration).
    memory.clear();
    return;
  }
  const key = keyOf(scope);
  if (!key) return;
  memory.delete(key);
  const store = platformStore();
  if (!store) return;
  try {
    store.removeItem(key);
  } catch {
    // ignore
  }
}

/** Tolerant read: a corrupt/older payload is a miss, never a crash. */
function parseSnapshot(raw: string): SessionSnapshotData | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const rec = (input: unknown): Record<string, unknown> =>
    input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const source = rec(value);
  const rows = Array.isArray(source.sessions) ? source.sessions : [];
  const sessions: Session[] = [];
  for (const row of rows) {
    const session = parseSession(row);
    if (session) sessions.push(session);
  }
  if (sessions.length === 0) return null;
  const byId = new Set(sessions.map((session) => session.id));
  const order = (Array.isArray(source.order) ? source.order : [])
    .filter((id): id is string => typeof id === 'string' && byId.has(id))
    .slice(0, SNAPSHOT_LIMIT);
  if (order.length === 0) return null;
  const pinnedIds = (Array.isArray(source.pinnedIds) ? source.pinnedIds : []).filter(
    (id): id is string => typeof id === 'string' && byId.has(id),
  );
  const at = typeof source.at === 'number' && Number.isFinite(source.at) ? source.at : 0;
  return { sessions, pinnedIds, order, at };
}
