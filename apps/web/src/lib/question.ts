/**
 * 决策卡（`question` 工具）—— 冻结契约 v1 的**唯一实现处**，无 DOM 依赖。
 *
 * 这里放四类东西，全部是纯函数，所以 `scripts/question.test.mjs` 能直接钉住
 * 交互语义，不需要浏览器：
 *
 *   1. 解析：`question.requested` / `question.resolved` / `GET /api/questions` /
 *      `POST /api/questions/{id}` 的四种载荷（容错：字段缺了就当空，不抛）；
 *   2. 队列：按**到达顺序**排队、按 id 去重、`resolved` 后保留一行只读记录、
 *      只展示最早的一条并给出 `1/2` 计数；
 *   3. 键盘：数字键 1–9 选选项、「自己输入」里的 Enter/Shift+Enter/Esc；
 *   4. 草稿状态机：单选点击即提交、多选要确认、自己输入的文本原样 append。
 *
 * 组件（`components/QuestionCard.tsx`）只是这台状态机的壳：每个 DOM 事件都
 * 换成一条 `QuestionDraftEvent`，每个 submit 都走 `effect.answers`。这样「Esc
 * 不提交」「失败保留选择」这类规则不靠肉眼在 JSX 里数，而由 reducer 断言。
 */

import { list, rec, str } from './parse';
import type {
  QuestionBy,
  QuestionEntry,
  QuestionError,
  QuestionItem,
  QuestionOption,
  QuestionReason,
  QuestionRequest,
  QuestionResolution,
} from './types';

/** `GET /api/info.capabilities` 的能力位（契约 §4）。 */
export const QUESTION_CAPABILITY = 'questions';

/**
 * 长连接控制台会看到很多张卡：待答的一张都不能丢（队列就是它们），已答的
 * 只留最近这些行（只读记录，用于回看「我选了哪个」）。
 */
export const MAX_RESOLVED_QUESTIONS = 20;

/** 键盘只覆盖 1–9：第 10 个选项起只能点（契约 §7 没给双位数的写法）。 */
export const KEY_OPTIONS_LIMIT = 9;

/* ------------------------------------------------------------------ parse */

function parseOption(raw: unknown): QuestionOption | null {
  const r = rec(raw);
  const label = str(r.label);
  if (!label) return null;
  return { label, description: str(r.description) };
}

function parseItem(raw: unknown): QuestionItem | null {
  const r = rec(raw);
  const question = str(r.question);
  const options = list(r.options)
    .map(parseOption)
    .filter((option): option is QuestionOption => option !== null);
  // 没有选项、没有题面的题是无从作答的：整题丢掉，而不是画一张空卡。
  if (!question || options.length === 0) return null;
  return {
    question,
    header: str(r.header),
    options,
    multiple: r.multiple === true,
  };
}

/**
 * One `Request` from `question.requested.request` (or a `GET /api/questions` row).
 *
 * Tolerant on purpose: the console must survive a daemon that omits
 * `tool_call_id` / `expires_at` (both are nullable in the contract).
 */
export function parseQuestionRequest(raw: unknown): QuestionRequest | null {
  const r = rec(raw);
  const id = str(r.id);
  if (!id) return null;
  const questions = list(r.questions)
    .map(parseItem)
    .filter((item): item is QuestionItem => item !== null);
  if (questions.length === 0) return null;
  return {
    id,
    session: str(r.session, str(r.session_id)),
    tool_call_id: typeof r.tool_call_id === 'string' ? r.tool_call_id : null,
    created_at: str(r.created_at, new Date().toISOString()),
    expires_at: typeof r.expires_at === 'string' ? r.expires_at : null,
    questions,
  };
}

/** `GET /api/questions` → `{questions: Request[]}`。 */
export function parseQuestionList(raw: unknown): QuestionRequest[] {
  const r = rec(raw);
  return list(r.questions)
    .map(parseQuestionRequest)
    .filter((request): request is QuestionRequest => request !== null);
}

/** `string[][]` or `null` — the only shape the wire (and the UI) accepts. */
export function parseQuestionAnswers(raw: unknown): string[][] | null {
  if (!Array.isArray(raw)) return null;
  const out: string[][] = [];
  for (const row of raw) {
    if (!Array.isArray(row)) return null;
    const answers: string[] = [];
    for (const value of row) {
      if (typeof value !== 'string') return null;
      answers.push(value);
    }
    out.push(answers);
  }
  return out;
}

