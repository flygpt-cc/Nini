/**
 * 「当前会话未结束的子代理 + 后台任务」收纳模型（2026-12-07）。
 *
 * 用户要求原话：
 *   「增加当前会话子代理 + 后台任务 进行中未结束的收纳图标，用来手动结束。
 *    子代理点开以模态框进行内容展示」
 *
 * 一件事拆成三层，本文件只负责**规则**（纯函数，node 测试直接 import）：
 *
 *   1. what counts as 未结束 —— 子代理 `running` / `streaming`，后台任务
 *      `running`（`done` / `idle` / `error` / `exited` 都不算）；
 *   2. the counts the header pill paints — 都为 0 ⇒ 不渲染（`hidden` 由
 *      `counts.total === 0` 决定，组件只负责淡出）；
 *   3. the两个结束端点 —— 子代理 `POST /api/sessions/{child}/abort`，任务
 *      `DELETE /api/shell/jobs/{job_id}`（一次点击，无二次确认）；
 *   4. the 2 s poller —— 面板可见时每 {@link RUNNING_PANEL_REFRESH_MS} 刷新
 *      一次，关闭即停（`stop()` 清掉悬挂的定时器，不再发请求）。
 *
 * Dependency-free on purpose（只有 `import type`）: `scripts/running-panel.test.mjs`
 * 用 node 的类型擦除直接加载本文件，任何相对 import 都会让它解析失败。
 */

import type { ShellJobLike } from '../transcript/blocks';
import type { SubagentChild, SubagentSummary } from './subagents';

/** 面板可见时的刷新周期（用户要求「每 2s 刷新」）。 */
export const RUNNING_PANEL_REFRESH_MS = 2000;

/** 收纳图标出现 / 消失的淡入淡出（用户要求「变化 150ms 淡入淡出」）。 */
export const RUNNING_PILL_FADE_MS = 150;

/** 子代理能力位（没有它 ⇒ 不请求 `/children`、不画子代理段）。 */
export const SUBAGENTS_CAPABILITY = 'sessions.subagents';

/** T1376：按会话所属 agent 的后台任务位（opencode 的 job 表）。 */
export const SESSION_JOBS_CAPABILITY = 'sessions.jobs';

/** 子会话里算「未结束」的状态；`streaming` 与 `running` 同属进行中。 */
export const RUNNING_CHILD_STATUSES = ['running', 'streaming'] as const;

/** 后台任务里算「未结束」的状态（其余都是已结束 / 未知）。 */
export const RUNNING_JOB_STATUS = 'running';

/* --------------------------------------------------------------- capability */

/** 能力位守卫；`capabilities === null`（未握手）一律视为不支持。 */
export function hasCapability(
  capabilities: readonly string[] | null | undefined,
  bit: string,
): boolean {
  return Array.isArray(capabilities) && capabilities.includes(bit);
}

/** 子代理折叠位。 */
export function hasSubagentsCapability(
  capabilities: readonly string[] | null | undefined,
): boolean {
  return hasCapability(capabilities, SUBAGENTS_CAPABILITY);
}

/** 后台任务位（与尾部 `background` 行共用 `shell.background`）。 */
export function hasShellJobsCapability(
  capabilities: readonly string[] | null | undefined,
): boolean {
  return hasCapability(capabilities, 'shell.background');
}

/** T1376：agent 自己拥有的后台任务位（opencode 的 `sessions.jobs`）。 */
export function hasSessionJobsCapability(
  capabilities: readonly string[] | null | undefined,
): boolean {
  return hasCapability(capabilities, SESSION_JOBS_CAPABILITY);
}

/**
 * `GET /api/shell/jobs?session=<id>` —— 与 `sessions/jobs.ts#jobsPath` 同一条
 * 路由。本文件不 import 它，是为了让 node 的类型擦除能直接加载（零运行时
 * import）；`running-panel.test.mjs` 断言两者逐字节相同，防止漂移。
 */
export function sessionJobsPath(sessionId: string): string {
  return `/api/shell/jobs?session=${encodeURIComponent(sessionId)}`;
}

/* ------------------------------------------------------------------- counts */

