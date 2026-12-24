/**
 * Web view model.
 *
 * The protocol objects themselves come from `@nini/sdk-ts` (single source of
 * truth); this file only adds the shapes the console derives from them:
 * tolerant part/message views used by the reducer, the flattened snapshot the
 * store hydrates with, and UI-only enums.
 */

import type {
  EffectivePolicy,
  EventEnvelope,
  MessageRole,
  Part as WirePart,
  PermissionDecision,
  PermissionRequest,
  Session as WireSession,
  SessionStatus,
} from '@nini/sdk-ts';

import type { AttachmentState } from './upload';
import type { SteerState } from './steer';

export type { ConnState, EventEnvelope, FileContent, FileNode } from '@nini/sdk-ts';
export type { PtyHandle, PtyStatus, PermissionDecision } from '@nini/sdk-ts';
export type { MessageRole as Role } from '@nini/sdk-ts';
export type { SessionStatus, PermissionRequest };

/**
 * A session row as the console stores it.
 *
 * Everything else is the SDK's protocol type verbatim; the two §33 fields are
 * widened because the console keeps the *tolerant* view model
 * (`sessions.ts#SubagentSummary` never throws on a status it does not know and
 * folds `total: 0` to "no badge") while the SDK keeps the strict union. The
 * wire shape is unchanged — this only lets a pre-§33 service's odd strings flow
 * through to the parser, which is exactly what the console is built to survive.
 */
type NamedKeys<T> = { [K in keyof T as string extends K ? never : K]: T[K] };

export type Session = Omit<NamedKeys<WireSession>, 'kind' | 'subagent_summary' | 'engine'> & {
  kind?: string;
  /**
   * T818 / contract §43.3 — the resolved engine: `"nini"` (built-in), an agent
   * id, or `"echo"` (the server-only fallback). Absent on an old daemon; the UI
   * then infers it (`lib/engine.ts#sessionEngine`). Never rendered as a word.
   *
   * Mirrors the SDK/protocol `Session.engine` (T1135): the wire schema allows
   * `null`, so the web view model keeps that nullability instead of narrowing
   * it back to `string` (which made SDK rows non-assignable).
   */
  engine?: string | null;
  /**
   * Contract §33 aggregate. Deliberately opaque: every read goes through
   * `sessions.ts#subagentSummaryOf` (total, never throws), so a service that
   * ships an odd `status` or a bare `total` is handled by the parser instead of
   * being asserted into a strict union at the storage boundary.
   */
  subagent_summary?: unknown;
  /**
   * T730 / ADR `20261212-t694` §8.1 — the **local copy's** two-state flag.
   *
   * `live` = the authority listed it in a recent round trip (or an event just
   * created/updated it); `replicas` = the authority no longer lists it and this
   * device only kept a copy. It exists **only** on rows read from the local
   * database: the service never sends it, so a wire row carries `undefined` and
   * the console must never invent one (`parseSession` drops anything else).
   */
  local_state?: 'live' | 'replicas';
  /** When a list/event last saw this row (copy freshness; absent on wire rows). */
  last_seen_at?: string;
  /**
   * T725 — the fetched body stops short of the session's start (the service
   * could not hand out older messages). Set from `/snapshot` when the body is
   * back-filled, so a `replicas` row can say 「更早的历史本机取不到」.
   */
  truncated?: boolean;
  /**
   * Re-added on purpose: the SDK keeps `[key: string]: unknown` so a service may
   * ship fields this client does not know yet, and the console relies on that
   * (a row is stored whole and only the parsed fields are read).
   */
  [key: string]: unknown;
};
export type Decision = PermissionDecision;

/** Web reducer event shape: the wire envelope (unknown event types allowed). */
export type NiniEvent = EventEnvelope;

/** Web-only: the console normalises tool statuses to `done` for display.
 *
 * `denied` stays separate from `error` on purpose: a refusal is a decision
 * (by the user, or by the system on timeout), not a failure. Folding the two
 * together made the card read 「失败」 for something the user themselves had
 * turned down.
 */
