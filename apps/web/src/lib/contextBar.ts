/**
 * 会话上下文条（输入框下方）— 项目 · 路径 / agent / 模型。
 *
 * 用户反馈（2026-12-07）：「路径和项目的映射、agent 选择、模型切换都可以放到会话
 * 输入框的下方进行处理，避免前置信息太多导致体验很差。项目路径的绑定就决定了映射
 * 关系。」所以三件事从**头部**搬到 composer 下面的一条紧凑行：
 *
 *   [Composer]
 *   [项目 · 相对路径]  [agent]  [模型 ▾]
 *
 * 三项各自的语义（这一层只管规则与文案，不碰 DOM）：
 *
 *   1. 项目：`项目名 · 相对路径`（`sessions.path` 空就只显示项目名）。点击是换
 *      项目 —— 二次确认后 `PATCH /api/sessions/{id} {"cwd": <项目根>}`，服务端重算
 *      `project_id` / `path`，响应就是权威行，调用方整行替换。
 *   2. agent：**只读**。agent 在创建会话时绑定，换 agent 等于换一条会话，所以点击
 *      只给一句说明，绝不发请求。
 *   3. 模型：能力位 `sessions.model` 在时复用 ModelPicker（`PATCH … {model}`），
 *      不在时退回一行只读文本（见 {@link modelChipMode}）。
 *
 * 能力位缺失时的降级（三处都必须成立）：
 *
 *   - 无 `projects.list` → {@link projectChip} 返回 `null`，项目 chip 不渲染；
 *   - 无 `sessions.model` → {@link modelChipMode} 返回 `readonly`；
 *   - agent chip 与能力位无关，只要有会话就显示（catalogue 缺失时退回原始 id）。
 *
 * Dependency-light（只 import `projects.ts` / `sessionModel.ts` / `agents.ts` 的纯
 * 函数），node 测试可直接编译运行；`PATCH` 的 URL 与响应折叠复用 §35.5 那一套，
 * 因为 `cwd` 与 `model` 写的是同一条会话行。
 */

import type { AgentCatalogue } from './agents';
import { agentById, agentLabel, agentStateKey, agentTooltip } from './agents';
import { t } from './i18n';
import {
  hasProjectsCapability,
  projectOfSession,
  sessionHeaderLocation,
  type ProjectEntry,
} from './projects';
import { projectNameOf } from './sessionGroups';
import {
  hasSessionModelCapability,
  sessionFromModelResponse,
  sessionModelPath,
  type SwitchableSessionLike,
} from './sessionModel';

/** The session fields the bar reads; the store's `Session` is compatible. */
export interface ContextSessionLike {
  id: string;
  project_id?: unknown;
  path?: unknown;
  cwd?: string | null;
  agent?: unknown;
  model?: string | null;
  [key: string]: unknown;
}

/* ------------------------------------------------------------ project chip */

export interface ProjectChip {
  /** `sessions.project_id`, or `''` when the row has none / not in the list. */
  projectId: string;
  projectName: string;
  /** The project root — what a move writes into `cwd`. */
  root: string;
  /** `项目名 · 相对路径`, or just the project name when `path` is empty. */
  label: string;
}

/**
 * The project chip's content, or `null` when the chip must not render.
 *
 * `null` is exactly the pre-project console: no `projects.list` capability, no
 * session, or a row nothing can be named from (neither a known project nor a
 * `cwd`). The label reuses {@link sessionHeaderLocation} so the bar and the old
 * header line can never disagree about `项目名 · 相对路径`.
 */
export function projectChip(input: {
  capabilities: unknown;
  projects: readonly ProjectEntry[] | null | undefined;
  session: ContextSessionLike | undefined;
}): ProjectChip | null {
  const { capabilities, projects, session } = input;
  if (!session || !hasProjectsCapability(capabilities)) return null;
  const label = sessionHeaderLocation({ capabilities, projects, session });
  if (!label) return null;
  const project = projectOfSession(projects, session);
  const name = project?.name || projectNameOf(session.cwd) || '';
  return {
    projectId: project?.id ?? '',
    projectName: name,
    root: project?.path || (typeof session.cwd === 'string' ? session.cwd : ''),
    label,
  };
}

/* ---------------------------------------------------------- moving session */

/** The picked project as the move needs it. */
export interface ContextProject {
  id: string;
  name: string;
  path: string;
}

export type ProjectMovePlan =
  /** Already the session's project: a pick with no write and no question. */
  | { kind: 'same' }
  /** The project has no usable root, so there is nothing to PATCH. */
  | { kind: 'blocked'; message: string }
  /** Ask, then `PATCH … {cwd}`. */
  | { kind: 'move'; cwd: string; question: string };

/**
 * What one pick in the project picker means — decided **before** any dialog or
 * request, so a same-project pick and a rootless project never reach the wire.
 */
export function projectMovePlan(
  session: { project_id?: unknown; [key: string]: unknown } | undefined,
  project: ContextProject | null | undefined,
): ProjectMovePlan {
  if (!project) return { kind: 'blocked', message: t('context.project.moveFailedFallback') };
  const cwd = (project.path ?? '').trim();
  if (!cwd)
    return { kind: 'blocked', message: t('context.project.noRoot', { project: project.name }) };
  if (session?.project_id === project.id) return { kind: 'same' };
  return {
    kind: 'move',
    cwd,
    question: t('context.project.moveConfirm', { project: project.name || project.id }),
  };
}

export interface ProjectMoveOutcome {
  ok: boolean;
  message?: string;
}