function parseBy(raw: unknown): QuestionBy {
  const value = str(raw, 'system');
  return value === 'cli' || value === 'web' || value === 'mobile' || value === 'system'
    ? value
    : 'system';
}

function parseReason(raw: unknown): QuestionReason | undefined {
  const value = str(raw);
  return value === 'timeout' ||
    value === 'no_channel' ||
    value === 'aborted' ||
    value === 'restart' ||
    value === 'loop'
    ? value
    : undefined;
}

export interface QuestionResolvedEvent {
  requestId: string;
  answers: string[][];
  by: QuestionBy;
  reason?: QuestionReason;
}

/** `question.resolved` 的 payload（契约 §2）。 */
export function parseQuestionResolved(raw: unknown): QuestionResolvedEvent | null {
  const r = rec(raw);
  const requestId = str(r.request_id);
  if (!requestId) return null;
  return {
    requestId,
    answers: parseQuestionAnswers(r.answers) ?? [],
    by: parseBy(r.by),
    reason: parseReason(r.reason),
  };
}

/**
 * `POST /api/questions/{id}` 的响应（契约 §3）。
 *
 * **服务端返回的 answers 是唯一真相**：先到先得意味着第二次提交拿到的是别人
 * 早先存下的那一份，所以客户端不能拿自己刚发出去的那份去渲染。
 */
export function parseQuestionSubmit(raw: unknown, requestId: string): QuestionResolution | null {
  const r = rec(raw);
  // `{ok:false}` is a refusal; an empty body is not a resolution either.
  if (r.ok === false) return null;
  if (typeof r.status !== 'string' && !Array.isArray(r.answers)) return null;
  // The response echoes the request id; a mismatched id never lands on the card.
  const echoed = str(r.request_id);
  if (echoed && echoed !== requestId) return null;
  const status = str(r.status, 'resolved') === 'expired' ? 'expired' : 'resolved';
  return {
    answers: parseQuestionAnswers(r.answers) ?? [],
    by: parseBy(r.by ?? 'web'),
    status,
    reason: parseReason(r.reason),
  };
}

/** HTTP 结局 → 卡片上可读的失败类别（契约 §3 的三个 code + 网络失败）。 */
export function classifyQuestionError(error: unknown): QuestionError {
  const e = (error ?? {}) as { code?: unknown; status?: unknown; message?: unknown };
  const code = typeof e.code === 'string' ? e.code : '';
  const status = typeof e.status === 'number' ? e.status : 0;
  const message = typeof e.message === 'string' ? e.message : String(error);
  if (code === 'unknown_question' || status === 404) return { code, message, kind: 'unknown' };
  if (code === 'bad_answers' || status === 400) return { code, message, kind: 'bad_answers' };
  // `status === 0` = the request never got an HTTP answer (offline / DNS / timeout).
  if (status === 0) return { code, message, kind: 'network' };
  return { code, message, kind: 'other' };
}

/* ------------------------------------------------------------------ queue */

/** True when the daemon advertises the decision-card capability (contract §4). */
export function hasQuestionCapability(capabilities: unknown): boolean {
  return Array.isArray(capabilities) && capabilities.includes(QUESTION_CAPABILITY);
}

/**
 * Append a request in **arrival order**, de-duplicated by id.
 *
 * A `question.requested` replayed after a reconnect (or a snapshot rebuild that
 * re-reads `GET /api/questions`) must not produce a second card for the same
 * id — and must not move an existing card down the queue either.
 */
export function insertQuestion(list_: QuestionEntry[], request: QuestionRequest): QuestionEntry[] {
  if (list_.some((entry) => entry.request.id === request.id)) return list_;
  return [...list_, { request }];
}

/** Mark one request resolved. Unknown id (never seen) is a no-op, not a new row. */
export function resolveQuestion(
  list_: QuestionEntry[],
  requestId: string,
  resolution: QuestionResolution,
): QuestionEntry[] {
  const index = list_.findIndex((entry) => entry.request.id === requestId);
  if (index < 0) return list_;
  const entry = list_[index]!;
  // Idempotent: the POST response and the `question.resolved` frame both land.
  if (entry.resolution) return list_;
  const next = [...list_];
  next[index] = { ...entry, resolution, submitting: false, error: undefined };
  return pruneQuestions(next);
}

