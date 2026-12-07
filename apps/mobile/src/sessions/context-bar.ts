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
import { hasModelCapability } from './model';
import {
  hasProjectsCapability,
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
  /** False = the capability is missing; the chip renders dim and inert. */
  interactive: boolean;
  testID: string;
}

export interface ContextBarInput {
  capabilities: unknown;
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
 * (always), model (always; inert without `sessions.model`).
 */
export function contextBarChips(input: ContextBarInput): ContextChip[] {
  const chips: ContextChip[] = [];

  if (hasProjectsCapability(input.capabilities)) {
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

  const agent = (input.agentLabel ?? '').trim() || t('mobile.context.agent.none');
  chips.push({
    kind: 'agent',
    glyph: '◆',
    label: agent,
    aria: t('mobile.context.agentAria', { name: agent }),
    // The agent is fixed at creation; the tap explains instead of switching.
    interactive: true,
    testID: 'context-agent',
  });

  const sessionModel = typeof input.session?.model === 'string' ? input.session.model : '';
  const model = shortModelLabel(sessionModel) || t('mobile.context.model.none');
  const modelInteractive =
    hasModelCapability(input.capabilities) && input.agentSupportsModel !== false;
  chips.push({
    kind: 'model',
    glyph: '◇',
    label: model,
    aria: t('mobile.context.modelAria', { model }),
    interactive: modelInteractive,
    testID: 'context-model',
  });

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
    return { ok: false, error: moveFailureMessage(error) };
  }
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
