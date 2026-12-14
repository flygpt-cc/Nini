/**
 * Projects (machine → 项目 → 会话) — the pure half of the sidebar's project
 * picker (`docs/PROJECTS.md` → “Sessions”).
 *
 * The daemon owns the model. This module only knows the two additive wire
 * shapes and the rules a client must not get wrong:
 *
 * ```jsonc
 * // GET /api/projects            capability bit: "projects.list"
 * { "items": [{ "id": "prj_nini", "path": "/w/nini", "name": "nini",
 *               "remote": "origin", "last_used": "…", "sessions": 37 }] }
 *
 * // GET /api/sessions?project=<id | absolute path>
 * //   items[] and pinned[] are filtered; an unknown project is
 * //   404 { "code": "project_not_found" }; **without** `project` the response
 * //   is byte-identical to the pre-project one.
 * ```
 *
 * Three rules the views and the store rely on:
 *
 *   1. **Capability gate.** Without `projects.list` nothing here is used: no
 *      switcher, and not one request carries `project`. The scope helper
 *      returns `null`, so the list request stays byte-identical to today's
 *      (`/api/sessions?limit=30`).
 *   2. **One scope for every read.** First page, older page, refresh and the
 *      reconnect rebuild all go through {@link listSessionsFor}, so a project
 *      switch can never leave one of them unscoped.
 *   3. **A deleted project is not an error screen.** `404 project_not_found`
 *      is classified by {@link isProjectGone}; the store drops the stored pick,
 *      says it once, and answers the call with the unscoped page.
 *
 * Dependency-light on purpose (`i18n.ts` + `sessionGroups.ts`) so the node test
 * compiles it directly; the SDK types below are `import type` (erased before
 * node sees the file).
 */

import type { SessionsPage } from '@nini/sdk-ts';

import {
  PROJECT_SELECT_CAPABILITY,
  capabilityAllowed,
  type PolicyTransport,
} from '../../../mobile/src/sessions/effective-policy';
import { isEchoBucketSession } from './echoHide';
import { t } from './i18n';
import { projectNameOf } from './sessionGroups';

/** `/api/info.capabilities` entry that advertises `GET /api/projects`. */
export const PROJECTS_CAPABILITY = 'projects.list';

/**
 * T818 — the bit that lets a client **choose** a project (contract §43.3).
 *
 * `projects.list` only means 「this daemon has project rows」; `projects.select`
 * is the permission to decide a session's cwd. A guest can therefore see the
 * list capability (and the API still refuses explicit `project`/`cwd`) while
 * having no project UI at all: with `select` denied the data layer files every
 * session in the virtual echo bucket and the wire says `project_id: null`.
 * The whole project selector, and every project marker, is gated on this bit.
 */
export const PROJECTS_SELECT_CAPABILITY = PROJECT_SELECT_CAPABILITY;

/** Where the pick survives a reload (`null`/absent ⇒ 全部项目). */
export const PROJECT_STORAGE_KEY = 'nini.web.project';

/** The capability bit a pre-project daemon simply does not carry. */
export function hasProjectsCapability(capabilities: unknown): boolean {
  return Array.isArray(capabilities) && capabilities.includes(PROJECTS_CAPABILITY);
}

/**
 * May this client pick a project? (`projects.select`, contract §43.3.)
 *
 * T842: `/api/info.effective` wins when present; without it the pre-T842 chain
 * runs (shared with the phone in `sessions/effective-policy.ts`).
 */
export function canSelectProject(
  capabilities: unknown,
  effective?: unknown,
  transport?: PolicyTransport,
): boolean {
  return capabilityAllowed(
    { capabilities, effective, transport, legacySelectFallback: false },
    PROJECT_SELECT_CAPABILITY,
  );
}

/**
 * The project marker a session row may print, or `''`.
 *
 * `''` on a daemon without `projects.select` (no selector and no markers
 * anywhere, requirement 3) and on an echo session (requirement 2: no project).
 * Otherwise the same `projectNameOf(cwd)` the row always showed.
 */
export function sessionProjectLabel(
  session:
    | {
        cwd?: string | null;
        engine?: unknown;
        agent?: unknown;
        model?: unknown;
        project_id?: unknown;
      }
    | undefined,
  capabilities: unknown,
  effective?: unknown,
  transport?: PolicyTransport,
): string {
  if (!session || !canSelectProject(capabilities, effective, transport)) return '';
  if (isEchoBucketSession(session)) return '';
  return projectNameOf(session.cwd) ?? '';
}

