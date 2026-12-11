/**
 * 「新建项目」 on the phone (`POST /api/workspaces`).
 *
 * The daemon registers writable roots (`POST /api/workspaces`, capability
 * `workspaces`): the JSON body is `{"path": "/abs/dir"}`, the answer is
 * `{"root": {id, path, name, …}}`, and the row it writes is the one
 * `GET /api/projects` lists next — so the filter sheet can select it right away.
 *
 * Since the daemon authorised registration by **channel pairing** instead of
 * loopback, a relay peer may register exactly like the machine next to it (the
 * path guard — home directory, system trees, too-broad anchors — is the server's
 * job, and its 4xx messages are shown verbatim). So the only gate left is the
 * capability bit: a daemon that does not advertise `workspaces` is an old one
 * and has no entry at all.
 *
 * One refusal → one sentence: a 4xx with a server message (does not exist, `/`
 * is too broad, `local_only` from an **old** daemon) shows it; anything else is
 * the generic line.
 *
 * Dependency-free (`i18n.ts` only) so `scripts/project-add.test.mjs` imports it
 * directly with node's type stripping — same premise as `sessions/projects.ts`.
 */

import { t } from '../i18n';

/** `/api/info.capabilities` bit that advertises `POST /api/workspaces`. */
export const WORKSPACES_CAPABILITY = 'workspaces';

export function hasWorkspacesCapability(capabilities: unknown): boolean {
  return Array.isArray(capabilities) && capabilities.includes(WORKSPACES_CAPABILITY);
}

/**
 * Render 「＋ 新建项目…」?
 *
 * Only the capability bit decides: `workspaces` advertised → the entry exists,
 * on a direct connection and through a relay alike (pairing is the authorisation
 * since the daemon stopped requiring loopback). Older daemons without the bit
 * offer nothing, `demo` included.
 */
export function canAddProject(capabilities: unknown): boolean {
  return hasWorkspacesCapability(capabilities);
}

function rec(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** A path typed on a phone keyboard: surrounding whitespace removed. */
export function projectPathValue(value: unknown): string {
  return str(value).trim();
}

/** One registered root, as the sheet needs it to select the new row. */
export interface RegisteredRoot {
  id: string;
  path: string;
  name: string;
}

/** `{"root": {…}}` (or a bare row) → the row worth selecting. */
export function parseRegisteredRoot(raw: unknown): RegisteredRoot | null {
  const body = rec(raw);
  const row = rec('root' in body ? body.root : raw);
  const id = str(row.id).trim();
  const path = str(row.path).trim();
  if (!id && !path) return null;
  const clean = path.replace(/\/+$/, '');
  const name = str(row.name).trim() || clean.slice(clean.lastIndexOf('/') + 1) || id;
  return { id, path, name };
}

/* ------------------------------------------------------------------ refusal */

function errorCodeOf(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const record = error as { code?: unknown; body?: unknown };
  return str(record.code) || str(rec(record.body).code);
}

function errorStatusOf(error: unknown): number {
  if (!error || typeof error !== 'object') return 0;
  const status = Number((error as { status?: unknown }).status);
  return Number.isFinite(status) ? status : 0;
}

function serverMessageOf(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const body = rec((error as { body?: unknown }).body);
  const fromBody = str(body.message).trim() || str(body.detail).trim();
  if (fromBody) return fromBody;
  const message = str((error as { message?: unknown }).message).trim();
  return /^HTTP \d+$/.test(message) ? '' : message;
}

/** One refusal → the line the sheet renders (it stays open). */
export function addProjectFailureCopy(error: unknown): string {
  const status = errorStatusOf(error);
  const code = errorCodeOf(error);
  // `local_only` is produced **only by an old daemon** — the current service
  // authorises by channel pairing and never raises it (§3.5 of the
  // registration ADR). Kept one release cycle so such a daemon still explains
  // itself instead of falling through to the generic line.
  if (code === 'local_only' || (status === 403 && !serverMessageOf(error))) {
    return t('mobile.projects.add.localOnly');
  }
  if (status >= 400 && status < 500) {
    const message = serverMessageOf(error);
    if (message) return message;
  }
  return t('mobile.projects.add.failed');
}

/* ----------------------------------------------------------------- the flow */

export interface ProjectAddDeps {
  /** `POST /api/workspaces {"path"}` (raw body). */
  register(path: string): Promise<unknown>;
  /** `GET /api/projects` re-read — the sheet's rows after a registration. */
  reloadProjects(): Promise<void>;
  /** Select one project (`null` = 全部项目); the scope re-pulls its first page. */
  selectProject(id: string | null): Promise<unknown>;
}

export interface ProjectAddOutcome {
  ok: boolean;
  /** The row that is now selected (absent when the refreshed list lacks it). */
  project?: RegisteredRoot;
  /** Readable refusal; the sheet keeps itself open and renders this. */
  error?: string;
}

/**
 * Register `path`, re-read the project list, then select the new project.
 *
 * Order matters: the sheet must show the row **before** the list under it
 * switches to that row's filter (`GET /api/projects` first, `selectProject`
 * second). Registration is idempotent on the daemon, so a repeat of the same
 * directory only refreshes `last_used` and still resolves to one row.
 * The path the list answers with wins (it carries the service's real `name`).
 */
export async function addProject(
  deps: ProjectAddDeps,
  input: { path: string },
): Promise<ProjectAddOutcome> {
  const path = projectPathValue(input.path);
  if (!path) return { ok: false, error: t('mobile.projects.add.required') };
  try {
    const root = parseRegisteredRoot(await deps.register(path));
    await deps.reloadProjects();
    if (root?.id) await deps.selectProject(root.id);
    return { ok: true, project: root ?? undefined };
  } catch (error) {
    return { ok: false, error: addProjectFailureCopy(error) };
  }
}