export type ToolStatus = 'pending' | 'running' | 'done' | 'error' | 'denied';
export type MessageStatus = 'streaming' | 'completed' | 'error';
/** Who decided a permission. `system` = the service itself (contract §21 timeout). */
export type DecidedBy = 'cli' | 'web' | 'mobile' | 'system' | string;
export type PermissionReason = 'timeout' | 'client_lost' | 'policy' | string;

export interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  reasoning_tokens?: number;
  cached_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
}

/** Server info as the console displays it (older services omit fields). */
export interface ServerInfo {
  server_id: string;
  name?: string;
  version: string;
  protocol: number;
  workspace?: string;
  /**
   * R-2 / ADR §7.2 — 机器身份（`GET /api/info.user_id`，`docs/IDENTITY.md`）。
   * 老服务不报；缺失时多主机注册表**拒绝入册**（没有回退）。
   */
  user_id?: string;
  capabilities?: string[];
  /**
   * T842 / contract §48: `/api/info.effective` — **this caller's** allow-only
   * policy snapshot (`{capabilities, source}`), absent on an older daemon.
   */
  effective?: EffectivePolicy;
  /**
   * T800 / §49.5 — this caller's own role (`host` / `admin` / `member`).
   * Older daemons omit it; the pairing block then stays hidden.
   */
  actor_role?: string;
  /**
   * Which runtime answers `/api/*` (`nini_core` / `adapter` / `stub`).
   * T840: `adapter` means at least one **external** agent is configured, which is
   * what decides whether `GET /api/agents` can add a row (see
   * `lib/agents.ts#needsAgentCatalogue`). Missing on an old daemon ⇒ no read.
   */
  runtime?: string;
  /** Model a *new* session will use; `model_source=echo` ⇒ 演示模型. */
  model?: string | null;
  model_source?: string;
  provider_id?: string | null;
  /**
   * Contract §34 turn budgets (flat) + the nested copy older shells read.
   * `null` / absent on a stub or a pure external adapter — the chat then hides
   * the remaining-budget bar instead of guessing a number.
   */
  max_iterations?: number | null;
  max_auto_continues?: number | null;
  turn_budget_seconds?: number | null;
  turn_budget_tokens?: number | null;
  /** Whether a budget / step checkpoint continues the turn by itself. */
  auto_continue_on_budget?: boolean | null;
  /** T1383 whole-task ceilings across continuations. */
  turn_total_seconds?: number | null;
  turn_total_tokens?: number | null;
  turn?: {
    steps?: number | null;
    max_auto_continues?: number | null;
    budget_seconds?: number | null;
    budget_tokens?: number | null;
    auto_continue_on_budget?: boolean | null;
    total_seconds?: number | null;
    total_tokens?: number | null;
  } | null;
}

/** `GET /api/providers` — credentials are never part of this shape. */
export interface ProviderModelInfo {
  id: string;
  name: string;
  context?: number | null;
  output?: number | null;
  reasoning?: boolean;
}

export interface ProviderInfo {
  id: string;
  name: string;
  base_url?: string | null;
  models: ProviderModelInfo[];
  has_key: boolean;
  source?: string | null;
  /** `false` greys the row out; the runtime order (env > file > echo) is unchanged. */
  enabled?: boolean;
}

export interface ProviderCatalogue {
  default: string | null;
  providers: ProviderInfo[];
}

/** `GET /api/providers/presets` — never carries a key. */
export interface ProviderPreset {
  id: string;
  name: string;
  base_url: string;
  api_key_required: boolean;
  notes?: string;
  models: ProviderModelInfo[];
}

/** One entry of the provider form's model list. */
export interface ProviderModelInput {
  id: string;
  name?: string;
}

/** Body of `POST /api/providers`. */
export interface ProviderCreatePayload {
  name: string;
  base_url: string;
  api_key?: string;
  api_key_env?: string;
  models: ProviderModelInput[];
  refresh_models: boolean;
}

