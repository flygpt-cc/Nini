/**
 * `/compact` — fold the older transcript into a summary (web console + desktop).
 *
 * 2026-12-08：服务端已经能压（`POST /api/sessions/{id}/compact`，语义是「把较早的
 * 一段折成摘要，原始消息一条不删，下一次请求变成摘要 + 最近 N 条」）。输入框里敲
 * `/compact` 之前只会被当成一句普通 prompt 发出去 —— 这里把「解析 + 前置条件 +
 * 错误归类 + 分隔线锚点」收进一个依赖-free 的模块（node 的 type stripping 直接
 * 导入，见 `scripts/compact-command.test.mjs`），组件只做接线。
 *
 * 永远不发 `POST /prompt`：composer 在 `sendPrompt` 之前就把它拦下，与 `/stop`
 * `/consolelog` 同一层。
 *
 * 两条硬约束：
 *
 *   1. **不编数字**：成功提示里的「折叠 N 条」只用 200 响应里的 `dropped_messages`；
 *      会话行上的 `compaction.count` 是「压缩过几次」，不是「折了几条」，绝不当 N；
 *   2. **不编位置**：转录分隔线只锚在 `floor` 那条消息所在的块上；定位不到就不画。
 */

/** What the composer matches: `/compact`, optionally `/compact 10`. */
export const COMPACT_COMMAND = '/compact';
/** `/api/info.capabilities` bit — only a core agent advertises it (ACP: 501). */
export const COMPACT_CAPABILITY = 'context.compact';
/** Server default (and what a bare `/compact` sends). */
export const COMPACT_KEEP_DEFAULT = 6;
/** The range the service clamps `keep` into (a client sends what it typed). */
export const COMPACT_KEEP_MIN = 2;
export const COMPACT_KEEP_MAX = 40;

/** i18n keys (copy lives in `lib/i18n.ts`, never inline here). */
export const COMPACT_RUNNING_KEY = 'composer.compact.running';
export const COMPACT_DIVIDER_KEY = 'compact.divider';
export const COMPACT_DIVIDER_PLAIN_KEY = 'compact.dividerPlain';

/* ------------------------------------------------------------ session block */

/**
 * `session.compaction` (API §24.4) — the optional block a compacted session
 * carries. The summary text is never on the wire: `summary_chars` is the only
 * measure the UI gets, and `floor` is what a divider anchors on.
 */
export interface SessionCompaction {
  /** How many times this session was compacted (the wire's `count`, **not** messages). */
  count: number;
  /** When the last compaction finished; `null` when only an event was seen. */
  at: string | null;
  /** Message id of the first message the summary does *not* stand for. */
  floor: string | null;
  summary_chars: number;
  /**
   * Messages this compaction folded — only present when the value came from a
   * live `POST …/compact` answer (the session row does not carry it).
   */
  dropped_messages?: number;
  /** Forward-compatible with the SDK/protocol block (T1135): same open shape. */
  [key: string]: unknown;
}

function int(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
}

/** Tolerant parser: no `floor` ⇒ `null` (a never-compacted session stays plain). */
export function parseCompaction(raw: unknown): SessionCompaction | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const floor = typeof row.floor === 'string' && row.floor ? row.floor : null;
  if (!floor) return null;
  const compaction: SessionCompaction = {
    count: int(row.count),
    at: typeof row.at === 'string' && row.at ? row.at : null,
    floor,
    summary_chars: int(row.summary_chars),
  };
  const dropped = int(row.dropped_messages);
  if (dropped > 0) compaction.dropped_messages = dropped;
  return compaction;
}

/* ------------------------------------------------------------------- parse */

export type CompactParse =
  /** Not this command — the draft is an ordinary prompt. */
  | { kind: 'none' }
  /** `/compact` or `/compact 10`; `keep: null` means the service default. */
  | { kind: 'request'; keep: number | null }
  /** `/compact abc` / `/compact 1 2` — the caller explains the format. */
  | { kind: 'invalid'; arg: string };

