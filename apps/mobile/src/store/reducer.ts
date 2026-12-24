/**
 * Event reducer — the single place where protocol events become UI state.
 *
 * Idempotency rules (contract §1/§2):
 *  - events carry a monotonic `seq`; anything `<= lastSeq` is dropped, so the
 *    `since=` replay after a reconnect cannot double-apply text deltas.
 *    Pointer frames (`SEQ_SHARED_FRAMES`) are exempt — `server.heartbeat`,
 *    `ack` and `error` are stamped with the live max seq, so a caught-up phone
 *    receives them with `seq === lastSeq` and dropping them would silence a
 *    failed turn's error.
 *  - `part.updated` replaces a whole part; `part.delta` appends.
 *  - unknown event types are ignored (forward compatibility), and `v > 1`
 *    only raises a banner instead of corrupting state.
 */

import type {
  EventEnvelope,
  HelloInfo,
  Message,
  MessageCompletedPayload,
  Part,
  PermissionRequest,
  Session,
  SessionSnapshot,
  SessionStatus,
  ToolState,
} from '../api/types';
import { PROTOCOL_VERSION, SEQ_SHARED_FRAMES } from '../api/types';
import { t } from '../i18n';
import { applyQueueEventTo, normalizeQueueItems, type QueueItem } from '../queue/state';
import {
  applySteerPatch,
  chipFromRow,
  evictedFrom,
  isSteerRow,
  retractChip,
  steerPatchFromEvent,
  upsertChip,
  type SteerChip,
} from './steers';
import { protectPinnedRows, withPinnedAt } from '../sessions/pin';
import { sessionBelongsToAgent } from '../api/session-agent';
import { parseSubagentSummary } from '../sessions/subagents';
import { withSessionTitle } from '../sessions/rename';
import {
  appendCheckpoint,
  parseCheckpoint,
  parseExhausted,
  type CheckpointExhausted,
  type CheckpointRecord,
} from './checkpoints';
import { turnTokenCharge } from '../sessions/turn-budget';
import {
  externalPermissionText,
  policyPermissionText,
  retryPermissionText,
  systemPermissionText,
} from './permission';
import {
  insertQuestion,
  mergePendingQuestions,
  parseQuestionRequest,
  parseQuestionResolved,
  resolveQuestion,
  type QuestionEntry,
  type QuestionFailure,
  type QuestionRequest,
  type QuestionResolution,
} from './questions';
import type { ShellJobLike } from '../transcript/blocks';
import { applyLoopEvent, type LoopState } from '../sessions/loop';
import type {
  ErrorPayload,
  HelloPayload,
  MessagePayload,
  PartDeltaPayload,
  PartUpdatedPayload,
  PermissionRequestedPayload,
  PermissionResolvedPayload,
  SessionDeletedPayload,
  SessionPayload,
  SessionSubagentsPayload,
  ToolCallPayload,
  ToolResultPayload,
} from '../api/types';

export interface MessageView extends Message {
  parts: Part[];
}

/**
 * History paging state for one session. The phone renders only what it has
 * loaded, so it has to remember whether older messages still exist and which
 * cursor asks for them (`GET /messages?before=<seq|message_id>`).
 */
export interface HistoryState {
  hasMore: boolean;
  oldestSeq: number | null;
  loading: boolean;
}

// `SEQ_SHARED_FRAMES` (re-exported by `../api/types` from `@nini/sdk-ts`) is the
// pointer-frame list: the service stamps `server.heartbeat`, `ack` and `error`
// with `stream.seq` (`nini_service/ws.py`), so a client that is already caught up
// receives them with `seq === lastSeq`. Deduping them would swallow the frame — a
// WS `error` would never reach `lastError` — and advancing the cursor from one
// would skip the replay a reconnect just asked for. (`server.hello` arrives with
// `seq: 0` and `resync.required` carries `latest`, so for those two the set is
// inert; they are listed to keep the list identical across the three clients.)

export interface ChatState {
  lastSeq: number;
  hello: HelloInfo | null;
  sessions: Record<string, Session>;
  /**
   * Contract §32: monotonic local pin intent counter. The optimistic pin/unpin
   * action bumps it; a list request records it when sent and the reducer
   * compares it when the rows land, so a stale page cannot clear a pin the user
   * just made (`protectPinnedRows`, R3).
   */
  pinVersion: number;
  messages: Record<string, MessageView[]>;
  permissions: PermissionRequest[];
  /**
   * Contract §40：决策卡队列（**独立 slice**，不复用 permission 的语义）。
   * 按到达顺序；resolved 后保留一行只读记录，`1/2` 计数与吸底条都读它。
   */
  questions: QuestionEntry[];
  protocolTooNew: boolean;
  resyncNeeded: boolean;
  history: Record<string, HistoryState>;
  lastError: {
    code: string;
    message: string;
    /** T703: raw code / status / path / message, shown only when expanded. */
    detail?: string;
    /** T1217: contract §43 capability the host would have to enable. */
    capability?: string;
    /** T1226: `"ask"` when the refusal is waiting for the host's approval. */
    reason?: string;
    /** T1226: the host approval request id (`approval_id`) for `ask`. */
    approvalId?: string;
    ts: string;
    retryable?: boolean;
  } | null;
  /** Contract §21: the last decision the *service* made on its own (e.g. timeout). */
  lastNotice: { text: string; reason?: string; ts: string } | null;
  /** The user message that opened the current turn, per session (turn key). */
  turnKey: Record<string, string>;
  /**
   * Policy approvals folded per `session|turn|tool|scope`. The phone shows one
   * notice bar, so repeated auto-approvals of the same tool must become a
   * count (`×12`), not twelve sentences replacing each other.
   */
  policyCounts: Record<string, number>;
  /** Contract §28: prompts waiting behind the running turn, oldest first. */
  queues: Record<string, QueueItem[]>;
  /**
   * 回合态（turn-level）运行标记，按会话。
   *
   * 2026-12-08：`sendPrompt` 一返回，屏幕上的 `sending` 就被置 false，而真正的
   * 回合要等服务的 `turn.started`。这段空窗里停止按钮会消失。提交且**预期开启
   * 回合**时置 true（`opensTurn`），`turn.started` / `turn.finished` / `error` /
   * 请求失败 / 10 s 兜底清零。
   */
  pendingTurn: Record<string, boolean>;
  /**
   * Contract §34: the last `turn.checkpoint` traces per session (max 20). The
   * marker under a message is derived from this, so an older service simply
   * leaves it empty and nothing renders.
   */
  checkpoints: Record<string, CheckpointRecord[]>;
  /** Contract §34: the turn of this session ended at the continuation cap. */
  checkpointExhausted: Record<string, CheckpointExhausted>;
  /**
   * Contract §34 budget bar: tokens charged by `message.completed` steps of the
   * current turn (`max(0, input_tokens - cached_tokens) + output_tokens`), keyed
   * by session and tagged with the turn's opening message id so a new user
   * message resets it. Whole-turn checkpoints calibrate it (see turn-budget).
   */
  turnUsage: Record<string, { turnKey: string; tokens: number }>;
  /**
   * ADR-0007: the delivery chips of each session, acceptance order. A steer's
   * wire row is hidden from the transcript — the chip under the turn's opening
   * user message is its only representation (§8).
   */
  steers: Record<string, SteerChip[]>;
  /**
   * ADR-0007: ids the user withdrew locally. Every upsert refuses these, so a
   * replayed `message.updated` cannot resurrect a chip that was taken back
   * (stage 3 has no server-side retract verb — TUI does the same).
   */
  steerRetracted: Record<string, string[]>;
  /** ADR-0007 §7.6: `turn.finished.steers_evicted` per session (details only). */
  steerEvicted: Record<string, number>;
  /**
   * Design §7 / contract §25: `GET /api/shell/jobs` rows per session — the
   * transcript's tail `background` block. Shell jobs carry **no event** on the
   * wire, so this map is only ever written by the store's puller (`jobs`
   * action), never by `applyEvent`.
   */
  jobs: Record<string, ShellJobLike[]>;
  /**
   * 设计 §5：`/loop` 运行态，按会话。事件（`loop.*`）与 `GET/POST/PATCH` 的
   * 响应都写这里；chip 与转录分隔线读同一份，不能出现两个真相。
   */
  loops: Record<string, LoopState | null>;
}

