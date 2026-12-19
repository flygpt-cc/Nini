/**
 * Projects → sessions on the phone (`GET /api/projects`, `GET /api/sessions?project=`).
 *
 * The daemon groups conversations by *project* (a workspace directory); the
 * phone used to show one flat list. This module owns everything about scoping
 * that list that is worth pinning down:
 *
 *   1. the capability gate — without `projects.list` in
 *      `/api/info.capabilities` there is no filter UI and **no `project=`**
 *      in any request, i.e. exactly today's behaviour against an older daemon;
 *   2. the request shape — `?project=<id>` is appended *after* `limit`/`before`,
 *      and a `null` scope produces the very same query string the SDK builds
 *      (`/api/sessions?limit=30` — byte for byte);
 *   3. the picked project is persisted, restored on the next launch, and a
 *      switch clears the loaded rows + cursor before the first page is asked
 *      for again (one request, not two);
 *   4. `404 project_not_found` (the project was deleted elsewhere) drops the
 *      pick, falls back to 全部项目, asks once more and tells the user **once**.
 *
 * Dependency-free on purpose: it only has `import type`s (erased by node's type
 * stripping), so `scripts/projects.test.mjs` imports this file directly — the
 * same premise as `sessions/jobs.ts`.
 */

/** `/api/info.capabilities` bit that makes the filter meaningful. */
export const PROJECTS_CAPABILITY = 'projects.list';

/** Stable error code the service answers for an unknown `?project=`. */
export const PROJECT_NOT_FOUND = 'project_not_found';

/**
 * One machine's project pick: `nini.projects.v2.<server_id>` (T756).
 *
 * The key used to be global (`nini.projects.v1`), which made one phone's pick
 * follow it to **every** daemon — the id meant something else there, or nothing
 * (a `404 project_not_found` on a filter the user never chose on that machine).
 * A project id is only unique *within* one daemon, so the key is too.
 *
 * `null` for a blank server id: without an identity there is no machine to key
 * by, and the caller must write **nothing** (an empty suffix would be one more
 * global key, i.e. the bug again).
 */
export const PROJECT_SCOPE_STORAGE_PREFIX = 'nini.projects.v2.';

/** One machine's session-list agent filter: `nini.agent.v1.<server_id>`. */
export const AGENT_SCOPE_STORAGE_PREFIX = 'nini.agent.v1.';

/**
 * The global key every build before T756 wrote. Migrated **once** to the
 * machine this phone authenticated against last, then deleted (see
 * {@link migrateLegacyProjectScope}).
 */
export const LEGACY_PROJECT_SCOPE_STORAGE_KEY = 'nini.projects.v1';

/** One row of `GET /api/projects` (normalised; the wire shape is looser). */
export interface ProjectInfo {
  id: string;
  /** Absolute path of the workspace — the fallback display name and prefix. */
  path: string;
  /** `name` from the service, or the basename of `path`, or the id. */
  name: string;
  remote: string | null;
  lastUsed: string | null;
  /** `sessions` on the wire: an array, a count, or absent (`0`). */
  sessionCount: number;
}

/** True when the daemon advertises project listing. */
export function hasProjectsCapability(capabilities: unknown): boolean {
  return Array.isArray(capabilities) && capabilities.includes(PROJECTS_CAPABILITY);
}

/** Last non-empty path segment (`/Users/me/nini/` → `nini`). */
function basename(value: string): string {
  const trimmed = value.replace(/\/+$/, '');
  const index = trimmed.lastIndexOf('/');
  return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}

/** Display name: the service's `name`, else the path's basename, else the id. */
export function projectDisplayName(project: {
  id?: unknown;
  name?: unknown;
  path?: unknown;
}): string {
  const name = typeof project.name === 'string' ? project.name.trim() : '';
  if (name) return name;
  const path = typeof project.path === 'string' ? project.path : '';
  const base = basename(path);
  if (base) return base;
  return typeof project.id === 'string' ? project.id : '';
}

/** Session count of one row: `sessions` as array, number, or absent. */
function sessionCountOf(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.floor(value);
  return 0;
}

/**
 * `GET /api/projects` → rows, or `[]` for anything unreadable.
 *
 * The service already sorts by `last_used DESC`; this keeps that order (and
 * drops duplicates by id, first copy wins) so a malformed row can never make
 * the picker jump around.
 */
export function parseProjects(body: unknown): ProjectInfo[] {
  const rows = Array.isArray(body)
    ? body
    : body && typeof body === 'object' && Array.isArray((body as { items?: unknown }).items)
      ? ((body as { items: unknown[] }).items ?? [])
      : [];
  const seen = new Set<string>();
  const projects: ProjectInfo[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const record = row as Record<string, unknown>;
    const id = typeof record.id === 'string' ? record.id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const path = typeof record.path === 'string' ? record.path : '';
    projects.push({
      id,
      path,
      name: projectDisplayName({ id, name: record.name, path }),
      remote: typeof record.remote === 'string' && record.remote ? record.remote : null,
      lastUsed: typeof record.last_used === 'string' && record.last_used ? record.last_used : null,
      sessionCount: sessionCountOf(record.sessions),
    });
  }
  return projects;
}

/** One row of the filter sheet (`id: null` = 全部项目). */
export interface ProjectFilterOption {
  id: string | null;
  /** `null` for the 全部项目 row — the UI owns that copy (`t()`). */
  name: string | null;
  count: number;
}

/**
 * The picker's rows: 全部项目 first (count = every listed session), then one
 * row per project in the service's `last_used DESC` order.
 *
 * The sheet itself draws {@link ProjectFilterGrouping} (sessions first, empty
 * projects behind a disclosure); this flat list is kept because it is the
 * plain "one row per project" shape callers and tests already pin.
 */
export function projectFilterOptions(projects: readonly ProjectInfo[]): ProjectFilterOption[] {
  const total = projects.reduce((sum, project) => sum + project.sessionCount, 0);
  return [
    { id: null, name: null, count: total },
    ...projects.map((project) => ({
      id: project.id,
      name: project.name,
      count: project.sessionCount,
    })),
  ];
}

