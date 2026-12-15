/**
 * 决策卡（`question` 工具）—— 契约 §40 的手机端**唯一实现处**，无 React / 无网络。
 *
 * 这里放五类东西，全部是纯函数，所以 `scripts/questions.test.mjs` 能直接钉住
 * 交互语义，不需要模拟器：
 *
 *   1. 解析：`question.requested` / `question.resolved` / `GET /api/questions` /
 *      `POST /api/questions/{id}` 的四种载荷（字段缺了就当空，不抛）；
 *   2. 队列：按**到达顺序**排队、按 id 去重、`resolved` 后保留一行只读记录、
 *      只展示最早的一条并给出 `1/2` 计数；
 *   3. 草稿状态机：单选点击即提交、多选要确认、自己输入的文本原样 append；
 *      Esc / 收起**不提交**（契约 §40.8）；
 *   4. 只读态：选中项 + 「已回答」/「已在其它设备回答」/「已过期」的文案；
 *   5. 挂载位置：某个 tool part 对应哪张卡、卡片在 FlatList 的哪一行（吸底条
 *      点一下要滚过去）。
 *
 * 与权限（`store/permission.ts`）是**两条独立的语义**：审批是拦路操作，决策卡
 * 只是「这一轮在等你选一个」，不共用队列、不共用文案、不共用能力位。
 *
 * 组件 `components/QuestionCard.tsx` 只是这台状态机的壳：每个手势 / 按键都换成
 * 一条 `QuestionDraftEvent`，每个 submit 都走 `answersFromDraft`。这样「多选要
 * 确认」「失败保留选择」这类规则不靠肉眼在 JSX 里数，而由 reducer 断言。
 */

import { t } from '../i18n';

/** `GET /api/info.capabilities` 的能力位（契约 §40.7）。 */
export const QUESTION_CAPABILITY = 'questions';

/**
 * 所有可点区域的最小边（契约要求 ≥44pt）。选项行、「自己输入」、确认 / 重试、
 * 吸底条、收起行都用这一个常量；组件源码由 `questions.test.mjs` 钉住。
 */
export const QUESTION_HIT_SIZE = 44;

/** 已答的只留最近这些行（只读回看用），待答的一张都不能丢。 */
export const MAX_RESOLVED_QUESTIONS = 20;

/* ------------------------------------------------------------------ types */

export interface QuestionOption {
  label: string;
  description: string;
}

export interface QuestionItem {
  question: string;
  header: string;
  options: QuestionOption[];
  multiple: boolean;
}

export type QuestionBy = 'cli' | 'web' | 'mobile' | 'system';

export type QuestionReason = 'timeout' | 'no_channel' | 'aborted' | 'restart' | 'loop';

/** 契约 §40.2 的 `Request`。 */
export interface QuestionRequest {
  id: string;
  session: string;
  tool_call_id: string | null;
  created_at: string;
  expires_at: string | null;
  questions: QuestionItem[];
}

/** `question.resolved` / `POST` 响应落到卡片上的答案（`answers` 是唯一真相）。 */
export interface QuestionResolution {
  answers: string[][];
  by: QuestionBy;
  status: 'resolved' | 'expired';
  reason?: QuestionReason;
}

/** HTTP 结局 → 卡片上可读的失败类别（契约 §40.4 的三个 code + 网络失败）。 */
export interface QuestionFailure {
  kind: 'unknown' | 'bad_answers' | 'network' | 'other';
  code: string;
  message: string;
}

/** 队列里的一行：一张卡 + 它的提交 / 失败状态。 */
export interface QuestionEntry {
  request: QuestionRequest;
  resolution?: QuestionResolution;
  submitting?: boolean;
  error?: QuestionFailure;
}

/* ------------------------------------------------------------------ parse */