/**
 * `GET /api/questions` merge: the server owns the pending set.
 *
 * Entries we already know keep their identity (drafts, submission state); rows
 * the server no longer returns were answered elsewhere and are dropped — the
 * `question.resolved` frame normally turns them into a read-only row first, so
 * this only loses a card that was already gone on the server.
 */
export function mergePendingQuestions(
  list_: QuestionEntry[],
  requests: QuestionRequest[],
): QuestionEntry[] {
  const byId = new Map(
    list_.filter((entry) => !entry.resolution).map((entry) => [entry.request.id, entry]),
  );
  const pending = requests.map((request) => {
    const existing = byId.get(request.id);
    return existing ? { ...existing, request } : { request };
  });
  const resolved = list_.filter((entry) => entry.resolution);
  return pruneQuestions([...pending, ...resolved]);
}

function pruneQuestions(list_: QuestionEntry[]): QuestionEntry[] {
  const pending = list_.filter((entry) => !entry.resolution);
  const resolved = list_.filter((entry) => entry.resolution).slice(-MAX_RESOLVED_QUESTIONS);
  return pending.length + resolved.length === list_.length ? list_ : [...pending, ...resolved];
}

export function pendingQuestions(list_: QuestionEntry[], session?: string): QuestionEntry[] {
  return list_.filter(
    (entry) => !entry.resolution && (!session || entry.request.session === session),
  );
}

/** The card the user answers now: **the earliest arrival** (契约 §7). */
export function headQuestion(list_: QuestionEntry[], session?: string): QuestionEntry | undefined {
  return pendingQuestions(list_, session)[0];
}

/** 1-based position among the pending queue → the card's `1/2` counter. */
export function questionPosition(
  list_: QuestionEntry[],
  id: string,
  session?: string,
): { index: number; total: number } | null {
  const pending = pendingQuestions(list_, session);
  const index = pending.findIndex((entry) => entry.request.id === id);
  if (index < 0) return null;
  return { index: index + 1, total: pending.length };
}

/**
 * Which card belongs to a rendered tool part.
 *
 * T1293: the part id (`part_…`) and the model call id (`call_…`) are separate
 * namespaces. Match the request's `tool_call_id` against the part's call id
 * (from `tool.call.call_id` / snapshot `tool.call_id`) first; then against the
 * part id itself for old mocks/producers that used one id for both; then the
 * fallback for a daemon that carries no call ids at all.
 *
 * T1294 / OBS-1: call ids are only unique **within a session** (a scripted or
 * local provider can reuse one across sessions). Every match is limited to the
 * part's session, so an old session's read-only card never shadows the new
 * session's pending card.
 */
export function questionForPart(
  list_: QuestionEntry[],
  partId: string,
  session: string | undefined,
  callId?: string | null,
): QuestionEntry | undefined {
  const sameSession = (entry: QuestionEntry): boolean =>
    session === undefined || entry.request.session === session;
  if (callId) {
    const byCallId = list_.find(
      (entry) => sameSession(entry) && entry.request.tool_call_id === callId,
    );
    if (byCallId) return byCallId;
  }
  const exact = list_.find((entry) => sameSession(entry) && entry.request.tool_call_id === partId);
  if (exact) return exact;
  return list_.find(
    (entry) =>
      entry.request.tool_call_id === null && entry.request.session === session && !entry.resolution,
  );
}

/**
 * 内联卡片该怎么渲染 —— ChatView 只认这三档，别的地方不许自己再判断一遍：
 *
 *   - `interactive`：待答，且是队列里**最早**的一条 → 卡片 + 键盘；
 *   - `queued`：待答但不是队头 → **不画卡片**（普通工具行；契约 §7「先展示
 *     最早的一条」），重开入口的计数负责告诉用户后面还有几张；
 *   - `readonly`：已答 / 已过期 → 只读卡片（选中项 + 谁答的 / 已过期）。
 */
export type QuestionCardMode = 'interactive' | 'queued' | 'readonly';

export function questionCardMode(
  entry: QuestionEntry | undefined,
  list_: QuestionEntry[],
  session: string | undefined,
): QuestionCardMode | null {
  if (!entry) return null;
  if (entry.resolution) return 'readonly';
  const head = headQuestion(list_, session ?? entry.request.session);
  return head?.request.id === entry.request.id ? 'interactive' : 'queued';
}

