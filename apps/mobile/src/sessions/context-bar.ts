/**
 * Session context under the composer (project · path / agent / model).
 *
 * The phone header used to carry three different pieces of *context* above the
 * transcript — the project line, the agent badge and the model label — which
 * made a 390pt row read like a form. They now live in one compact strip under
 * the input, where they belong: they describe the conversation, they are not
 * navigation. This module owns the pure rules so `context-bar.test.mjs` can
 * pin them without a renderer:
 *
 *   1. `projects.list` missing  → no project chip at all (older daemon);
 *   2. `sessions.model` missing  → the model chip is read-only;
 *   3. the agent chip is **always** present (the agent is fixed at creation,
 *      so the tap only explains);
 *   4. a pick that is not the current project plans exactly one
 *      `PATCH /api/sessions/{id}` `{"cwd": "<project root>"}`;
 *   5. success replaces the whole row (the service's dump carries the new
 *      `project_id` / `path`); a refusal keeps the row untouched and returns a
 *      readable sentence.
 *
 * Dependency-light on purpose: only `t()` and the projects/model helpers, so
 * `scripts/context-bar.test.mjs` can compile these files with the workspace
 * `tsc` and import the result.
 */

import { t } from '../i18n';
import { shortModelLabel } from '../layout/details';
import { canAddProject } from './add-project';
import { hasModelCapability } from './model';
import {
  isPrimaryEngine,
  sessionEngine,
  sessionModelControl,
  sessionShowsAgent,
  sessionShowsProject,
} from './engine';
import type { TransportKind } from './policy';
import {
  projectById,
  sessionProjectLabel,
  type ProjectInfo,
  type SessionRowLike,
} from './projects';

export type ContextChipKind = 'project' | 'agent' | 'model';

export interface ContextChip {
  kind: ContextChipKind;
  /** A small glyph so three words do not read as one sentence. */
  glyph: string;
  label: string;
  aria: string;
  /** Readable explanation read only when the chip cannot act (T818). */
  hint?: string;
  /** False = the capability is missing; the chip renders dim and inert. */
  interactive: boolean;
  testID: string;
}

export interface ContextBarInput {
  capabilities: unknown;
  /** How REST travels: a relayed peer is a guest (contract §43, T818). */
  transport?: TransportKind;
  /** `/api/info.effective` — this caller's own policy snapshot (T834/T842). */
  effective?: unknown;
  session: SessionRowLike;
  projects: readonly ProjectInfo[];
  /** The list's scope, used only when the row itself names no project. */
  selectedProjectId?: string | null;
  /** Display label of the session's agent; empty falls back to “agent”. */
  agentLabel?: string | null;
  /**
   * `sessions.model` for **this session's agent** (`sessions/agentCaps.ts`).
   * `null`/`undefined` = unknown (no catalogue / agent not listed) ⇒ keep the
   * daemon decision; `false` ⇒ the model chip is inert even if the union has it.
   */
  agentSupportsModel?: boolean | null;
}

/** `项目名 · 相对路径`, or the project name alone when `sessions.path` is empty. */
export function contextProjectLabel(input: {
  session: SessionRowLike;
  projects: readonly ProjectInfo[];
  selectedProjectId?: string | null;
}): string {
  const labelled = sessionProjectLabel(input);
  if (labelled) return labelled;
  // A project-aware daemon can still hand back a row whose project was deleted:
  // show the last path segment rather than pretending there is no project.
  const cwd = typeof input.session?.cwd === 'string' ? input.session.cwd.trim() : '';
  const base = cwd ? cwd.replace(/\/+$/, '').split('/').pop() : '';
  return base || t('mobile.context.project.unbound');
}

/**
 * The strip's content, in display order: project (capability-gated), agent
 * (every non-echo session), model (three states — picker / read-only / none).
 *
 * T818: an echo session shows **no** agent/model/project, and a caller without
 * `projects.select` never sees a project marker (not even a path in the row).
 */