/** One project row of the grouped picker. */
export interface ProjectFilterGrouping {
  /** 全部项目 — count = every session the list knows about. */
  all: ProjectFilterOption;
  /**
   * The picked project when it has **no** sessions: kept above the disclosure
   * (the current scope must stay visible and ticked), and never repeated inside
   * `empty`.
   */
  picked: ProjectFilterOption | null;
  /** Projects with at least one session: count DESC, then name. */
  shown: ProjectFilterOption[];
  /** 0-session projects behind the disclosure: name order; never `picked`. */
  empty: ProjectFilterOption[];
  /**
   * Fold `empty` behind `无会话 (N)`? Only when it actually hides rows *and*
   * something above it has sessions: with no sessions anywhere the whole list
   * is empty projects, so a header over every row would be pure noise.
   */
  foldable: boolean;
}

/**
 * count DESC, then name. The service's own order is `last_used DESC`, which is
 * all-NULL on an existing install — without this the list is path order and the
 * empty projects bury the ones that matter.
 */
function compareFilterOptions(a: ProjectFilterOption, b: ProjectFilterOption): number {
  if (a.count !== b.count) return b.count - a.count;
  return (a.name ?? '').localeCompare(b.name ?? '');
}

/**
 * The grouped picker (design: 全部项目 → 有会话 → 无会话 (N)).
 *
 * Pure: the sheet passes the current pick, the fold itself lives in the
 * component's memory. 0-session projects are **folded, never dropped** — a new
 * session has to bind to a project, so they must stay reachable.
 */
export function groupProjectFilterOptions(
  projects: readonly ProjectInfo[],
  selectedId: string | null | undefined = null,
): ProjectFilterGrouping {
  const total = projects.reduce((sum, project) => sum + project.sessionCount, 0);
  const rows: ProjectFilterOption[] = projects.map((project) => ({
    id: project.id,
    name: project.name,
    count: project.sessionCount,
  }));
  const pickedId = selectedId ?? null;
  const picked = rows.find((row) => row.id === pickedId && row.count === 0) ?? null;
  const shown = rows.filter((row) => row.count > 0).sort(compareFilterOptions);
  const empty = rows
    .filter((row) => row.count === 0 && row.id !== pickedId)
    .sort(compareFilterOptions);
  return {
    all: { id: null, name: null, count: total },
    picked,
    shown,
    empty,
    foldable: empty.length > 0 && shown.length > 0,
  };
}

/* ------------------------------------------------- session row ↔ project */

/**
 * A session row as this module reads it. The SDK's `Session` carries an index
 * signature, so it is assignable; a bare widener keeps the check honest without
 * naming `Session` (which would import the SDK — the module stays import-free).
 */
export type SessionRowLike = { [key: string]: unknown } | null | undefined;

/**
 * The session row's project id, when the daemon ships one.
 *
 * `docs/API.md` §14.3/§15.4 name it `sessions.project_id`; a service that ships
 * the shorter `project` is read too, so the header does not depend on which of
 * the two names the (still unmerged) projects branch settles on.
 */