/**
 * 「N 个问题待回答」重开入口的可见性 —— 一个函数决定，组件只按它渲染。
 *
 * 能力位缺席（老 daemon）时**一串相关 UI 都不出现**（契约 §4），tool part 也
 * 只是普通工具行。
 */
export function questionDockView(input: {
  capabilities: unknown;
  sessionId: string | undefined;
  pending: QuestionEntry[];
}): { count: number; headId: string } | null {
  if (!hasQuestionCapability(input.capabilities)) return null;
  const session = input.sessionId;
  if (!session) return null;
  const queue = pendingQuestions(input.pending, session);
  if (queue.length === 0) return null;
  return { count: queue.length, headId: queue[0]!.request.id };
}

/* --------------------------------------------------------------- keyboard */

/**
 * 数字键 1–9 → option index (0-based), `null` for anything else (or a digit
 * past the last option — pressing `5` on a 3-option question must do nothing,
 * not wrap around).
 */
export function optionKeyIndex(key: string, optionCount: number): number | null {
  if (key.length !== 1) return null;
  const code = key.charCodeAt(0);
  if (code < 49 /* '1' */ || code > 57 /* '9' */) return null;
  const index = code - 49;
  return index < optionCount ? index : null;
}

/**
 * 「自己输入」输入框里的按键 —— Enter 提交、Shift+Enter 换行、Esc 收起。
 *
 * 返回 `null` 表示「没消费」：换行与普通字符都交给输入框自己处理。
 */
export function ownInputKeyAction(key: string, shift: boolean): 'submit' | 'close' | null {
  if (key === 'Escape') return 'close';
  if (key === 'Enter' && !shift) return 'submit';
  return null;
}

/**
 * 单题单选 = 点击即提交（契约 §7）；其余（多选题、或多题请求）都要一个确认按钮。
 */
export function pickSubmits(request: QuestionRequest): boolean {
  return request.questions.length === 1 && request.questions[0]?.multiple !== true;
}

/* ----------------------------------------------------------- draft machine */

/** 每题两份草稿：选中的 label、自己输入框里的原文。 */
export interface QuestionDraftState {
  chosen: string[][];
  text: string[];
  /** 展开着「自己输入」的题号，`null` = 都收起。 */
  typing: number | null;
  /** 数字键作用于哪一题（点选项 / 点自己输入会把它移到这题）。 */
  active: number;
  /** Esc 收起（**不提交**）；重开入口清掉它。 */
  collapsed: boolean;
}

export type QuestionEffect = { type: 'submit'; answers: string[][] } | null;

export type QuestionDraftEvent =
  | { type: 'pick'; question: number; label: string }
  | { type: 'own-open'; question: number }
  | { type: 'own-close' }
  | { type: 'text'; question: number; value: string }
  | { type: 'key'; key: string; shift: boolean; typing: boolean }
  | { type: 'confirm' }
  | { type: 'collapse' }
  | { type: 'expand' }
  | { type: 'active'; question: number };

export function initialDraftState(request: QuestionRequest): QuestionDraftState {
  return {
    chosen: request.questions.map(() => []),
    text: request.questions.map(() => ''),
    typing: null,
    active: 0,
    collapsed: false,
  };
}

/**
 * 逐题组装 `answers`（契约 §2）：选中的 label 在前，手打文本原样 append 在后；
 * 空题 = 空数组（服务端据此写 `Unanswered`）。
 */
export function answersFromDraft(request: QuestionRequest, state: QuestionDraftState): string[][] {
  return request.questions.map((_, index) => {
    const chosen = state.chosen[index] ?? [];
    const typed = (state.text[index] ?? '').trim();
    return typed ? [...chosen, typed] : [...chosen];
  });
}

export interface QuestionDraftResult {
  state: QuestionDraftState;
  effect: QuestionEffect;
  /** true = 这个按键 / 点击被状态机消费了（调用方要 `preventDefault`）。 */
  handled: boolean;
}

const noop = (state: QuestionDraftState): QuestionDraftResult => ({
  state,
  effect: null,
  handled: false,
});

/** 有没有任何一处作答（选中的 label 或手打文本）。 */
export function hasDraftAnswer(state: QuestionDraftState): boolean {
  return (
    state.chosen.some((row) => row.length > 0) || state.text.some((text) => text.trim() !== '')
  );
}