/** Body of `PATCH /api/providers/{id}` (only the fields the form owns). */
export interface ProviderUpdatePayload {
  name?: string;
  base_url?: string;
  api_key?: string;
  models?: ProviderModelInput[];
  enabled?: boolean;
}

/** `POST /api/providers/{id}/test` — always HTTP 200; `ok` carries the verdict. */
export interface ProviderTestResult {
  ok: boolean;
  status?: number | null;
  latency_ms: number;
  models: { id: string }[];
  error?: string;
}

/** Store-level outcome of a create/update, with the service code kept for copy. */
export interface ProviderActionResult {
  ok: boolean;
  provider?: ProviderInfo;
  code?: string;
  message?: string;
}

/** `DELETE /api/providers/{id}`. */
export interface ProviderDeleteResult {
  ok: boolean;
  deleted: string;
  default: string | null;
  model: string | null;
  model_source: string;
}

/** `PUT /api/providers/default` success payload. */
export interface SelectModelResult {
  ok: boolean;
  default: string | null;
  model: string | null;
  model_source: string;
  provider_id: string | null;
}

export interface ToolState {
  status: ToolStatus;
  input?: unknown;
  output?: unknown;
  error?: string;
  duration_ms?: number;
  title?: string;
  /**
   * §4 `approved` token: a **human** approved this call (`once`/`turn`/`session`).
   * In-memory only — the wire has no permission history read route, so it is
   * gone after reload (accepted degradation, §4.2). Set from
   * `permission.resolved{decision:"allow"}` in the reducer; never from a policy
   * grant (those auto-approve without asking anyone).
   */
  approved?: PermissionScope;
}

export interface TextPart {
  id: string;
  message_id: string;
  type: 'text';
  text: string;
}

export interface ReasoningPart {
  id: string;
  message_id: string;
  type: 'reasoning';
  text: string;
}

export interface ToolPart {
  id: string;
  message_id: string;
  type: 'tool';
  tool: string;
  /**
   * T1293: the model tool-call id (`call_…`) from `tool.call.call_id` or the
   * snapshot part's `tool.call_id`. The part id (`part_…`) is a separate
   * namespace; decision cards join on this id.
   */
  call_id?: string;
  state: ToolState;
}

export interface FilePart {
  id: string;
  message_id: string;
  type: 'file';
  text?: string;
  path?: string;
  /**
   * An image attachment carries the object the prompt sent (`{id}` in direct
   * mode, `{data}` in relay mode); a plain `@path` file part has no state and
   * keeps the text chip.
   */
  state?: AttachmentState;
}

/** Normalised part view (the wire `Part` is intentionally loose). */
export type Part = TextPart | ReasoningPart | ToolPart | FilePart;

/**
 * The `data` blob the service stores next to a message body.
 *
 * It is the **only** place a failed turn is recorded: a provider error produces
 * a message with zero parts, so nothing else on the wire says "this turn died".
 * `extra="allow"` on the service side keeps the field, REST and WS both carry
 * it, and dropping it here (as the console did) renders a five-minute turn as a
 * bare `⚙ 20 次工具调用` line with no sign of the failure.
 */
export interface MessageData {
  /** Short machine code (`http_error`, `rate_limit`, …) of the turn that died. */
  error?: string;
  /** Who failed the turn (absent on a turn that completed). */
  provider_id?: string;
  model?: string;
  usage?: Usage;
  /** ADR-0007: the turn's opening user message id; present only on a steer row. */
  steer_of?: string;
  /** Step the steer was submitted at (used by the pending/tools suffix). */
  step?: number;
  /** The five-state delivery status (§4.3). */
  steer_state?: SteerState;
  /**
   * Contract §29.2: the engine's own explanation for a turn that produced no
   * prose. Rendered as one line inside the `message` block (replaces the old
   * separate `empty_response` block); `turn-end` only falls back to it on a
   * service that predates the field.
   */
  notice?: TurnNotice;
}