export function sessionProjectId(session: SessionRowLike): string | null {
  if (!session) return null;
  for (const key of ['project_id', 'project']) {
    const value = session[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

/** `sessions.path`: the path of the session inside its project (may be empty). */
export function sessionRelativePath(session: SessionRowLike): string | null {
  const value = session?.path;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * `sessions.path` is already project-relative; an absolute one is normalised
 * against the project root, and "the project root itself" becomes `''` so the
 * header shows the project name alone.
 */
export function relativeToProject(projectPath: string, sessionPath: string): string {
  const value = sessionPath.trim();
  // `''` and `'.'` both mean "the root itself" (`docs/API.md` §15.4 writes the
  // latter for the file API); the header then shows the project name alone.
  if (!value || value === '.') return '';
  if (!value.startsWith('/')) return value.replace(/^\.\//, '');
  const root = projectPath.replace(/\/+$/, '');
  if (!root) return value;
  if (value === root) return '';
  if (value.startsWith(`${root}/`)) return value.slice(root.length + 1);
  return value;
}

export function projectById(
  projects: readonly ProjectInfo[],
  id: string | null | undefined,
): ProjectInfo | null {
  if (!id) return null;
  return projects.find((project) => project.id === id) ?? null;
}

/**
 * The header line of an open conversation: `项目名 · 相对路径`, or just the
 * project name when `sessions.path` is empty (or points at the project root).
 *
 * Resolution order: the row's own `project` id, then the scope the list was
 * loaded with (a session that came back from `?project=` belongs to it even
 * when an older row omits the field). `null` = nothing to show (a daemon
 * without projects, or a row whose project is unknown) — the header then keeps
 * exactly today's layout.
 */
export function sessionProjectLabel(input: {
  session: SessionRowLike;
  projects: readonly ProjectInfo[];
  /** The currently scoped project (`null` = 全部项目). */
  selectedProjectId?: string | null;
}): string | null {
  const own = projectById(input.projects, sessionProjectId(input.session));
  const scoped = projectById(input.projects, input.selectedProjectId ?? null);
  const project = own ?? scoped;
  if (!project) return null;
  const relative = relativeToProject(project.path, sessionRelativePath(input.session) ?? '');
  return relative ? `${project.name} · ${relative}` : project.name;
}

/* ------------------------------------------------------------ wire shape */

/** One page of `GET /api/sessions` after normalisation. */
export interface SessionPage<T extends { id: string } = { id: string }> {
  items: T[];
  /** Contract §32 pin block; omitted by a service without pinning. */
  pinned?: T[];
  hasMore: boolean;
  nextBefore: string | null;
}

/** The subset of `NiniClient` the scoped list needs (structurally compatible). */
export interface SessionsHttp {
  listSessions(limit: number, before: string | null, options?: object): Promise<unknown>;
  transport: {
    request(method: 'GET', path: string, body?: unknown, options?: object): Promise<unknown>;
  };
}

export interface SessionPageQuery {
  limit: number;
  /** Opaque `next_before` cursor; `null` for the first page. */
  before: string | null;
  /** `null` = 全部项目 (no `project=` in the URL). */
  project: string | null;
  /** `null` = 所有 agent (no `agent=` in the URL); defaults to the core agent. */
  agent?: string | null;
  /** Bypass the SDK's short GET cache (foreground resume). */
  fresh?: boolean;
}

/**
 * `GET /api/sessions` path with the optional project + agent filters.
 *
 * Order and encoding are the SDK's (`limit` first, then `before`, then
 * `project`, then `agent`), so with both `null` this is the exact string the
 * SDK has always requested.
 */
export function sessionsPath(
  limit: number,
  before: string | null,
  project: string | null,
  agent: string | null = null,
): string {
  const query = new URLSearchParams({ limit: String(limit) });
  if (before) query.set('before', before);
  if (project) query.set('project', project);
  if (agent) query.set('agent', agent);
  return `/api/sessions?${query.toString()}`;
}

/** Narrow a `GET /api/sessions` body (object or bare array) to a page. */
export function parseSessionsPage<T extends { id: string }>(body: unknown): SessionPage<T> {
  if (Array.isArray(body)) {
    return { items: body as T[], hasMore: false, nextBefore: null };
  }
  const record =
    body && typeof body === 'object'
      ? (body as Record<string, unknown>)
      : ({} as Record<string, unknown>);
  const items = Array.isArray(record.items)
    ? (record.items as T[])
    : Array.isArray(record.sessions)
      ? (record.sessions as T[])
      : [];
  const page: SessionPage<T> = {
    items,
    hasMore: record.has_more === true && items.length > 0,
    nextBefore:
      typeof record.next_before === 'string' && record.next_before ? record.next_before : null,
  };
  if (page.hasMore && page.nextBefore === null) page.hasMore = false;
  if (Array.isArray(record.pinned)) page.pinned = record.pinned as T[];
  return page;
}

/** Normalise the SDK's decorated array page onto {@link SessionPage}. */
function fromSdkPage<T extends { id: string }>(raw: unknown): SessionPage<T> {
  const page = raw as
    | { items?: T[]; pinned?: T[]; hasMore?: boolean; nextBefore?: string | null }
    | T[]
    | null
    | undefined;
  const items = Array.isArray(page) ? page : Array.isArray(page?.items) ? page.items : [];
  const record = (page ?? {}) as { pinned?: T[]; hasMore?: boolean; nextBefore?: string | null };
  const cursor =
    typeof record.nextBefore === 'string' && record.nextBefore ? record.nextBefore : null;
  const result: SessionPage<T> = {
    items,
    hasMore: record.hasMore === true && cursor !== null && items.length > 0,
    nextBefore: cursor,
  };
  if (Array.isArray(record.pinned)) result.pinned = record.pinned;
  return result;
}

/**
 * One session page.
 *
 * **No scope** keeps the SDK call (and therefore the identical request URL and
 * its 3 s cache); with a scope the same path is requested through the transport
 * because the SDK's `listSessions` does not know `project=` yet. Normalising both
 * into {@link SessionPage} means the store has a single page shape.
 */
export async function fetchSessionsPage<T extends { id: string }>(
  http: SessionsHttp,
  query: SessionPageQuery,
): Promise<SessionPage<T>> {
  const agent = query.agent ?? null;
  if (!query.project && !agent) {
    const options = query.fresh ? { cache: false } : undefined;
    return fromSdkPage<T>(await http.listSessions(query.limit, query.before, options));
  }
  const body = await http.transport.request(
    'GET',
    sessionsPath(query.limit, query.before, query.project, agent),
    undefined,
    query.fresh ? { cache: false } : undefined,
  );
  return parseSessionsPage<T>(body);
}

/**
 * True for the service's "that project is gone" answer.
 *
 * The code (not the bare 404) is required: a 404 from any other route must not
 * silently drop the user's pick.
 */
export function isProjectNotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; body?: unknown };
  if (record.code === PROJECT_NOT_FOUND) return true;
  const body = record.body;
  return (
    !!body && typeof body === 'object' && (body as { code?: unknown }).code === PROJECT_NOT_FOUND
  );
}

/** A cancelled request (background pause / unmount) — never shown to the user. */
function isAbortLike(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; name?: unknown };
  return record.code === 'aborted' || record.name === 'AbortError';
}

/* ---------------------------------------------- per-machine storage (T756) */

/**
 * The AsyncStorage calls the pick needs (injected so tests stay offline).
 *
 * `removeItem` is what makes the legacy migration one-shot: the old key is
 * deleted only after the new one is written, and a missing `removeItem` (an
 * older adapter) simply leaves the legacy key in place for the next launch.
 */
export interface ProjectScopeStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

/** `server_id` → a storage key, or `null` for a blank id (nothing may be written). */
function machineKey(prefix: string, serverId: string | null | undefined): string | null {
  const id = typeof serverId === 'string' ? serverId.trim() : '';
  return id ? `${prefix}${id}` : null;
}

/** `nini.projects.v2.<server_id>`, or `null` while there is no machine. */
export function projectScopeStorageKey(serverId: string | null | undefined): string | null {
  return machineKey(PROJECT_SCOPE_STORAGE_PREFIX, serverId);
}

/** `nini.agent.v1.<server_id>`, or `null` while there is no machine. */
export function agentScopeStorageKey(serverId: string | null | undefined): string | null {
  return machineKey(AGENT_SCOPE_STORAGE_PREFIX, serverId);
}

/** One stored `{ project, agent }` field, or `null` (absent / blank / corrupt). */
async function readStoredField(
  storage: ProjectScopeStorage | null | undefined,
  key: string | null,
  field: 'project' | 'agent',
): Promise<string | null> {
  if (!storage || !key) return null;
  try {
    const raw = await storage.getItem(key);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    const value =
      parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>)[field] : null;
    return typeof value === 'string' && value ? value : null;
  } catch {
    return null;
  }
}

/** Best-effort write of one field; a blank id writes nothing at all. */
async function writeStoredField(
  storage: ProjectScopeStorage | null | undefined,
  key: string | null,
  field: 'project' | 'agent',
  value: string | null,
): Promise<void> {
  if (!storage || !key) return;
  try {
    await storage.setItem(key, JSON.stringify({ [field]: value }));
  } catch {
    // Persistence is best-effort; the in-memory value still applies.
  }
}

/** This machine's persisted project pick (`null` = 全部项目 / no machine / nothing). */
export function readProjectPick(
  storage: ProjectScopeStorage | null | undefined,
  serverId: string | null | undefined,
): Promise<string | null> {
  return readStoredField(storage, projectScopeStorageKey(serverId), 'project');
}

/** Persist (or clear, with `null`) one machine's project pick. */
export function writeProjectPick(
  storage: ProjectScopeStorage | null | undefined,
  serverId: string | null | undefined,
  projectId: string | null,
): Promise<void> {
  return writeStoredField(storage, projectScopeStorageKey(serverId), 'project', projectId);
}

/* ------------------------------------ T996: daemon identity across id churn */

/**
 * The last `/api/info` identity this phone wrote per-machine picks for.
 *
 * Why this exists: `$NINI_HOME/server_id` is generated as a fresh `uuid4()` by
 * the daemon when the file is missing (`apps/nini-service/nini_service/config.py
 * ::server_id`). Deleting that file — or recreating the home/container — gives
 * the same daemon a new `server_id`, and every key `nini.projects.v2.<id>` /
 * `nini.agent.v1.<id>` written before it becomes unreachable. This record is
 * the proof that the next id belongs to the **same** daemon: `user_id` is the
 * OS-user identity (`docs/IDENTITY.md`, not tied to `NINI_HOME`) and
 * `workspace` is the daemon's workspace path — matching both means "same
 * machine, new `server_id`".
 *
 * Which identity is the carrier, and why not `relay.machine_id`: the picks
 * filter a **daemon-local** catalogue (`/api/projects`, `/api/agents`), so the
 * identity has to be the daemon's own `server_id` — the value the protocol
 * calls the machine identity (`docs/ARCHITECTURE.md`, `docs/OPERATIONS.md`:
 * "server_id — 变了客户端会认为换了机器"). `relay.machine_id` is the relay's
 * routing/pairing key: it only exists when a relay is configured (direct mode
 * has none), and it names the relay route rather than the catalogue. It is not
 * a substitute here.
 */
export const MACHINE_SCOPE_META_KEY = 'nini.scope.machine.v1';

export interface MachineScopeIdentity {
  serverId: string;
  /** `/api/info.user_id` — OS-user identity, stable across `NINI_HOME`. */
  userId: string;
  /** `/api/info.workspace` — the daemon's workspace path. */
  workspace: string;
}

export type MachineScopeMeta = MachineScopeIdentity;

/** Read `{serverId, userId, workspace}` from an `/api/info` payload. */
export function machineScopeIdentity(info: unknown): MachineScopeIdentity | null {
  if (!info || typeof info !== 'object') return null;
  const record = info as Record<string, unknown>;
  const serverId = typeof record.server_id === 'string' ? record.server_id.trim() : '';
  if (!serverId) return null;
  return {
    serverId,
    userId: typeof record.user_id === 'string' ? record.user_id.trim() : '',
    workspace: typeof record.workspace === 'string' ? record.workspace.trim() : '',
  };
}

function parseMachineScopeMeta(raw: string | null): MachineScopeMeta | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const record = parsed as Record<string, unknown>;
    const serverId = typeof record.serverId === 'string' ? record.serverId.trim() : '';
    if (!serverId) return null;
    return {
      serverId,
      userId: typeof record.userId === 'string' ? record.userId.trim() : '',
      workspace: typeof record.workspace === 'string' ? record.workspace.trim() : '',
    };
  } catch {
    return null;
  }
}