export function contextBarChips(input: ContextBarInput): ContextChip[] {
  const chips: ContextChip[] = [];
  const engine = sessionEngine(input.session);

  if (
    sessionShowsProject(input.session, input.capabilities, input.transport, input.effective)
  ) {
    const label = contextProjectLabel(input);
    chips.push({
      kind: 'project',
      glyph: '▤',
      label,
      aria: t('mobile.context.projectAria', { label }),
      interactive: true,
      testID: 'context-project',
    });
  }

  if (sessionShowsAgent(input.session)) {
    const primary = isPrimaryEngine(engine);
    const agent =
      (input.agentLabel ?? '').trim() ||
      (primary ? t('mobile.context.agent.primary') : t('mobile.context.agent.none'));
    chips.push({
      kind: 'agent',
      glyph: '◆',
      label: agent,
      aria: t('mobile.context.agentAria', { name: agent }),
      // The agent is fixed at creation; the tap explains instead of switching.
      interactive: true,
      testID: 'context-agent',
    });
  }

  const control = sessionModelControl(input.session, {
    canSwitch: hasModelCapability(input.capabilities),
    agentSupportsModel: input.agentSupportsModel,
  });
  if (control.mode !== 'hidden') {
    const sessionModel = typeof input.session?.model === 'string' ? input.session.model : '';
    const reason = control.reasonKey ? t(control.reasonKey) : '';
    const model = shortModelLabel(sessionModel) || reason || t('mobile.context.model.none');
    chips.push({
      kind: 'model',
      glyph: '◇',
      label: model,
      aria: control.reasonKey
        ? `${t('mobile.context.modelAria', { model })} · ${reason}`
        : t('mobile.context.modelAria', { model }),
      hint: reason || undefined,
      interactive: control.mode === 'picker',
      testID: 'context-model',
    });
  }

  return chips;
}

/* ----------------------------------------------------- moving a session */

/** The project a confirmed pick should move to, or `null` when nothing changes. */
export function projectMoveTarget(input: {
  projects: readonly ProjectInfo[];
  pickedId: string | null;
  currentProjectId?: string | null;
}): ProjectInfo | null {
  if (!input.pickedId) return null;
  if (input.pickedId === (input.currentProjectId ?? null)) return null;
  return projectById(input.projects, input.pickedId);
}

export interface SessionMovePlan {
  method: 'PATCH';
  path: string;
  body: { cwd: string };
}

/** The one request a move may send. `null` when the project has no root. */
export function planSessionMove(
  sessionId: string,
  project: Pick<ProjectInfo, 'path'> | null | undefined,
): SessionMovePlan | null {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  const cwd = typeof project?.path === 'string' ? project.path.trim() : '';
  if (!id || !cwd) return null;
  return {
    method: 'PATCH',
    path: `/api/sessions/${encodeURIComponent(id)}`,
    body: { cwd },
  };
}

/** The authoritative row from `PATCH`'s `{"session": {...}}` answer. */
export function movedSessionRow(raw: unknown): SessionRowLike | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const candidate = record.session ?? raw;
  if (!candidate || typeof candidate !== 'object') return null;
  const row = candidate as Record<string, unknown>;
  if (typeof row.id !== 'string' || !row.id) return null;
  return row as SessionRowLike;
}

/** Replace the cached row with the service's dump (never merge one field). */
export function applyMovedSession(current: SessionRowLike, raw: unknown): SessionRowLike | null {
  const row = movedSessionRow(raw);
  if (!row) return null;
  // The dump is authoritative; `current` only fills fields an older service
  // may omit (it still is a *whole row*, not a one-field patch).
  return current ? ({ ...current, ...row } as SessionRowLike) : row;
}

export interface SessionMoveOutcome {
  ok: boolean;
  /** The machine code (`root_not_allowed`, `not_found`, …) — drives the recovery. */
  code?: string;
  /** Readable sentence when `ok` is false. */
  error?: string;
  /** The replacement row when `ok` is true. */
  row?: SessionRowLike;
}

export interface SessionMoveClient {
  transport: {
    request<T = unknown>(method: string, path: string, body?: unknown): Promise<T>;
  };
}

/** `PATCH /api/sessions/{id}` `{"cwd"}`; a refusal throws and changes nothing. */
export async function moveSessionOnServer(
  client: SessionMoveClient,
  sessionId: string,
  project: Pick<ProjectInfo, 'path'> | null | undefined,
): Promise<SessionMoveOutcome> {
  const plan = planSessionMove(sessionId, project);
  if (!plan) return { ok: false, error: t('mobile.context.move.invalid') };
  try {
    const raw = await client.transport.request<unknown>(plan.method, plan.path, plan.body);
    const row = movedSessionRow(raw);
    if (!row) return { ok: false, error: t('mobile.context.move.failed') };
    return { ok: true, row };
  } catch (error) {
    return { ok: false, code: moveErrorCode(error), error: moveFailureMessage(error) };
  }
}