/** 子代理是否仍在跑。未知状态一律算「已结束」，宁可少报不可多报。 */
export function isRunningChildStatus(status: string | null | undefined): boolean {
  return (
    status !== null &&
    status !== undefined &&
    (RUNNING_CHILD_STATUSES as readonly string[]).includes(status)
  );
}

/** 后台任务是否仍在跑。 */
export function isRunningJobStatus(status: string | null | undefined): boolean {
  return status === RUNNING_JOB_STATUS;
}

/** 只留未结束的子代理（保持原顺序）。 */
export function runningChildren(children: readonly SubagentChild[]): SubagentChild[] {
  return children.filter((child) => isRunningChildStatus(child.status));
}

/** 只留未结束的后台任务（保持原顺序）。 */
export function runningJobs(jobs: readonly ShellJobLike[]): ShellJobLike[] {
  return jobs.filter((job) => isRunningJobStatus(job.status));
}

export interface RunningCounts {
  /** 未结束的子代理数。 */
  subagents: number;
  /** 未结束的后台任务数。 */
  jobs: number;
  /** 两段之和；`0` ⇒ 收纳图标不渲染。 */
  total: number;
}

/** 计数只数未结束项；两段都为 0 时 `total === 0`（图标因此不渲染）。 */
export function runningCounts(
  children: readonly SubagentChild[],
  jobs: readonly ShellJobLike[],
): RunningCounts {
  const subagents = runningChildren(children).length;
  const live = runningJobs(jobs).length;
  return { subagents, jobs: live, total: subagents + live };
}

/**
 * 会话行 + 任务列表 → 图标计数。
 *
 * 子代理数优先用 summary 里**真实列出的子行**来数（`status === running |
 * streaming`）；服务端只给了 `running` 汇总、样例被截断时，用
 * `max(样例里跑的, summary.running)` —— 服务端的汇总才是全量口径，样例只是
 * 前 N 条。没有 summary（旧服务）⇒ 0。
 */
export function countsForSummary(
  summary: SubagentSummary | null | undefined,
  jobs: readonly ShellJobLike[],
): RunningCounts {
  const fromSample = summary ? runningChildren(summary.children).length : 0;
  // The sample may be shorter than `total`, so the service's own `running`
  // tally still counts; never more rows than `total` exist.
  const subagents = summary
    ? Math.min(summary.total, Math.max(fromSample, Math.max(0, summary.running)))
    : 0;
  const live = runningJobs(jobs).length;
  return { subagents, jobs: live, total: subagents + live };
}

/**
 * T1381 — combine the two live child sources into one summary.
 *
 * nini pushes `session.subagents` onto the session row (the parent's summary is
 * authoritative and arrives without a request); opencode has no push, so the
 * phone pulls `GET /api/sessions/{id}/children` every poll. Rules:
 *
 *   - a pushed summary always wins (nini), except its `children` sample is
 *     filled from the pulled rows when the sample is empty;
 *   - with no summary (opencode), the pulled rows become the summary, so the
 *     running count follows the exact same `running` / `streaming` rule;
 *   - nothing from either side ⇒ `null` (the badge renders nothing).
 */
export function mergeSubagentSummary(
  summary: SubagentSummary | null | undefined,
  fetched: readonly SubagentChild[],
): SubagentSummary | null {
  if (summary) {
    if (summary.children.length > 0 || fetched.length === 0) return summary;
    return { ...summary, children: [...fetched] };
  }
  if (fetched.length === 0) return null;
  const running = runningChildren(fetched).length;
  return {
    total: fetched.length,
    running,
    descendants: fetched.length,
    children: [...fetched],
  };
}

/* -------------------------------------------------------------- panel rows */

export interface RunningPanelData {
  /** 未结束的子代理（面板第一段）。 */
  subagents: SubagentChild[];
  /** 未结束的后台任务（面板第二段）。 */
  jobs: ShellJobLike[];
}

/** 面板两段的输入：只留未结束项。 */
export function panelData(
  children: readonly SubagentChild[],
  jobs: readonly ShellJobLike[],
): RunningPanelData {
  return { subagents: runningChildren(children), jobs: runningJobs(jobs) };
}

/** 子代理行标题：agent 名，缺省回落到 id。 */
export function childTitle(child: SubagentChild): string {
  return child.label || child.id;
}