function sameMachineSignature(a: MachineScopeIdentity, b: MachineScopeIdentity): boolean {
  // Both sides need the strong fields; an old daemon that reports neither is
  // not proof of identity, so it must never trigger a re-key.
  if (!a.userId || !a.workspace || !b.userId || !b.workspace) return false;
  return a.userId === b.userId && a.workspace === b.workspace;
}

/**
 * Record the connected daemon's identity and, when the same daemon came back
 * under a new `server_id`, re-key its two per-machine picks **once**.
 *
 * Returns:
 *   - `rekeyed` — old keys were copied to the new id and removed;
 *   - `meta-written` — only the meta record changed (first connect / new
 *     machine / signature changed);
 *   - `none` — nothing to write at all (the common cold-start path);
 *   - `deferred` — no usable `server_id`; **zero** writes, mirroring T756's
 *     "no server id ⇒ no key".
 */
export async function rekeyMachineScope(
  storage: ProjectScopeStorage | null | undefined,
  current: MachineScopeIdentity | null | undefined,
): Promise<'rekeyed' | 'meta-written' | 'none' | 'deferred'> {
  if (!storage || !current) return 'deferred';
  const next: MachineScopeIdentity = {
    serverId: (current.serverId ?? '').trim(),
    userId: (current.userId ?? '').trim(),
    workspace: (current.workspace ?? '').trim(),
  };
  if (!next.serverId) return 'deferred';

  let previous: MachineScopeMeta | null;
  try {
    previous = parseMachineScopeMeta(await storage.getItem(MACHINE_SCOPE_META_KEY));
  } catch {
    previous = null;
  }

  let rekeyed = false;
  if (
    previous &&
    previous.serverId !== next.serverId &&
    sameMachineSignature(previous, next)
  ) {
    for (const prefix of [PROJECT_SCOPE_STORAGE_PREFIX, AGENT_SCOPE_STORAGE_PREFIX]) {
      const oldKey = `${prefix}${previous.serverId}`;
      const newKey = `${prefix}${next.serverId}`;
      try {
        const oldRaw = await storage.getItem(oldKey);
        if (oldRaw === null) continue;
        const newRaw = await storage.getItem(newKey);
        // Never overwrite a choice the new id already made; the old key is
        // still removed so no unreachable copy is left behind.
        if (newRaw === null) await storage.setItem(newKey, oldRaw);
        await storage.removeItem(oldKey);
        rekeyed = true;
      } catch {
        // Persistence is best-effort; leave the old key for the next launch.
      }
    }
  }

  const unchanged =
    previous !== null &&
    previous.serverId === next.serverId &&
    previous.userId === next.userId &&
    previous.workspace === next.workspace;
  let metaWritten = false;
  if (!unchanged) {
    try {
      await storage.setItem(MACHINE_SCOPE_META_KEY, JSON.stringify(next));
      metaWritten = true;
    } catch {
      // Best-effort like the picks themselves.
    }
  }
  if (rekeyed) return 'rekeyed';
  if (metaWritten) return 'meta-written';
  return 'none';
}