/** `message.data.notice` closed set (contract §29.2). */
export type TurnNotice = 'empty' | 'tools_only' | 'max_iterations';

/** Who sent one message — for humans only, never for the model (T816 / §44). */
export type MessageAuthorKind = 'host' | 'guest' | 'unknown';

export interface MessageAuthor {
  kind: MessageAuthorKind;
  /**
   * Guest only: the stable pairing id (a uuid). Mirrors the SDK/protocol
   * `MessageAuthor` (T1135): the wire schema allows `null` as well as absent.
   */
  id?: string | null;
  /** Guest only: display name recorded with that message (a snapshot). */
  label?: string | null;
}

/** Message + console-only status/usage extracted from events or history. */
export interface Message {
  id: string;
  session: string;
  role: MessageRole;
  created_at: string;
  status?: MessageStatus;
  usage?: Usage;
  /**
   * T817 / contract §44: who sent this message, for the UI only. Omitted on an
   * old daemon (legacy) — the client then renders no author badge at all, rather
   * than pretending the host or an unknown person spoke.
   */
  author?: MessageAuthor;
  /**
   * The only carrier of both a failed turn (`error`) and a steer row
   * (`steer_of`/`step`/`steer_state`); absent when neither applies.
   */
  data?: MessageData;
  /**
   * T1229/T1230: the prompt's client-generated retry key, echoed on a user
   * message by the service (resolved from its 24h idempotency ledger). Absent
   * on assistant rows, old messages and expired keys — the local echo then
   * falls back to the text / attachment heuristic.
   */
  client_request_id?: string;
  parts?: Part[] | null;
}

/**
 * Event-sourced fields the service does *not* repeat on `messages.data`:
 * the confirmed read step (`turn.steered.step`), the queue position
 * (`turn.steer_dropped.position`) and the drop reason. Keyed by message id.
 */
export interface SteerMeta {
  /** `turn.steered.step` — the step the model actually read it at. */
  step?: number;
  /** `turn.steer_dropped.position` — 1-based FIFO position. */
  position?: number;
  /** `turn.steer_dropped.reason` (diagnostics only). */
  reason?: string;
}

/** `turn.broken` / the break response, rendered as one transcript line. */
export interface BreakLine {
  queuedNext: boolean;
  position?: number;
  keptPartial?: boolean;
}

/** Attachment metadata exposed by the queue API/events (never base64, §28.1). */
export interface QueueAttachmentMeta {
  name?: string;
  mime?: string;
  size?: number;
}

/** One prompt waiting in a session's FIFO (contract §28). */
export interface QueueItem {
  queue_id: string;
  /** 1-based FIFO position; always normalised to 1..n on the client. */
  position: number;
  /** The prompt text (truncated for display by the queue bar). */
  text: string;
  attachments?: QueueAttachmentMeta[];
  created_at?: string;
}

/** `GET /api/sessions/{id}/snapshot`, flattened for the store's history merge. */
export interface SessionSnapshot {
  session: Session;
  messages: Message[];
  parts: Part[];
  last_seq: number;
  /** True when older messages exist before `oldest_seq` (pagination). */
  has_more?: boolean;
  /** Paging cursor for the oldest message in this page (1-based window seq). */
  oldest_seq?: number | null;
  /**
   * T725 (additive): the read this snapshot came from could not reach the
   * session's start, so older messages exist that the service cannot hand out.
   * Distinct from `has_more` (which means 「page back with `before`」).
   */
  truncated?: boolean;
}

export interface PermissionEntry {
  request: PermissionRequest;
  decision?: PermissionDecision;
  by?: DecidedBy;
  /** Contract §21: `timeout | client_lost | policy` — why the system decided. */
  reason?: PermissionReason;
  /** Contract §23: the granted scope echoed back on `permission.resolved`. */
  scope?: PermissionScope;
  /** Contract §23: the tool covered by the grant (`*` = every tool). */
  tool?: string;
  /** T1143: service-derived `host_only` on the wire event (`true` = host settles). */
  hostOnly?: boolean;
  submitting?: boolean;
}

