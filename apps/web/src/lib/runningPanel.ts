/**
 * 「进行中的子代理 + 后台任务」收纳入口（2026-12-07 用户需求）。
 *
 * 原话：「增加当前会话子代理 + 后台任务 进行中未结束的收纳图标，用来手动结束。」
 *
 * 本文件是这条入口的**纯逻辑**（无 React、无 DOM），组件 `RunningTasks.tsx`
 * 只负责渲染它：
 *
 *   1. 计数：子代理只算 `status ∈ (running, streaming)`，后台任务只算
 *      `status === 'running'`；都为 0 时入口整体不渲染（没有「⇉ 0」）；
 *   2. 读取：会话挂载期间持续轮询（T1381：面板关闭也轮询，浮标计数才能实时
 *      变化）—— 2026-12-24 起按需选频：live 回合 / 面板打开 / 有未结束计数时
 *      每 {@link RUNNING_POLL_MS}（2s），空闲且零计数降到
 *      {@link RUNNING_IDLE_POLL_MS}（20s），页面隐藏时暂停定时器；切会话 /
 *      dispose 即停（定时器用注入的 `setTimer` / `clearTimer`，node 测试可以
 *      用假时钟断言）；
 *   3. 结束子代理是**两步**（`requestAbort` → `confirmAbort`）：这会丢掉它做到
 *      一半的东西，所以必须经过一次确认；
 *   4. 结束后台任务是**一步**（`endJob`）：job 随时可以重跑，代价只是重跑一次；
 *   5. 只读 transcript 走 `snapshot?limit=50`，更早的一页走 `messages?before=`。
 *
 * 能力位（老服务没有这两个位时对应的一半不读、也不渲染）：
 *   - `sessions.subagents` → `GET /api/sessions/{id}/children`
 *   - `shell.background`   → `GET /api/shell/jobs?session=<id>`
 */

import { hasSessionAgentCap } from './agentCaps';
import { parseMessagePage, parseSnapshot } from './parse';
import { formatSpan, parseChildrenResponse, type SubagentChild } from './sessions';
import { parseShellJobs } from './shellJobs';
import type { ShellJobLike } from './transcript';
import { getLang } from './i18n';
import type { Message } from './types';

export const SUBAGENTS_CAPABILITY = 'sessions.subagents';
/** Daemon shell jobs (`GET /api/shell/jobs`), the historical half. */
export const SHELL_JOBS_CAPABILITY = 'shell.background';
/** Per-agent background jobs (T1376 — opencode's `job` table). */
export const SESSION_JOBS_CAPABILITY = 'sessions.jobs';

export interface RunningCaps {
  subagents: boolean;
  jobs: boolean;
}

/**
 * T1376 — which halves of the running panel this session may show.
 *
 * `/api/info.capabilities` is the daemon union, so every half is gated twice:
 *
 *   - subagents: global `sessions.subagents` **and** the session's agent map
 *     declares `sessions.subagents` (ADR-0006, same rule as before);
 *   - jobs: the daemon's own shell jobs (`shell.background`) are available to
 *     every session; otherwise an agent that declares `sessions.jobs` (opencode
 *     background jobs) shows its own rows. A core session never claims
 *     `sessions.jobs` just because an opencode agent is connected.
 */
export function runningCapsForSession(
  capabilities: readonly string[] | null | undefined,
  catalogue: Parameters<typeof hasSessionAgentCap>[0],
  session: unknown,
): RunningCaps {
  const global = new Set(Array.isArray(capabilities) ? capabilities : []);
  const subagents =
    global.has(SUBAGENTS_CAPABILITY) &&
    hasSessionAgentCap(catalogue, session, 'sessions.subagents');
  const jobs =
    global.has(SHELL_JOBS_CAPABILITY) ||
    (global.has(SESSION_JOBS_CAPABILITY) &&
      hasSessionAgentCap(catalogue, session, 'sessions.jobs'));
  return { subagents, jobs };
}

