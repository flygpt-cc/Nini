/**
 * 「新建项目」 — the pure half of `POST /api/workspaces` (contract: writable roots).
 *
 * The daemon already lets a client register a project root:
 *
 * ```jsonc
 * POST /api/workspaces {"path": "/Users/me/code/foo"}   // any paired channel
 *   → 200 {"root": {"id", "path", "name", "remote", "last_used"}}
 *   → 403 {"code": "local_only"}      // old daemon only — see below
 *   → 422 {"code": "unprocessable" | "path_too_broad", "message": "…"}
 * ```
 *
 * The daemon authorises registration by **the channel that carried the
 * request** (`nini_service/workspaces_api.py`): a relay channel already proved
 * its pairing code, a direct peer proved its bearer token, and the path guard
 * (`_too_broad`) applies to both alike — so «remote» and «本机» are equal here.
 * The one exception is an **old daemon**: it predates that change and still
 * refuses a relay / worker peer with `403 local_only`, which is why the refusal
 * mapping below keeps that code — on such a daemon 「远程不能加」 remains true.
 *
 * Registration is **idempotent** — the same real path only refreshes
 * `last_used` — and the row it writes is the one `GET /api/projects` lists next,
 * so the picker can select it right away.
 *
 * Two rules this module exists to keep in one place:
 *
 *   1. **Capability gate.** Without `workspaces` in `/api/info.capabilities`
 *      (every daemon older than R1) the switcher renders no entry and this
 *      module never builds a request. `workspaces` is *separate* from
 *      `projects.list`: a daemon can list projects without letting you add one.
 *   2. **Readable refusals.** `403 local_only` is not an error screen — it is
 *      "you are talking to another machine", and it says so. A 4xx that carries
 *      a server message (the path does not exist, `/` is too broad) shows that
 *      message verbatim; anything else falls back to one generic line.
 *
 * Dependency-light (`i18n.ts` only) so `scripts/project-add.test.mjs` compiles
 * this file with the workspace `tsc` and runs it under node.
 */

import { t } from './i18n';

/** `/api/info.capabilities` entry that advertises `POST /api/workspaces`. */
export const WORKSPACES_CAPABILITY = 'workspaces';

/** The capability bit a daemon without writable-root registration omits. */
export function hasWorkspacesCapability(capabilities: unknown): boolean {
  return Array.isArray(capabilities) && capabilities.includes(WORKSPACES_CAPABILITY);
}

/**
 * Whether the switcher offers 「＋ 新建项目…」 (and therefore the dialog).
 * One gate, so the row and the request can never disagree.
 */
export function canAddProject(capabilities: unknown): boolean {
  return hasWorkspacesCapability(capabilities);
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

/** A path typed by a human: surrounding whitespace removed, nothing else. */
export function projectPathValue(value: unknown): string {
  return str(value).trim();
}

/** The optional display name: trimmed, `''` when blank. */
export function projectNameValue(value: unknown): string {
  return str(value).trim();
}

export interface AddProjectInput {
  /** Absolute path of an existing directory on the daemon's machine. */
  path: string;
  /** Optional label. Omitted ⇒ the service derives/keeps its default name. */
  name?: string;
}

/**
 * The `POST /api/workspaces` body, or `null` when the path is blank.
 *
 * `null` is the contract with the UI: **no request leaves the client** for an
 * empty input (the dialog keeps itself open and shows the required line). The
 * path is trimmed here, so a stray space never becomes a "directory not found".
 * `name` only travels when the user typed one; a blank one is omitted so the
 * service keeps deriving/keeping the default label (never an empty string).
 */
export function workspaceRequestBody(
  input: AddProjectInput,
): { path: string; name?: string } | null {
  const path = projectPathValue(input.path);
  if (!path) return null;
  const name = projectNameValue(input.name);
  return name ? { path, name } : { path };
}

/** One row the caller can hand to `selectProject` after a registration. */
export interface RegisteredRoot {
  id: string;
  path: string;
  name: string;
}

/**
 * `{"root": {…}}` (or a bare row) → the row worth selecting.
 *
 * A response without an `id` and without a `path` is not usable: the caller
 * then falls back to re-reading `GET /api/projects` and matching by path.
 * `name` falls back to the last path segment, exactly like the list parser.
 */
export function parseRegisteredRoot(raw: unknown): RegisteredRoot | null {
  const body = rec(raw);
  const row = rec('root' in body ? body.root : raw);
  const id = str(row.id).trim();
  const path = str(row.path).trim();
  if (!id && !path) return null;
  const name =
    str(row.name).trim() ||
    path.replace(/\/+$/, '').slice(path.replace(/\/+$/, '').lastIndexOf('/') + 1) ||
    id;
  return { id, path, name };
}

/* ------------------------------------------------------------ error copy */

function errorCodeOf(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const record = error as { code?: unknown; body?: unknown };
  const direct = str(record.code);
  if (direct) return direct;
  return str(rec(record.body).code);
}

function errorStatusOf(error: unknown): number {
  if (!error || typeof error !== 'object') return 0;
  const status = Number((error as { status?: unknown }).status);
  return Number.isFinite(status) ? status : 0;
}

/** The service's human sentence (`{code, message}`), when it sent one. */
function serverMessageOf(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const body = rec((error as { body?: unknown }).body);
  const fromBody = str(body.message).trim() || str(body.detail).trim();
  if (fromBody) return fromBody;
  const message = str((error as { message?: unknown }).message).trim();
  // `HTTP 422` is the SDK's placeholder when the body carried no message.
  return /^HTTP \d+$/.test(message) ? '' : message;
}

export interface ProjectAddFailure {
  /** The line the dialog renders (and keeps itself open on). */
  message: string;
  /** `path` when editing the input is what fixes it (the field is marked). */
  field: 'path' | null;
  /** A refusal never closes the dialog; kept explicit so the caller can't guess. */
  keepOpen: true;
}

/**
 * One refusal → readable copy.
 *
 * * `403 local_only` — **only an old daemon** answers this: it predates the
 *   pairing-based authorisation and still refuses a relay / worker peer. On
 *   such a daemon the browser really is "not on the daemon's machine", so the
 *   sentence stays true; the current daemon authorises by channel pairing and
 *   never raises it.
 * * any other `4xx` with a server message — the daemon explained itself (path
 *   does not exist, `path_too_broad` for `/`), so it is shown verbatim: the
 *   message names the exact directory the user mistyped.
 * * everything else (network, 5xx) — the generic line.
 */
export function addProjectFailure(error: unknown): ProjectAddFailure {
  const status = errorStatusOf(error);
  const code = errorCodeOf(error);
  if (code === 'local_only' || (status === 403 && !serverMessageOf(error))) {
    return { message: t('project.add.localOnly'), field: null, keepOpen: true };
  }
  if (status >= 400 && status < 500) {
    const message = serverMessageOf(error);
    if (message) return { message, field: 'path', keepOpen: true };
  }
  return { message: t('project.add.failed'), field: null, keepOpen: true };
}

/**
 * The success toast. The name is whatever the refreshed list calls the project
 * (the service's `name`), falling back to the row the POST answered with.
 */
export function addedProjectToast(name: string): string {
  return t('project.add.done', { name: name || t('project.add.untitled') });
}

/** What one registration attempt answered (the dialog reads this, never throws). */
export interface ProjectAddOutcome {
  ok: boolean;
  /** The row that is now selected (absent when the refreshed list lacks it). */
  project?: RegisteredRoot;
  /** Readable refusal. The dialog keeps itself open and renders this. */
  error?: string;
  /** `path` marks the input: editing it is what fixes the refusal. */
  field?: 'path' | null;
}