/**
 * The card's whole interaction, as one pure reducer.
 *
 * Rules it pins (each one is a test in `scripts/question.test.mjs`):
 *  - 单选点击即提交 —— 但**多题请求**里的单选只记选中，提交走「提交全部」；
 *  - 多选点击只 toggle，不提交（要确认）；
 *  - 自己输入的 Esc 只收起输入框；卡片的 Esc 只收起卡片 —— 两条都**不提交**；
 *  - `Shift+Enter` 是换行，不被当成提交；
 *  - 再次点击已选中的单选行不会重复提交（草稿没变化 ⇒ 不产生 effect）。
 */
export function reduceQuestionDraft(
  state: QuestionDraftState,
  event: QuestionDraftEvent,
  request: QuestionRequest,
  /**
   * `true` while a submit is in flight: 选项已经 `disabled`，键盘也不能再触发
   * 第二次提交（数字键 / Enter 都会被吞掉），但 Esc 仍然只是收起。
   */
  locked = false,
): QuestionDraftResult {
  // 收起 = 看不见的卡片不许被键盘操作（否则数字键会在用户看不见的地方作答）。
  if (state.collapsed && event.type !== 'expand') return noop(state);
  if (locked && event.type !== 'key') return noop(state);
  if (locked && event.type === 'key' && event.key !== 'Escape') return noop(state);
  switch (event.type) {
    case 'key': {
      // 输入框里：只认 Esc / Enter，数字是正文（绝不能被抢去选选项）。
      if (event.typing) {
        const action = ownInputKeyAction(event.key, event.shift);
        if (action === 'close') {
          return { state: { ...state, typing: null }, effect: null, handled: true };
        }
        if (action === 'submit') {
          // 空草稿上的 Enter 不提交：一按 Enter 就把「未回答」发出去，等于
          // 把用户刚打开自己输入的意图吃掉。收起输入框即可。
          if (!hasDraftAnswer(state)) {
            return { state: { ...state, typing: null }, effect: null, handled: true };
          }
          return {
            state,
            effect: { type: 'submit', answers: answersFromDraft(request, state) },
            handled: true,
          };
        }
        return noop(state);
      }
      if (event.key === 'Escape') {
        return { state: { ...state, collapsed: true }, effect: null, handled: true };
      }
      const item = request.questions[state.active];
      if (!item) return noop(state);
      const option = optionKeyIndex(event.key, item.options.length);
      if (option === null) return noop(state);
      const label = item.options[option]!.label;
      return reduceQuestionDraft(state, { type: 'pick', question: state.active, label }, request);
    }

    case 'pick': {
      const item = request.questions[event.question];
      if (!item) return noop(state);
      const current = state.chosen[event.question] ?? [];
      let next: string[];
      if (item.multiple) {
        next = current.includes(event.label)
          ? current.filter((label) => label !== event.label)
          : [...current, event.label];
      } else {
        next = [event.label];
      }
      const changed = next.length !== current.length || next.some((l, i) => l !== current[i]);
      // 同一行再点一次：草稿没变，就别再发一次提交（单选点击即提交会重复）。
      if (!changed && !item.multiple && pickSubmits(request)) {
        return { state, effect: null, handled: true };
      }
      const draft: QuestionDraftState = {
        ...state,
        chosen: state.chosen.map((row, index) => (index === event.question ? next : row)),
        active: event.question,
      };
      if (pickSubmits(request)) {
        return {
          state: draft,
          effect: { type: 'submit', answers: answersFromDraft(request, draft) },
          handled: true,
        };
      }
      return { state: draft, effect: null, handled: true };
    }

    case 'own-open':
      return {
        state: { ...state, typing: event.question, active: event.question },
        effect: null,
        handled: true,
      };

    case 'own-close':
      return { state: { ...state, typing: null }, effect: null, handled: true };

    case 'text':
      return {
        state: {
          ...state,
          text: state.text.map((value, index) => (index === event.question ? event.value : value)),
        },
        effect: null,
        handled: true,
      };

    case 'confirm':
      return {
        state,
        effect: { type: 'submit', answers: answersFromDraft(request, state) },
        handled: true,
      };

    case 'collapse':
      return { state: { ...state, collapsed: true }, effect: null, handled: true };

    case 'expand':
      return { state: { ...state, collapsed: false }, effect: null, handled: true };

    case 'active':
      return { state: { ...state, active: event.question }, effect: null, handled: true };
  }
}