export type ChatAction =
  | { type: 'event'; event: EventEnvelope }
  | { type: 'sessions'; sessions: Session[]; requestPinVersion?: number }
  /**
   * T754 — drop the rows an `?agent=` scope cannot show.
   *
   * A cold start asks for the first page as soon as the socket is up, i.e.
   * before `/api/agents` answered, so that page is unfiltered and can paint rows
   * of every agent. When the catalogue then publishes the default core agent,
   * the filtered first page must **narrow** what is on screen: the alternative —
   * `sessions-reset` before it — is the 「内容 → 空 → 加载最新内容」 flash.
   */
  | { type: 'sessions-agent-scope'; agentId: string }
  /**
   * Drop every loaded session row (project switch). Messages / queues stay
   * keyed by id; only the list is cleared before the new scope's first page.
   */
  | { type: 'sessions-reset' }
  | { type: 'session'; session: Session }
  | { type: 'messages'; sessionId: string; messages: Message[] }
  | { type: 'snapshot'; snapshot: SessionSnapshot }
  | { type: 'history'; sessionId: string; hasMore: boolean; oldestSeq: number | null }
  | { type: 'history-loading'; sessionId: string; loading: boolean }
  | { type: 'session-status'; sessionId: string; status: SessionStatus }
  /**
   * 回合态（2026-12-08）：`pending` = 已提交、`turn.started` 还没到。停止按钮
   * 跟它走，而不是跟「请求在飞」走。`turn.started`/`turn.finished`/`error` 由
   * reducer 自己清零，这个 action 只负责提交成功后的「置位」与兜底清零。
   */
  | { type: 'turn-pending'; sessionId: string; pending: boolean }
  /**
   * Contract §32 optimistic pin/unpin: set (or clear) `pinned_at` without
   * touching `updated_at`, so a rollback is exactly the previous instant.
   */
  | { type: 'session-pinned'; sessionId: string; pinnedAt: string | null }
  /**
   * Contract §35 optimistic rename: replace only the title (and thus never
   * touch `updated_at`), so a rollback is exactly the previous string.
   */
  | { type: 'session-renamed'; sessionId: string; title: string }
  /** Local delete (no event yet / service answered 404): drop the session + its data. */
  | { type: 'session-deleted'; sessionId: string }
  /** Replace one session's waiting prompts (202 response, GET fallback). */
  | { type: 'queue'; sessionId: string; items: QueueItem[] }
  /** ADR-0007: one send / break response became visible (idempotent upsert). */
  | { type: 'steer-upsert'; sessionId: string; chip: SteerChip }
  /**
   * ADR-0007 撤回: hide the chip and remember the id so no replay revives it.
   * Local-only — the refill of the composer is the screen's business.
   */
  | { type: 'steer-retract'; sessionId: string; messageId: string }
  /** Replace one session's background shell jobs (pull result, `[]` = none). */
  | { type: 'jobs'; sessionId: string; items: ShellJobLike[] }
  /** Replace one session's `/loop` state (GET / POST / PATCH response). */
  | { type: 'loop'; sessionId: string; loop: LoopState | null }
  | { type: 'permission-resolved'; id: string }
  /** §40: a submit is in flight (options disabled; a second tap must not land). */
  | { type: 'question-submitting'; id: string }
  /** §40: the POST answered — the **service's** answers replace the card state. */
  | { type: 'question-resolution'; id: string; resolution: QuestionResolution }
  /** §40: the POST failed; the card keeps its draft and offers 重试. */
  | { type: 'question-failed'; id: string; error: QuestionFailure }
  /** §40: `GET /api/questions?session=` merged pending rows (server owns the set). */
  | { type: 'questions-merged'; requests: QuestionRequest[] }
  | { type: 'resync-done' }
  | {
      type: 'error';
      code: string;
      message: string;
      detail?: string;
      capability?: string;
      reason?: string;
      approvalId?: string;
      retryable?: boolean;
    }
  /** One-line notice (contract §21 system decisions, §28 queue results). */
  | { type: 'notice'; text: string; reason?: string }
  | { type: 'clear-error' }
  | { type: 'clear-notice' }
  | { type: 'reset-all' };