/**
 * One machine's saved agent filter.
 *
 * `saved: false` is **not** the same as `agent: null`: the latter is the user's
 * real choice 所有 agent, and a cold start must bring it back (T756 §4). A
 * missing record is "never picked" and leaves the catalogue default in force.
 */
export interface SavedAgentPick {
  saved: boolean;
  agent: string | null;
}

/** This machine's persisted agent filter (`{saved:false}` when there is none). */
export async function readAgentPick(
  storage: ProjectScopeStorage | null | undefined,
  serverId: string | null | undefined,
): Promise<SavedAgentPick> {
  const key = agentScopeStorageKey(serverId);
  if (!storage || !key) return { saved: false, agent: null };
  try {
    const raw = await storage.getItem(key);
    if (!raw) return { saved: false, agent: null };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return { saved: false, agent: null };
    const value = (parsed as Record<string, unknown>).agent;
    return {
      saved: true,
      agent: typeof value === 'string' && value ? value : null,
    };
  } catch {
    return { saved: false, agent: null };
  }
}

/** Persist (or clear, with `null`) one machine's agent filter. */
export function writeAgentPick(
  storage: ProjectScopeStorage | null | undefined,
  serverId: string | null | undefined,
  agentId: string | null,
): Promise<void> {
  return writeStoredField(storage, agentScopeStorageKey(serverId), 'agent', agentId);
}

/** What {@link migrateLegacyProjectScope} did (all outcomes are final). */
export type LegacyProjectMigration = 'none' | 'migrated' | 'merged' | 'dropped' | 'deferred';

/**
 * Move the pre-T756 global pick to one machine's key, **once**.
 *
 * `serverId` must be the machine this phone authenticated against *last* (the
 * persisted boot anchor) — that is the daemon the legacy pick was made on,
 * because before T756 there was only one key and therefore only one pick: it
 * belonged to whatever machine was connected when it was written.
 *
 * The three rules that make it "once":
 *
 *   1. no legacy key ⇒ `none` and **zero** storage calls (the second launch of
 *      every install takes this path);
 *   2. the new key is written *before* the old one is removed, so a crash in
 *      between leaves the legacy key for the next launch (which then takes the
 *      `merged` path and only deletes it);
 *   3. a machine that already has its own pick is never overwritten — the
 *      legacy value is strictly older than anything written by a T756 build.
 *
 * With no machine to attribute the pick to the legacy key is **left alone**
 * (`deferred`): dropping it there would silently lose the user's choice.
 */
/**
 * T997 — the machine the pre-T756 global pick belongs to, decided from the
 * **launch-time** anchor snapshot rather than whatever this launch is talking
 * to now.
 *
 * The race that made this a task: the phone upgrades and the first launch
 * immediately connects to a *different* machine B. `server.hello` moves the
 * live boot anchor to B, and `/api/info.server_id` is already B — so reading
 * either of those writes A's old project id under B's key. The persisted
 * anchor as it was **before this launch** is the only truthful owner; the
 * currently connected daemon is a fallback for installs that never wrote an
 * anchor at all (nothing was persisted to attribute).
 */
export function legacyMigrationTarget(input: {
  /** The persisted anchor (`nini.local.boot.v1`) read once at launch. */
  launchAnchorServerId?: string | null;
  /** The daemon currently connected (`/api/info.server_id`), if any. */
  currentServerId?: string | null;
}): string | null {
  const anchor =
    typeof input.launchAnchorServerId === 'string' ? input.launchAnchorServerId.trim() : '';
  if (anchor) return anchor;
  const current = typeof input.currentServerId === 'string' ? input.currentServerId.trim() : '';
  return current || null;
}

export async function migrateLegacyProjectScope(
  storage: ProjectScopeStorage | null | undefined,
  serverId: string | null | undefined,
): Promise<LegacyProjectMigration> {  if (!storage) return 'deferred';
  let raw: string | null;
  try {
    raw = await storage.getItem(LEGACY_PROJECT_SCOPE_STORAGE_KEY);
  } catch {
    return 'deferred';
  }
  // Nothing to migrate is the *normal* path of every launch after the first.
  if (!raw) return 'none';
  if (typeof storage.removeItem !== 'function') return 'deferred';
  const target = projectScopeStorageKey(serverId);
  if (!target) return 'deferred';

  let value: string | null;
  try {
    const parsed: unknown = JSON.parse(raw);
    const project =
      parsed && typeof parsed === 'object'
        ? (parsed as Record<string, unknown>).project
        : undefined;
    value = typeof project === 'string' && project ? project : null;
  } catch {
    value = null; // a corrupt legacy record: nothing to carry over
  }

  let outcome: LegacyProjectMigration = 'dropped';
  if (value) {
    const existing = await readStoredField(storage, target, 'project');
    if (existing) {
      outcome = 'merged';
    } else {
      await writeStoredField(storage, target, 'project', value);
      outcome = 'migrated';
    }
  }
  try {
    await storage.removeItem(LEGACY_PROJECT_SCOPE_STORAGE_KEY);
  } catch {
    // The new key (if any) is already written; the next launch retries the
    // delete and lands on `merged` / `dropped` — never on a second copy.
    return 'deferred';
  }
  return outcome;
}

/* --------------------------------------------------------------- the scope */