/* ------------------------------------------------------------------ parsing */

function rec(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function count(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.trunc(parsed)) : 0;
}

/** One project row (`id` is the only required field). */
export interface ProjectEntry {
  id: string;
  /** The project root (absolute). Empty when the service sent none. */
  path: string;
  /** Display name; falls back to the path's basename, then the id. */
  name: string;
  /** `git remote` when the registry knows one. */
  remote: string | null;
  /** Sessions the project owns (the switcher's count). */
  sessions: number;
}

/**
 * `GET /api/projects` → rows, in service order (`last_used DESC`). A bare array
 * and the §11.4 `{items}` envelope are both accepted; a malformed row is
 * dropped rather than rendered as a nameless entry.
 */
export function parseProjects(raw: unknown): ProjectEntry[] {
  const source = Array.isArray(raw)
    ? raw
    : Array.isArray(rec(raw).items)
      ? (rec(raw).items as unknown[])
      : [];
  const projects: ProjectEntry[] = [];
  for (const item of source) {
    const row = rec(item);
    const id = str(row.id).trim();
    if (!id) continue;
    const path = str(row.path).trim();
    const name = str(row.name).trim() || projectNameOf(path) || id;
    const remote = str(row.remote).trim();
    projects.push({
      id,
      path,
      name,
      remote: remote || null,
      sessions: count(row.sessions),
    });
  }
  return projects;
}

/* ---------------------------------------------------------------- the scope */

/**
 * `?project=` value for one selection: the stored id, or `null` for 全部项目
 * (an empty/blank pick is “all”, never `?project=`).
 */
export function projectQueryValue(project: unknown): string | null {
  return typeof project === 'string' && project.trim() ? project.trim() : null;
}

/**
 * The one place a session-list URL is built.
 *
 * Without a filter the result is **byte-identical** to the URL the pre-project
 * console sent (`/api/sessions?limit=30[&before=…]`): a parameter is only
 * appended when it is set, `project` comes after `before` and `agent` after
 * `project`, so the existing strings never shift.
 */
export function sessionsListPath(query: {
  limit: number;
  before?: string | null;
  project?: string | null;
  agent?: string | null;
}): string {
  const params = new URLSearchParams({ limit: String(query.limit) });
  if (query.before) params.set('before', query.before);
  const project = projectQueryValue(query.project);
  if (project) params.set('project', project);
  const agent = projectQueryValue(query.agent);
  if (agent) params.set('agent', agent);
  return `/api/sessions?${params.toString()}`;
}

/** The slice of `NiniClient` the scoped read needs (structural, no SDK import). */
export interface SessionListClient {
  listSessions(
    limit: number,
    before?: string | null,
    options?: { signal?: AbortSignal; cache?: boolean },
  ): Promise<SessionsPage>;
  transport: {
    request<T>(
      method: string,
      path: string,
      body?: unknown,
      options?: { signal?: AbortSignal; cache?: boolean },
    ): Promise<T>;
  };
}

export interface SessionListQuery {
  /** Page size (`SESSION_PAGE`). */
  limit: number;
  /** Opaque keyset cursor; absent on the first page. */
  before?: string | null;
  /** Selected project id, or `null`/blank for 全部项目. */
  project?: string | null;
  /** Selected agent id, or `null`/blank for 所有 agent. */
  agent?: string | null;
  signal?: AbortSignal;
  cache?: boolean;
}

/**
 * One `GET /api/sessions` page, scoped to the picked project and agent.
 *
 * Without either filter this **delegates to the SDK call** the console has
 * always made (`client.listSessions(limit, before, …)`), so the wire stays
 * exactly as it was — this is the “old daemon is byte-identical” guarantee, not
 * a promise. With a filter it asks the transport directly for
 * `/api/sessions?limit=…[&project=…][&agent=…]` and folds the body with
 * {@link parseSessionsPage} (the SDK has no scoped overload).
 */
export async function listSessionsFor(
  client: SessionListClient,
  query: SessionListQuery,
): Promise<SessionsPage> {
  const project = projectQueryValue(query.project);
  const agent = projectQueryValue(query.agent);
  if (!project && !agent) {
    return client.listSessions(query.limit, query.before ?? null, {
      signal: query.signal,
      cache: query.cache,
    });
  }
  const body = await client.transport.request<unknown>(
    'GET',
    sessionsListPath({ limit: query.limit, before: query.before, project, agent }),
    undefined,
    { signal: query.signal, cache: query.cache },
  );
  return parseSessionsPage(body);
}