export const initialChatState: ChatState = {
  lastSeq: 0,
  hello: null,
  sessions: {},
  pinVersion: 0,
  messages: {},
  permissions: [],
  questions: [],
  protocolTooNew: false,
  resyncNeeded: false,
  history: {},
  lastError: null,
  lastNotice: null,
  turnKey: {},
  policyCounts: {},
  queues: {},
  pendingTurn: {},
  checkpoints: {},
  checkpointExhausted: {},
  turnUsage: {},
  steers: {},
  steerRetracted: {},
  steerEvicted: {},
  jobs: {},
  loops: {},
};

/* ------------------------------------------------------------------ helpers */

function upsertSession(state: ChatState, session: Session): ChatState {
  return { ...state, sessions: { ...state.sessions, [session.id]: session } };
}

/**
 * T1381: keep one session row's `status` in step with turn activity without
 * touching the rest of the row. A no-op when the row is unknown or already in
 * the requested status, so callers can use it freely on hot event paths.
 */
function withSessionStatus(
  state: ChatState,
  sessionId: string | undefined,
  status: SessionStatus,
): ChatState {
  if (!sessionId) return state;
  const session = state.sessions[sessionId];
  if (!session || session.status === status) return state;
  return { ...state, sessions: { ...state.sessions, [sessionId]: { ...session, status } } };
}

/**
 * Remove a session and everything derived from it.
 *
 * Used by the `session.deleted` event (another client / the service) and by the
 * local `session-deleted` action (this device pressed 永久删除). Every map is
 * keyed by session id, so leaving one behind would resurrect messages when a
 * session id is reused by a re-created session.
 */
export function dropSession(state: ChatState, sessionId: string): ChatState {
  const known =
    sessionId in state.sessions ||
    sessionId in state.messages ||
    sessionId in state.queues ||
    sessionId in state.pendingTurn ||
    sessionId in state.history ||
    sessionId in state.checkpoints ||
    sessionId in state.checkpointExhausted ||
    sessionId in (state.turnUsage ?? {}) ||
    sessionId in state.steers ||
    sessionId in state.steerEvicted ||
    sessionId in state.jobs ||
    sessionId in state.loops ||
    state.questions.some((entry) => entry.request.session === sessionId);
  if (!known) return state;
  const sessions = { ...state.sessions };
  delete sessions[sessionId];
  const messages = { ...state.messages };
  delete messages[sessionId];
  const queues = { ...state.queues };
  delete queues[sessionId];
  const pendingTurn = { ...(state.pendingTurn ?? {}) };
  delete pendingTurn[sessionId];
  const history = { ...state.history };
  delete history[sessionId];
  const turnKey = { ...state.turnKey };
  delete turnKey[sessionId];
  // Contract §34: checkpoint traces die with the transcript they annotate.
  const checkpoints = { ...state.checkpoints };
  delete checkpoints[sessionId];
  const checkpointExhausted = { ...state.checkpointExhausted };
  delete checkpointExhausted[sessionId];
  const turnUsage = { ...(state.turnUsage ?? {}) };
  delete turnUsage[sessionId];
  // ADR-0007: chips and their retraction marks die with the transcript too.
  const steers = { ...state.steers };
  delete steers[sessionId];
  const steerRetracted = { ...state.steerRetracted };
  delete steerRetracted[sessionId];
  const steerEvicted = { ...state.steerEvicted };
  delete steerEvicted[sessionId];
  // §25: the tail `background` row dies with the session it describes.
  const jobs = { ...state.jobs };
  delete jobs[sessionId];
  // `/loop`: the chip and the transcript dividers die with the session.
  const loops = { ...state.loops };
  delete loops[sessionId];
  // Policy-approval counters are folded under `session|turn|tool|scope`.
  const policyCounts: ChatState['policyCounts'] = {};
  for (const [key, count] of Object.entries(state.policyCounts)) {
    if (!key.startsWith(`${sessionId}|`)) policyCounts[key] = count;
  }
  return {
    ...state,
    sessions,
    messages,
    queues,
    pendingTurn,
    history,
    turnKey,
    checkpoints,
    checkpointExhausted,
    turnUsage,
    steers,
    steerRetracted,
    steerEvicted,
    jobs,
    loops,
    policyCounts,
    // §23: session scopes die with the session; its approval cards must too.
    permissions: state.permissions.filter((item) => item.session !== sessionId),
    // §40: a pending decision cannot outlive its session either (the daemon
    // resolves it as `aborted`, but a local delete has no frame to wait for).
    questions: state.questions.filter((entry) => entry.request.session !== sessionId),
  };
}

/** The user message that opened the turn this policy approval belongs to. */
function turnKeyFor(state: ChatState, session: string): string {
  const known = state.turnKey[session];
  if (known) return known;
  // A state hydrated from history may not have seen the user message event.
  const list = state.messages[session] ?? [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (list[index]?.role === 'user') return list[index].id;
  }
  return '';
}

function findMessage(
  state: ChatState,
  messageId: string,
): { sessionId: string; index: number } | null {
  for (const sessionId of Object.keys(state.messages)) {
    const list = state.messages[sessionId];
    const index = list.findIndex((message) => message.id === messageId);
    if (index >= 0) return { sessionId, index };
  }
  return null;
}

function writeMessage(state: ChatState, sessionId: string, list: MessageView[]): ChatState {
  return { ...state, messages: { ...state.messages, [sessionId]: list } };
}

/**
 * Contract §34: the session a `turn.checkpoint` / `turn.finished` belongs to.
 * The envelope may omit it (a few `turn.*` frames do), so fall back to the
 * message the event names; an unknown message means "nothing to annotate".
 */
function turnSession(state: ChatState, event: EventEnvelope, messageId: string): string {
  if (event.session) return event.session;
  if (!messageId) return '';
  return findMessage(state, messageId)?.sessionId ?? '';
}

