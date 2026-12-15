/**
 * `prompt()` 的等待口径：**多久算超时、怎么算跑完**。
 *
 * 这一段以前散在两端各自的 transport 里（`apps/mobile/src/creation/transport.ts`
 * 的 `waitForTurn`），于是有两条判据被写成同一条：
 *
 *   - **老 daemon 的 prompt 响应没有 `message_id`**（当前 adapter 会拒答
 *     `prompt must return a message_id`，但历史版本 / 别的 agent 实现会）。
 *   - 那时只剩「见过 `running`」一个判据，而**极快回合**会在两次轮询之间
 *     start→finish，永远见不到 `running`：白等 15 分钟才报错。
 *
 * 现在的分层（T820）：
 *
 * | prompt 响应 | 超时 | 「跑完了」的判据 |
 * | --- | --- | --- |
 * | 有 `message_id` | 1800 s（daemon 自己的单回合上限 §5.3） | 该 message 之后出现 assistant 文本 |
 * | 没有 `message_id` | **120 s 短兜底** | assistant 文本条数 > 发 prompt 之前（`baseline`） |
 *
 * 短兜底不是「猜」，是把「没有 id 就分不清未开始 / 已结束」的这个不确定性
 * **限时**：极快回合靠条数增长（不用等 running），真卡住 120 s 报错并带上
 * `no_message_id` 这个可读诊断，而不是拖到 15 分钟。
 *
 * 纯函数 + 注入的 `snapshot / abort / now / sleep`：不联网、不读全局时钟。
 */

const LONG_TIMEOUT_MS = 1_800_000;
const SHORT_FALLBACK_MS = 120_000;
const DEFAULT_POLL_MS = 500;

/** §5.3: the daemon's own per-turn wall-clock ceiling (1800 s). */
export const TURN_TIMEOUT_MS = LONG_TIMEOUT_MS;
/** What an old daemon gets when its prompt response carries no `message_id`. */
export const TURN_TIMEOUT_FALLBACK_MS = SHORT_FALLBACK_MS;
export const TURN_POLL_MS = DEFAULT_POLL_MS;

/** `no_message_id` = the daemon did not tell us which user message to wait on. */
export type TurnWaitDiagnostic = 'no_message_id';

/** How a turn that started and finished between two polls is recognised. */
export type TurnFastTurnSignal = 'replied_after_message_id' | 'assistant_message_count';

export interface TurnWaitPlan {
  timeoutMs: number;
  diagnostic: TurnWaitDiagnostic | null;
  fastTurn: TurnFastTurnSignal;
}

export interface TurnWaitPlanInput {
  /** `message_id` from the prompt response; `''` / `null` / missing means none. */
  messageId?: string | null;
  turnTimeoutMs?: number;
  fallbackTimeoutMs?: number;
}

/** The ceiling and the fast-turn signal for one prompt. */
export function planTurnWait(input: TurnWaitPlanInput = {}): TurnWaitPlan {
  const messageId = typeof input.messageId === 'string' ? input.messageId.trim() : '';
  const long = positive(input.turnTimeoutMs, LONG_TIMEOUT_MS);
  if (messageId) {
    return { timeoutMs: long, diagnostic: null, fastTurn: 'replied_after_message_id' };
  }
  return {
    // A caller-configured ceiling below the fallback still wins: never wait longer
    // than the caller allowed.
    timeoutMs: Math.min(positive(input.fallbackTimeoutMs, SHORT_FALLBACK_MS), long),
    diagnostic: 'no_message_id',
    fastTurn: 'assistant_message_count',
  };
}

export interface TurnWaitInput extends TurnWaitPlanInput {
  /** Assistant text messages already in the session **before** the prompt was sent. */
  baseline?: number;
  /**
   * User message ids already present in the pre-prompt snapshot (T883).
   *
   * When present, a no-`message_id` daemon only counts an assistant reply that
   * arrives **after** a user message the baseline had never seen. A dirty read
   * that misses one assistant message therefore cannot make the old count look
   * like this turn's reply.
   */
  baselineUserIds?: readonly string[];
  /** One `GET /api/sessions/{id}/snapshot`. A throw is a failed poll, not a finish. */
  snapshot: () => Promise<unknown>;
  /** Abort the turn when the ceiling is hit (`POST /abort`). */
  abort: () => Promise<unknown>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  pollMs?: number;
}

export interface TurnWaitResult {
  polls: number;
  timeoutMs: number;
  diagnostic: TurnWaitDiagnostic | null;
}

/**
 * Poll until the turn that was just queued is over, then return.
 *
 * Never resolves early: an idle snapshot alone is not "finished" while the turn
 * may still be waiting to start (see `turnEnded`).
 */
