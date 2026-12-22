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
import {
  ECHO_ENGINE,
  NINI_ENGINE,
  agentById,
  agentLabel,
  agentStateKey,
  agentTooltip,
} from './agents';
import { t } from './i18n';
import { hasWorkspacesCapability } from './projectAdd';
import type { PolicyTransport } from '../../../mobile/src/sessions/effective-policy';
import {
  canSelectProject,
  hasProjectsCapability,
  projectOfSession,
  projectQueryValue,
  sessionHeaderLocation,
  type ProjectEntry,
} from './projects';
import { projectNameOf } from './sessionGroups';
import { deepestRoot } from './sessionPath';
import { isEchoBucketSession } from './echoHide';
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
 * `null` is exactly the pre-project console: no `projects.select` capability,
 * no session, or a row nothing can be named from (neither a known project nor a
 * `cwd`). The label reuses {@link sessionHeaderLocation} so the bar and the old
 * header line can never disagree about `项目名 · 相对路径`.
 */
export function projectChip(input: {
  capabilities: unknown;
  /** T842: `/api/info.effective`, absent on an old daemon. */
  effective?: unknown;
  /** T842: `connectionMode`, only for the pre-T834 fallback chain. */
  transport?: PolicyTransport;
  projects: readonly ProjectEntry[] | null | undefined;
  session: ContextSessionLike | undefined;
}): ProjectChip | null {
  const { capabilities, effective, transport, projects, session } = input;
  if (!session || !canSelectProject(capabilities, effective, transport)) return null;
  // T1284: echo-bucket sessions (engine echo, or a rebound nini session whose
  // data-layer project is the masked echo project) have no project chip.
  if (isEchoBucketSession(session)) return null;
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

/* ------------------------------------------------- new-session project chip */

export interface NewSessionProjectChip {
  /** The picked project id, or `''` for 全部项目 / an unknown stored id. */
  projectId: string;
  /** Project name, or 「全部项目」 when nothing is picked. */
  label: string;
}

/**
 * T1362 — the project chip while **no session is open** (the new-session state).
 *
 * `null` is exactly the pre-project console: no `projects.select` (or no
 * `projects.list` at all), or an echo engine (echo has no project — the same
 * rule `projectChip` applies to an open session). The chip only picks the
 * project the next `newSession()` is filed under, so there is no path/root:
 * the label is the picked project's name or 「全部项目」.
 */
export function newSessionProjectChip(input: {
  capabilities: unknown;
  /** T842: `/api/info.effective`, absent on an old daemon. */
  effective?: unknown;
  /** T842: `connectionMode`, only for the pre-T834 fallback chain. */
  transport?: PolicyTransport;
  projects: readonly ProjectEntry[] | null | undefined;
  selected?: string | null;
  /** Engine of the new-session state (`newSessionEngine`); echo has no project. */
  echo?: boolean;
}): NewSessionProjectChip | null {
  if (input.echo) return null;
  if (!hasProjectsCapability(input.capabilities)) return null;
  if (!canSelectProject(input.capabilities, input.effective, input.transport)) return null;
  const projects = input.projects ?? [];
  const selected = projectQueryValue(input.selected);
  const picked = selected ? projects.find((project) => project.id === selected) : undefined;
  return {
    projectId: picked?.id ?? '',
    label: picked?.name ?? t('project.all'),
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
  /** The machine code (`root_not_allowed`, `not_found`, …) — drives the recovery. */
  code?: string;
  message?: string;
}

/** One registration attempt (`POST /api/workspaces`) — the store's `addProject`. */
export interface ProjectRegisterOutcome {
  ok: boolean;
  /** Readable refusal, rendered verbatim. */
  error?: string;
}

/**
 * `GET /api/workspaces` → the directories a session may actually move into:
 * the daemon workspace ∪ the registered project roots.
 *
 * **Not** the `GET /api/projects` rows: those may be *backfilled* from old
 * sessions' cwd and never registered as writable roots, so a project can be
 * selectable yet unable to receive a move (the dead end this module fixes).
 */
export interface WorkspaceRoots {
  /** `GET /api/workspaces.workspace` (the daemon's own home). */
  workspace: string;
  /** `GET /api/workspaces.roots[].path` — the registered project roots. */
  roots: readonly string[];
}

function rec(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Parse `GET /api/workspaces` (`{workspace, roots:[{path},…]}`); `null` when empty. */
export function parseWorkspaceRoots(raw: unknown): WorkspaceRoots | null {
  const body = rec(raw);
  const workspace = typeof body.workspace === 'string' ? body.workspace : '';
  const rows = Array.isArray(body.roots) ? body.roots : [];
  const roots = rows
    .map((row) => (typeof row === 'string' ? row : rec(row).path))
    .filter((path): path is string => typeof path === 'string' && path.trim() !== '');
  if (!workspace && roots.length === 0) return null;
  return { workspace, roots };
}

/** Whether `target` is the workspace or under one of the registered roots. */
export function isWritableRoot(
  roots: WorkspaceRoots | null | undefined,
  target: string | null | undefined,
): boolean {
  if (!roots || typeof target !== 'string' || !target.trim()) return false;
  return deepestRoot([roots.workspace, ...roots.roots], target) !== null;
}

/**
 * Whether the register-then-retry recovery may run.
 *
 * The `workspaces` bit is the whole gate. The daemon now authorises
 * registration by **channel pairing** instead of loopback, so a relay peer
 * registers exactly like the machine next to it (ADR §5.3) — what a directory
 * may be is the server's path policy, and its 4xx message is shown verbatim.
 *
 * `403 local_only` still exists in `addProjectFailure` on purpose: **only an
 * old daemon** raises it, and on such a daemon "remote cannot add" remains
 * true. That is also why a daemon without the bit keeps the pre-fix behaviour
 * here: no read, no register step, the original 403 copy stands.
 */
export function canRegisterRoot(input: { capabilities?: unknown }): boolean {
  return hasWorkspacesCapability(input.capabilities);
}

export interface ProjectMoveInput {
  sessionId: string;
  session: { project_id?: unknown; [key: string]: unknown } | undefined;
  project: ContextProject;
  /** `/api/info.capabilities` — gates the registration recovery. */
  capabilities?: unknown;
  /** Cached `GET /api/workspaces`; used as-is when present. */
  roots?: WorkspaceRoots | null;
  /** Read `GET /api/workspaces` **once** when no cache exists. */
  loadRoots?: () => Promise<WorkspaceRoots | null>;
  /** Ask the user; resolves `true` only when they confirm the move. */
  confirm: (question: string) => Promise<boolean>;
  /** The store write (`PATCH … {cwd}`); the bar never calls it on cancel. */
  move: (sessionId: string, cwd: string) => Promise<ProjectMoveOutcome>;
  /** `POST /api/workspaces` through the store's `addProject`/register logic. */
  register?: (input: { path: string; name?: string }) => Promise<ProjectRegisterOutcome>;
}

export type ProjectMoveStatus = 'moved' | 'cancelled' | 'same' | 'blocked' | 'failed';

function isRootNotAllowed(outcome: ProjectMoveOutcome): boolean {
  return outcome.code === 'root_not_allowed' || outcome.code === 'cwd_not_allowed';
}

function moveFailureText(outcome: ProjectMoveOutcome): string {
  return outcome.message || t('context.project.moveFailedFallback');
}

/**
 * One 选项目 → 二次确认 →（必要时先登记根）→ PATCH，文案与分支都集中在这里。
 *
 * The component supplies `confirm` (the dialog), `move` (the store PATCH) and —
 * when registration is possible — `roots`/`loadRoots` and `register`; a node
 * test drives the same function with recorded fakes, which is how "confirm ⇒
 * exactly one PATCH", "cancel ⇒ no request" and "register before move" are read.
 *
 * Three rules this function keeps in one place:
 *
 *   1. **A writable root moves directly.** Already the workspace or a
 *      registered root ⇒ the familiar confirm + one `PATCH`, no registration.
 *   2. **An unregistered project registers first.** Otherwise it is a dead end
 *      (`403 root_not_allowed` with nothing the user can do): the confirm says
 *      so, then `POST /api/workspaces {path, name}` runs and only on success
 *      does the `PATCH` follow.
 *   3. **A `root_not_allowed` is recoverable.** If the root vanished between the
 *      read and the write (or a registration raced a permission change), the
 *      move registers and retries once instead of showing the dead-end copy;
 *      a second failure explains that the root *was* registered but the move
 *      did not land.
 *
 * When registration is unavailable (an old daemon without the `workspaces`
 * bit) the function is exactly the pre-fix `confirm → PATCH`: no extra read,
 * no register step.
 */
export async function runProjectMove(
  input: ProjectMoveInput,
): Promise<{ status: ProjectMoveStatus; message?: string }> {
  const plan = projectMovePlan(input.session, input.project);
  if (plan.kind === 'same') return { status: 'same' };
  if (plan.kind === 'blocked') return { status: 'blocked', message: plan.message };

  const name = input.project.name || input.project.id;
  const register = canRegisterRoot(input) ? input.register : undefined;

  // No recovery path: behave exactly like the pre-fix console.
  if (!register) {
    const confirmed = await input.confirm(plan.question);
    if (!confirmed) return { status: 'cancelled' };
    const outcome = await input.move(input.sessionId, plan.cwd);
    if (outcome.ok) return { status: 'moved' };
    return { status: 'failed', message: moveFailureText(outcome) };
  }

  const roots = await resolveRoots(input);
  const writable = isWritableRoot(roots, plan.cwd);
  const question = writable
    ? plan.question
    : t('context.project.registerAndMoveConfirm', { project: name });

  const confirmed = await input.confirm(question);
  if (!confirmed) return { status: 'cancelled' };

  // A registered root: one PATCH; a `root_not_allowed` means the cached root
  // was stale — register and retry exactly once.
  if (writable) {
    const outcome = await input.move(input.sessionId, plan.cwd);
    if (outcome.ok) return { status: 'moved' };
    if (!isRootNotAllowed(outcome)) return { status: 'failed', message: moveFailureText(outcome) };
    const registered = await register({ path: plan.cwd, name });
    if (!registered.ok) {
      return { status: 'failed', message: registered.error || t('project.add.failed') };
    }
    const retry = await input.move(input.sessionId, plan.cwd);
    if (retry.ok) return { status: 'moved' };
    return {
      status: 'failed',
      message: t('context.project.registeredButMoveFailed', { message: moveFailureText(retry) }),
    };
  }

  // Not writable yet: register first, and **only** on success move.
  const registered = await register({ path: plan.cwd, name });
  if (!registered.ok) {
    // Registration itself refused (path gone, `/`, remote) — no PATCH.
    return { status: 'failed', message: registered.error || t('project.add.failed') };
  }

  const outcome = await input.move(input.sessionId, plan.cwd);
  if (outcome.ok) return { status: 'moved' };
  if (!isRootNotAllowed(outcome)) return { status: 'failed', message: moveFailureText(outcome) };

  // Registered, but the first PATCH still said no (a permission race): retry it
  // once, then explain that the root now exists but the move did not land.
  const retry = await input.move(input.sessionId, plan.cwd);
  if (retry.ok) return { status: 'moved' };
  return {
    status: 'failed',
    message: t('context.project.registeredButMoveFailed', { message: moveFailureText(retry) }),
  };
}

/** Cached roots when the store has them; otherwise one `GET /api/workspaces`. */
async function resolveRoots(input: ProjectMoveInput): Promise<WorkspaceRoots | null> {
  if (input.roots) return input.roots;
  if (!input.loadRoots) return null;
  try {
    return await input.loadRoots();
  } catch {
    return null;
  }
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
 * The agent chip. Renders for **every** session with an engine to name:
 * agent 与会话生命周期绑定，隐掉它只会让用户以为 agent 变了。T818: an echo
 * session has no agent, and the built-in engine names itself 「Nini 主引擎」.
 *
 * With a catalogue row the label is the agent name; without one (single-agent
 * daemon, or the id left the catalogue) the raw `session.agent` id stands, and
 * a row that records nothing says so instead of rendering an empty chip.
 */
export function agentChip(input: {
  catalogue: AgentCatalogue | null | undefined;
  session: { agent?: unknown; [key: string]: unknown } | undefined;
  /** T818 resolved engine; `undefined` keeps the pre-T818 `session.agent` rule. */
  engine?: string | null;
}): AgentChip | null {
  const session = input.session;
  if (!session) return null;
  const engine = input.engine === undefined ? sessionAgentIdOf(session) : input.engine;
  if (engine === ECHO_ENGINE) return null;
  if (engine === NINI_ENGINE) {
    return {
      id: '',
      label: t('engine.nini'),
      title: t('engine.niniTitle'),
      note: t('context.agent.locked'),
    };
  }
  const id = typeof session.agent === 'string' ? session.agent : '';
  const agent = agentById(input.catalogue ?? null, id);
  const label = agent ? agentLabel(agent) : id || t('context.agent.none');
  const title = agent ? agentTooltip(agent, t(agentStateKey(agent))) : t('context.agent.title');
  return { id, label, title, note: t('context.agent.locked') };
}

function sessionAgentIdOf(session: { agent?: unknown }): string | null {
  return typeof session.agent === 'string' && session.agent ? session.agent : null;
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