/** 会话挂载期间的刷新间隔（用户要求：每 2s 一次；面板打开/关闭不影响）。 */
export const RUNNING_POLL_MS = 2_000;
/**
 * 2026-12-24: idle sessions with no unfinished subagent / job poll slowly.
 * The floating badge only changes when a turn starts (which flips `fastPoll`
 * immediately) or a new list row appears; 2 s polling while nothing runs was
 * pure wakeup cost (and a source of per-tick re-renders).
 */
export const RUNNING_IDLE_POLL_MS = 20_000;
/** 计数从有到无时按钮淡出的时长（用户要求：150ms 淡入淡出，不跳变）。 */
export const RUNNING_BADGE_FADE_MS = 150;

/** `⇉` = 子代理（与 tail 行的 `subagent_running` 同一字形）。 */
export const SUBAGENT_GLYPH = '⇉';
/** `▣` = 后台任务（与 tail 行的 `background_running` 同一字形）。 */
export const JOB_GLYPH = '▣';
/** T1382：主回合运行中（无子代理 / 无后台任务）也要有浮标，用呼吸圆点。 */
export const RUN_GLYPH = '●';

/** 子代理「未结束」的唯一判据（`queued` 还没开始，不算在跑）。 */
export function isRunningChild(child: SubagentChild): boolean {
  return child.status === 'running' || child.status === 'streaming';
}

/** 后台任务「未结束」的唯一判据：只有 `running`（`exited` / `failed` 都能重跑）。 */
export function isRunningJob(job: ShellJobLike): boolean {
  return job.status === 'running';
}

export function selectRunningChildren(children: readonly SubagentChild[]): SubagentChild[] {
  return children.filter(isRunningChild);
}

export function selectRunningJobs(jobs: readonly ShellJobLike[]): ShellJobLike[] {
  return jobs.filter(isRunningJob);
}

export interface RunningCounts {
  subagents: number;
  jobs: number;
}

export function countRunning(
  children: readonly SubagentChild[],
  jobs: readonly ShellJobLike[],
): RunningCounts {
  return {
    subagents: selectRunningChildren(children).length,
    jobs: selectRunningJobs(jobs).length,
  };
}

/**
 * T1382：入口是否渲染。主回合在跑（`running`）本身就是「进行中」，即使
 * `/children` 与 `/shell/jobs` 都空（nini 主引擎常见）也要显示浮标；子代理 /
 * 后台任务有任意一个未结束也显示。两半都零且回合空闲 → 整体不渲染。
 */
export function hasRunning(counts: RunningCounts, running = false): boolean {
  return running || counts.subagents > 0 || counts.jobs > 0;
}

export interface BadgeSegment {
  glyph: string;
  count: number;
  running?: boolean;
}

/**
 * 按钮里真正画出来的分段：数量为 0 的一半直接省略；主回合运行中时先放一个
 * 运行分段（无数字），两个引擎同源（不按 agent / 引擎区分）。
 */
export function badgeSegments(counts: RunningCounts, running = false): BadgeSegment[] {
  const segments: BadgeSegment[] = [];
  if (running) segments.push({ glyph: RUN_GLYPH, count: 0, running: true });
  if (counts.subagents > 0) segments.push({ glyph: SUBAGENT_GLYPH, count: counts.subagents });
  if (counts.jobs > 0) segments.push({ glyph: JOB_GLYPH, count: counts.jobs });
  return segments;
}

/** `⇉ 2` 的纯文本形式（`aria-label` 走 {@link RunningPanelCopy.badgeAria}）。 */
export function badgeText(segment: BadgeSegment): string {
  return segment.count > 0 ? `${segment.glyph} ${segment.count}` : segment.glyph;
}

/* --------------------------------------------------------------- 文案 zh/en */

