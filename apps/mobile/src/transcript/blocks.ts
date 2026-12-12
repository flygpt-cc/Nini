/**
 * Transcript blocks for the phone — which messages get a bubble of their own,
 * which fold into one tool-run row, and which never render at all.
 *
 * 用户反馈（2026-12-04）：「会话页面里充斥很多无效信息」。一个真实会话里 87% 的
 * assistant 消息没有任何正文，只有 `reasoning` + `tool` part；旧视图给每一条都画
 * 一个气泡、每个 part 画一张 `ToolCard`，于是一个回合能铺出两千多行。
 *
 * 规则与 Web 逐条一致（`apps/web/src/lib/transcript.ts`，设计
 * `docs/arch-design/design/20261207-nini-transcript-alignment.md` §2–§3）：
 *
 *   1. `user` 消息、「有非空 text part 的 assistant 消息」→ 各占一个气泡；
 *   2. 一串连续的「无正文 assistant 消息」→ 一个 `run`，折成一行
 *      `⚙ 12 次工具调用 · 2 失败 · 41s`；展开后按原顺序出 parts；
 *   3. `system` 消息默认不渲染（`showSystem` 打开后是一行小字）；
 *   4. `message.data.error` 的回合独占一行 `error`（失败的一轮没有 part，
 *      否则会被当成空消息丢掉）；
 *   5. `subagent` / `background` 是会话尾部的两行聚合（顺序固定
 *      `[subagent → background]`）。
 *
 * 入口与 Web 同名同参同序：`group(messages, { events, subagents, jobs,
 * showSystem, hasOlder })`。三端只共享 fixture（`packages/nini-protocol/
 * fixtures/transcript`），不共享代码——「同块序列」由
 * `scripts/transcript-contract.test.mjs` 的投影 deepEqual 保证。
 *
 * 纯函数、零运行时 import：不碰 React / store / AsyncStorage / 网络。唯一的
 * import 是 `import type`，node 的类型擦除会把它整个抹掉，所以契约测试可以直接
 * `import` 本文件跑（与 `src/sessions/subagents.ts` 同样的前提）。
 */

import type { Part } from '../api/types';

/** §29.2 / §34: why a turn ended without prose; rendered inside a message row. */
export type TurnNotice = 'empty' | 'tools_only' | 'max_iterations';

/** The part fields the grouping reads; a wire `Part` is assignable to this. */
export interface PartLike {
  id: string;
  type: string;
  text?: string | null;
  state?: Record<string, unknown> | null;
  [key: string]: unknown;
}

/** The slice of a message the grouping needs; `parts` is already resolved. */
export interface TranscriptMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  created_at?: string;
  /** `'streaming'` keeps its own row (caret / 思考中) — see §2.3. */
  status?: string;
  /**
   * `message.data.error` — the provider/transport failure that ended the turn.
   * A failed turn has **no parts at all**, so without this field the grouping
   * drops it silently and the page shows a tool tally with no outcome.
   */
  error?: string | null;
  /** `message.data.notice` (§29.2): empty / tools_only / max_iterations. */
  notice?: TurnNotice | null;
  /**
   * ADR-0007: this user row is a **mid-turn delivery** (`data.steer_of` /
   * `data.steer_state`), not a turn of its own. It never gets a bubble — the
   * chip under the message it belongs to is the only representation — but it
   * still **ends the tool run** before it: the tools above and below sit on
   * either side of a turn boundary.
   */
  steer?: boolean;
  parts: PartLike[];
}

/**
 * `session.subagent_summary` (§33) — the tail `subagent` block's input. Kept
 * structural so this module stays dependency-free (no `sessions.ts` import).
 */
export interface SubagentLike {
  total: number;
  running: number;
  descendants?: number;
  children?: unknown[];
}

/** A background shell job (`GET /api/shell/jobs`) — the tail `background` input. */
export interface ShellJobLike {
  id: string;
  command?: string;
  status?: string;
  started_at?: string;
  exit_code?: number | null;
}

/**
 * One event already projected onto a message id (§6.1 `events`). Markers would
 * read `type` / `message_id` / `data`; absent `message_id` ⇒ tail anchor.
 *
 * Note: the merged Web implementation accepts `events` but does not yet emit
 * markers (§8-5 is still open on both surfaces), so the phone mirrors that and
 * fixtures A–D carry no marker expectations.
 */
export interface TurnEventLike {
  type: string;
  message_id?: string | null;
  data?: Record<string, unknown>;
}

