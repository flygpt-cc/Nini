/**
 * `POST /api/sessions` filed under the picked project (contract §3.1).
 *
 * Before this, "new session" from inside project A's filter always landed in
 * the daemon's `--workspace` project, so the row it created was not in the list
 * the user was looking at. The service now accepts an optional `project`
 * (id or absolute path; id wins, `realpath` path is the fallback) and files the
 * new session there:
 *
 *   1. a picked project + `projects.list` ⇒ body carries `project` and **no
 *      `cwd`** (the daemon fills the project root; a client-guessed cwd is how
 *      a row ends up outside the project);
 *   2. nothing picked (全部项目) ⇒ the body is byte-for-byte what the phone has
 *      always sent (`{}` / `{agent}`);
 *   3. `501 projects_unsupported` (stub / proxy without core) ⇒ remember it,
 *      tell the user once, retry **once** without `project` — creation still
 *      works, the row just lands in the default project;
 *   4. `422 cwd_outside_project` / `404 project_not_found` ⇒ a readable
 *      sentence, nothing created (the service refuses before writing);
 *   5. the answer is the authoritative session row: it is inserted through the
 *      reducer (`action: 'session'`) so the new row paints in the current
 *      filter without a second round trip or a scroll jump. Only the degraded
 *      501 fallback (whose row is *not* in the picked project) replaces the
 *      insert with a scoped first-page refresh.
 *
 * Dependency-light on purpose — only `t()` and the project helpers — so
 * `scripts/create-project.test.mjs` compiles this file with `tsc` and imports
 * the result, the same premise as `sessions/context-bar.ts`.
 */

import { t } from '../i18n';
import { PROJECT_NOT_FOUND, hasProjectsCapability, type SessionRowLike } from './projects';

/** `501` code when the runtime behind the endpoint has no project support. */
export const PROJECTS_UNSUPPORTED = 'projects_unsupported';

/** `422` code when the caller's `cwd` is not inside the named project root. */
export const CWD_OUTSIDE_PROJECT = 'cwd_outside_project';

/**
 * What travels as `POST /api/sessions`.
 *
 * `agent` is ADR-0006 (single-agent daemons never receive it); `project` is
 * contract §3.1. `cwd` is deliberately absent: with `project` on the wire the
 * daemon derives the project root, and without it the daemon's workspace keeps
 * today's behaviour.
 */
export interface CreateSessionBody {
  agent?: string;
  project?: string;
}

export interface CreateSessionPlan {
  /** The exact body: `{}` means "byte-identical to the pre-project request". */
  body: CreateSessionBody;
  /** True when `project` is on the wire (the answer belongs to that project). */
  scoped: boolean;
  /** The project id that travelled, or `null` when the request is unscoped. */
  projectId: string | null;
}

export interface PlanCreateSessionInput {
  /** `/api/info.capabilities` — read live, a reconnect may change it. */
  capabilities: unknown;
  /** The list's current filter (`null` = 全部项目). */
  selectedProjectId: string | null;
  /** ADR-0006 pick (already resolved by the store); ignored by single agents. */
  agent?: string | null;
  /** A `501` already seen on this connection: the bit is a lie, stop sending it. */
  projectsUnsupported?: boolean;
}

/**
 * The one body a create may send.
 *
 * Both gates are here, once: the capability bit *and* the remembered `501`
 * must allow it, and a pick is only sent when it is a non-empty string.
 */
export function planCreateSession(input: PlanCreateSessionInput): CreateSessionPlan {
  const picked = typeof input.selectedProjectId === 'string' ? input.selectedProjectId.trim() : '';
  const mayScope = hasProjectsCapability(input.capabilities) && input.projectsUnsupported !== true;
  const projectId = mayScope && picked ? picked : null;
  const agent = typeof input.agent === 'string' ? input.agent.trim() : '';

  const body: CreateSessionBody = {};
  if (agent) body.agent = agent;
  if (projectId) body.project = projectId;

  return { body, scoped: projectId !== null, projectId };
}

/** True for the service's "this runtime cannot file sessions under a project" answer. */
export function isProjectsUnsupported(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { status?: unknown; code?: unknown; body?: unknown };
  if (record.status === 501 || record.code === PROJECTS_UNSUPPORTED) return true;
  const body = record.body;
  return (
    !!body && typeof body === 'object' && (body as { code?: unknown }).code === PROJECTS_UNSUPPORTED
  );
}

/** The new row's id, or `null` when the answer is not a session (never guessed). */
export function createdSessionId(row: unknown): string | null {
  if (!row || typeof row !== 'object') return null;
  const id = (row as { id?: unknown }).id;
  return typeof id === 'string' && id ? id : null;
}