function withMessage(state: ChatState, message: Message): ChatState {
  const list = state.messages[message.session] ?? [];
  const index = list.findIndex((item) => item.id === message.id);
  // v1.1 §11: WS messages have no parts; REST messages always do.
  const incoming = Array.isArray(message.parts) ? message.parts : null;
  if (index < 0) {
    return writeMessage(state, message.session, [...list, { ...message, parts: incoming ?? [] }]);
  }
  const next = list.slice();
  next[index] = { ...list[index], ...message, parts: incoming ?? list[index].parts };
  return writeMessage(state, message.session, next);
}

function withPart(state: ChatState, messageId: string, part: Part): ChatState {
  const located = findMessage(state, messageId);
  if (!located) return state;
  const list = state.messages[located.sessionId];
  const message = list[located.index];
  const partIndex = message.parts.findIndex((item) => item.id === part.id);
  const parts = message.parts.slice();
  if (partIndex < 0) {
    parts.push(part);
  } else {
    parts[partIndex] = { ...parts[partIndex], ...part };
  }
  const next = list.slice();
  next[located.index] = { ...message, parts };
  return writeMessage(state, located.sessionId, next);
}

function appendDelta(
  state: ChatState,
  messageId: string,
  partId: string,
  delta: string,
): ChatState {
  const located = findMessage(state, messageId);
  if (!located) return state;
  const list = state.messages[located.sessionId];
  const message = list[located.index];
  const partIndex = message.parts.findIndex((item) => item.id === partId);
  const parts = message.parts.slice();
  if (partIndex < 0) {
    parts.push({ id: partId, message_id: messageId, type: 'text', text: delta });
  } else {
    const current = parts[partIndex];
    parts[partIndex] = { ...current, text: `${current.text ?? ''}${delta}` };
  }
  const next = list.slice();
  next[located.index] = { ...message, parts };
  return writeMessage(state, located.sessionId, next);
}

function withToolState(
  state: ChatState,
  messageId: string,
  partId: string,
  patch: ToolState,
  toolName?: string,
  callId?: string,
): ChatState {
  const located = findMessage(state, messageId);
  if (!located) return state;
  const list = state.messages[located.sessionId];
  const message = list[located.index];
  const partIndex = message.parts.findIndex((item) => item.id === partId);
  const parts = message.parts.slice();
  const callPatch = callId ? { call_id: callId } : {};
  if (partIndex < 0) {
    parts.push({
      id: partId,
      message_id: messageId,
      type: 'tool',
      tool: toolName ?? 'tool',
      ...callPatch,
      state: patch,
    });
  } else {
    const current = parts[partIndex];
    parts[partIndex] = { ...current, ...callPatch, state: { ...(current.state ?? {}), ...patch } };
  }
  const next = list.slice();
  next[located.index] = { ...message, parts };
  const written = writeMessage(state, located.sessionId, next);
  // T1381: an active tool part (running / pending = waiting for approval) is
  // live proof of a running turn — keep the session row running.
  return patch.status === 'running'
    ? withSessionStatus(written, located.sessionId, 'running')
    : written;
}

/* -------------------------------------------------------------- event apply */