export interface RunningPanelCopy {
  badgeAria(counts: RunningCounts, running?: boolean): string;
  panelTitle: string;
  panelHint: string;
  /** T1382：只有主回合在跑、两个计数都为 0 时面板里的一行说明。 */
  turnRunning: string;
  sectionSubagents(count: number): string;
  sectionJobs(count: number): string;
  empty: string;
  end: string;
  ending: string;
  confirmTitle: string;
  confirmBody(label: string): string;
  confirmOk: string;
  confirmCancel: string;
  close: string;
  loading: string;
  loadFailed: string;
  retry: string;
  transcriptHint: string;
  transcriptLoading: string;
  transcriptEmpty: string;
  transcriptFailed: string;
  loadOlder: string;
  childMeta(child: SubagentChild, now?: number): string;
  jobMeta(job: ShellJobLike, now?: number): string;
}

function elapsedMs(startedAt: string | null | undefined, now: number): number | null {
  if (!startedAt) return null;
  const start = Date.parse(startedAt);
  if (Number.isNaN(start)) return null;
  return Math.max(0, now - start);
}

function zhCopy(): RunningPanelCopy {
  return {
    badgeAria: (counts, running = false) => {
      const pieces: string[] = [];
      if (running) pieces.push('回合进行中');
      if (counts.subagents > 0) pieces.push(`${counts.subagents} 个子代理`);
      if (counts.jobs > 0) pieces.push(`${counts.jobs} 个后台任务`);
      return pieces.length > 0 ? `${pieces.join('、')}，打开列表` : '打开列表';
    },
    panelTitle: '进行中的任务',
    panelHint: '只统计这个会话里还没结束的子代理与后台任务。',
    turnRunning: '当前回合正在运行',
    sectionSubagents: (count) => `子代理 (${count})`,
    sectionJobs: (count) => `后台任务 (${count})`,
    empty: '当前没有未结束的任务',
    end: '结束',
    ending: '正在结束…',
    confirmTitle: '结束这个子代理？',
    confirmBody: (label) => `「${label}」做到一半的内容会丢失，之后也不能在这里继续。确定结束吗？`,
    confirmOk: '结束子代理',
    confirmCancel: '取消',
    close: '关闭',
    loading: '正在读取进行中的任务…',
    loadFailed: '读取进行中的任务失败',
    retry: '重试',
    transcriptHint: '只读记录，不能在这里发消息。',
    transcriptLoading: '正在读取子代理记录…',
    transcriptEmpty: '这个子代理还没有输出。',
    transcriptFailed: '读取这个子代理的记录失败。',
    loadOlder: '加载更早',
    childMeta: (child, now = Date.now()) => {
      const elapsed = elapsedMs(child.started_at, now);
      return elapsed === null ? '' : formatSpan(elapsed);
    },
    jobMeta: (job, now = Date.now()) => {
      const elapsed = elapsedMs(job.started_at, now);
      return elapsed === null ? '' : `已跑 ${formatSpan(elapsed)}`;
    },
  };
}

function enCopy(): RunningPanelCopy {
  return {
    badgeAria: (counts, running = false) => {
      const pieces: string[] = [];
      if (running) pieces.push('Turn running');
      if (counts.subagents > 0)
        pieces.push(`${counts.subagents} subagent${counts.subagents === 1 ? '' : 's'}`);
      if (counts.jobs > 0)
        pieces.push(`${counts.jobs} background job${counts.jobs === 1 ? '' : 's'}`);
      return pieces.length > 0 ? `${pieces.join(', ')} — open the list` : 'Open the list';
    },
    panelTitle: 'Running now',
    panelHint: 'Only unfinished subagents and background jobs of this session.',
    turnRunning: 'The current turn is running',
    sectionSubagents: (count) => `Subagents (${count})`,
    sectionJobs: (count) => `Background jobs (${count})`,
    empty: 'Nothing is running right now',
    end: 'End',
    ending: 'Ending…',
    confirmTitle: 'End this subagent?',
    confirmBody: (label) =>
      `Whatever “${label}” is halfway through will be lost, and it cannot continue from here. End it?`,
    confirmOk: 'End subagent',
    confirmCancel: 'Cancel',
    close: 'Close',
    loading: 'Loading what is running…',
    loadFailed: 'Could not load the running list',
    retry: 'Retry',
    transcriptHint: 'Read-only transcript — nothing here can send a message.',
    transcriptLoading: 'Loading the subagent transcript…',
    transcriptEmpty: 'This subagent has not produced any output yet.',
    transcriptFailed: 'Could not load this subagent’s transcript.',
    loadOlder: 'Load earlier',
    childMeta: (child, now = Date.now()) => {
      const elapsed = elapsedMs(child.started_at, now);
      return elapsed === null ? '' : formatSpan(elapsed);
    },
    jobMeta: (job, now = Date.now()) => {
      const elapsed = elapsedMs(job.started_at, now);
      return elapsed === null ? '' : `running ${formatSpan(elapsed)}`;
    },
  };
}