/**
 * Never a bare `HTTP 422`: each refusal of a create gets the sentence that
 * tells the user whether a session exists.
 *
 * `scoped` lets the caller say "this 422 happened while we sent `project`", so
 * the contract's only such refusal (`cwd_outside_project`) reads as "nothing
 * was created because the directory is outside the project" instead of a
 * generic failure.
 */
export function createFailureMessage(error: unknown, options?: { scoped?: boolean }): string {
  const record =
    typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : null;
  const code = typeof record?.code === 'string' ? record.code : '';
  const status = typeof record?.status === 'number' ? record.status : null;
  if (code === CWD_OUTSIDE_PROJECT) return t('mobile.projects.create.outsideProject');
  if (code === PROJECT_NOT_FOUND) return t('mobile.projects.create.projectGone');
  if (status === 422 && options?.scoped === true) {
    return t('mobile.projects.create.outsideProject');
  }
  const message = typeof record?.message === 'string' && record.message ? record.message : '';
  return message || t('mobile.projects.create.failed');
}

/** The service `POST /api/sessions` call (the store passes the SDK method). */
export interface CreateSessionClient {
  create(body: CreateSessionBody): Promise<SessionRowLike>;
}

export interface CreateSessionDeps<T extends { id?: unknown } = Record<string, unknown>> {
  capabilities: unknown;
  selectedProjectId: string | null;
  agent?: string | null;
  /** True once a `501` was seen on this connection (stops sending `project`). */
  projectsUnsupported?: boolean;
  /** Mark the connection project-create-unsupported after a `501`. */
  rememberUnsupported?(): void;
  /** `POST /api/sessions` — the plan's body travels verbatim. */
  create(body: CreateSessionBody): Promise<T>;
  /**
   * The authoritative row, to paint where the user is looking:
   * `scoped` ⇒ insert it; `fellBack` ⇒ the row is *not* in the picked project,
   * so a scoped refresh is the honest choice (see the module comment).
   */
  onCreated?(session: T, info: { scoped: boolean; fellBack: boolean }): void;
  /** One line after a `501` fallback (the create still succeeded). */
  onNotice?(message: string): void;
  /** A refusal the caller renders (readable `message`, never the raw wire error). */
  onError?(error: unknown, message: string): void;
}

export interface CreateSessionOutcome {
  ok: boolean;
  id: string | null;
  /** The row was filed under the picked project. */
  scoped: boolean;
  /** A scoped attempt was refused with `501` and the unscoped retry succeeded. */
  fellBack: boolean;
  /** Readable sentence when `ok` is false. */
  error?: string;
  /** The `501` fallback line (also when the retry itself failed). */
  notice?: string;
}

/**
 * Create one session, filing it under the picked project when the daemon
 * supports it.
 *
 * Only the first attempt may carry `project`; the retry after `501` cannot (the
 * bit is remembered, so the *next* create does not even try). A `422` / `404`
 * is final — no retry, no local row — because the service already refused to
 * write anything.
 */
export async function createSessionForProject<T extends { id?: unknown } = Record<string, unknown>>(
  deps: CreateSessionDeps<T>,
): Promise<CreateSessionOutcome> {
  const plan = planCreateSession({
    capabilities: deps.capabilities,
    selectedProjectId: deps.selectedProjectId,
    agent: deps.agent,
    projectsUnsupported: deps.projectsUnsupported,
  });

  const finish = (session: T, scoped: boolean, fellBack: boolean, notice?: string) => {
    const id = createdSessionId(session);
    if (!id) {
      const message = t('mobile.projects.create.failed');
      deps.onError?.(new Error(message), message);
      return {
        ok: false,
        id: null,
        scoped,
        fellBack,
        error: message,
        ...(notice ? { notice } : {}),
      };
    }
    deps.onCreated?.(session, { scoped, fellBack });
    return { ok: true, id, scoped, fellBack, ...(notice ? { notice } : {}) };
  };

  try {
    return finish(await deps.create(plan.body), plan.scoped, false);
  } catch (error) {
    if (!plan.scoped || !isProjectsUnsupported(error)) {
      const message = createFailureMessage(error, { scoped: plan.scoped });
      deps.onError?.(error, message);
      return { ok: false, id: null, scoped: plan.scoped, fellBack: false, error: message };
    }

    // `501 projects_unsupported`: remember it, say so once, and retry the old
    // request (no `project`) exactly once.
    deps.rememberUnsupported?.();
    const notice = t('mobile.projects.create.fallback');
    deps.onNotice?.(notice);

    const retryPlan = planCreateSession({
      capabilities: deps.capabilities,
      selectedProjectId: deps.selectedProjectId,
      agent: deps.agent,
      projectsUnsupported: true,
    });
    try {
      return finish(await deps.create(retryPlan.body), false, true, notice);
    } catch (retryError) {
      const message = createFailureMessage(retryError, { scoped: false });
      deps.onError?.(retryError, message);
      return { ok: false, id: null, scoped: false, fellBack: true, error: message, notice };
    }
  }
}