export interface ProjectScopeDeps {
  /** Read `/api/info.capabilities` now — never cached, a reconnect may differ. */
  isCapable(): boolean;
  /** `GET /api/projects` (raw body). */
  loadProjects(): Promise<unknown>;
  /** One session page; `query.project === null` must be today's request. */
  loadPage(query: SessionPageQuery): Promise<SessionPage<{ id: string }>>;
  /** Rows per page (the store's `SESSION_PAGE`). */
  limit: number;
  storage?: ProjectScopeStorage | null;
  /**
   * The **connected daemon's** `server_id` (`/api/info.server_id`), or `null`
   * while there is no machine.
   *
   * T756: every read and write is keyed by it, and a `null` means *nothing is
   * written* — a pick made while unconnected would otherwise become a global
   * key again (or, worse, be attributed to whichever machine connects next).
   */
  serverId?(): string | null;
  /**
   * The `server_id` this phone authenticated against **last** (the boot anchor,
   * `nini.local.boot.v1`), or `null`.
   *
   * Only the one-shot legacy migration reads it: the pre-T756 pick was global,
   * so the machine it belongs to is "the one that was connected last".
   */
  lastServerId?(): string | null;
  /**
   * The agent the next page is filtered by (`null` = 所有 agent).
   *
   * Read on every request so the sheet can change it without this module
   * owning the catalogue: a daemon without `/api/agents` answers `null` and the
   * request stays exactly the SDK's (no `?agent=`).
   */
  agentId?(): string | null;
  /**
   * T749 — does the project filter apply to this agent? (`false` = drop
   * `project=` from the request while keeping the pick.)
   *
   * An adopted ACP agent (OpenCode) keeps its sessions *outside* every project
   * view, so `?project=` would empty the list. The store answers from
   * `/api/agents` (`transport !== 'core'`, see `agents.projectScopeApplies`).
   * **Absent ⇒ `true`**: without the directory the request must not change
   * (an older daemon must keep today's exact URL).
   */
  isProjectScopedAgent?(agentId: string | null): boolean;
  /** The (re)loaded project rows — the filter sheet's data. */
  onProjects?(projects: ProjectInfo[]): void;
  /** The effective scope changed (`null` = 全部项目). */
  onSelection?(projectId: string | null): void;
  /**
   * The agent filter was picked in the sheet (`null` = 所有 agent).
   *
   * The store owns the value (it knows the catalogue and the default), persists
   * it and answers the next {@link ProjectScopeDeps.agentId}; the scope only
   * asks for one new first page.
   */
  onAgentSelection?(agentId: string | null): void;
  /** Clear every loaded row + cursor (a project switch). */
  onReset?(): void;
  onPage?(
    page: SessionPage<{ id: string }>,
    info: { first: boolean; project: string | null; hasMore: boolean },
  ): void;
  onHasMore?(hasMore: boolean): void;
  onLoadingMore?(loading: boolean): void;
  /** A `loadMore` failure → the list's inline retry row. */
  onMoreError?(error: unknown): void;
  /** `404 project_not_found`: told once per project id (the pick is already dropped). */
  onProjectGone?(project: { id: string; name: string }): void;
  /** First-page failure (already filtered for aborts). */
  onError?(error: unknown): void;
}

export interface ProjectScope {
  /** Project rows; empty until `start()` answered and with no capability. */
  readonly projects: ProjectInfo[];
  /** The persisted pick (`null` = 全部项目); may be non-null while unable to use it. */
  readonly selectedId: string | null;
  /** The scope the next request carries — `null` without `projects.list`. */
  readonly projectId: string | null;
  /** The agent filter the next request carries (`null` = 所有 agent). */
  readonly agentId: string | null;
  /** Render the filter bar/sheet? (capability only.) */
  readonly visible: boolean;
  /** Restore the pick + load the project rows, then the first page. */
  start(): Promise<boolean>;
  /** Pick 全部项目 (`null`) or one project: reset + exactly one new first page. */
  select(projectId: string | null): Promise<boolean>;
  /** Pick 所有 agent (`null`) or one agent: reset + exactly one new first page. */
  selectAgent(agentId: string | null): Promise<boolean>;
  /**
   * T754 — the **catalogue** named the agent for a cold start (`null` → the
   * daemon's core agent), without a user pick. Re-base the scope on it instead
   * of treating it as a switch: the list screen refreshes as soon as the socket
   * is up, i.e. before `/api/agents` answered, so a first page may already have
   * been asked for (and drawn) with `agent = null` (key `*|`). Those rows are
   * not 「another agent's list」 — they are this list one agent wider — and
   * clearing them here is the 「空 → 内容 → 空」 flash of T754.
   *
   * A real switch ({@link ProjectScope.selectAgent}) still clears. Not async:
   * the caller publishes the value and lets the next page ask for it.
   */
  adoptAgentFilter(agentId: string | null): void;
  /** Re-read the first page in the current scope (pull-to-refresh / resync). */
  refresh(options?: { fresh?: boolean }): Promise<boolean>;
  /**
   * Re-read `GET /api/projects` (the sheet's rows) without touching the list.
   * Used after a registration, before selecting the new project.
   */
  reloadProjects(): Promise<void>;
  /** The next page in the current scope; returns the rows received. */
  more(): Promise<number>;
  /** Drop the in-memory state (disconnect) — the persisted pick survives. */
  reset(): void;
}

/**
 * The scoped session list.
 *
 * Every request goes through `deps.loadPage`, so the store keeps the pin fold
 * and the reducer, while *when* a page is asked for — and with which project —
 * lives here where the tests can see it.
 */
