/**
 * Transcript shape for the console (no React, no store): which messages get a
 * row of their own, which fold into a tool run, and which never render.
 *
 * 用户反馈（2026-12-04）：「会话页面里充斥很多无效信息」。真实库（`~/.nini/nini.db`）
 * 里 105,380 条 assistant 消息中有 91,830 条（87%）**没有任何正文**，只有
 * `reasoning` + `tool` part。旧视图给每一条都渲染了消息头
 * （`Nini · 2 分钟前 · 812 tokens`）和一张工具卡，于是一屏里全是噪声。
 *
 * 现在的规则（与 opencode 一致：工具调用不单独占一个消息行）：
 *
 *   1. `user` 消息、「有非空 text part 的 assistant 消息」→ 各占一行，带消息头；
 *   2. 一串连续的「无正文 assistant 消息」→ 一个工具段，折叠成
 *      `⚙ 12 次工具调用 · 2 失败 · 41s`；展开后按原顺序渲染它们的 part；
 *   3. `system` 消息默认隐藏（`显示系统事件` 开关打开后是一行小字）；
 *   4. 空 part（`text` 为空、`reasoning` 只有空白）不参与渲染，也不让一条消息
 *      因此变成「有正文」。
 *
 * 纯函数：`ChatView` 只把 store 里的消息/part 摊平成 `TranscriptMessage[]`，
 * 分组结果与计数都能在没有浏览器的情况下断言（`scripts/transcript-noise.test.mjs`）。
 */

import type { MessageStatus, Part, Role } from './types';

/** `localStorage` key of the `显示系统事件` switch (default off). */
export const SHOW_SYSTEM_KEY = 'nini.web.showSystem';

/** The slice of a message the grouping needs; `parts` is already resolved */
/** (wire order) through `partById`, so no store lookups happen in here. */
export interface TranscriptMessage {
  id: string;
  role: Role;
  created_at?: string;
  status?: MessageStatus;
  /**
   * `message.data.error` — the provider/transport failure that ended the turn.
   * A failed turn has **no parts at all**, so without this field the grouping
   * above drops it silently and the page shows a tool tally with no outcome.
   */
  error?: string | null;
  parts: Part[];
}

/** One rendered row of the transcript. */
export type TranscriptBlock =
  | { kind: 'message'; key: string; id: string }
  | { kind: 'system'; key: string; id: string }
  | { kind: 'error'; key: string; id: string }
  | RunBlock;

/** A stretch of consecutive tool-only assistant messages folded into one row. */
export interface RunBlock {
  kind: 'run';
  key: string;
  /** The messages folded into this run, in wire order. */
  ids: string[];
  /** Their part ids, in wire order (expanded body renders these). */
  partIds: string[];
  /** First→last message span; `null` when unavailable or zero. */
  durationMs: number | null;
}

/**
 * A part worth drawing: `text`/`reasoning` need non-whitespace copy (the store
 * creates empty text parts before the first delta), tools and files always.
 */
export function isRenderablePart(part: Part): boolean {
  if (part.type === 'text' || part.type === 'reasoning') {
    return Boolean(part.text && part.text.trim());
  }
  return true;
}

/** True when the message carries prose — the only thing that earns a header. */
export function hasBodyText(parts: Part[]): boolean {
  return parts.some((part) => part.type === 'text' && Boolean(part.text && part.text.trim()));
}

/** `2026-11-20T08:01:16Z` → ms; `undefined` for a missing/unparsable stamp. */
function parseStamp(iso: string | undefined): number | null {
  if (!iso) return null;
  const value = Date.parse(iso);
  return Number.isNaN(value) ? null : value;
}

/**
 * Fold the message list into rows.
 *
 * `showSystem` is passed in (not read from storage) so the switch is a pure
 * input of the grouping; the caller owns persistence.
 *
 * A run only continues while assistant noise is *adjacent*: a user row, a
 * system row, or an assistant row with prose ends it. With `showSystem: false`
 * a hidden system message does **not** break a run (it does not exist on the
 * page, so the two halves of a tool loop stay one block).
 */