/**
 * `/compact` (trim-tolerant) and `/compact <keep>`.
 *
 * `/compaction`, `/compactx` and `/compact now please` are *not* silently turned
 * into a compaction: the first two are a different word (a prompt), the last is
 * a usage error the user can retype.
 */
export function parseCompactCommand(text: string): CompactParse {
  const trimmed = text.trim();
  if (!trimmed.startsWith(COMPACT_COMMAND)) return { kind: 'none' };
  const rest = trimmed.slice(COMPACT_COMMAND.length);
  // A word that merely starts with `/compact` is a prompt, not this command.
  if (rest.length > 0 && !/^\s/.test(rest)) return { kind: 'none' };
  const body = rest.trim();
  if (!body) return { kind: 'request', keep: null };
  const tokens = body.split(/\s+/);
  if (tokens.length > 1) return { kind: 'invalid', arg: tokens.join(' ') };
  const arg = tokens[0] ?? '';
  if (!/^\d+$/.test(arg)) return { kind: 'invalid', arg };
  const keep = Number.parseInt(arg, 10);
  if (!Number.isFinite(keep) || keep < 1) return { kind: 'invalid', arg };
  return { kind: 'request', keep };
}

/** True for the one local command this module owns (`/compact`, any keep). */
export function isCompactCommand(text: string): boolean {
  return parseCompactCommand(text).kind !== 'none';
}

/* -------------------------------------------------------------------- wire */