/** Contract §23 approval lifetime. */
export type PermissionScope = 'once' | 'turn' | 'session';

/* ---------------------------------------------------------- decision cards */

/**
 * 决策卡（`question` 工具）冻结契约 v1 —— 见 `docs/question-card.md` 的口径：
 * 模型用 `question` 向用户提问（「选哪个方案」），用户在对话流里的**内联卡片**
 * 上作答，答案再回到模型。
 *
 * 这不是权限：审批问的是「能不能执行」，决策卡问的是「你要哪一个」。所以它
 * 没有 scope、没有 allow/deny，答案是一串 label（外加用户手打的自由文本）。
 */
export interface QuestionOption {
  label: string;
  description: string;
}

export interface QuestionItem {
  question: string;
  /** 极短标签（契约 ≤30 字符），卡片上做小标题。 */
  header: string;
  options: QuestionOption[];
  /** true = checkbox + 确认；false = 点击即选中。 */
  multiple: boolean;
}

export interface QuestionRequest {
  /** `qst_<rand>` */
  id: string;
  session: string;
  /** 产生这次提问的 tool 调用（`call_…`）；老 daemon 可能给 null。 */
  tool_call_id: string | null;
  created_at: string;
  expires_at: string | null;
  questions: QuestionItem[];
}

/** 谁答的 —— 三端一致（契约 §2）。 */
export type QuestionBy = 'cli' | 'web' | 'mobile' | 'system';

/** 没人答时为什么（契约 §5）：超时 / 无通道 / 中断 / 重启 / loop。 */
export type QuestionReason = 'timeout' | 'no_channel' | 'aborted' | 'restart' | 'loop';

/**
 * 一次提问的结局。`answers` 逐题：`answers[i]` = 第 i 题选中的 label 列表；
 * 空数组 = 这题没答；用户手打的文本由客户端原样 append 进该题数组。
 */
export interface QuestionResolution {
  answers: string[][];
  by: QuestionBy;
  /** `expired` = 没人答（超时 / daemon 重启）；`resolved` = 有人答了。 */
  status: 'resolved' | 'expired';
  reason?: QuestionReason;
}

/** 一个待答 / 已答的决策卡。 */
export interface QuestionEntry {
  request: QuestionRequest;
  /** 缺席 = 仍待回答。 */
  resolution?: QuestionResolution;
  /** `POST /api/questions/{id}` 在途。 */
  submitting?: boolean;
  /** 上一次提交失败：保留选择，给可读文案 + 重试。 */
  error?: QuestionError;
}

export interface QuestionError {
  /** 服务端 `code`（`unknown_question` / `bad_answers`），网络失败为空。 */
  code: string;
  /** 原始 message（debug / 兜底文案用）。 */
  message: string;
  kind: 'unknown' | 'bad_answers' | 'network' | 'other';
}

/**
 * One aggregated policy approval (contract §23). The service resolves every
 * tool call inside a granted scope with `permission.resolved{by:"policy"}`; the
 * console must not append a line per event, so events fold into
 * `(session, turn, tool)` buckets and render as a single quiet summary row:
 *
 *   「已按「本会话」授权自动放行 bash ×12」
 */
export interface PolicyNotice {
  id: number;
  session: string;
  /** The user message that opened the turn (`''` before any user message). */
  turn: string;
  tool?: string;
  scope: PermissionScope;
  /** How many policy approvals this bucket absorbed. */
  count: number;
  /** Timestamp of the latest absorbed approval. */
  ts: string;
  /** The last few approvals (newest last), for the expandable detail. */
  recent: { ts: string; scope: PermissionScope }[];
}

/** Re-exported so parsers can name the wire shapes explicitly. */
export type { WirePart };