export function groupTranscript(
  messages: TranscriptMessage[],
  options: { showSystem?: boolean } = {},
): TranscriptBlock[] {
  const showSystem = options.showSystem === true;
  const blocks: TranscriptBlock[] = [];
  /** Wall clock of the run being built (null when a stamp is missing). */
  let runStart: number | null = null;

  for (const message of messages) {
    if (message.role === 'system') {
      // An internal event with nothing to show stays off the page even when the
      // switch is on — a blank line is still noise.
      if (!showSystem || !message.parts.some(isRenderablePart)) continue;
      blocks.push({ kind: 'system', key: message.id, id: message.id });
      continue;
    }

    // A streaming assistant message keeps its own row (caret + 思考中…): the
    // user must see that something is happening, even before any text lands.
    if (message.role === 'user' || message.status === 'streaming') {
      blocks.push({ kind: 'message', key: message.id, id: message.id });
      continue;
    }

    // 失败的一轮自己成行：provider 报错时消息没有任何 part（既无正文也无工具），
    // 旧逻辑把它当「空消息」丢掉，页面上就只剩上一条的工具计数，看不出失败。
    // 它同时打断工具段——段里的调用属于已经结束的那一轮。
    if (message.error) {
      blocks.push({ kind: 'error', key: `error:${message.id}`, id: message.id });
      runStart = null;
      continue;
    }

    const parts = message.parts.filter(isRenderablePart);
    if (parts.length === 0) continue; // 空消息（只有空 part）：一行都不占
    if (hasBodyText(message.parts)) {
      blocks.push({ kind: 'message', key: message.id, id: message.id });
      continue;
    }

    const last = blocks[blocks.length - 1];
    if (last && last.kind === 'run') {
      last.ids.push(message.id);
      for (const part of parts) last.partIds.push(part.id);
      const end = parseStamp(message.created_at);
      if (runStart === null || end === null) {
        last.durationMs = null;
        runStart = null;
      } else {
        last.durationMs = end - runStart > 0 ? end - runStart : null;
      }
      continue;
    }

    runStart = parseStamp(message.created_at);
    blocks.push({
      kind: 'run',
      key: `run:${message.id}`,
      ids: [message.id],
      partIds: parts.map((part) => part.id),
      durationMs: null,
    });
  }

  return blocks;
}

/** Tool tallies of one run (rendered as `⚙ N 次工具调用 · M 失败`). */
export interface RunSummary {
  /** Tool parts in the run. */
  calls: number;
  /** Tool parts whose status is `error`. */
  failed: number;
}

/** Count tools/errors over the run's resolved parts. */
export function summarizeRun(parts: Array<Part | undefined>): RunSummary {
  let calls = 0;
  let failed = 0;
  for (const part of parts) {
    if (!part || part.type !== 'tool') continue;
    calls += 1;
    if (part.state.status === 'error') failed += 1;
  }
  return { calls, failed };
}

/**
 * Stable selector key for `summarizeRun` (`"12:2"`). `useStore` compares with
 * `Object.is`, so the collapsed header re-renders only when a tally changes —
 * not on every `part.delta` of the session.
 */
export function summaryKey(summary: RunSummary): string {
  return `${summary.calls}:${summary.failed}`;
}

/** `"12:2"` → `{calls: 12, failed: 2}`. */
export function parseSummaryKey(key: string): RunSummary {
  const [calls, failed] = key.split(':');
  return { calls: Number(calls) || 0, failed: Number(failed) || 0 };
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

/** `1200` → `1.2k`, `12000` → `12k`, `1200000` → `1.2M`; `0` → `''`. */
export function compactTokens(value: number | null | undefined): string {
  if (!value || value <= 0) return '';
  if (value < 1000) return String(Math.round(value));
  if (value < 1_000_000) {
    const thousands = value / 1000;
    return `${thousands < 10 ? thousands.toFixed(1).replace(/\.0$/, '') : Math.round(thousands)}k`;
  }
  return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

/**
 * The `显示系统事件` preference. Off unless the user turned it on — 423 system
 * messages in one real library are injected prompt context, not conversation.
 */
export function readShowSystem(): boolean {
  try {
    return globalThis.localStorage?.getItem(SHOW_SYSTEM_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeShowSystem(on: boolean): void {
  try {
    if (on) globalThis.localStorage?.setItem(SHOW_SYSTEM_KEY, '1');
    else globalThis.localStorage?.removeItem(SHOW_SYSTEM_KEY);
  } catch {
    /* private mode / no storage: the in-memory state still works */
  }
}