/**
 * `GET /api/sessions` body → the SDK's `SessionsPage` shape.
 *
 * Deliberately a mirror of `NiniClient.listSessions`'s fold: the item array
 * stands alone (`page.length`, `.map`, spread and old deep-equals keep working)
 * and `items` / `hasMore` / `nextBefore` / `pinned` ride along **non-enumerable**
 * — exactly the descriptors the SDK installs, so a scoped page and an unscoped
 * one are indistinguishable downstream. `pinned` is only added when the service
 * sent the key: absence means “no news”, never “nothing is pinned”.
 */
export function parseSessionsPage(raw: unknown): SessionsPage {
  const record = rec(raw);
  const source = Array.isArray(raw)
    ? raw
    : Array.isArray(record.items)
      ? (record.items as unknown[])
      : [];
  const page = source.slice() as SessionsPage;
  const descriptors: PropertyDescriptorMap = {
    items: { value: page, enumerable: false, configurable: true },
    hasMore: { value: record.has_more === true, enumerable: false, configurable: true },
    nextBefore: {
      value:
        typeof record.next_before === 'string' && record.next_before ? record.next_before : null,
      enumerable: false,
      configurable: true,
    },
  };
  if (Array.isArray(record.pinned)) {
    descriptors.pinned = {
      value: record.pinned as unknown[],
      enumerable: false,
      configurable: true,
    };
  }
  Object.defineProperties(page, descriptors);
  return page;
}

/**
 * `404 project_not_found` — the project was deleted (or renamed) while it was
 * selected. Duck-typed so this module never imports the SDK error class: the
 * store passes a real `NiniApiError`, the node test a plain object.
 */
export function isProjectGone(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; status?: unknown; body?: unknown };
  if (record.code === 'project_not_found') return true;
  if (record.status !== 404) return false;
  const body = rec(record.body);
  return body.code === 'project_not_found';
}

/* ------------------------------------------------------- create under a scope */

/**
 * `501 projects_unsupported` — the daemon advertises `projects.list` (so the
 * picker renders) but its `POST /api/sessions` has no `project` field yet (a
 * stub or an adapter ahead of the real service). The client falls back to the
 * pre-project body for the rest of the connection, so this must be cheap and
 * duck-typed (the node test passes plain objects; the store passes
 * `NiniApiError`).
 */
export function isProjectsUnsupported(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; status?: unknown; body?: unknown };
  if (record.code === 'projects_unsupported') return true;
  if (rec(record.body).code === 'projects_unsupported') return true;
  return record.status === 501;
}

/** The machine code of a create refusal (`NiniApiError.code` or a body code). */
function errorCodeOf(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const record = error as { code?: unknown; body?: unknown };
  if (typeof record.code === 'string' && record.code) return record.code;
  return str(rec(record.body).code);
}

/**
 * The `project` value a `POST /api/sessions` should carry, or `null` to keep the
 * pre-project body byte-for-byte.
 *
 * Three gates, in order: the daemon must advertise `projects.list`; this
 * connection must not have answered `501 projects_unsupported` earlier (then the
 * field is dropped until the next connect); and a project must actually be
 * picked (全部项目 never sends `project`). Without a project the created session
 * keeps the daemon's default directory — exactly today's request.
 */
export function createProjectValue(input: {
  capabilities: unknown;
  selectedProject?: string | null;
  unsupported?: boolean;
  /** T842: `/api/info.effective`, absent on an old daemon. */
  effective?: unknown;
  /** T842: `connectionMode`, only for the pre-T834 fallback chain. */
  transport?: PolicyTransport;
}): string | null {
  if (input.unsupported) return null;
  if (!hasProjectsCapability(input.capabilities)) return null;
  // T818: naming a project is a `projects.select` right. A daemon that only
  // lists projects (`allow list`, `deny select`) must never receive the field —
  // it would answer `403 projects.select` after the user already clicked.
  if (!canSelectProject(input.capabilities, input.effective, input.transport)) return null;
  return projectQueryValue(input.selectedProject);
}

/**
 * Readable copy for a create refusal that names the project, else `null`.
 *
 * `422 cwd_outside_project` and `404 project_not_found` are answers a user can
 * act on (the request was refused, **nothing was created**), so they get their
 * own line instead of `新建会话失败：…（HTTP 422）`. Anything else is `null` and
 * keeps the generic failure toast.
 */