/** Timestamp (ms) a row / event carries; `0` when unparseable. */
function stampOf(value: unknown): number {
  if (typeof value !== 'string') return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** The rows a chip can be built from (the slice `chipFromRow` reads). */
interface SteerRowLike {
  id: string;
  role?: string;
  data?: unknown;
  parts?: Array<{ text?: string | null }> | null;
  created_at?: unknown;
}

/**
 * Upsert chips for the steer rows among `rows`.
 *
 * Idempotent by construction: `message.updated` after `turn.steered` merges into
 * the same chip (the state never walks back), and a retracted id is refused by
 * `upsertChip`, so a replay cannot resurrect a withdrawn chip.
 */
function syncSteerChips(
  state: ChatState,
  sessionId: string,
  rows: ReadonlyArray<SteerRowLike>,
): ChatState {
  const retracted = state.steerRetracted[sessionId] ?? [];
  let chips = state.steers[sessionId] ?? [];
  let changed = false;
  for (const row of rows) {
    const chip = chipFromRow(row, stampOf(row.created_at));
    if (!chip) continue;
    const next = upsertChip(chips, chip, retracted);
    if (next !== chips) {
      chips = next;
      changed = true;
    }
  }
  if (!changed) return state;
  return { ...state, steers: { ...state.steers, [sessionId]: chips } };
}

/** Session a `turn.*` steer event belongs to: envelope → chip owner. */
function steerEventSession(state: ChatState, event: EventEnvelope, messageId: string): string {
  if (typeof event.session === 'string' && event.session) return event.session;
  const data = (event.data ?? {}) as { session_id?: unknown; session?: unknown };
  if (typeof data.session_id === 'string' && data.session_id) return data.session_id;
  if (typeof data.session === 'string' && data.session) return data.session;
  for (const [sessionId, chips] of Object.entries(state.steers)) {
    if (chips.some((chip) => chip.messageId === messageId)) return sessionId;
  }
  return '';
}

/** Apply one steer transition event to this session's chips. */
function applySteerEvent(state: ChatState, event: EventEnvelope): ChatState {
  const patch = steerPatchFromEvent(event);
  if (!patch) return state;
  const sessionId = steerEventSession(state, event, patch.messageId);
  if (!sessionId) return state;
  const chips = state.steers[sessionId] ?? [];
  const retracted = state.steerRetracted[sessionId] ?? [];
  // Timestamp 0: a chip created straight from an event has no acceptance
  // instant; the message row that follows carries `created_at` and the chip
  // keeps the earlier stamp (`upsertChip` never moves `acceptedAt` forward).
  const next = applySteerPatch(chips, patch, retracted, 0);
  if (next === chips) return state;
  return { ...state, steers: { ...state.steers, [sessionId]: next } };
}

export function applyEvent(state: ChatState, event: EventEnvelope): ChatState {
  if (!event || typeof event.type !== 'string') return state;
  const version = typeof event.v === 'number' ? event.v : PROTOCOL_VERSION;
  if (version > PROTOCOL_VERSION) {
    return state.protocolTooNew ? state : { ...state, protocolTooNew: true };
  }
  const seq = typeof event.seq === 'number' ? event.seq : 0;
  // Pointer frames carry the live max seq, so `seq <= lastSeq` is their normal
  // state, not evidence of a replay: neither drop them nor move the cursor.
  const shared = SEQ_SHARED_FRAMES.has(event.type);
  if (event.type.startsWith('loop.')) {
    const session = typeof event.session === 'string' ? event.session : '';
    if (!session) return state;
    const next = applyLoopEvent(state.loops[session] ?? null, event.type, event.data);
    return { ...state, loops: { ...state.loops, [session]: next } };
  }
  if (!shared && seq > 0 && seq <= state.lastSeq) {
    // already applied through `since=` replay
    return state;
  }
  const base: ChatState = !shared && seq > state.lastSeq ? { ...state, lastSeq: seq } : state;

  switch (event.type) {
    case 'server.hello': {
      const data = event.data as HelloPayload;
      const hello: HelloInfo = {
        server_id: typeof data.server_id === 'string' ? data.server_id : '',
        name: typeof data.name === 'string' ? data.name : 'Nini service',
        version: typeof data.version === 'string' ? data.version : '',
        protocol: typeof data.protocol === 'number' ? data.protocol : version,
        workspace: typeof data.workspace === 'string' ? data.workspace : '',
      };
      return { ...base, hello };
    }
    case 'session.created':
    case 'session.updated': {
      const session = (event.data as SessionPayload).session;
      if (!session || !session.id) return base;
      return upsertSession(base, session);
    }
    case 'session.deleted': {
      const sessionId = (event.data as SessionDeletedPayload).session_id;
      if (!sessionId) return base;
      return dropSession(base, sessionId);
    }
    case 'session.subagents': {
      // Contract §33: the parent's aggregate is pushed on the parent stream on
      // every child create / status change / delete, so the collapsed row
      // (`↳ N 个子代理`) tracks the run without reloading the session list and
      // without ever pulling a child transcript into the parent timeline.
      const data = event.data as unknown as SessionSubagentsPayload;
      const parentId = typeof data.session_id === 'string' ? data.session_id : '';
      const parent = parentId ? base.sessions[parentId] : undefined;
      // A child whose parent row was never loaded stays out of the store; the
      // row appears (with its summary) the next time the list page is read.
      if (!parent) return base;
      // `parseSubagentSummary` is the one §33 parser: it folds `total: 0` to
      // `null` (the badge disappears instead of reading 「↳ 0」), falls back to
      // `children.length` when a service ships no `total`, and never keeps
      // `descendants` below `total`.
      return upsertSession(base, { ...parent, subagent_summary: parseSubagentSummary(data) });
    }
    case 'message.created':
    case 'message.updated': {
      const message = (event.data as MessagePayload).message;
      if (!message || !message.id || !message.session) return base;
      const next = withMessage(base, message);
      // T1381: an assistant message still `streaming` is a live turn; keep the
      // session row running even if `turn.started` was missed.
      const live =
        message.status === 'streaming'
          ? withSessionStatus(next, message.session, 'running')
          : next;
      // ADR-0007: a steer row carries `data.steer_of` — it becomes a chip on
      // the turn's opening message, not a turn of its own.
      const merged = live.messages[message.session]?.find((item) => item.id === message.id);
      const withChips = merged ? syncSteerChips(live, message.session, [merged]) : live;
      // A new user message opens a turn: policy counts start over under its id.
      if (message.role !== 'user') return withChips;
      // A steer row is delivered *inside* the running turn: it must not move
      // the turn key or clear the continuation cap (TUI store does the same).
      const steerRow = merged ? isSteerRow(merged) : false;
      if (steerRow) return withChips;
      // Contract §34: the user resumed, so the continuation cap is behind us.
      const checkpointExhausted = { ...withChips.checkpointExhausted };
      delete checkpointExhausted[message.session];
      return {
        ...withChips,
        turnKey: { ...withChips.turnKey, [message.session]: message.id },
        checkpointExhausted,
        turnUsage: {
          ...(withChips.turnUsage ?? {}),
          [message.session]: { turnKey: message.id, tokens: 0 },
        },
      };
    }
    case 'part.updated': {
      const data = event.data as PartUpdatedPayload;
      if (!data.part || !data.part.id) return base;
      const messageId = data.message_id ?? data.part.message_id;
      if (!messageId) return base;
      const next = withPart(base, messageId, data.part);
      const part = data.part;
      // T1381: a tool part that is running / waiting for approval means the
      // turn is live; mirror the web reducer so nini/opencode agree.
      if (
        part.type === 'tool' &&
        (part.state?.status === 'running' || part.state?.status === 'pending')
      ) {
        const located = findMessage(base, messageId);
        return withSessionStatus(next, located?.sessionId, 'running');
      }
      return next;
    }
    // v1.1 §13: `message.part.delta` was a typo in §1, tolerated by clients.
    case 'part.delta':
    case 'message.part.delta': {
      const data = event.data as PartDeltaPayload;
      if (!data.part_id || typeof data.delta !== 'string') return base;
      const messageId = data.message_id;
      if (!messageId) return base;
      const next = appendDelta(base, messageId, data.part_id, data.delta);
      // A live delta is proof the model is still generating.
      const located = findMessage(base, messageId);
      return withSessionStatus(next, located?.sessionId, 'running');
    }
    case 'tool.call': {
      const data = event.data as ToolCallPayload;
      if (!data.part_id || !data.message_id) return base;
      const callId =
        typeof data.call_id === 'string' && data.call_id.trim() ? data.call_id.trim() : undefined;
      return withToolState(
        base,
        data.message_id,
        data.part_id,
        { status: 'running', input: data.input },
        typeof data.tool === 'string' ? data.tool : undefined,
        callId,
      );
    }
    case 'tool.result': {
      const data = event.data as ToolResultPayload;
      if (!data.part_id || !data.message_id) return base;
      return withToolState(base, data.message_id, data.part_id, {
        status: typeof data.status === 'string' ? data.status : 'done',
        output: data.output,
        ...(typeof data.duration_ms === 'number' ? { duration_ms: data.duration_ms } : {}),
      });
    }
    case 'permission.requested': {
      const payload = event.data as PermissionRequestedPayload;
      const request = payload.request;
      if (!request || !request.id) return base;
      // T1143: the service derives `host_only` onto the event (top level); the
      // host-only queue view echoes it on the request too. Fold it onto the
      // stored request so the bar can show a waiting state to a guest.
      const hostOnly = payload.host_only === true || request.host_only === true;
      const stored = hostOnly ? { ...request, host_only: true } : request;
      const others = base.permissions.filter((item) => item.id !== request.id);
      return { ...base, permissions: [...others, stored] };
    }
    case 'permission.resolved': {
      const payload = event.data as PermissionResolvedPayload;
      const requestId = payload.request_id;
      if (!requestId) return base;
      const removed = base.permissions.find((item) => item.id === requestId);
      const permissions = base.permissions.filter((item) => item.id !== requestId);
      // Contract §23: `by="policy"` is an approval served from the scope table
      // the user already granted — it must NOT render an approval bar (there is
      // nothing to answer) and must not read like a rejection either.
      if (payload.by === 'policy') {
        const session = event.session || removed?.session || '';
        const tool = payload.tool ?? removed?.tool;
        const scope = payload.scope ?? 'once';
        // One bucket per (session, turn, tool, scope): the bar shows the count
        // for the tool it names instead of a new sentence per approval.
        const bucket = `${session}|${turnKeyFor(base, session)}|${tool ?? ''}|${scope}`;
        const count = (base.policyCounts[bucket] ?? 0) + 1;
        return {
          ...base,
          permissions,
          policyCounts: { ...base.policyCounts, [bucket]: count },
          lastNotice: {
            text: policyPermissionText(tool, scope, count),
            reason: 'policy',
            ts: event.ts,
          },
        };
      }
      // T1029: a host approval releases the next attempt; the service sends
      // `retry: true` (+ message/message_en) on the resolved event. A human
      // approval normally leaves no notice, but this one must say "re-run it".
      if (payload.retry === true && payload.decision === 'allow') {
        return {
          ...base,
          permissions,
          lastNotice: {
            text: retryPermissionText(),
            reason: 'retry',
            ts: event.ts,
          },
        };
      }
      // T1242: a reply made in an external TUI is a person's decision, not the
      // system's — say so instead of dropping the bar silently.
      if (payload.by === 'external') {
        return {
          ...base,
          permissions,
          lastNotice: {
            text: externalPermissionText(payload.decision),
            reason: 'external',
            ts: event.ts,
          },
        };
      }
      // Contract §21: `by="system"` means the service decided on its own (the
      // request timed out / the deciding client vanished). Say so instead of
      // silently dropping the bar as if a human had denied it.
      if (payload.by !== 'system') return { ...base, permissions };
      return {
        ...base,
        permissions,
        lastNotice: {
          text: systemPermissionText(payload.reason),
          reason: payload.reason,
          ts: event.ts,
        },
      };
    }
    // Contract §40: a decision card became pending. `{request}` is the frozen
    // shape; older frames may inline the request itself, so accept both.
    case 'question.requested': {
      const data = event.data as { request?: unknown } | undefined;
      const request = parseQuestionRequest(data?.request ?? event.data);
      if (!request) return base;
      const questions = insertQuestion(base.questions, request);
      // A replay after reconnect (same id) must not re-render or move the card;
      // `insertQuestion` is the dedupe, this only avoids a new array.
      return questions === base.questions ? base : { ...base, questions };
    }
    // Contract §40.3: exactly one `question.resolved` per request (first answer
    // wins). `timeout` / `restart` are the two that mean "this card expired".
    case 'question.resolved': {
      const resolved = parseQuestionResolved(event.data);
      if (!resolved) return base;
      const questions = resolveQuestion(base.questions, resolved.requestId, {
        answers: resolved.answers,
        by: resolved.by,
        status:
          resolved.reason === 'timeout' || resolved.reason === 'restart' ? 'expired' : 'resolved',
        ...(resolved.reason ? { reason: resolved.reason } : {}),
      });
      // Unknown id (answered before this phone ever saw it) is a no-op: there
      // is no card to turn read-only.
      return questions === base.questions ? base : { ...base, questions };
    }
    case 'resync.required':
      return { ...base, resyncNeeded: true };
    // Contract §34: a checkpoint is *not* the end of the turn — it only leaves
    // a light marker under the message it fired in.
    case 'turn.checkpoint': {
      const record = parseCheckpoint(event.data);
      if (!record) return base;
      const sessionId = turnSession(base, event, record.message_id);
      if (!sessionId) return base;
      const current = base.checkpoints[sessionId] ?? [];
      return {
        ...base,
        checkpoints: {
          ...base.checkpoints,
          [sessionId]: appendCheckpoint(current, record),
        },
      };
    }
    // ADR-0007: chips are the one visible representation of a steer / break.
    case 'turn.steered':
    case 'turn.steer_dropped':
    case 'turn.broken':
    case 'turn.break_failed':
      return applySteerEvent(base, event);
    // Contract §34: only `checkpoint_exhausted` adds the 「继续」 action; every
    // other reason ends the turn normally and clears a stale bar.
    case 'turn.started':
    case 'turn.finished': {
      const message = event.data as { message_id?: unknown; reason?: unknown };
      const messageId = typeof message.message_id === 'string' ? message.message_id : '';
      const sessionId = turnSession(base, event, messageId);
      if (!sessionId) return base;
      const exhausted = event.type === 'turn.finished' ? parseExhausted(event.data) : null;
      const checkpointExhausted = { ...base.checkpointExhausted };
      if (exhausted) checkpointExhausted[sessionId] = exhausted;
      else delete checkpointExhausted[sessionId];
      // ADR-0007 §7.6: steers pushed out of the context window are counted.
      // §8: the phone shows the line in the details sheet, never in the chat.
      const steerEvicted = { ...base.steerEvicted };
      if (event.type === 'turn.started') delete steerEvicted[sessionId];
      else {
        const evicted = evictedFrom(event.data);
        if (evicted > 0) steerEvicted[sessionId] = evicted;
        else delete steerEvicted[sessionId];
      }
      // 2026-12-08：回合态交接 —— 回合宣布开始 / 结束时 `pendingTurn` 收工。两层
      // 来源（pending 与 status）在这里重叠一帧，按钮不会闪：`turn.started` 同时把
      // 会话标成 running，`pendingTurn` 退场时 `status` 已经接手。
      // T1381: `turn.finished` 也要把会话置回 idle —— opencode 的回合终态是
      // `turn.finished`（没有 `session.updated{idle}`），此前只清 pendingTurn，
      // 会话会一直停在 running。
      const pendingTurn = { ...(base.pendingTurn ?? {}) };
      delete pendingTurn[sessionId];
      const session = base.sessions[sessionId];
      const nextStatus = event.type === 'turn.started' ? 'running' : 'idle';
      const sessions =
        session && session.status !== nextStatus
          ? { ...base.sessions, [sessionId]: { ...session, status: nextStatus as SessionStatus } }
          : base.sessions;
      return { ...base, sessions, checkpointExhausted, steerEvicted, pendingTurn };
    }
    // Contract §28: the queue is authoritative on the wire, so every queue
    // event patches this session's list; an unknown `queue.*` name is ignored.
    case 'prompt.queued':
    case 'prompt.dequeued':
    case 'queue.reordered':
    case 'queue.cleared': {
      // The pure helper owns the session lookup + merge (unit-tested in
      // `scripts/queue-state.test.mjs`); a non-queue event falls through.
      const queues = applyQueueEventTo(base.queues, event);
      return queues === null ? base : { ...base, queues };
    }
    case 'error': {
      const data = event.data as ErrorPayload;
      // 2026-12-08：这一轮失败了，不会再有 `turn.started` 接手 —— `pendingTurn`
      // 立刻收掉，否则停止按钮会卡在一个永远不开始的回合上。
      const failedSession = typeof event.session === 'string' ? event.session : '';
      const pendingTurn = { ...(base.pendingTurn ?? {}) };
      if (failedSession) delete pendingTurn[failedSession];
      const code = typeof data.code === 'string' ? data.code : 'error';
      // T1217: a §43 refusal frame carries `capability` and no `message`; keep
      // both so the banner can name the missing permission instead of 「未知错误」.
      const capability =
        typeof data.capability === 'string' && data.capability ? data.capability : undefined;
      const reason = typeof data.reason === 'string' && data.reason ? data.reason : undefined;
      const approvalId =
        typeof data.approval_id === 'string' && data.approval_id ? data.approval_id : undefined;
      const detailLines = [`code: ${code}`];
      if (capability) detailLines.push(`capability: ${capability}`);
      if (reason) detailLines.push(`reason: ${reason}`);
      if (approvalId) detailLines.push(`approval_id: ${approvalId}`);
      return {
        ...base,
        pendingTurn,
        lastError: {
          code,
          message: typeof data.message === 'string' ? data.message : t('mobile.error.unknown'),
          detail: detailLines.join('\n'),
          ...(capability ? { capability } : {}),
          ...(reason ? { reason } : {}),
          ...(approvalId ? { approvalId } : {}),
          ts: event.ts,
        },
      };
    }
    case 'message.completed': {
      // Contract §34 budget bar: each model step's `message.completed` carries
      // the usage charged to the turn; accumulate it under the turn key. A
      // replayed frame is already dropped by the seq guard above.
      const data = event.data as MessageCompletedPayload;
      const messageId = typeof data.message_id === 'string' ? data.message_id : '';
      const sessionId = turnSession(base, event, messageId);
      if (!sessionId) return base;
      const charge = turnTokenCharge(data.usage);
      if (charge <= 0) return base;
      const key = turnKeyFor(base, sessionId);
      const currentUsage = base.turnUsage ?? {};
      const previous = currentUsage[sessionId];
      const tokens =
        previous && previous.turnKey === key ? previous.tokens + charge : charge;
      return {
        ...base,
        turnUsage: { ...currentUsage, [sessionId]: { turnKey: key, tokens } },
      };
    }
    case 'server.heartbeat':
    case 'pty.data':
    case 'pty.exit':
    case 'file.changed':
      return base;
    default:
      return base;
  }
}

/* ------------------------------------------------------------ snapshot merge */

function mergeMessages(state: ChatState, sessionId: string, incoming: Message[]): ChatState {
  const existing = state.messages[sessionId] ?? [];
  const byId = new Map(existing.map((item) => [item.id, item]));
  const merged: MessageView[] = [];
  const seen = new Set<string>();
  for (const message of incoming) {
    const previous = byId.get(message.id);
    const parts = Array.isArray(message.parts) ? message.parts : (previous?.parts ?? []);
    merged.push(previous ? { ...previous, ...message, parts } : { ...message, parts });
    seen.add(message.id);
  }
  // Keep events that arrived while the request was in flight.
  for (const item of existing) {
    if (!seen.has(item.id)) merged.push(item);
  }
  merged.sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''));
  return writeMessage(state, sessionId, merged);
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'event':
      return applyEvent(state, action.event);
    case 'sessions': {
      if (action.sessions.length === 0) return state;
      // A page that started before the latest local pin/unpin (its
      // `requestPinVersion` is behind) keeps the local `pinned_at` (R3). The
      // reducer is where the comparison happens, so it sees the newest state
      // even when React has not flushed the optimistic dispatch yet.
      const rows = protectPinnedRows(
        state.sessions,
        action.sessions,
        action.requestPinVersion,
        state.pinVersion,
      );
      const sessions = { ...state.sessions };
      for (const session of rows) sessions[session.id] = session;
      return { ...state, sessions };
    }
    case 'sessions-agent-scope': {
      const ids = Object.keys(state.sessions);
      const kept = ids.filter((id) => sessionBelongsToAgent(state.sessions[id], action.agentId));
      if (kept.length === ids.length) return state;
      const sessions: Record<string, Session> = {};
      for (const id of kept) sessions[id] = state.sessions[id];
      return { ...state, sessions };
    }
    case 'sessions-reset':
      return Object.keys(state.sessions).length === 0 ? state : { ...state, sessions: {} };
    case 'session':
      return upsertSession(state, action.session);
    case 'messages':
      return syncSteerChips(
        mergeMessages(state, action.sessionId, action.messages),
        action.sessionId,
        action.messages,
      );
    case 'snapshot': {
      // v1.1 §11: snapshot rebuilds the session and advances the WS cursor.
      const { session, messages, last_seq } = action.snapshot;
      const merged = mergeMessages(upsertSession(state, session), session.id, messages);
      // ADR-0007: a cold start must paint the chips of steers it already has.
      const next = syncSteerChips(merged, session.id, messages);
      const lastSeq =
        typeof last_seq === 'number' && last_seq > next.lastSeq
          ? Math.floor(last_seq)
          : next.lastSeq;
      // Pagination fields are additive on the wire; an older service omits them.
      const raw = action.snapshot as unknown as {
        has_more?: unknown;
        oldest_seq?: unknown;
      };
      const paged: ChatState = {
        ...next,
        history: {
          ...next.history,
          [session.id]: {
            hasMore: raw.has_more === true,
            oldestSeq: typeof raw.oldest_seq === 'number' ? raw.oldest_seq : null,
            loading: false,
          },
        },
      };
      return lastSeq === next.lastSeq ? paged : { ...paged, lastSeq };
    }
    case 'history':
      return {
        ...state,
        history: {
          ...state.history,
          [action.sessionId]: {
            hasMore: action.hasMore,
            oldestSeq: action.oldestSeq,
            loading: false,
          },
        },
      };
    case 'history-loading': {
      const current = state.history[action.sessionId];
      return {
        ...state,
        history: {
          ...state.history,
          [action.sessionId]: {
            hasMore: current?.hasMore ?? false,
            oldestSeq: current?.oldestSeq ?? null,
            loading: action.loading,
          },
        },
      };
    }
    case 'session-status': {
      const session = state.sessions[action.sessionId];
      if (!session) return state;
      return upsertSession(state, { ...session, status: action.status });
    }
    case 'turn-pending': {
      // 回合态（2026-12-08）：置位 / 兜底清零。`turn.started` 等交接由
      // `applyEvent` 自己完成，这条只覆盖「提交成功」与「10 s 超时」。
      const pendingTurn = { ...(state.pendingTurn ?? {}) };
      if (action.pending) pendingTurn[action.sessionId] = true;
      else delete pendingTurn[action.sessionId];
      return { ...state, pendingTurn };
    }
    case 'session-pinned': {
      const session = state.sessions[action.sessionId];
      if (!session) return state;
      // `withPinnedAt` copies the row and never rewrites `updated_at`.
      // Bump the intent counter: any list page already in flight is now stale
      // for pinning and must not clear this row.
      return {
        ...upsertSession(state, withPinnedAt(session, action.pinnedAt)),
        pinVersion: state.pinVersion + 1,
      };
    }
    case 'session-renamed': {
      const session = state.sessions[action.sessionId];
      if (!session) return state;
      // `withSessionTitle` copies the row and never rewrites `updated_at`.
      return upsertSession(state, withSessionTitle(session, action.title));
    }
    case 'session-deleted':
      return dropSession(state, action.sessionId);
    case 'queue':
      // `normalizeQueueItems` dedupes by `queue_id`: the 202 receipt and the
      // `prompt.queued` event describe the same row, so a straight replace
      // would otherwise paint it twice (duplicate React keys).
      return {
        ...state,
        queues: {
          ...state.queues,
          [action.sessionId]: normalizeQueueItems(action.items),
        },
      };
    case 'steer-upsert': {
      const chips = state.steers[action.sessionId] ?? [];
      const retracted = state.steerRetracted[action.sessionId] ?? [];
      const next = upsertChip(chips, action.chip, retracted);
      if (next === chips) return state;
      return { ...state, steers: { ...state.steers, [action.sessionId]: next } };
    }
    case 'steer-retract': {
      const chips = state.steers[action.sessionId] ?? [];
      const result = retractChip(chips, action.messageId);
      const retracted = state.steerRetracted[action.sessionId] ?? [];
      const marks = retracted.includes(action.messageId)
        ? retracted
        : [...retracted, action.messageId];
      // The mark is written even when the chip had already vanished: the
      // message replay must stay hidden either way.
      return {
        ...state,
        steers: { ...state.steers, [action.sessionId]: result.chips },
        steerRetracted: { ...state.steerRetracted, [action.sessionId]: marks },
      };
    }
    case 'jobs':
      return { ...state, jobs: { ...state.jobs, [action.sessionId]: action.items } };
    case 'loop':
      return { ...state, loops: { ...state.loops, [action.sessionId]: action.loop } };
    case 'permission-resolved':
      return { ...state, permissions: state.permissions.filter((item) => item.id !== action.id) };
    case 'question-submitting':
      return {
        ...state,
        questions: state.questions.map((entry) =>
          entry.request.id === action.id ? { ...entry, submitting: true, error: undefined } : entry,
        ),
      };
    case 'question-resolution':
      return {
        ...state,
        questions: resolveQuestion(state.questions, action.id, action.resolution),
      };
    case 'question-failed':
      return {
        ...state,
        // 失败**保留选择**：只挂一条可读错误，草稿在卡片自己的状态机里没动过。
        questions: state.questions.map((entry) =>
          entry.request.id === action.id
            ? { ...entry, submitting: false, error: action.error }
            : entry,
        ),
      };
    case 'questions-merged':
      return { ...state, questions: mergePendingQuestions(state.questions, action.requests) };
    case 'resync-done':
      return state.resyncNeeded ? { ...state, resyncNeeded: false } : state;
    case 'error':
      return {
        ...state,
        lastError: {
          code: action.code,
          message: action.message,
          ...(action.detail ? { detail: action.detail } : {}),
          ...(action.capability ? { capability: action.capability } : {}),
          ...(action.reason ? { reason: action.reason } : {}),
          ...(action.approvalId ? { approvalId: action.approvalId } : {}),
          ts: new Date().toISOString(),
          retryable: action.retryable === true,
        },
      };
    case 'notice':
      return {
        ...state,
        lastNotice: {
          text: action.text,
          ...(action.reason ? { reason: action.reason } : {}),
          ts: new Date().toISOString(),
        },
      };
    case 'clear-error':
      return state.lastError ? { ...state, lastError: null } : state;
    case 'clear-notice':
      return state.lastNotice ? { ...state, lastNotice: null } : state;
    case 'reset-all':
      return initialChatState;
    default:
      return state;
  }
}