function moveErrorCode(error: unknown): string {
  const record =
    typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : null;
  if (typeof record?.code === 'string' && record.code) return record.code;
  const body =
    record && typeof record.body === 'object' && record.body !== null
      ? (record.body as Record<string, unknown>)
      : null;
  return typeof body?.code === 'string' ? body.code : '';
}

/** Never a bare `HTTP 403`: each refusal gets the sentence that unblocks it. */
export function moveFailureMessage(error: unknown): string {
  const record =
    typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : null;
  const code = typeof record?.code === 'string' ? record.code : '';
  const status = typeof record?.status === 'number' ? record.status : null;
  if (code === 'root_not_allowed' || status === 403) return t('mobile.context.move.rootNotAllowed');
  if (code === 'not_found' || status === 404) return t('mobile.context.move.notFound');
  if (code === 'cwd_unsupported' || status === 501) {
    return t('mobile.context.move.unsupported');
  }
  if (status === 422 || code === 'unprocessable' || code === 'invalid_patch') {
    return t('mobile.context.move.invalid');
  }
  const message = typeof record?.message === 'string' && record.message ? record.message : '';
  return message || t('mobile.context.move.failed');
}

/* ------------------------------------------- writable roots + move recovery */

/**
 * `GET /api/workspaces` → the directories a session may actually move into:
 * the daemon workspace ∪ the registered project roots. **Not** the
 * `GET /api/projects` rows, which may be *backfilled* from old sessions' cwd and
 * never registered as writable roots (the dead end this module fixes).
 */
export interface WorkspaceRoots {
  workspace: string;
  roots: readonly string[];
}

function normalizePath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/\\/g, '/');
  if (!trimmed) return null;
  const collapsed = trimmed.replace(/\/{2,}/g, '/');
  return collapsed.length > 1 && collapsed.endsWith('/')
    ? collapsed.replace(/\/+$/, '')
    : collapsed;
}

function isInside(root: string | null, target: string | null): boolean {
  if (!root || !target) return false;
  if (target === root) return true;
  const base = root === '/' ? '/' : `${root}/`;
  return target.startsWith(base);
}

/** Parse `GET /api/workspaces` (`{workspace, roots:[{path},…]}`); `null` when empty. */
export function parseWorkspaceRoots(raw: unknown): WorkspaceRoots | null {
  const body = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const workspace = typeof body.workspace === 'string' ? body.workspace : '';
  const rows = Array.isArray(body.roots) ? body.roots : [];
  const roots: string[] = [];
  for (const row of rows) {
    const value = typeof row === 'string' ? row : (row as { path?: unknown } | null)?.path;
    if (typeof value === 'string' && value.trim()) roots.push(value);
  }
  if (!workspace && roots.length === 0) return null;
  return { workspace, roots };
}

/** Whether `target` is the workspace or under one of the registered roots. */
export function isWritableRoot(
  roots: WorkspaceRoots | null | undefined,
  target: string | null | undefined,
): boolean {
  if (!roots) return false;
  const normalized = normalizePath(target);
  if (!normalized) return false;
  const candidates = [roots.workspace, ...roots.roots]
    .map((value) => normalizePath(value))
    .filter((value): value is string => Boolean(value));
  return candidates.some((root) => isInside(root, normalized));
}

/**
 * Whether the register-then-retry recovery may run. The `workspaces` bit is the
 * whole gate: registration is authorised by channel pairing on the current
 * daemon, so a relay peer recovers exactly like a direct one (old daemons
 * without the bit offer no registration at all).
 */
export function canRegisterRoot(input: { capabilities?: unknown }): boolean {
  return canAddProject(input.capabilities);
}

function isRootNotAllowed(outcome: SessionMoveOutcome): boolean {
  return outcome.code === 'root_not_allowed' || outcome.code === 'cwd_not_allowed';
}