/** 任务行标题：命令；服务端没给命令时退回 job id。 */
export function jobTitle(job: ShellJobLike): string {
  return job.command || job.id;
}

/** 任务已运行时长；`started_at` 读不出来 ⇒ `null`（行里省掉耗时）。 */
export function jobElapsedMs(job: ShellJobLike, now = Date.now()): number | null {
  if (!job.started_at) return null;
  const start = Date.parse(job.started_at);
  if (Number.isNaN(start)) return null;
  return Math.max(0, now - start);
}

/* --------------------------------------------------------------- endpoints */

/** `POST /api/sessions/{child}/abort` — 结束一个子代理的回合。 */
export function subagentAbortPath(childId: string): string {
  return `/api/sessions/${encodeURIComponent(childId)}/abort`;
}

/** `DELETE /api/shell/jobs/{job_id}` — 结束后台任务。 */
export function jobEndPath(jobId: string): string {
  return `/api/shell/jobs/${encodeURIComponent(jobId)}`;
}

/** 本模块需要的 client 切片（`NiniClient` 与测试假件都满足）。 */
export interface RunningClient {
  transport: {
    request<T = unknown>(method: string, path: string, body?: unknown): Promise<T>;
  };
}

/** 结束子代理；失败向上抛（面板显示一行错误，不假装成功）。 */
export async function abortSubagent(client: RunningClient, childId: string): Promise<void> {
  await client.transport.request('POST', subagentAbortPath(childId), {});
}

/**
 * 二次确认的两个按钮。拆成纯数据是为了让测试能分别按「取消」和「确认」，
 * 断言取消不发请求、确认只发一次 —— 不必在 node 里模拟 RN 的 Alert。
 */
export interface ConfirmButton {
  text: string;
  style?: 'cancel' | 'destructive';
  onPress?: () => void;
}

export function subagentConfirmButtons(
  labels: { cancel: string; ok: string },
  onConfirm: () => void,
): ConfirmButton[] {
  return [
    { text: labels.cancel, style: 'cancel' },
    { text: labels.ok, style: 'destructive', onPress: onConfirm },
  ];
}

/** 结束后台任务（一次点击，无二次确认）。 */
export async function endJob(client: RunningClient, jobId: string): Promise<void> {
  await client.transport.request('DELETE', jobEndPath(jobId));
}

/* ------------------------------------------------------------------ poller */

/** 定时器的最小切片，测试注入假时钟即可驱动。 */
export interface RunningPollerClock {
  setTimeout(handler: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface RunningPollerOptions {
  /** 一次刷新：拉两段数据（可 async，poller 不等待）。 */
  load: () => unknown;
  intervalMs?: number;
  clock?: RunningPollerClock;
}

export interface RunningPoller {
  /** 面板可见：立刻刷新一次，然后每 `intervalMs` 一次。 */
  start(): void;
  /** 面板关闭：清掉悬挂的定时器，此后不再刷新。 */
  stop(): void;
  /** 是否在轮询。 */
  active(): boolean;
  /** 测试缝：手动触发一次到点的闹钟。 */
  tick(): void;
}

const defaultClock: RunningPollerClock = {
  setTimeout: (handler, ms) => globalThis.setTimeout(handler, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * 面板可见时才跑的 2 s 轮询：`start()` 立即刷新一次（打开面板 = 最新），
 * `stop()` 幂等且清定时器；重复 `start()` 不会叠出第二个循环。
 */
export function createRunningPoller(options: RunningPollerOptions): RunningPoller {
  const interval = options.intervalMs ?? RUNNING_PANEL_REFRESH_MS;
  const clock = options.clock ?? defaultClock;
  let handle: unknown = null;
  let running = false;

  const fire = () => {
    if (!running) return;
    try {
      void options.load();
    } catch {
      // A failed refresh is the panel's business (it shows its own error);
      // the loop must survive and try again on the next tick.
    }
    if (!running) return;
    handle = clock.setTimeout(fire, interval);
  };

  return {
    start() {
      if (running) return;
      running = true;
      fire();
    },
    stop() {
      running = false;
      if (handle !== null) {
        clock.clearTimeout(handle);
        handle = null;
      }
    },
    active: () => running,
    tick() {
      if (handle !== null) {
        clock.clearTimeout(handle);
        handle = null;
      }
      fire();
    },
  };
}