/** The one grouping entry point, identical on every surface (§2.4). */
export interface GroupOptions {
  events?: TurnEventLike[];
  subagents?: SubagentLike | null;
  jobs?: ShellJobLike[];
  showSystem?: boolean;
  /**
   * True when earlier messages exist outside the loaded window (`has_more`).
   * The grouping is pure and cannot see the page boundary: without this, the
   * first `loadOlder()` would flip a top-of-window `run:first` to
   * `run:after:<id>` and remount the list. With it, a top run is keyed
   * `run:before-window` instead.
   */
  hasOlder?: boolean;
}

/** A user/assistant row that carries its own bubble. */
export interface MessageBlock {
  kind: 'message';
  key: string;
  id: string;
  role: 'user' | 'assistant' | 'system';
  /** `message.data.notice` — rendered as one line inside the row. */
  notice?: TurnNotice;
  /**
   * `message.data.error` on a turn that **did** stream prose: the body stays
   * (an answer followed by a failure is still an answer) and the failure is a
   * second line under it. Only a turn with no prose becomes an `error` block.
   */
  code?: string;
}

/** One internal `system` event (injected prompt context, date bump, …). */
export interface SystemBlock {
  kind: 'system';
  key: string;
  id: string;
  role: 'system';
}

/** A turn that died before producing prose (`message.data.error`). */
export interface ErrorBlock {
  kind: 'error';
  key: string;
  id: string;
  role: 'user' | 'assistant' | 'system';
  /** Short machine code (`http_error`, `rate_limit`, …). */
  code?: string;
}

/** A stretch of consecutive tool-only assistant messages folded into one row. */
export interface RunBlock {
  kind: 'run';
  key: string;
  role: 'assistant';
  /** The messages folded into this run, in wire order. */
  ids: string[];
  /** Their part ids, in wire order (the expanded body renders these). */
  partIds: string[];
  /** First→last message span; `null` when unavailable or zero. */
  durationMs: number | null;
}

/** §33: subagent aggregate, tail-anchored (`[subagent → background]`). */
export interface SubagentBlock {
  kind: 'subagent';
  key: string;
  role: 'system';
  total: number;
  running: number;
  descendants: number;
  children: unknown[];
}

/** Background shell jobs, tail-anchored after `subagent`. */
export interface BackgroundBlock {
  kind: 'background';
  key: string;
  role: 'system';
  total: number;
  running: number;
  jobs: ShellJobLike[];
}

/** One rendered row of the transcript. */
export type TranscriptBlock =
  MessageBlock | SystemBlock | ErrorBlock | RunBlock | SubagentBlock | BackgroundBlock;

/**
 * A part worth drawing: `text`/`reasoning` need non-whitespace copy (the store
 * creates empty text parts before the first delta); tools and files always.
 */
export function isRenderablePart(part: PartLike): boolean {
  if (part.type === 'text' || part.type === 'reasoning') {
    return Boolean(part.text && part.text.trim());
  }
  return true;
}

/** True when the message carries prose — the only thing that earns a bubble. */
export function hasBodyText(parts: PartLike[]): boolean {
  return parts.some((part) => part.type === 'text' && Boolean(part.text && part.text.trim()));
}

/** `2026-11-20T08:01:16Z` → ms; `null` for a missing/unparsable stamp. */
function parseStamp(iso: string | undefined): number | null {
  if (!iso) return null;
  const value = Date.parse(iso);
  return Number.isNaN(value) ? null : value;
}

/**
 * Fold the message list into rows (§2.3 rule order:
 * `system → steer → user/streaming → error → empty → prose → run`).
 *
 * `showSystem` is passed in (not read from storage) so the switch is a pure
 * input of the grouping; the caller owns persistence.
 *
 * A run only continues while assistant noise is *adjacent*: a user row, a
 * system row, or an assistant row with prose ends it. With `showSystem: false`
 * a hidden system message does **not** break a run (it does not exist on the
 * page, so the two halves of a tool loop stay one block). A **steer** row
 * (ADR-0007) ends a run even though it owns no bubble — see the branch below.
 *
 * The premise `user` rows never carry `data.error` is guarded by fixtures A/B.
 */