export interface SessionMoveInput {
  sessionId: string;
  session: SessionRowLike;
  project: ProjectInfo;
  /** `/api/info.capabilities` — gates the registration recovery. */
  capabilities?: unknown;
  /** Cached `GET /api/workspaces`; used as-is when present. */
  roots?: WorkspaceRoots | null;
  /** Read `GET /api/workspaces` **once** when no cache exists. */
  loadRoots?: () => Promise<WorkspaceRoots | null>;
  /** Ask the user; resolves `true` only when they confirm. */
  confirm: (message: string) => Promise<boolean>;
  /** The store write (`PATCH … {cwd}`). */
  move: (sessionId: string, cwd: string) => Promise<SessionMoveOutcome>;
  /** `POST /api/workspaces` — the store's register logic, never a new request. */
  register?: (path: string, name: string) => Promise<{ ok: boolean; error?: string }>;
}

export type SessionMoveStatus = 'moved' | 'cancelled' | 'same' | 'blocked' | 'failed';

/**
 * Mobile twin of the web `runProjectMove`: a pick confirms, then (when the
 * target is not a writable root) registers the directory before moving — the
 * same fix for 「项目可选但不可移动」. A `root_not_allowed` after registration is
 * retried once; the second failure explains that the root exists but the move
 * did not land. Without the recovery (old daemon without the `workspaces` bit)
 * this is exactly the pre-fix confirm → PATCH.
 */
export async function runSessionMove(
  input: SessionMoveInput,
): Promise<{ status: SessionMoveStatus; message?: string; row?: SessionRowLike }> {
  const project = input.project;
  const cwd = typeof project?.path === 'string' ? project.path.trim() : '';
  if (!cwd) return { status: 'blocked', message: t('mobile.context.move.invalid') };
  if (input.session?.project_id === project.id) return { status: 'same' };

  const name = project.name || project.id;
  const register = canRegisterRoot(input) ? input.register : undefined;

  // No recovery: the pre-fix behaviour, byte for byte.
  if (!register) {
    const ok = await input.confirm(t('mobile.context.move.message', { project: name }));
    if (!ok) return { status: 'cancelled' };
    const outcome = await input.move(input.sessionId, cwd);
    if (outcome.ok) return { status: 'moved', row: outcome.row };
    return { status: 'failed', message: outcome.error || t('mobile.context.move.failed') };
  }

  const roots = await resolveRoots(input);
  const writable = isWritableRoot(roots, cwd);
  const question = writable
    ? t('mobile.context.move.message', { project: name })
    : t('mobile.context.move.registerMessage', { project: name });
  const confirmed = await input.confirm(question);
  if (!confirmed) return { status: 'cancelled' };

  // Already writable: one PATCH; a `root_not_allowed` means the cached root was
  // stale — register and retry exactly once.
  if (writable) {
    const outcome = await input.move(input.sessionId, cwd);
    if (outcome.ok) return { status: 'moved', row: outcome.row };
    if (!isRootNotAllowed(outcome)) {
      return { status: 'failed', message: outcome.error || t('mobile.context.move.failed') };
    }
    const registered = await register(cwd, name);
    if (!registered.ok) {
      return { status: 'failed', message: registered.error || t('mobile.projects.add.failed') };
    }
    const retry = await input.move(input.sessionId, cwd);
    if (retry.ok) return { status: 'moved', row: retry.row };
    return {
      status: 'failed',
      message: t('mobile.context.move.registeredButMoveFailed', {
        message: retry.error || t('mobile.context.move.failed'),
      }),
    };
  }

  // Not writable yet: register first, and **only** on success move.
  const registered = await register(cwd, name);
  if (!registered.ok) {
    return { status: 'failed', message: registered.error || t('mobile.projects.add.failed') };
  }
  const outcome = await input.move(input.sessionId, cwd);
  if (outcome.ok) return { status: 'moved', row: outcome.row };
  if (!isRootNotAllowed(outcome)) {
    return { status: 'failed', message: outcome.error || t('mobile.context.move.failed') };
  }
  const retry = await input.move(input.sessionId, cwd);
  if (retry.ok) return { status: 'moved', row: retry.row };
  return {
    status: 'failed',
    message: t('mobile.context.move.registeredButMoveFailed', {
      message: retry.error || t('mobile.context.move.failed'),
    }),
  };
}

async function resolveRoots(input: SessionMoveInput): Promise<WorkspaceRoots | null> {
  if (input.roots) return input.roots;
  if (!input.loadRoots) return null;
  try {
    return await input.loadRoots();
  } catch {
    return null;
  }
}