export function createProjectFailureCopy(error: unknown): string | null {
  switch (errorCodeOf(error)) {
    case 'cwd_outside_project':
      return t('project.create.outside');
    case 'project_not_found':
      return t('project.create.notFound');
    default:
      return null;
  }
}

/* -------------------------------------------------------------- persistence */

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    // Private mode / disabled storage: the pick simply does not survive reload.
    return undefined;
  }
}

/** The stored project id, or `null` for 全部项目. */
export function readSelectedProject(): string | null {
  try {
    return projectQueryValue(storage()?.getItem(PROJECT_STORAGE_KEY));
  } catch {
    return null;
  }
}

/** Persist the pick (`null` clears it). Never throws. */
export function writeSelectedProject(id: string | null): void {
  try {
    const store = storage();
    if (!store) return;
    const value = projectQueryValue(id);
    if (value) store.setItem(PROJECT_STORAGE_KEY, value);
    else store.removeItem(PROJECT_STORAGE_KEY);
  } catch {
    /* the current page still switches; only persistence is lost */
  }
}

/* ------------------------------------------------------------ switcher model */

export interface ProjectSwitcherOption {
  /** Row value — `''` means 全部项目. */
  value: string;
  /** Visible text: `全部项目（73）` / `nini（37）`. */
  label: string;
  /** Project name (`''` for 全部项目). */
  name: string;
  /** Sessions in scope (the sum for 全部项目). */
  count: number;
}

export interface ProjectSwitcher {
  /** Accessible name of the control. */
  label: string;
  /** The 全部项目 aggregate row (its `count` is the sum of every project). */
  all: ProjectSwitcherOption;
  /**
   * Everything rendered **above** the disclosure: 全部项目 first, then every
   * project that has sessions, then the picked project when it has none.
   * Empty projects are not deleted — they only move into `empty`.
   */
  options: ProjectSwitcherOption[];
  /** The projects that own at least one session, `sessions` DESC then name. */
  active: ProjectSwitcherOption[];
  /** Zero-session projects behind the disclosure (the picked one is lifted out). */
  empty: ProjectSwitcherOption[];
  /** `有会话`; `''` when only one of the two blocks has rows (no stray header). */
  activeLabel: string;
  /** `无会话（17）`; `''` when `empty` has no rows — the group does not exist. */
  emptyLabel: string;
  /** `''` for 全部项目 — also when the stored id is no longer in the list. */
  selected: string;
}

const projectOption = (project: ProjectEntry): ProjectSwitcherOption => ({
  value: project.id,
  label: t('project.option', { name: project.name, count: project.sessions }),
  name: project.name,
  count: project.sessions,
});

const byName = (a: ProjectEntry, b: ProjectEntry): number => a.name.localeCompare(b.name);

/**
 * The switcher's view model, or `null` when the daemon has no `projects.list`.
 *
 * `null` is the whole “old daemon” story: the sidebar renders no control at
 * all and every request stays unscoped. The 全部项目 option always comes first;
 * a stored id that is not in the list selects 全部项目 instead of inventing an
 * entry (the project request itself is what notices the 404).
 *
 * The list itself is grouped, not filtered: `GET /api/projects` answers every
 * registered root (the service must not guess what the UI wants to show), and
 * `last_used` is NULL across the existing registry, so the wire order is the
 * path order. Here the projects that own sessions come first (`sessions` DESC,
 * then name), and the rest fold into `empty` — still selectable, because a new
 * session has to bind to a project. The picked project never folds: a switch
 * that made the current scope disappear would read as a failed switch. When
 * every visible project is empty there is no `active` block, hence no header;
 * when there is nothing to fold the disclosure label is `''`.
 */