export function group(
  messages: TranscriptMessage[],
  options: GroupOptions = {},
): TranscriptBlock[] {
  const showSystem = options.showSystem === true;
  const hasOlder = options.hasOlder === true;
  const blocks: TranscriptBlock[] = [];
  /** Wall clock of the run being built (null when a stamp is missing). */
  let runStart: number | null = null;
  /** The run still open for folding; `null` once a row ended it. */
  let openRun: RunBlock | null = null;
  /** Last message that produced a **non-run** block — the next run's stable key. */
  let lastNonRunId: string | null = null;

  for (const message of messages) {
    if (message.role === 'system') {
      // An internal event with nothing to show stays off the page even when the
      // switch is on — a blank line is still noise.
      if (!showSystem || !message.parts.some(isRenderablePart)) continue;
      blocks.push({ kind: 'system', key: message.id, id: message.id, role: 'system' });
      lastNonRunId = message.id;
      runStart = null;
      openRun = null;
      continue;
    }

    // ADR-0007: a mid-turn delivery (`data.steer_of` / `steer_state`) is not a
    // turn — the chip under the message it belongs to is its only row. It still
    // ends the run: the tools above it belong to the turn before the steer, the
    // tools below it to the continuation, and folding both into one block would
    // claim a single uninterrupted tool loop that never existed.
    if (message.role === 'user' && message.steer) {
      lastNonRunId = message.id;
      runStart = null;
      openRun = null;
      continue;
    }

    // A streaming assistant message keeps its own row (caret + 思考中…): the
    // user must see that something is happening, even before any text lands.
    if (message.role === 'user' || message.status === 'streaming') {
      blocks.push({
        kind: 'message',
        key: message.id,
        id: message.id,
        role: message.role,
        ...(message.notice ? { notice: message.notice } : {}),
      });
      lastNonRunId = message.id;
      runStart = null;
      openRun = null;
      continue;
    }

    // 失败的一轮自己成行：provider 报错时消息没有任何 part（既无正文也无工具），
    // 旧逻辑把它当「空消息」丢掉，页面上就只剩上一条的工具计数，看不出失败。
    // 它同时打断工具段——段里的调用属于已经结束的那一轮。
    // Only a turn that produced **no prose** becomes the error row: a reply that
    // streamed text and then failed keeps its text (the error is secondary), and
    // the failure travels on the message block as `code` so the bubble can still
    // show it as a second line under the body.
    const bodyText = hasBodyText(message.parts);
    if (message.error && !bodyText) {
      blocks.push({
        kind: 'error',
        key: `error:${message.id}`,
        id: message.id,
        role: message.role,
        code: message.error,
      });
      lastNonRunId = message.id;
      runStart = null;
      openRun = null;
      continue;
    }

    const parts = message.parts.filter(isRenderablePart);
    if (parts.length === 0) continue; // 空消息（只有空 part）：一行都不占
    if (bodyText) {
      blocks.push({
        kind: 'message',
        key: message.id,
        id: message.id,
        role: message.role,
        ...(message.error ? { code: message.error } : {}),
        ...(message.notice ? { notice: message.notice } : {}),
      });
      lastNonRunId = message.id;
      runStart = null;
      openRun = null;
      continue;
    }

    if (openRun) {
      openRun.ids.push(message.id);
      for (const part of parts) openRun.partIds.push(part.id);
      const end = parseStamp(message.created_at);
      if (runStart === null || end === null) {
        openRun.durationMs = null;
        runStart = null;
      } else {
        openRun.durationMs = end - runStart > 0 ? end - runStart : null;
      }
      continue;
    }

    runStart = parseStamp(message.created_at);
    openRun = {
      kind: 'run',
      // §8-7: stable anchor — the last non-run message before this run. A
      // prepended page that ends on a non-run row leaves this id unchanged, so
      // the block key survives (FlatList keeps its expand state); only a run
      // that absorbs an older tool-only tail re-anchors once.
      key: lastNonRunId
        ? `run:after:${lastNonRunId}`
        : hasOlder
          ? 'run:before-window'
          : 'run:first',
      role: 'assistant',
      ids: [message.id],
      partIds: parts.map((part) => part.id),
      durationMs: null,
    };
    blocks.push(openRun);
  }

  // Tail blocks, fixed order: [subagent → background] (§2.3 / §5.1).
  const subagents = options.subagents;
  if (subagents && subagents.total > 0) {
    const total = subagents.total;
    blocks.push({
      kind: 'subagent',
      key: 'subagents',
      role: 'system',
      total,
      running: Math.min(Math.max(subagents.running ?? 0, 0), total),
      descendants: Math.max(subagents.descendants ?? total, total),
      children: Array.isArray(subagents.children) ? subagents.children : [],
    });
  }
  const jobs = options.jobs ?? [];
  if (jobs.length > 0) {
    blocks.push({
      kind: 'background',
      key: 'bgjobs',
      role: 'system',
      total: jobs.length,
      running: jobs.filter((job) => job.status === 'running').length,
      jobs,
    });
  }

  return blocks;
}