export function runningPanelCopy(): RunningPanelCopy {
  return getLang() === 'en' ? enCopy() : zhCopy();
}

/* ------------------------------------------------------------- 传输层封装 */

/** The slice of `NiniClient` this module needs (keeps node tests plain objects). */
export interface RunningTransport {
  transport: {
    request<T>(
      method: string,
      path: string,
      body?: unknown,
      options?: { signal?: AbortSignal; cache?: boolean },
    ): Promise<T>;
  };
}

function encode(value: string): string {
  return encodeURIComponent(value);
}

/** `GET /api/sessions/{id}/children` → subagents (bare array or `{items}`). */
export async function fetchRunningChildren(
  client: RunningTransport,
  sessionId: string,
  signal?: AbortSignal,
): Promise<SubagentChild[]> {
  const raw = await client.transport.request<unknown>(
    'GET',
    `/api/sessions/${encode(sessionId)}/children`,
    undefined,
    { cache: false, ...(signal ? { signal } : {}) },
  );
  return parseChildrenResponse(raw);
}

/** `GET /api/shell/jobs?session=<id>` → jobs (tolerant parser, duplicates dropped). */
export async function fetchRunningJobs(
  client: RunningTransport,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ShellJobLike[]> {
  const raw = await client.transport.request<unknown>(
    'GET',
    `/api/shell/jobs?session=${encode(sessionId)}`,
    undefined,
    { cache: false, ...(signal ? { signal } : {}) },
  );
  return parseShellJobs(raw);
}

/** `POST /api/sessions/{child}/abort` — end a subagent turn. */
export async function abortSubagent(client: RunningTransport, childId: string): Promise<void> {
  await client.transport.request<void>('POST', `/api/sessions/${encode(childId)}/abort`, {});
}

/** `DELETE /api/shell/jobs/{id}` — end a background job (safe to re-run). */
export async function endShellJob(client: RunningTransport, jobId: string): Promise<void> {
  await client.transport.request<void>('DELETE', `/api/shell/jobs/${encode(jobId)}`);
}

/* ------------------------------------------------------- 只读 transcript */

export const TRANSCRIPT_PAGE = 50;

export interface TranscriptPage {
  messages: Message[];
  /** True when an older page exists (keyset `has_more`). */
  hasMore: boolean;
  /** Cursor for the next 「加载更早」 call (`null` when there is none). */
  cursor: string | null;
}

/**
 * First page: `snapshot?limit=50`. Older pages: `messages?limit=50&before=…`.
 *
 * `parts` arrive beside `messages` (contract §11.1), so they are attached here
 * instead of asking every render to re-index them.
 */
export async function fetchTranscriptPage(
  client: RunningTransport,
  childId: string,
  cursor: string | null = null,
): Promise<TranscriptPage> {
  if (cursor) {
    const query = new URLSearchParams({ limit: String(TRANSCRIPT_PAGE), before: cursor });
    const raw = await client.transport.request<unknown>(
      'GET',
      `/api/sessions/${encode(childId)}/messages?${query.toString()}`,
      undefined,
      { cache: false },
    );
    const page = parseMessagePage(raw);
    return {
      messages: attachParts(page.messages, page.parts),
      hasMore: page.has_more,
      cursor: page.oldest_seq === null ? null : String(page.oldest_seq),
    };
  }
  const raw = await client.transport.request<unknown>(
    'GET',
    `/api/sessions/${encode(childId)}/snapshot?limit=${TRANSCRIPT_PAGE}`,
    undefined,
    { cache: false },
  );
  const snapshot = parseSnapshot(raw);
  if (!snapshot) throw new Error('bad transcript snapshot');
  return {
    messages: attachParts(snapshot.messages, snapshot.parts),
    hasMore: snapshot.has_more === true,
    cursor: snapshot.oldest_seq == null ? null : String(snapshot.oldest_seq),
  };
}

function attachParts(messages: Message[], parts: { message_id: string }[]): Message[] {
  if (parts.length === 0) return messages;
  return messages.map((message) => ({
    ...message,
    parts:
      message.parts && message.parts.length > 0
        ? message.parts
        : (parts.filter((part) => part.message_id === message.id) as Message['parts']),
  }));
}

/* ----------------------------------------------------------------- 控制器 */

export type TimerHandle = unknown;

export interface RunningPanelSources {
  listChildren: () => Promise<SubagentChild[]>;
  listJobs: () => Promise<ShellJobLike[]>;
  abortChild: (childId: string) => Promise<void>;
  endJob: (jobId: string) => Promise<void>;
}

export interface RunningPanelOptions {
  sources: RunningPanelSources;
  /** Capability `sessions.subagents` — false → `listChildren` is never called. */
  subagents: boolean;
  /** Capability `shell.background` — false → `listJobs` is never called. */
  jobs: boolean;
  pollMs?: number;
  /** Slow interval used while idle with zero unfinished items (15–30 s). */
  idlePollMs?: number;
  /** True while a live turn or the open panel needs 2 s updates. */
  fastPoll?: boolean;
  /** False while the page is hidden → the timer is cleared until visible again. */
  visible?: boolean;
  /** Interval primitives, injectable so node tests can drive a fake clock. */
  setTimer?: (fn: () => void, ms: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
  onChange?: (state: RunningPanelState) => void;
}

export interface RunningPanelState {
  /** Every child the service returned (running or not). */
  children: SubagentChild[];
  /** Every job the service returned (running or not). */
  jobs: ShellJobLike[];
  /** Only the unfinished children — what the panel lists and the badge counts. */
  runningChildren: SubagentChild[];
  /** Only the unfinished jobs — what the panel lists and the badge counts. */
  runningJobs: ShellJobLike[];
  counts: RunningCounts;
  loading: boolean;
  /** Last refresh failed for at least one enabled half. */
  error: boolean;
  /** The child waiting for the user's confirmation (never ended yet). */
  pendingAbort: SubagentChild | null;
  /** ids currently being ended (disables a double click). */
  ending: string[];
  polling: boolean;
}

/** Shallow equality for one row (API rows are re-parsed on every poll). */
function shallowEqualRow(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return false;
  for (const key of leftKeys) {
    if (!Object.is(left[key], right[key])) return false;
  }
  return true;
}

/**
 * True when two parsed lists are field-for-field identical. Used so a poll
 * that returns the same children / jobs keeps the previous array reference and
 * emits nothing (no React re-render every 2 s for an unchanged list).
 */
export function sameRunningList<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (!shallowEqualRow(left[index], right[index])) return false;
  }
  return true;
}