function rec(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function parseOption(raw: unknown): QuestionOption | null {
  const item = rec(raw);
  const label = str(item.label);
  if (!label) return null;
  return { label, description: str(item.description) };
}

function parseItem(raw: unknown): QuestionItem | null {
  const item = rec(raw);
  const question = str(item.question);
  const options = list(item.options)
    .map(parseOption)
    .filter((option): option is QuestionOption => option !== null);
  // 没有题面、没有选项的题无从作答：整题丢掉，而不是画一张空卡。
  if (!question || options.length === 0) return null;
  return {
    question,
    header: str(item.header),
    options,
    multiple: item.multiple === true,
  };
}

/**
 * One `Request` from `question.requested.request` or a `GET /api/questions` row.
 *
 * 容错：`tool_call_id` / `expires_at` 在契约里可为 null，老 daemon 也可能整个
 * 不带；缺了就是 null，绝不因此把卡丢掉。
 */
export function parseQuestionRequest(raw: unknown): QuestionRequest | null {
  const value = rec(raw);
  const id = str(value.id);
  if (!id) return null;
  const questions = list(value.questions)
    .map(parseItem)
    .filter((item): item is QuestionItem => item !== null);
  if (questions.length === 0) return null;
  return {
    id,
    session: str(value.session, str(value.session_id)),
    tool_call_id: typeof value.tool_call_id === 'string' ? value.tool_call_id : null,
    created_at: str(value.created_at, new Date().toISOString()),
    expires_at: typeof value.expires_at === 'string' ? value.expires_at : null,
    questions,
  };
}

/** `GET /api/questions?session=` → `{questions: Request[]}`。 */
export function parseQuestionList(raw: unknown): QuestionRequest[] {
  const value = rec(raw);
  return list(value.questions)
    .map(parseQuestionRequest)
    .filter((request): request is QuestionRequest => request !== null);
}

/** `string[][]` 是 wire 与 UI 唯一接受的答案形状；其余一律 null。 */
export function parseQuestionAnswers(raw: unknown): string[][] | null {
  if (!Array.isArray(raw)) return null;
  const out: string[][] = [];
  for (const row of raw) {
    if (!Array.isArray(row)) return null;
    const answers: string[] = [];
    for (const cell of row) {
      if (typeof cell !== 'string') return null;
      answers.push(cell);
    }
    out.push(answers);
  }
  return out;
}

function parseBy(raw: unknown, fallback: QuestionBy): QuestionBy {
  const value = str(raw);
  return value === 'cli' || value === 'web' || value === 'mobile' || value === 'system'
    ? value
    : fallback;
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

/** `question.resolved` 的 payload（契约 §40.3）。 */
export function parseQuestionResolved(raw: unknown): QuestionResolvedEvent | null {
  const value = rec(raw);
  const requestId = str(value.request_id);
  if (!requestId) return null;
  return {
    requestId,
    answers: parseQuestionAnswers(value.answers) ?? [],
    by: parseBy(value.by, 'system'),
    reason: parseReason(value.reason),
  };
}

/**
 * `POST /api/questions/{id}` 的响应（契约 §40.4）。
 *
 * **服务端返回的 answers 是唯一真相**：先到先得意味着第二次提交拿到的是别人
 * 早先存下的那一份，客户端绝不能拿自己刚发出去的答案去渲染。
 */
export function parseQuestionSubmit(raw: unknown, requestId: string): QuestionResolution | null {
  const value = rec(raw);
  if (value.ok === false) return null;
  if (typeof value.status !== 'string' && !Array.isArray(value.answers)) return null;
  const echoed = str(value.request_id);
  if (echoed && echoed !== requestId) return null;
  const status = str(value.status, 'resolved') === 'expired' ? 'expired' : 'resolved';
  return {
    answers: parseQuestionAnswers(value.answers) ?? [],
    by: parseBy(value.by, 'mobile'),
    status,
    reason: parseReason(value.reason),
  };
}

/** HTTP 结局 → 可读的失败类别（404 unknown_question / 400 bad_answers / 网络）。 */
export function classifyQuestionError(error: unknown): QuestionFailure {
  const value = rec(error);
  const code = str(value.code);
  const status = typeof value.status === 'number' ? value.status : 0;
  const message = typeof value.message === 'string' ? value.message : String(error);
  if (code === 'unknown_question' || status === 404) return { kind: 'unknown', code, message };
  if (code === 'bad_answers' || status === 400) return { kind: 'bad_answers', code, message };
  // status 0 = 请求根本没拿到 HTTP 回答（离线 / DNS / 超时）。
  if (status === 0) return { kind: 'network', code, message };
  return { kind: 'other', code, message };
}

/* ------------------------------------------------------------------ queue */

/** 老 daemon（能力位缺席）⇒ 一整套决策卡 UI 都不渲染（契约 §40.9）。 */
export function hasQuestionCapability(capabilities: unknown): boolean {
  return Array.isArray(capabilities) && capabilities.includes(QUESTION_CAPABILITY);
}

/** 按到达顺序 append，按 id 去重：重连重放不能让同一张卡出现两次或挪位。 */
export function insertQuestion(
  entries: QuestionEntry[],
  request: QuestionRequest,
): QuestionEntry[] {
  if (entries.some((entry) => entry.request.id === request.id)) return entries;
  return [...entries, { request }];
}

/** 把一张卡标成已答。未知 id 是 no-op（不是新行）。 */
export function resolveQuestion(
  entries: QuestionEntry[],
  requestId: string,
  resolution: QuestionResolution,
): QuestionEntry[] {
  const index = entries.findIndex((entry) => entry.request.id === requestId);
  if (index < 0) return entries;
  const entry = entries[index]!;
  // 幂等：POST 响应与 `question.resolved` 帧都会到，第二次不能再改。
  if (entry.resolution) return entries;
  const next = [...entries];
  next[index] = { ...entry, resolution, submitting: false, error: undefined };
  return pruneQuestions(next);
}

function pruneQuestions(entries: QuestionEntry[]): QuestionEntry[] {
  const pending = entries.filter((entry) => !entry.resolution);
  const resolved = entries.filter((entry) => entry.resolution).slice(-MAX_RESOLVED_QUESTIONS);
  return pending.length + resolved.length === entries.length ? entries : [...pending, ...resolved];
}

/**
 * `GET /api/questions` 合并：待答集合以服务端为准。
 *
 * 已认识的条目保留身份（草稿 / 提交状态在组件里），服务端不再返回的待答卡
 * 直接丢掉 —— 正常路径上 `question.resolved` 先进来把它变成只读行，这里只兜
 * 「服务端已经没有了」的那一张。
 */
export function mergePendingQuestions(
  entries: QuestionEntry[],
  requests: QuestionRequest[],
): QuestionEntry[] {
  const byId = new Map(
    entries.filter((entry) => !entry.resolution).map((entry) => [entry.request.id, entry]),
  );
  const pending = requests.map((request) => {
    const existing = byId.get(request.id);
    return existing ? { ...existing, request } : { request };
  });
  const resolved = entries.filter((entry) => entry.resolution);
  return pruneQuestions([...pending, ...resolved]);
}

export function pendingQuestions(entries: QuestionEntry[], session?: string): QuestionEntry[] {
  return entries.filter(
    (entry) => !entry.resolution && (!session || entry.request.session === session),
  );
}

/** 现在要答的那张卡：**最早到达**的一条（契约 §40.8）。 */
export function headQuestion(
  entries: QuestionEntry[],
  session?: string,
): QuestionEntry | undefined {
  return pendingQuestions(entries, session)[0];
}

/** 待答队列里的 1-based 位置 → 卡片上的 `1/2`。 */
export function questionPosition(
  entries: QuestionEntry[],
  id: string,
  session?: string,
): { index: number; total: number } | null {
  const pending = pendingQuestions(entries, session);
  const index = pending.findIndex((entry) => entry.request.id === id);
  if (index < 0) return null;
  return { index: index + 1, total: pending.length };
}

/**
 * T1293: the model tool-call id of a tool part (`call_…`).
 *
 * Two shapes reach the phone: the live `tool.call` event patches `call_id`
 * onto the row (reducer), while a snapshot / `part.updated` part carries the
 * tool object with `tool.call_id`. Returns `null` for old producers that only
 * know the part id.
 */
export function partCallId(part: unknown): string | null {
  const value = rec(part);
  const direct = str(value.call_id).trim();
  if (direct) return direct;
  const tool = rec(value.tool);
  const nested = rec(tool.call);
  const id = str(
    tool.call_id,
    str(tool.tool_call_id, str(nested.call_id, str(nested.id, ''))),
  ).trim();
  if (id) return id;
  const top = str(value.tool_call_id).trim();
  return top || null;
}

/**
 * 某个 tool part 对应哪张卡。
 *
 * T1293：part id（`part_…`）与模型 call id（`call_…`）是两个命名空间。
 * 先按请求的 `tool_call_id === callId` 精确匹配（来自 `tool.call.call_id` 或
 * 快照的 `tool.call_id`）；再看 `tool_call_id === partId`（旧 mock / 老生产者
 * 把两个 id 当一个用）；最后兜底老 daemon 不带 call id 的情况 —— 同会话里所有
 * 没有 call id 的卡按到达顺序分配。兜底只认待答卡：已答卡的只读态没有可关联的
 * part 时退回普通工具行更安全。
 *
 * T1294 / OBS-1：call id 只在**同一会话内**唯一（脚本 / 本地 provider 可以跨会话
 * 复用），所以每一档匹配都限定在 part 的会话内 —— 否则旧会话的只读已答卡会顶掉
 * 新会话的待答卡。
 */
export function questionForPart(
  entries: QuestionEntry[],
  partId: string,
  session: string | undefined,
  callId?: string | null,
): QuestionEntry | undefined {
  const sameSession = (entry: QuestionEntry): boolean =>
    session === undefined || entry.request.session === session;
  if (callId) {
    const byCallId = entries.find(
      (entry) => sameSession(entry) && entry.request.tool_call_id === callId,
    );
    if (byCallId) return byCallId;
  }
  const exact = entries.find(
    (entry) => sameSession(entry) && entry.request.tool_call_id === partId,
  );
  if (exact) return exact;
  return entries.find(
    (entry) =>
      entry.request.tool_call_id === null && entry.request.session === session && !entry.resolution,
  );
}

/**
 * 内联卡片该怎么渲染 —— 只认这三档，别处不许自己再判断一遍：
 *
 *   - `interactive`：待答且是队头 → 卡片；
 *   - `queued`：待答但不是队头 → **不画卡片**（普通工具行，契约 §40.8）；
 *   - `readonly`：已答 / 已过期 → 只读卡片（选中项 + 谁答的 / 已过期）。
 */
export type QuestionCardMode = 'interactive' | 'queued' | 'readonly';

export function questionCardMode(
  entry: QuestionEntry | undefined,
  entries: QuestionEntry[],
  session: string | undefined,
): QuestionCardMode | null {
  if (!entry) return null;
  if (entry.resolution) return 'readonly';
  const head = headQuestion(entries, session ?? entry.request.session);
  return head?.request.id === entry.request.id ? 'interactive' : 'queued';
}

/**
 * 吸底条「N 个问题待回答」的可见性 —— 一个函数决定，组件只按它渲染。
 *
 * 能力位缺席 / 没有打开会话 / 没有待答 ⇒ `null`（整条不出现）。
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

/**
 * 吸底条 / 自己去输入框聚焦时要滚到的那一行（FlatList 的 index）。
 *
 * `indexOfPart` 由屏幕层提供（message block 的所有 part + run block 的 partIds
 * 都登记进同一张表）。先按卡的 `tool_call_id` 找；没有 call id 时找会话里第一个
 * `question` 工具 part。找不到返回 `null`（卡片可能在还没加载的历史页里）。
 */
export function questionRowIndex(
  entry: QuestionEntry,
  indexOfPart: (partId: string) => number | undefined,
  questionPartIds: string[],
  indexOfCall: (callId: string) => number | undefined = () => undefined,
): number | null {
  const callId = entry.request.tool_call_id;
  if (callId) {
    // T1293: real shape — the card names `call_…`, the FlatList rows are keyed
    // by `part_…`. The caller supplies the call-id → row map; the old
    // `partId === callId` lookup stays as the compatibility path.
    const viaCall = indexOfCall(callId);
    if (viaCall !== undefined) return viaCall;
    const index = indexOfPart(callId);
    return index === undefined ? null : index;
  }
  for (const partId of questionPartIds) {
    const index = indexOfPart(partId);
    if (index !== undefined) return index;
  }
  return null;
}

/* ------------------------------------------------------------------ 只读态 */

export interface QuestionResolutionView {
  /** `已过期` / `已回答` / `已在其它设备回答（CLI）`. */
  text: string;
  tone: 'expired' | 'own' | 'other';
  /** 原因单独一行（状态字仍是「已过期」）。 */
  detail: string | null;
}

/** 过期、别人答了、自己答了是**三件事**，卡片上必须分得清。 */
export function questionResolutionView(entry: QuestionEntry): QuestionResolutionView {
  const resolution = entry.resolution!;
  if (
    resolution.status === 'expired' ||
    resolution.reason === 'timeout' ||
    resolution.reason === 'restart'
  ) {
    return {
      text: t('question.expired'),
      tone: 'expired',
      detail: resolution.reason ? questionReasonText(resolution.reason) : null,
    };
  }
  if (resolution.by === 'mobile') {
    return { text: t('question.answered'), tone: 'own', detail: null };
  }
  return {
    text: t('question.answeredBy', { by: questionByText(resolution.by) }),
    tone: 'other',
    detail: resolution.reason ? questionReasonText(resolution.reason) : null,
  };
}

export function questionByText(by: QuestionBy): string {
  switch (by) {
    case 'cli':
      return t('question.by.cli');
    case 'web':
      return t('question.by.web');
    case 'mobile':
      return t('question.by.mobile');
    default:
      return t('question.by.system');
  }
}

export function questionReasonText(reason: QuestionReason): string {
  switch (reason) {
    case 'timeout':
      return t('question.reason.timeout');
    case 'restart':
      return t('question.reason.restart');
    case 'aborted':
      return t('question.reason.aborted');
    case 'no_channel':
      return t('question.reason.noChannel');
    default:
      return t('question.reason.loop');
  }
}

/** 失败类别 → 一句可读中文（附服务端 message，不静默）。 */
export function questionFailureText(failure: QuestionFailure): string {
  switch (failure.kind) {
    case 'unknown':
      return t('question.error.unknown');
    case 'bad_answers':
      return t('question.error.badAnswers');
    case 'network':
      return t('question.error.network', { message: failure.message });
    default:
      return t('question.error.other', { message: failure.message });
  }
}

/* ------------------------------------------------------------ draft machine */

/** 每题两份草稿：选中的 label、自己输入框里的原文。 */
export interface QuestionDraftState {
  chosen: string[][];
  text: string[];
  /** 展开着「自己输入」的题号，`null` = 都收起。 */
  typing: number | null;
  /** 当前聚焦的题（决定哪一题显示强调边框）。 */
  active: number;
  /** Esc / 收起（**不提交**）；吸底条重新打开时清掉。 */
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
 * 逐题组装 `answers`（契约 §40.2）：选中的 label 在前，手打文本**原样 append**
 * 在后；空题 = 空数组（服务端据此写 `Unanswered`）。
 */
export function answersFromDraft(request: QuestionRequest, state: QuestionDraftState): string[][] {
  return request.questions.map((_, index) => {
    const chosen = state.chosen[index] ?? [];
    const typed = (state.text[index] ?? '').trim();
    return typed ? [...chosen, typed] : [...chosen];
  });
}

/** 有没有任何一处作答（选中的 label 或手打文本）。 */
export function hasDraftAnswer(state: QuestionDraftState): boolean {
  return (
    state.chosen.some((row) => row.length > 0) || state.text.some((text) => text.trim() !== '')
  );
}

/**
 * 单题单选 = 点击即提交（契约 §40.8）；其余（多选题、或多题请求）都要确认按钮。
 */
export function pickSubmits(request: QuestionRequest): boolean {
  return request.questions.length === 1 && request.questions[0]?.multiple !== true;
}

/**
 * T1294 / OBS-2 — 自己输入框的「提交这条回答」按钮只在**没有卡片级确认按钮**
 * 的卡上出现（单题单选）。多选题 / 多题请求已经有 Confirm / Submit all，自己
 * 输入只是草稿，随主确认一起提交（与 Web 一致：Web 根本没有这个独立按钮）。
 * 否则多题卡上点它会把整张卡提前提交。
 */
export function ownSubmitVisible(request: QuestionRequest): boolean {
  return pickSubmits(request);
}

export interface QuestionDraftResult {
  state: QuestionDraftState;
  effect: QuestionEffect;
  /** true = 这个按键 / 点击被状态机消费了（调用方要阻止默认行为）。 */
  handled: boolean;
}

const noop = (state: QuestionDraftState): QuestionDraftResult => ({
  state,
  effect: null,
  handled: false,
});

/**
 * 卡片的全部交互，一个纯 reducer。
 *
 * 它钉住的规则（每条都是 `scripts/questions.test.mjs` 里的一个用例）：
 *  - 单选点击即提交 —— 但**多题请求**里的单选只记选中，提交走「提交全部」；
 *  - 多选点击只 toggle，不提交（要确认）；
 *  - 自己输入作为**额外一项** append 到该题数组；
 *  - Esc / 收起**只收起不提交**；输入框里的 Esc 只收起输入框；
 *  - 提交在飞时（`locked`）选项与按键都不能再发第二次答案，Esc 仍然只收起。
 */
export function reduceQuestionDraft(
  state: QuestionDraftState,
  event: QuestionDraftEvent,
  request: QuestionRequest,
  locked = false,
): QuestionDraftResult {
  // 收起 = 看不见的卡片不许被操作（否则会在用户看不见的地方作答）。
  if (state.collapsed && event.type !== 'expand') return noop(state);
  if (locked && event.type !== 'key') return noop(state);
  if (locked && event.type === 'key' && event.key !== 'Escape') return noop(state);
  switch (event.type) {
    case 'key': {
      // 输入框里：只认 Esc；数字是正文（绝不能被抢去选选项）。
      if (event.typing) {
        if (event.key === 'Escape') {
          return { state: { ...state, typing: null }, effect: null, handled: true };
        }
        return noop(state);
      }
      if (event.key === 'Escape') {
        return { state: { ...state, collapsed: true }, effect: null, handled: true };
      }
      return noop(state);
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
          active: event.question,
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