export interface ProjectMoveInput {
  sessionId: string;
  session: { project_id?: unknown; [key: string]: unknown } | undefined;
  project: ContextProject;
  /** Ask the user; resolves `true` only when they confirm the move. */
  confirm: (question: string) => Promise<boolean>;
  /** The store write (`PATCH … {cwd}`); the bar never calls it on cancel. */
  move: (sessionId: string, cwd: string) => Promise<ProjectMoveOutcome>;
}

export type ProjectMoveStatus = 'moved' | 'cancelled' | 'same' | 'blocked' | 'failed';

/**
 * One 选项目 → 二次确认 → PATCH, with the copy and the branches in one place.
 *
 * The component supplies `confirm` (the dialog) and `move` (the store action);
 * a node test drives the same function with a recorded confirm, which is how
 * "confirm ⇒ exactly one PATCH" and "cancel ⇒ no request" are parsed.
 */
export async function runProjectMove(
  input: ProjectMoveInput,
): Promise<{ status: ProjectMoveStatus; message?: string }> {
  const plan = projectMovePlan(input.session, input.project);
  if (plan.kind === 'same') return { status: 'same' };
  if (plan.kind === 'blocked') return { status: 'blocked', message: plan.message };
  const confirmed = await input.confirm(plan.question);
  if (!confirmed) return { status: 'cancelled' };
  const outcome = await input.move(input.sessionId, plan.cwd);
  if (outcome.ok) return { status: 'moved' };
  return { status: 'failed', message: outcome.message || t('context.project.moveFailedFallback') };
}

/* ------------------------------------------------------------------- wire */

/** The slice of `NiniClient` the move needs (easy to fake in tests). */
export interface ContextBarClient {
  transport: {
    request<T = unknown>(method: string, path: string, body?: unknown): Promise<T>;
  };
}

/**
 * `PATCH /api/sessions/{id}` with `{"cwd": <project root>}`.
 *
 * The response is the same dump as `GET /api/sessions/{id}` (service recomputes
 * `project_id` / `path`), so the caller **replaces** its cached row with it.
 * A rootless `cwd` never reaches the wire.
 */
export async function moveSessionOnServer(
  client: ContextBarClient,
  sessionId: string,
  cwd: string,
): Promise<SwitchableSessionLike | null> {
  const root = typeof cwd === 'string' ? cwd.trim() : '';
  if (!root) return null;
  const raw = await client.transport.request<unknown>('PATCH', sessionModelPath(sessionId), {
    cwd: root,
  });
  return sessionFromModelResponse(raw);
}

/** One readable line per move failure (never a bare `HTTP 403`). */
export function moveFailureMessage(error: unknown): string {
  const record =
    typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : null;
  const body =
    record && typeof record.body === 'object' && record.body !== null
      ? (record.body as Record<string, unknown>)
      : null;
  const code =
    (typeof record?.code === 'string' && record.code) ||
    (typeof body?.code === 'string' && body.code) ||
    '';
  if (code === 'root_not_allowed' || code === 'cwd_not_allowed') {
    return t('context.project.rootNotAllowed');
  }
  if (code === 'not_found' || code === 'session_not_found' || record?.status === 404) {
    return t('context.project.missing');
  }
  const message =
    (typeof record?.message === 'string' && record.message) ||
    (typeof body?.message === 'string' && body.message) ||
    '';
  return message
    ? t('context.project.moveFailed', { message })
    : t('context.project.moveFailedFallback');
}

/* ------------------------------------------------------------- agent chip */

export interface AgentChip {
  id: string;
  label: string;
  /** Hover text: name · transport · state, or why it is read-only. */
  title: string;
  /** The click explanation (never a request — see the file header). */
  note: string;
}

/**
 * The agent chip. Renders for **every** session, whatever the capabilities are:
 * agent 与会话生命周期绑定，隐掉它只会让用户以为 agent 变了。
 *
 * With a catalogue row the label is the agent name; without one (single-agent
 * daemon, or the id left the catalogue) the raw `session.agent` id stands, and
 * a row that records nothing says so instead of rendering an empty chip.
 */
export function agentChip(input: {
  catalogue: AgentCatalogue | null | undefined;
  session: { agent?: unknown; [key: string]: unknown } | undefined;
}): AgentChip | null {
  const session = input.session;
  if (!session) return null;
  const id = typeof session.agent === 'string' ? session.agent : '';
  const agent = agentById(input.catalogue ?? null, id);
  const label = agent ? agentLabel(agent) : id || t('context.agent.none');
  const title = agent ? agentTooltip(agent, t(agentStateKey(agent))) : t('context.agent.title');
  return { id, label, title, note: t('context.agent.locked') };
}

/* ------------------------------------------------------------- model chip */

export type ModelChipMode = 'switch' | 'readonly';

/**
 * Whether the model chip is the live picker or a read-only label.
 *
 * A daemon without `sessions.model` cannot switch the open conversation (§35.5),
 * so the bar must not pretend: it shows the model name as text. The
 * **new-session** state stays a picker — there `PUT /api/providers/default` is
 * the only write, and it is exactly what the top bar used to offer.
 */
export function modelChipMode(input: {
  capabilities: unknown;
  hasSession: boolean;
}): ModelChipMode {
  if (!input.hasSession) return 'switch';
  return hasSessionModelCapability(input.capabilities) ? 'switch' : 'readonly';
}

/** `provider/model` → `model` for the chip; `fallback` when nothing is set. */
export function modelChipLabel(model: unknown, fallback: string): string {
  if (typeof model !== 'string' || !model) return fallback;
  return model.split('/').pop() || model;
}