/** Byte-compatible alias for callers that still say `groupTranscript`. */
export const groupTranscript = group;

/**
 * The inverted list's `data`: `blocks.slice().reverse()`, never in place.
 *
 * The FlatList is `inverted` (index 0 renders at the bottom), so it needs
 * newest-first while `group()` speaks wire order. Reversing a copy keeps the
 * memoised block array — and every `key` in it — untouched (§8-2).
 */
export function reverseBlocks<T>(blocks: readonly T[]): T[] {
  return blocks.slice().reverse();
}

/** Tool tallies of one run (rendered as `⚙ N 次工具调用 · M 失败 · …`). */
export interface RunSummary {
  /** Tool parts in the run. */
  calls: number;
  /** Tool parts whose status is `error`. */
  failed: number;
  /** Tool parts the user (or the system) refused — not a failure (§4). */
  denied: number;
  /** Tool parts still pending/running (`active = status ∈ {pending, running}`). */
  active: number;
  /** Tool parts a human explicitly approved (`state.approved` set, §4). */
  approved: number;
}

/**
 * Tool status → the §4 token the render layer paints. Broad on purpose (an
 * older service spells a failure `failed`/`failure` too); the **tally** below
 * stays byte-identical to Web and only reads `error` / `denied` / `pending` /
 * `running` (fixtures A–D pin that contract).
 */
export type ToolToken = 'running' | 'failed' | 'denied' | 'approved' | 'done' | 'waiting';

/** Wire `tool.result.status` → §4 token. Unknown status has no token. */
export function toolStatusToken(status: unknown, approved?: unknown): ToolToken | null {
  if (approved) return 'approved';
  if (status === 'pending' || status === 'running') return 'waiting';
  if (status === 'error' || status === 'failed' || status === 'failure') return 'failed';
  if (status === 'denied') return 'denied';
  if (status === 'done' || status === 'completed' || status === 'success') return 'done';
  return null;
}

/** Count tools/failures/denials/in-flight/approvals over the run's parts. */
export function summarizeRun(parts: Array<PartLike | Part | undefined>): RunSummary {
  let calls = 0;
  let failed = 0;
  let denied = 0;
  let active = 0;
  let approved = 0;
  for (const part of parts) {
    if (!part || part.type !== 'tool') continue;
    calls += 1;
    const status = part.state?.status;
    if (status === 'error') failed += 1;
    else if (status === 'denied') denied += 1;
    if (status === 'pending' || status === 'running') active += 1;
    if (part.state?.approved) approved += 1;
  }
  return { calls, failed, denied, active, approved };
}

/** One summary segment: an i18n key plus its `{n}` argument (§3.2). */
export interface SummarySegment {
  key: string;
  n: number;
}

/**
 * `summarizeRun(parts)` → ordered segments (§3.2). Empty segments are omitted;
 * `calls === 0` (reasoning-only) returns `[]` so the row shows no `⚙ 0`.
 */
export function summarySegments(summary: RunSummary): SummarySegment[] {
  const segments: SummarySegment[] = [];
  if (summary.calls > 0) segments.push({ key: 'chat.tools.summary', n: summary.calls });
  if (summary.failed > 0) segments.push({ key: 'chat.tools.failed', n: summary.failed });
  if (summary.denied > 0) segments.push({ key: 'chat.tools.denied', n: summary.denied });
  if (summary.active > 0) segments.push({ key: 'chat.tools.active', n: summary.active });
  // `approved` is deliberately **not** a segment: it is live-only (§4), cannot
  // be derived from `partIds` on a reload, and the fixture projection must stay
  // deterministic. `ToolRunRow` appends the live tally after the span instead,
  // and the single tool card carries the ✓ mark.
  return segments;
}

/**
 * First→last span of a run. `''` means "do not show" — a single message (no
 * span) or an unparsable stamp is not `0s`.
 */
export function formatToolDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) {
    const minutes = Math.floor(ms / 60_000);
    const seconds = Math.round((ms % 60_000) / 1000);
    return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  }
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  return `${hours}h ${String(minutes).padStart(2, '0')}m`;
}