export function compactPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/compact`;
}

/** `{keep}` always explicit, so a bare `/compact` is observable on the wire. */
export function compactRequestBody(keep: number | null): { keep: number } {
  return { keep: keep ?? COMPACT_KEEP_DEFAULT };
}

/** What `POST …/compact` answers on 200 (the fields the UI reads). */
export interface CompactResult {
  /** First message of the verbatim tail; `null` only if the service omits it. */
  floor: string | null;
  /** How many times this session has been compacted (the wire's `count`). */
  count: number;
  summary_chars: number;
  /** Messages folded **by this call** — the only honest source of the toast's N. */
  dropped_messages: number;
  kept_messages: number;
}

export function parseCompactResult(raw: unknown): CompactResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  return {
    floor: typeof row.floor === 'string' && row.floor ? row.floor : null,
    count: int(row.count),
    summary_chars: int(row.summary_chars),
    dropped_messages: int(row.dropped_messages),
    kept_messages: int(row.kept_messages),
  };
}

/* ------------------------------------------------------------------ notices */

export type CompactNotice =
  | 'compacted'
  | 'turnRunning'
  | 'unsupported'
  | 'compactRunning'
  | 'nothing'
  | 'acp'
  | 'badArg'
  | 'noSession'
  | 'failed';

export const COMPACT_NOTICE_KEYS: Record<CompactNotice, string> = {
  compacted: 'composer.compact.done',
  turnRunning: 'composer.compact.turnRunning',
  unsupported: 'composer.compact.unsupported',
  compactRunning: 'composer.compact.compactRunning',
  nothing: 'composer.compact.nothing',
  acp: 'composer.compact.acp',
  badArg: 'composer.compact.badArg',
  noSession: 'composer.compact.noSession',
  failed: 'composer.compact.failed',
};

/**
 * Toast level per notice. A refusal that means "you asked for something the
 * daemon cannot do" is an `error`; "wait a moment" outcomes are `info` so the
 * console does not paint a red banner for a perfectly normal state.
 */
export const COMPACT_NOTICE_LEVEL: Record<CompactNotice, 'info' | 'error'> = {
  compacted: 'info',
  turnRunning: 'info',
  compactRunning: 'info',
  nothing: 'info',
  unsupported: 'error',
  acp: 'error',
  badArg: 'error',
  noSession: 'error',
  failed: 'error',
};

/**
 * The wire's typed refusals (API §24.7) → one notice each.
 *
 * `code` wins; `status` is the fallback for a daemon that only ships a status.
 * Anything else is `failed` and carries the service message verbatim instead of
 * guessing which refusal it was.
 */
export function compactErrorNotice(error: unknown): Exclude<CompactNotice, 'compacted'> {
  const row = (error && typeof error === 'object' ? error : {}) as {
    code?: unknown;
    status?: unknown;
  };
  const code = typeof row.code === 'string' ? row.code : '';
  const status = typeof row.status === 'number' ? row.status : 0;
  if (code === 'compact_running') return 'compactRunning';
  if (code === 'turn_running') return 'turnRunning';
  if (code === 'nothing_to_compact') return 'nothing';
  if (code === 'compact_unsupported') return 'acp';
  if (status === 400) return 'nothing';
  if (status === 501) return 'acp';
  return 'failed';
}

export interface CompactNoticeEvent {
  notice: CompactNotice;
  key: string;
  params: Record<string, string | number>;
  level: 'info' | 'error';
}

export type CompactNotify = (event: CompactNoticeEvent) => void;

/* ------------------------------------------------------------------- driver */

export interface CompactDeps {
  /** The raw draft the composer received. */
  text: string;
  /** The open session, or `null` when none is selected. */
  sessionId: string | null;
  /** `turnIsRunning({ pendingTurn, sending, status })` — the same input as `/stop`. */
  running: boolean;
  /** `/api/info.capabilities` carries `context.compact` (an older daemon does not). */
  supported: boolean;
  /** `POST …/compact`; must reject with the typed error (code/status) on refusal. */
  compact: (sessionId: string, keep: number) => Promise<CompactResult>;
  /** One info/error line per outcome (the caller resolves the i18n key). */
  notify: CompactNotify;
  /**
   * Read the session snapshot again after a success (API §24.4) so the divider
   * and the session row reflect the new floor. A failure here must not turn a
   * successful compaction into an error.
   */
  refresh?: (result: CompactResult) => void | Promise<void>;
}

export type CompactOutcome =
  | { kind: 'not-command' }
  | { kind: 'bad-arg' }
  | { kind: 'no-session' }
  | { kind: 'turn-running' }
  | { kind: 'unsupported' }
  | { kind: 'compacted'; result: CompactResult }
  | { kind: 'compact-running' }
  | { kind: 'nothing' }
  | { kind: 'acp' }
  | { kind: 'failed' };

/** Refusal notice → the outcome the caller compares against. */
const NOTICE_OUTCOME: Record<
  Exclude<CompactNotice, 'compacted'>,
  Exclude<CompactOutcome['kind'], 'compacted' | 'not-command'>
> = {
  turnRunning: 'turn-running',
  unsupported: 'unsupported',
  compactRunning: 'compact-running',
  nothing: 'nothing',
  acp: 'acp',
  badArg: 'bad-arg',
  noSession: 'no-session',
  failed: 'failed',
};

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error ?? '');
}

/**
 * Run one `/compact`. **Never** calls `sendPrompt`: the composer's submit path
 * checks `isCompactCommand` before `canSend`, so a closed `/` menu (Esc) followed
 * by Enter can no longer turn this command into a prompt either.
 *
 * Order matters: a bad argument is answered before any state check (the user
 * must be able to fix the typo even while offline), and a running turn is
 * answered before the request so the daemon never sees a `409 turn_running`
 * the client could have predicted.
 */
export async function runCompactCommand(deps: CompactDeps): Promise<CompactOutcome> {
  const parsed = parseCompactCommand(deps.text);
  if (parsed.kind === 'none') return { kind: 'not-command' };
  if (parsed.kind === 'invalid') {
    deps.notify({
      notice: 'badArg',
      key: COMPACT_NOTICE_KEYS.badArg,
      params: { arg: parsed.arg },
      level: COMPACT_NOTICE_LEVEL.badArg,
    });
    return { kind: 'bad-arg' };
  }
  if (!deps.sessionId) {
    deps.notify({
      notice: 'noSession',
      key: COMPACT_NOTICE_KEYS.noSession,
      params: {},
      level: COMPACT_NOTICE_LEVEL.noSession,
    });
    return { kind: 'no-session' };
  }
  if (deps.running) {
    deps.notify({
      notice: 'turnRunning',
      key: COMPACT_NOTICE_KEYS.turnRunning,
      params: {},
      level: COMPACT_NOTICE_LEVEL.turnRunning,
    });
    return { kind: 'turn-running' };
  }
  if (!deps.supported) {
    deps.notify({
      notice: 'unsupported',
      key: COMPACT_NOTICE_KEYS.unsupported,
      params: {},
      level: COMPACT_NOTICE_LEVEL.unsupported,
    });
    return { kind: 'unsupported' };
  }
  let result: CompactResult;
  try {
    result = await deps.compact(deps.sessionId, parsed.keep ?? COMPACT_KEEP_DEFAULT);
  } catch (error) {
    const notice = compactErrorNotice(error);
    deps.notify({
      notice,
      key: COMPACT_NOTICE_KEYS[notice],
      params: notice === 'failed' ? { message: messageOf(error) } : {},
      level: COMPACT_NOTICE_LEVEL[notice],
    });
    return { kind: NOTICE_OUTCOME[notice] };
  }
  deps.notify({
    notice: 'compacted',
    key: COMPACT_NOTICE_KEYS.compacted,
    params: { n: result.dropped_messages, m: result.summary_chars },
    level: COMPACT_NOTICE_LEVEL.compacted,
  });
  if (deps.refresh) {
    try {
      await deps.refresh(result);
    } catch {
      // The compaction already happened and is already reported: a stale
      // snapshot recovers on the next event / reopen, never as an error toast.
    }
  }
  return { kind: 'compacted', result };
}

/* ----------------------------------------------------------- row merge */

/**
 * Keep a known `compaction` when the incoming row omits it.
 *
 * `GET …/snapshot` (and the protocol's `session.updated` frame) ship the
 * session row **without** `compaction`; the list/detail views carry it. A
 * snapshot refresh must not erase what the row already knew, or `/compact`
 * would silently lose its divider the moment it is "refreshed".
 */
export function preserveCompaction<T extends object>(next: T, previous?: T | null): T {
  const nextCompaction = (next as { compaction?: unknown }).compaction;
  const previousCompaction = (previous as { compaction?: unknown } | null | undefined)?.compaction;
  if (nextCompaction || !previousCompaction) return next;
  return { ...next, compaction: previousCompaction } as T;
}

/* ----------------------------------------------------------------- divider */

/** Structural slice of a rendered transcript block (no `transcript.ts` import). */
export interface CompactAnchorBlock {
  kind: string;
  key: string;
  /** `message` / `system` / `error` blocks. */
  id?: string;
  /** `run` blocks fold several messages. */
  ids?: readonly string[];
}

/**
 * Which block the divider sits **above**: the one that renders `floor` (a run
 * block folds several messages, so it owns the divider when `floor` is inside).
 *
 * `null` ⇒ the floor message is not in the loaded window (or is hidden): draw
 * nothing. The client never invents a position for a message it cannot see.
 */
export function compactionAnchorKey(
  blocks: readonly CompactAnchorBlock[],
  floor: string | null | undefined,
): string | null {
  if (!floor) return null;
  for (const block of blocks) {
    if (block.kind === 'run') {
      if (Array.isArray(block.ids) && block.ids.includes(floor)) return block.key;
      continue;
    }
    if (typeof block.id === 'string' && block.id === floor) return block.key;
  }
  return null;
}

/**
 * The divider copy: with a known folded count it states the number, without one
 * it stays generic. `count` (compaction runs) is never substituted for it.
 */
export function compactionDivider(compaction: SessionCompaction): {
  key: string;
  params: Record<string, number>;
} {
  const dropped = compaction.dropped_messages ?? 0;
  if (dropped > 0) return { key: COMPACT_DIVIDER_KEY, params: { n: dropped } };
  return { key: COMPACT_DIVIDER_PLAIN_KEY, params: {} };
}