export async function waitForTurnEnd(input: TurnWaitInput): Promise<TurnWaitResult> {
  const plan = planTurnWait(input);
  const pollMs = positive(input.pollMs, DEFAULT_POLL_MS);
  // `Infinity` = "no baseline could be read": only the `running` status may end
  // the turn (`count > Infinity` is never true). A missing / NaN baseline is 0.
  const baseline =
    typeof input.baseline === 'number' && !Number.isNaN(input.baseline) ? input.baseline : 0;
  const deadline = input.now() + plan.timeoutMs;
  let polls = 0;
  let seenRunning = false;

  for (;;) {
    let snapshot: Record<string, unknown> | null = null;
    polls += 1;
    try {
      const raw = await input.snapshot();
      snapshot = isRecord(raw) ? raw : null;
    } catch {
      // A transient snapshot failure is not a finished turn.
    }

    if (snapshot) {
      if (statusOf(snapshot) === 'running') seenRunning = true;
      if (
        turnEnded({
          snapshot,
          messageId: input.messageId,
          baseline,
          baselineUserIds: input.baselineUserIds,
          seenRunning,
        })
      ) {
        return { polls, timeoutMs: plan.timeoutMs, diagnostic: plan.diagnostic };
      }
    }

    if (input.now() >= deadline) {
      try {
        await input.abort();
      } catch {
        // The ceiling is the point: a failing abort must not hide the timeout.
      }
      throw turnTimeoutError(plan);
    }
    await input.sleep(pollMs);
  }
}

export interface TurnEndedInput {
  snapshot: unknown;
  messageId?: string | null;
  /** Assistant text messages seen before the prompt. */
  baseline?: number;
  /** User message ids seen in the pre-prompt snapshot (T883). */
  baselineUserIds?: readonly string[];
  /** The session has been observed `running` at least once. */
  seenRunning: boolean;
}

/**
 * Is the turn over?
 *
 * - still `running` → no;
 * - was seen `running` and is not any more → yes;
 * - has a `message_id` → an assistant text after that message means yes;
 * - no `message_id` (old daemon) → one more assistant text than the baseline
 *   means yes. That is what saves a fast turn from the 15 minute wait.
 */
export function turnEnded(input: TurnEndedInput): boolean {
  const snapshot = isRecord(input.snapshot) ? input.snapshot : {};
  if (statusOf(snapshot) === 'running') return false;
  if (input.seenRunning) return true;
  const messageId = typeof input.messageId === 'string' ? input.messageId : '';
  if (messageId) return repliedAfter(snapshot, messageId);
  const baseline =
    typeof input.baseline === 'number' && !Number.isNaN(input.baseline) ? input.baseline : 0;
  if (countAssistantText(snapshot) <= baseline) return false;
  const seenUserIds = Array.isArray(input.baselineUserIds) ? input.baselineUserIds : [];
  if (seenUserIds.length === 0) {
    // No usable pre-prompt anchor (empty / synthetic snapshot): keep the legacy
    // count signal. This is the compatibility branch only.
    return true;
  }
  const seen = new Set(seenUserIds.map((id) => String(id)));
  const messages = isRecord(snapshot) ? snapshot.messages : undefined;
  if (!Array.isArray(messages)) return false;
  const rows = messages.map((message) => (isRecord(message) ? message : {}));
  let anchor = -1;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row.role !== 'user') continue;
    const id = String(row.id ?? '');
    if (id && !seen.has(id)) {
      anchor = index;
      break;
    }
  }
  if (anchor < 0) return false;
  return rows.slice(anchor + 1).some((row) => hasAssistantText(row));
}

/** Assistant messages that carry non-blank text (tool-only rows do not count). */
export function countAssistantText(snapshot: unknown): number {
  const messages = isRecord(snapshot) ? snapshot.messages : undefined;
  if (!Array.isArray(messages)) return 0;
  let count = 0;
  for (const message of messages) {
    if (hasAssistantText(message)) count += 1;
  }
  return count;
}

/**
 * Did an assistant message with text land *after* the prompt we sent?
 *
 * `false` when the snapshot predates the turn (no such user message yet): that is
 * "not started", which must not be mistaken for "finished".
 */
export function repliedAfter(snapshot: unknown, messageId: string): boolean {
  if (!messageId) return false;
  const messages = isRecord(snapshot) ? snapshot.messages : undefined;
  if (!Array.isArray(messages)) return false;
  const rows = messages.map((message) => (isRecord(message) ? message : {}));
  const at = rows.findIndex((row) => String(row.id ?? '') === messageId);
  if (at < 0) return false;
  return rows.slice(at + 1).some((row) => hasAssistantText(row));
}

function hasAssistantText(message: unknown): boolean {
  if (!isRecord(message) || message.role !== 'assistant') return false;
  const parts = message.parts;
  if (!Array.isArray(parts)) return false;
  return parts.some((part) => {
    const entry = isRecord(part) ? part : {};
    return entry.type === 'text' && typeof entry.text === 'string' && entry.text.trim() !== '';
  });
}

function statusOf(snapshot: Record<string, unknown>): string {
  const session = isRecord(snapshot.session) ? snapshot.session : {};
  return String(session.status ?? '');
}

function turnTimeoutError(plan: TurnWaitPlan): Error {
  const seconds = Math.round(plan.timeoutMs / 1000);
  const message =
    plan.diagnostic === 'no_message_id'
      ? `turn did not finish within ${plan.timeoutMs} ms (no_message_id: the prompt response carried no message id, so only the ${seconds} s running-status fallback could end this turn)`
      : `turn did not finish within ${plan.timeoutMs} ms`;
  const error = new Error(message);
  (error as Error & { code?: string }).code = plan.diagnostic ?? 'turn_timeout';
  return error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positive(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}