export function projectSwitcherModel(input: {
  capabilities: unknown;
  projects: readonly ProjectEntry[] | null | undefined;
  selected?: string | null;
}): ProjectSwitcher | null {
  if (!hasProjectsCapability(input.capabilities)) return null;
  const projects = input.projects ?? [];
  const picked = projectQueryValue(input.selected);
  const selected = picked && projects.some((project) => project.id === picked) ? picked : '';
  const total = projects.reduce((sum, project) => sum + project.sessions, 0);
  const active = projects
    .filter((project) => project.sessions > 0)
    .sort((a, b) => b.sessions - a.sessions || byName(a, b));
  const lifted = projects.filter((project) => project.id === selected && project.sessions === 0);
  const empty = projects
    .filter((project) => project.sessions === 0 && project.id !== selected)
    .sort(byName);
  const activeOptions = active.map(projectOption);
  const emptyOptions = empty.map(projectOption);
  const allOption: ProjectSwitcherOption = {
    value: '',
    label: t('project.option', { name: t('project.all'), count: total }),
    name: '',
    count: total,
  };
  return {
    label: t('project.switcher'),
    selected,
    all: allOption,
    options: [allOption, ...activeOptions, ...lifted.map(projectOption)],
    active: activeOptions,
    empty: emptyOptions,
    // Both headers only exist when both blocks do: a lone block needs no title.
    activeLabel:
      activeOptions.length > 0 && emptyOptions.length > 0 ? t('project.group.withSessions') : '',
    emptyLabel:
      emptyOptions.length > 0 ? t('project.group.empty', { count: emptyOptions.length }) : '',
  };
}

/**
 * The rows a dropdown renders for one disclosure state: the visible block, or
 * the visible block followed by the unfolded group. Pure so the row count is
 * testable without a DOM.
 */
export function switcherOptions(
  model: ProjectSwitcher,
  emptyOpen: boolean,
): ProjectSwitcherOption[] {
  return emptyOpen ? [...model.options, ...model.empty] : [...model.options];
}

/* ------------------------------------------------------------ session header */

function normalizePath(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\\/g, '/') : '';
}

/**
 * `sessions.path` (relative to the project root, per the model) as shown after
 * the project name. An absolute path inside the root is shortened the same way;
 * anything else is shown verbatim (never silently hidden).
 */
export function relativeSessionPath(path: unknown, projectPath?: string | null): string | null {
  const raw = normalizePath(path).trim();
  if (!raw) return null;
  const clean = raw.replace(/^\.\//, '').replace(/\/+$/, '');
  if (!clean || clean === '.') return null;
  const root = normalizePath(projectPath).trim().replace(/\/+$/, '');
  if (root && clean === root) return null; // a session at the project root
  if (root && clean.startsWith(`${root}/`)) return clean.slice(root.length + 1) || null;
  return clean;
}

/** `项目名 · 相对路径`, or just the project name when `path` is empty. */
export function sessionLocationLine(input: {
  path?: unknown;
  projectName?: string | null;
  projectPath?: string | null;
}): string {
  const name = (input.projectName ?? '').trim() || projectNameOf(input.projectPath) || '';
  const relative = relativeSessionPath(input.path, input.projectPath);
  if (!name) return relative ?? '';
  return relative ? `${name} · ${relative}` : name;
}

/** The project a session belongs to: by `project_id`, then the row's own path. */
export function projectOfSession(
  projects: readonly ProjectEntry[] | null | undefined,
  session: { project_id?: unknown; cwd?: string | null } | undefined,
): ProjectEntry | null {
  const id = session?.project_id;
  if (typeof id === 'string' && id) {
    const hit = (projects ?? []).find((project) => project.id === id);
    if (hit) return hit;
  }
  return null;
}

/**
 * The header's location line — `null` on a daemon without `projects.list`, so
 * the view keeps rendering exactly the pre-project `· <cwd>` text it always had.
 *
 * The project name comes from the loaded list (`project_id`), falling back to
 * the working directory's basename; the relative part is `session.path`. A row
 * without a `path` (a project-root session) shows the name alone.
 */
export function sessionHeaderLocation(input: {
  capabilities: unknown;
  projects: readonly ProjectEntry[] | null | undefined;
  session:
    | {
        project_id?: unknown;
        path?: unknown;
        cwd?: string | null;
        engine?: unknown;
        agent?: unknown;
        model?: unknown;
      }
    | undefined;
}): string | null {
  if (!hasProjectsCapability(input.capabilities)) return null;
  const session = input.session;
  if (!session) return null;
  // T1284: an echo-bucket session (including one rebound to nini) has no
  // project; never derive a marker from its internal cwd.
  if (isEchoBucketSession(session)) return null;
  const project = projectOfSession(input.projects, session);
  const name = project?.name || projectNameOf(session.cwd) || '';
  const line = sessionLocationLine({
    path: session.path,
    projectName: name,
    projectPath: project?.path,
  });
  return line || null;
}