export function emptyRunningPanelState(): RunningPanelState {
  return {
    children: [],
    jobs: [],
    runningChildren: [],
    runningJobs: [],
    counts: { subagents: 0, jobs: 0 },
    loading: false,
    error: false,
    pendingAbort: null,
    ending: [],
    polling: false,
  };
}

/**
 * Owns one session's running list: reads, the 2 s poll, the abort confirmation
 * and the one-click job end. The React component is a thin subscriber, so every
 * rule above is assertable in node without a DOM.
 */
export class RunningPanelController {
  private readonly sources: RunningPanelSources;
  private readonly subagents: boolean;
  private readonly jobs: boolean;
  private readonly pollMs: number;
  private readonly idlePollMs: number;
  private readonly setTimer: (fn: () => void, ms: number) => TimerHandle;
  private readonly clearTimer: (handle: TimerHandle) => void;
  private readonly listeners = new Set<(state: RunningPanelState) => void>();
  private readonly ending = new Set<string>();
  private timer: TimerHandle | null = null;
  private timerMs: number | null = null;
  private state: RunningPanelState = emptyRunningPanelState();
  private inflight: Promise<void> | null = null;
  private disposed = false;
  private hasLoaded = false;
  private fastPoll: boolean;
  private visible: boolean;

  constructor(options: RunningPanelOptions) {
    this.sources = options.sources;
    this.subagents = options.subagents;
    this.jobs = options.jobs;
    this.pollMs = Math.max(100, Math.round(options.pollMs ?? RUNNING_POLL_MS));
    this.idlePollMs = Math.max(this.pollMs, Math.round(options.idlePollMs ?? RUNNING_IDLE_POLL_MS));
    this.fastPoll = options.fastPoll === true;
    this.visible = options.visible !== false;
    this.setTimer =
      options.setTimer ?? ((fn, ms) => globalThis.setInterval(fn, ms) as unknown as TimerHandle);
    this.clearTimer =
      options.clearTimer ??
      ((handle) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>));
    if (options.onChange) this.listeners.add(options.onChange);
  }

  getSnapshot(): RunningPanelState {
    return this.state;
  }

  subscribe(listener: (state: RunningPanelState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.disposed = true;
    this.stopPolling();
    this.listeners.clear();
  }

  private emit(): void {
    if (this.disposed) return;
    for (const listener of this.listeners) listener(this.state);
  }

  private setState(patch: Partial<RunningPanelState>): void {
    const children = patch.children ?? this.state.children;
    const jobs = patch.jobs ?? this.state.jobs;
    const runningChildren = selectRunningChildren(children);
    const runningJobs = selectRunningJobs(jobs);
    this.state = {
      ...this.state,
      ...patch,
      children,
      jobs,
      runningChildren,
      runningJobs,
      counts: { subagents: runningChildren.length, jobs: runningJobs.length },
    };
    this.emit();
  }

  /** Which interval the mounted session should use right now (null = paused). */
  private pollIntervalMs(): number | null {
    if (!this.visible) return null;
    const busy = this.fastPoll || this.state.counts.subagents > 0 || this.state.counts.jobs > 0;
    return busy ? this.pollMs : this.idlePollMs;
  }

  private clearPollTimer(): void {
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    this.timerMs = null;
  }

  /** (Re)arm the timer only when the required interval actually changed. */
  private schedulePoll(): void {
    if (!this.state.polling) return;
    const nextMs = this.pollIntervalMs();
    if (nextMs === null) {
      this.clearPollTimer();
      return;
    }
    if (this.timer !== null && this.timerMs === nextMs) return;
    this.clearPollTimer();
    this.timerMs = nextMs;
    this.timer = this.setTimer(() => {
      if (!this.state.polling || !this.visible) return;
      void this.refresh();
    }, nextMs);
  }

  /** Live turn / open panel → 2 s polling; otherwise the slow idle interval. */
  setFastPoll(fast: boolean): void {
    if (this.fastPoll === fast) return;
    this.fastPoll = fast;
    this.schedulePoll();
  }

  /** Hidden page pauses the poll; visible again re-arms it. */
  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    this.schedulePoll();
  }

  /**
   * Read both enabled halves; a failed half keeps the other one's data.
   *
   * `manual` (first load or user-initiated retry) sets `loading: true`; routine
   * polls keep the previous snapshot while reading and emit **nothing** when
   * the rows are field-for-field unchanged.
   */
  refresh(manual = false): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.inflight) return this.inflight;
    if (!this.subagents && !this.jobs) return Promise.resolve();
    if ((manual || !this.hasLoaded) && !this.state.loading) {
      this.setState({ loading: true });
    }
    const reads: Promise<void>[] = [];
    let failed = false;
    let nextChildren: SubagentChild[] | null = null;
    let nextJobs: ShellJobLike[] | null = null;
    if (this.subagents) {
      reads.push(
        this.sources.listChildren().then(
          (children) => {
            nextChildren = children;
          },
          () => {
            failed = true;
          },
        ),
      );
    }
    if (this.jobs) {
      reads.push(
        this.sources.listJobs().then(
          (jobs) => {
            nextJobs = jobs;
          },
          () => {
            failed = true;
          },
        ),
      );
    }
    this.inflight = Promise.all(reads).then(() => {
      this.inflight = null;
      if (this.disposed) return;
      const childrenChanged =
        nextChildren !== null && !sameRunningList(this.state.children, nextChildren);
      const jobsChanged = nextJobs !== null && !sameRunningList(this.state.jobs, nextJobs);
      const errorChanged = failed !== this.state.error;
      const loadingChanged = this.state.loading;
      this.hasLoaded = true;
      if (childrenChanged || jobsChanged || errorChanged || loadingChanged) {
        this.setState({
          ...(childrenChanged ? { children: nextChildren as SubagentChild[] } : {}),
          ...(jobsChanged ? { jobs: nextJobs as ShellJobLike[] } : {}),
          loading: false,
          error: failed,
        });
      }
      this.schedulePoll();
    });
    return this.inflight;
  }

  /** Start the mounted-session poll (idempotent) and read once immediately. */
  startPolling(): Promise<void> {
    if (!this.state.polling) {
      this.setState({ polling: true });
      this.schedulePoll();
    }
    return this.refresh();
  }

  /** Stop the poll and drop its handle — switching sessions / dispose clears the interval. */
  stopPolling(): void {
    this.clearPollTimer();
    if (this.state.polling) this.setState({ polling: false });
  }

  /** Step 1 of ending a subagent: open the confirmation (no request yet). */
  requestAbort(childId: string): void {
    const target = this.state.children.find((child) => child.id === childId) ?? null;
    this.setState({ pendingAbort: target });
  }

  /** Cancel the confirmation: nothing was sent, the row stays. */
  cancelAbort(): void {
    if (this.state.pendingAbort) this.setState({ pendingAbort: null });
  }

  /**
   * Step 2: exactly one `POST …/abort`, then drop the row and re-read.
   * Double clicks are swallowed by `ending`, so the service never sees two.
   */
  async confirmAbort(): Promise<void> {
    const target = this.state.pendingAbort;
    this.setState({ pendingAbort: null });
    if (!target || this.ending.has(target.id)) return;
    this.ending.add(target.id);
    this.setState({ ending: [...this.ending] });
    try {
      await this.sources.abortChild(target.id);
      // Optimistic: the row disappears now, the refresh confirms it.
      this.setState({ children: this.state.children.filter((child) => child.id !== target.id) });
    } catch {
      this.setState({ error: true });
    } finally {
      this.ending.delete(target.id);
      this.setState({ ending: [...this.ending] });
    }
    await this.refresh();
  }

  /** End a background job in one click (it can be re-run at any time). */
  async endJob(jobId: string): Promise<void> {
    if (this.ending.has(jobId)) return;
    this.ending.add(jobId);
    this.setState({ ending: [...this.ending] });
    try {
      await this.sources.endJob(jobId);
      this.setState({ jobs: this.state.jobs.filter((job) => job.id !== jobId) });
    } catch {
      this.setState({ error: true });
    } finally {
      this.ending.delete(jobId);
      this.setState({ ending: [...this.ending] });
    }
    await this.refresh();
  }
}

/* ----------------------------------------------------------------- helpers */

/** `Tab` / `Shift+Tab` index inside a focus ring (used by the dialogs). */
export function cycleFocusIndex(current: number, count: number, shift: boolean): number {
  if (count <= 0) return -1;
  if (current < 0) return shift ? count - 1 : 0;
  return (current + (shift ? -1 : 1) + count) % count;
}