export function createProjectScope(deps: ProjectScopeDeps): ProjectScope {
  let projects: ProjectInfo[] = [];
  let picked: string | null = null;
  let cursor: string | null = null;
  let hasMore = false;
  let loadingMore = false;
  /** First-page request in flight (connect + the screen's mount overlap). */
  let firstPage: Promise<boolean> | null = null;
  let firstPageKey: string | null = null;
  /** Identity of that request, so a superseded one cannot clear the new one. */
  let firstPageToken: object | null = null;
  let started: Promise<void> | null = null;
  /** Projects already announced as gone (`404` / absent from the list). */
  const goneNotified = new Set<string>();
  /** Scope the loaded rows belong to (`''` = 全部项目, `null` = nothing loaded). */
  let listsScope: string | null = null;
  /**
   * True when `projects` really came from the daemon (`/api/projects` resolved).
   * A failed read also yields `[]`, and that must not be read as "every saved
   * project was deleted".
   */
  let projectsRead = false;
  /**
   * Did the catalogue read really go out (capability on at the time)?
   *
   * `ensureStarted` runs once per connection, and the list screen calls
   * `refresh()` as soon as the socket is up: on a slow (relayed) connect that
   * beats `/api/info`, so `capable()` was still false and `loadProjectList`
   * skipped the read. The memoised `started` then made the later `start()`
   * skip it too — the sheet showed 全部项目 with 0 sessions and no project row
   * while its filter UI was already visible.
   */
  let projectsAttempted = false;

  const capable = (): boolean => deps.isCapable() === true;
  /** The connected daemon's identity, trimmed (`null` = nothing may be written). */
  const machine = (): string | null => {
    const value = deps.serverId?.() ?? null;
    const trimmed = typeof value === 'string' ? value.trim() : '';
    return trimmed ? trimmed : null;
  };
  /** The machine the legacy (pre-T756) global pick belongs to. */
  const lastMachine = (): string | null => {
    const value = deps.lastServerId?.() ?? null;
    const trimmed = typeof value === 'string' ? value.trim() : '';
    return trimmed ? trimmed : null;
  };
  /** The agent filter the wire may carry (`null` on a daemon without agents). */
  const agentScope = (): string | null => deps.agentId?.() ?? null;
  /**
   * T749: may this agent's request carry `project=`?
   *
   * Unknown directory (dep absent) ⇒ `true`, i.e. the request stays what it
   * was. Only an explicit `false` drops the filter.
   */
  const agentKeepsProject = (agent: string | null): boolean => {
    if (!deps.isProjectScopedAgent) return true;
    return deps.isProjectScopedAgent(agent) !== false;
  };
  /**
   * What a request may carry: nothing at all on a daemon without the bit, and
   * nothing for an agent whose sessions are not archived per project.
   *
   * The *pick* (`picked`) is not touched — only what goes on the wire — so a
   * switch back to a core agent restores the user's project.
   */
  const scopeId = (): string | null =>
    capable() && agentKeepsProject(agentScope()) ? picked : null;
  /** The rows belong to this (project, agent) pair. */
  const keyOf = (project: string | null, agent: string | null): string =>
    `${project ?? ''}|${agent ?? ''}`;
  const scopeKey = (): string => keyOf(scopeId(), agentScope());

  async function readPicked(): Promise<string | null> {
    if (!deps.storage) return null;
    // The pre-T756 global key moves to the machine connected *last*, i.e. the
    // launch-time anchor snapshot — never the daemon this launch happens to be
    // connected to now (T997: a switch to B must not adopt A's pick). The
    // current machine is only the fallback when no anchor was ever persisted.
    // Once: `ensureStarted` runs per connection, and the second call finds no
    // legacy key at all.
    await migrateLegacyProjectScope(
      deps.storage,
      legacyMigrationTarget({ launchAnchorServerId: lastMachine(), currentServerId: machine() }),
    );
    return readProjectPick(deps.storage, machine());
  }

  async function writePicked(value: string | null): Promise<void> {
    // Unconnected ⇒ no machine ⇒ nothing to key by ⇒ write **nothing**.
    await writeProjectPick(deps.storage, machine(), value);
  }

  async function loadProjectList(): Promise<void> {
    if (!capable()) {
      projects = [];
      projectsRead = false;
      deps.onProjects?.(projects);
      return;
    }
    projectsAttempted = true;
    try {
      projects = parseProjects(await deps.loadProjects());
      projectsRead = true;
    } catch {
      // No list ⇒ the bar offers 全部项目 only; never a banner for this. The
      // saved pick is **kept** (a failed read is not "the project is gone").
      projects = [];
      projectsRead = false;
    }
    deps.onProjects?.(projects);
  }

  function ensureStarted(): Promise<void> {
    if (!started) {
      started = (async () => {
        picked = await readPicked();
        deps.onSelection?.(scopeId());
        await loadProjectList();
        await dropUnknownPicked();
      })();
    }
    return started;
  }

  /**
   * Catch up the catalogue when `ensureStarted` ran without the bit.
   *
   * `start()` / `refresh()` call this after `ensureStarted`: returns `true`
   * when the read really happened now (the caller then re-announces the
   * effective pick, which the earlier `onSelection` could only report as
   * 全部项目). Once attempted — success or failure — it stays a no-op, exactly
   * like a normal start whose read failed.
   */
  async function catchUpCatalogue(): Promise<boolean> {
    if (!capable() || projectsAttempted) return false;
    await loadProjectList();
    await dropUnknownPicked();
    return true;
  }

  /**
   * T756 — a restored pick that this machine does not list is not a filter, it
   * is a leftover from another machine (or a deleted project). Forget it before
   * the first page is asked for, with the same one-shot notice a `404` shows.
   *
   * Skipped when the catalogue could not be read (`projectsRead === false`) and
   * on a daemon without `projects.list`: both mean "unknown", never "gone".
   */
  async function dropUnknownPicked(): Promise<void> {
    const id = picked;
    if (!id || !projectsRead || !capable()) return;
    if (projects.some((project) => project.id === id)) return;
    await forgetPicked(id, id); // the row is not here, so the id is all we know
  }

  /**
   * Forget one pick: 全部项目 in memory, erased for this machine, announced once
   * per id. The caller decides whether a new first page follows (a `404` does;
   * the restore path lets `start()` ask for the single first page itself).
   */
  async function forgetPicked(projectId: string, name: string): Promise<void> {
    picked = null;
    deps.onSelection?.(null);
    await writePicked(null);
    if (!goneNotified.has(projectId)) {
      goneNotified.add(projectId);
      deps.onProjectGone?.({ id: projectId, name });
    }
  }

  /** `404 project_not_found`: drop the pick, tell once, ask again unscoped. */
  async function dropProject(projectId: string): Promise<boolean> {
    const gone = projects.find((project) => project.id === projectId) ?? null;
    // `requestFirstPage` below resets on the scope change (p1 → 全部项目).
    await forgetPicked(projectId, gone?.name ?? projectId);
    if (scopeId() !== null) return false; // capability vanished meanwhile
    return requestFirstPage(false);
  }

  async function requestFirstPage(fresh: boolean): Promise<boolean> {
    const project = scopeId();
    const agent = agentScope();
    const key = keyOf(project, agent);
    if (firstPage && firstPageKey === key) return firstPage;
    if (listsScope !== null && listsScope !== key) {
      // The rows on screen belong to another scope (a first launch restoring
      // the pick, a switch, or a 404 fallback): drop them *before* asking, so
      // one project's conversations never paint under another.
      cursor = null;
      hasMore = false;
      deps.onHasMore?.(false);
      deps.onReset?.();
    }
    listsScope = key;
    const token = {};
    const promise = (async () => {
      try {
        const page = await deps.loadPage({
          limit: deps.limit,
          before: null,
          project,
          // Only present when it filters: with no agent this is the query
          // object the phone has always built (byte-identical request).
          ...(agent ? { agent } : {}),
          fresh,
        });
        // T754: a request the catalogue superseded (it re-keyed the scope while
        // this page was in flight) must not paint. Its rows are the wider,
        // unfiltered window and the following filtered page is the answer.
        if (firstPageToken !== token) return false;
        cursor = page.nextBefore;
        hasMore = page.hasMore;
        deps.onHasMore?.(hasMore);
        deps.onPage?.(page, { first: true, project, hasMore });
        return true;
      } catch (error) {
        if (isAbortLike(error)) return false;
        if (project && isProjectNotFound(error)) {
          // Let the unscoped retry below take over the in-flight slot.
          if (firstPageToken === token) {
            firstPage = null;
            firstPageKey = null;
            firstPageToken = null;
          }
          return dropProject(project);
        }
        deps.onError?.(error);
        return false;
      } finally {
        if (firstPageToken === token) {
          firstPage = null;
          firstPageKey = null;
          firstPageToken = null;
        }
      }
    })();
    firstPage = promise;
    firstPageKey = key;
    firstPageToken = token;
    return promise;
  }

  return {
    get projects() {
      return projects;
    },
    get selectedId() {
      return picked;
    },
    get projectId() {
      return scopeId();
    },
    get agentId() {
      return agentScope();
    },
    get visible() {
      return capable();
    },

    async start() {
      await ensureStarted();
      // `/api/info` landed after the screen's first `refresh()` — the
      // catalogue was skipped for lack of the capability; read it now and
      // announce the pick the chip / sheet must show as ticked.
      if (await catchUpCatalogue()) deps.onSelection?.(scopeId());
      return requestFirstPage(false);
    },

    async select(projectId) {
      await ensureStarted();
      const next = projectId && projectId.length > 0 ? projectId : null;
      if (next === picked) return true;
      picked = next;
      deps.onSelection?.(scopeId());
      await writePicked(next);
      // `requestFirstPage` clears the previous project's rows first.
      return requestFirstPage(false);
    },

    async selectAgent(agentId) {
      await ensureStarted();
      const next = agentId && agentId.length > 0 ? agentId : null;
      if (next === agentScope()) return true;
      deps.onAgentSelection?.(next);
      // T749: the agent can change what `project=` may carry (a non-core agent's
      // sessions are not archived per project), so the *effective* scope is
      // re-announced — the picker/chip then shows 全部项目 while the persisted
      // pick stays put for the next core agent.
      deps.onSelection?.(scopeId());
      // Same rule as a project switch: the old rows go away, one first page.
      return requestFirstPage(false);
    },

    /**
     * T754 — see {@link ProjectScope.adoptAgentFilter}. No `onReset`, no cursor
     * reset: the rows on screen stay, and the filtered first page merges over
     * them by id.
     */
    adoptAgentFilter(agentId) {
      const next = agentId && agentId.length > 0 ? agentId : null;
      if (next === agentScope()) return;
      deps.onAgentSelection?.(next);
      // Same announcement a pick makes (a non-core agent collapses the project
      // filter), so the chip and the next request agree with the catalogue.
      deps.onSelection?.(scopeId());
      // Re-base: the scope the *screen* is on is now this one. A page still in
      // flight under the old key is superseded below, and the next
      // `requestFirstPage` sees its own key, so it cannot clear the list.
      listsScope = keyOf(scopeId(), next);
      if (firstPageKey !== null && firstPageKey !== listsScope) {
        firstPage = null;
        firstPageKey = null;
        firstPageToken = null;
      }
    },

    async refresh(options) {
      await ensureStarted();
      if (await catchUpCatalogue()) deps.onSelection?.(scopeId());
      return requestFirstPage(options?.fresh === true);
    },

    async reloadProjects() {
      await loadProjectList();
    },

    async more() {
      if (loadingMore || !hasMore || !cursor) return 0;
      const project = scopeId();
      const agent = agentScope();
      const key = keyOf(project, agent);
      loadingMore = true;
      deps.onLoadingMore?.(true);
      try {
        const page = await deps.loadPage({
          limit: deps.limit,
          before: cursor,
          project,
          ...(agent ? { agent } : {}),
        });
        // A switch landed while this page was in flight: drop the answer (the
        // rows belong to the project/agent the user just left).
        if (scopeKey() !== key) return 0;
        cursor = page.nextBefore;
        hasMore = page.hasMore;
        deps.onHasMore?.(hasMore);
        deps.onPage?.(page, { first: false, project, hasMore });
        return page.items.length;
      } catch (error) {
        if (isAbortLike(error)) return 0;
        if (project && isProjectNotFound(error)) {
          await dropProject(project);
          return 0;
        }
        deps.onMoreError?.(error);
        return 0;
      } finally {
        loadingMore = false;
        deps.onLoadingMore?.(false);
      }
    },

    reset() {
      projects = [];
      projectsRead = false;
      projectsAttempted = false;
      picked = null;
      cursor = null;
      hasMore = false;
      loadingMore = false;
      firstPage = null;
      firstPageKey = null;
      firstPageToken = null;
      started = null;
      listsScope = null;
      goneNotified.clear();
    },
  };
}
