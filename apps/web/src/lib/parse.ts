/**
 * Tolerant parsers for the contract payloads.
 *
 * Wire data is `unknown` on purpose: a service built by another agent may use
 * `session_id` instead of `session`, an older event may omit a field, and the
 * web client must not crash on any of that. Everything funnels through here so
 * the reducer and the views only ever touch typed objects.
 */

import type {
  FileContent,
  FileNode,
  Message,
  MessageData,
  Part,
  PermissionRequest,
  Role,
  Session,
  SessionStatus,
  ServerInfo,
  SessionSnapshot,
  ToolState,
  ToolStatus,
  TurnNotice,
} from './types';
import type { AttachmentState } from './upload';
import type { SteerState } from './steer';
import { parseCompaction } from './compact';
import { parseMessageAuthor } from './messageAuthor';

export function rec(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

export function num(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * One `GET /api/sessions` page as the store consumes it.
 *
 * `pinned` is **optional and nullable on purpose** (contract §32): a pre-§32
 * service omits it and a degraded response may too. It must stay distinguishable
 * from `[]` so `applyPinPage` can keep the local block instead of wiping it
 * (R1); the fold never treats a missing key as "nothing is pinned".
 */
export interface SessionsPage extends Array<Session> {
  items: Session[];
  pinned?: Session[] | null;
  hasMore: boolean;
  nextBefore: string | null;
}

const SESSION_STATUS: SessionStatus[] = ['idle', 'running', 'error'];
const ROLES: Role[] = ['user', 'assistant', 'system'];

export function parseSession(raw: unknown, fallbackId = ''): Session | null {
  const r = rec(raw);
  const id = str(r.id, fallbackId);
  if (!id) return null;
  const status = str(r.status, 'idle') as SessionStatus;
  const queueLen = num(r.queue_len, 0);
  const session: Session = {
    id,
    title: str(r.title, '未命名会话'),
    cwd: typeof r.cwd === 'string' ? r.cwd : null,
    model: typeof r.model === 'string' ? r.model : null,
    status: SESSION_STATUS.includes(status) ? status : 'idle',
    created_at: str(r.created_at, new Date().toISOString()),
    updated_at: str(r.updated_at, str(r.created_at, new Date().toISOString())),
    // Contract §28.6: read-only derived `queue_len` (0 when absent). Kept so a
    // session switch knows whether a queue fetch is worth making.
    queue_len: queueLen > 0 ? queueLen : 0,
    // Contract §32: the pin instant (`null` = not pinned). A pre-§32 service
    // simply omits it, which is the same "not pinned" state.
    pinned_at: typeof r.pinned_at === 'string' && r.pinned_at ? r.pinned_at : null,
    // Contract §33: the subagent linkage. Kept verbatim (not modelled) so the
    // fold reads the *live* value off the store row: `session.subagents` patches
    // exactly this key, and an older service simply omits all four.
    parent_id: typeof r.parent_id === 'string' && r.parent_id ? r.parent_id : null,
    kind: typeof r.kind === 'string' ? r.kind : undefined,
    label: typeof r.label === 'string' ? r.label : null,
    // ADR-0006: the agent this session is bound to. Kept verbatim (`undefined`
    // when an older service omits it) so the header can badge it without the
    // store needing a second request.
    agent: typeof r.agent === 'string' && r.agent ? r.agent : undefined,
    // Projects: the owning project and the session's directory relative to that
    // project root. Kept verbatim (never defaulted) so a PATCH acknowledgement
    // that only changes `cwd` still carries the row's project context and the
    // header can re-render `项目名 · 相对路径` from the replaced row.
    // T1284: an explicit wire `null` is preserved — the daemon sends
    // `project_id: null` for the hidden echo bucket (contract §43.4 「无项目」),
    // and `undefined` stays reserved for an old daemon / optimistic row that
    // omitted the field so the legacy cwd-basename fallback still works.
    project_id:
      r.project_id === null
        ? null
        : typeof r.project_id === 'string' && r.project_id
          ? r.project_id
          : undefined,
    path: typeof r.path === 'string' && r.path ? r.path : undefined,
    subagent_summary:
      r.subagent_summary && typeof r.subagent_summary === 'object'
        ? (r.subagent_summary as Record<string, unknown>)
        : null,
  };
  // `/compact` (API §24.4): the optional block a compacted session carries —
  // `{count, at, floor, summary_chars}`. Attached only when it has a `floor`, so
  // a never-compacted row keeps exactly the pre-feature shape (no `null` key).
  const compaction = parseCompaction(r.compaction);
  if (compaction) session.compaction = compaction;
  // T818 / contract §43: the resolved engine. A T812 daemon always sends it
  // (`nini` / an agent id / `echo`); an older daemon omits it and
  // `lib/engine.ts#sessionEngine` infers 「主引擎」 from `agent == null &&
  // model != null`. Kept `true`-only so old rows keep their exact shape.
  if (typeof r.engine === 'string' && r.engine) session.engine = r.engine;
  // T730 / ADR §8.1: the local database's copy state rides on the *document*.
  // Only the two values the ADR kept are accepted (`stale` was deleted); any
  // other value is dropped, so a hand-edited / older row cannot make the UI
  // claim a third state. A wire row has none of these keys and therefore parses
  // to `undefined` — the marker stays absent, which is the honest default.
  if (r.local_state === 'live' || r.local_state === 'replicas') session.local_state = r.local_state;
  if (typeof r.last_seen_at === 'string' && r.last_seen_at) session.last_seen_at = r.last_seen_at;
  // T725: `truncated` is only ever carried as a `true` (the ADR's copy hint is
  // 「this body stops short」; absence means 「no such claim」).
  if (r.truncated === true) session.truncated = true;
  return session;
}

export function parseMessage(raw: unknown, fallbackSession = ''): Message | null {
  const r = rec(raw);
  const id = str(r.id);
  if (!id) return null;
  const role = str(r.role, 'assistant') as Role;
  const session = str(r.session, str(r.session_id, fallbackSession));
  if (!session) return null;
  const status = str(r.status);
  const usage = rec(r.usage);
  const rawParts = Array.isArray(r.parts) ? r.parts : null;
  const data = parseMessageData(r.data);
  // T1229/T1230: additive prompt retry key on user messages; old messages and
  // expired ledger entries omit it (or send null).
  const clientRequestId = str(r.client_request_id);
  // T817 / contract §44: who sent the message, for the UI only. An old daemon
  // omits `author` entirely — keep it absent (not `unknown`) so the client
  // renders no badge instead of inventing a speaker.
  const author = parseMessageAuthor(r.author);
  return {
    id,
    session,
    role: ROLES.includes(role) ? role : 'assistant',
    created_at: str(r.created_at, new Date().toISOString()),
    ...(clientRequestId ? { client_request_id: clientRequestId } : {}),
    ...(author ? { author } : {}),
    status:
      status === 'completed' || status === 'streaming' || status === 'error' ? status : undefined,
    usage:
      r.usage && typeof r.usage === 'object'
        ? {
            input_tokens: num(usage.input_tokens),
            output_tokens: num(usage.output_tokens),
            reasoning_tokens: num(usage.reasoning_tokens),
            cached_tokens: num(usage.cached_tokens),
            cache_read_tokens:
              typeof usage.cache_read_tokens === 'number' ? usage.cache_read_tokens : undefined,
            cache_write_tokens:
              typeof usage.cache_write_tokens === 'number' ? usage.cache_write_tokens : undefined,
          }
        : data?.usage,
    // 失败的一轮是「没有 part 的消息」：错误只写在 `data.error` 上。这里过去白名单
    // 式重建对象，`data` 被整个丢掉，于是 provider 报错的那一轮在页面上彻底消失
    // （只剩上一段的 `⚙ 20 次工具调用`）。保留它，并只取已知字段。
    parts: rawParts
      ? rawParts.map((item) => parsePart(item, id)).filter((part): part is Part => part !== null)
      : null,
    ...(data ? { data } : {}),
  };
}

const STEER_STATES: SteerState[] = ['pending', 'inflight', 'consumed', 'queued', 'discarded'];
const NOTICES: TurnNotice[] = ['empty', 'tools_only', 'max_iterations'];

/**
 * `messages.data` — the only carrier of two things the console needs.
 *
 * 1. A **failed turn**: it has no parts at all, so `error` (a short machine code
 *    such as `http_error` / `rate_limit`) plus `provider_id` / `model` are the
 *    only sign that the turn died; without them the page shows a tool tally
 *    with no outcome.
 * 2. A **steer row** (ADR-0007 §5.2): `steer_of` / `step` / `steer_state`.
 *
 * Tolerant on purpose: only known keys survive, and an unknown `steer_state` is
 * dropped rather than rendered as a bogus chip.
 */
function parseMessageData(raw: unknown): MessageData | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const data: MessageData = {};
  const error = str(value.error);
  if (error) {
    data.error = error;
    data.provider_id = str(value.provider_id) || undefined;
    data.model = str(value.model) || undefined;
  }
  const steerOf = str(value.steer_of);
  if (steerOf) data.steer_of = steerOf;
  const step = num(value.step, NaN);
  if (Number.isFinite(step)) data.step = step;
  const state = str(value.steer_state) as SteerState;
  if (STEER_STATES.includes(state)) data.steer_state = state;
  // Contract §29.2: the engine's own explanation for a turn with no prose.
  // Whitelisted so an unknown future reason never renders as a bogus line.
  const notice = str(value.notice) as TurnNotice;
  if (NOTICES.includes(notice)) data.notice = notice;
  // Core persists the step's usage on the message row (`data.usage`); a REST
  // history reload carries it here rather than top-level. Normalise to the
  // same shape `message.completed` writes.
  const rawUsage = rec(value.usage);
  if (typeof rawUsage.input_tokens === 'number' || typeof rawUsage.output_tokens === 'number') {
    data.usage = {
      input_tokens: num(rawUsage.input_tokens),
      output_tokens: num(rawUsage.output_tokens),
      reasoning_tokens: num(rawUsage.reasoning_tokens),
      cached_tokens: num(rawUsage.cached_tokens),
    };
  }
  return Object.keys(data).length > 0 ? data : undefined;
}

function parseToolStatus(value: unknown): ToolStatus {
  const v = str(value, 'pending');
  if (v === 'running' || v === 'pending' || v === 'error') return v;
  if (v === 'done' || v === 'completed' || v === 'success') return 'done';
  if (v === 'denied') return 'denied';
  if (v === 'failed' || v === 'failure') return 'error';
  return 'pending';
}

/**
 * Tool name from either wire shape: `tool: "bash"` or `tool: {name: "bash"}`.
 *
 * Older services shipped a full tool object; reading only the string form made
 * every card read 「tool」. Returns `''` when neither shape names anything, so
 * the caller can pick its own fallback.
 */
export function toolNameFrom(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  const value = rec(raw);
  const nested = rec(value.call);
  return str(value.name, str(value.tool, str(nested.name, str(nested.tool, '')))).trim();
}

/**
 * Model tool-call id from either wire shape (T1293): the live `tool.call`
 * event's `call_id`, a snapshot part's `tool.call_id` (or nested `call`), or a
 * top-level `call_id`. Returns `undefined` when the producer predates T1293.
 */
export function toolCallIdFrom(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw.trim() || undefined;
  const value = rec(raw);
  const nested = rec(value.call);
  const id = str(
    value.call_id,
    str(value.tool_call_id, str(nested.call_id, str(nested.id, ''))),
  ).trim();
  return id || undefined;
}

/**
 * Tool arguments from either wire shape: the state blob (`state.input`) or the
 * full tool object (`tool.input` / `tool.arguments`).
 *
 * The object form is what history import writes, and some of those rows omit
 * `state.input` entirely — the arguments then lived only under `tool.input`,
 * so the card showed a name with no summary and an empty body. Returns
 * `undefined` when neither shape carries arguments, letting the caller keep
 * whatever `state.input` it already parsed.
 */
export function toolInputFrom(raw: unknown): unknown {
  const value = rec(raw);
  if (value.input !== undefined && value.input !== null) return value.input;
  if (value.arguments !== undefined && value.arguments !== null) return value.arguments;
  const nested = rec(value.call);
  if (nested.input !== undefined && nested.input !== null) return nested.input;
  if (nested.arguments !== undefined && nested.arguments !== null) return nested.arguments;
  return undefined;
}

export function parseToolState(raw: unknown): ToolState {
  const r = rec(raw);
  const errorValue = r.error;
  return {
    status: parseToolStatus(r.status),
    input: r.input,
    output: r.output,
    error: typeof errorValue === 'string' ? errorValue : undefined,
    duration_ms: typeof r.duration_ms === 'number' ? r.duration_ms : undefined,
    title: typeof r.title === 'string' ? r.title : undefined,
  };
}

export function parsePart(raw: unknown, fallbackMessage = ''): Part | null {
  const r = rec(raw);
  const id = str(r.id);
  const messageId = str(r.message_id, fallbackMessage);
  if (!id || !messageId) return null;
  const type = str(r.type, 'text');
  const text = str(r.text, str(r.content));
  switch (type) {
    case 'tool': {
      const state = parseToolState(r.state);
      // Object-shaped parts keep the call arguments on `tool.input`; when the
      // row has no `state.input` the summary/body used to come back empty.
      if (state.input === undefined || state.input === null) {
        const fromTool = toolInputFrom(r.tool) ?? toolInputFrom(r.call);
        if (fromTool !== undefined) state.input = fromTool;
      }
      const callId = toolCallIdFrom(r.tool) ?? toolCallIdFrom(r.call) ?? toolCallIdFrom(r);
      return {
        id,
        message_id: messageId,
        type: 'tool',
        // `tool` may be a name or a full tool object (both spellings ship).
        tool: toolNameFrom(r.tool) || toolNameFrom(r.call) || 'tool',
        // T1293: keep the model call id (snapshot tool object / top-level).
        ...(callId ? { call_id: callId } : {}),
        state,
      };
    }
    case 'reasoning':
      return { id, message_id: messageId, type: 'reasoning', text };
    case 'file':
      return {
        id,
        message_id: messageId,
        type: 'file',
        text,
        path: typeof r.path === 'string' ? r.path : undefined,
        // The wire `state` is untyped; keep it as-is and let the view decide
        // (only `mime: image/*` becomes a thumbnail).
        state:
          r.state && typeof r.state === 'object' && !Array.isArray(r.state)
            ? (r.state as AttachmentState)
            : undefined,
      };
    default:
      return { id, message_id: messageId, type: 'text', text };
  }
}

export function parsePermission(raw: unknown): PermissionRequest | null {
  const r = rec(raw);
  const id = str(r.id);
  if (!id) return null;
  return {
    id,
    session: str(r.session, str(r.session_id)),
    message_id: typeof r.message_id === 'string' ? r.message_id : null,
    tool: str(r.tool, 'tool'),
    title: str(r.title, str(r.tool, '权限请求')),
    payload: rec(r.payload ?? r.input),
    created_at: str(r.created_at, new Date().toISOString()),
    expires_at: typeof r.expires_at === 'string' ? r.expires_at : undefined,
  };
}

export function parseServerInfo(raw: unknown): ServerInfo {
  const r = rec(raw);
  return {
    server_id: str(r.server_id, 'unknown'),
    name: typeof r.name === 'string' ? r.name : undefined,
    version: str(r.version, '0.0.0'),
    protocol: num(r.protocol, 1),
    workspace: typeof r.workspace === 'string' ? r.workspace : undefined,
    capabilities: Array.isArray(r.capabilities)
      ? r.capabilities.filter((c): c is string => typeof c === 'string')
      : undefined,
  };
}

function parseFileNode(raw: unknown, parentPath: string): FileNode | null {
  if (typeof raw === 'string') {
    const name = raw.split('/').filter(Boolean).pop() ?? raw;
    return { name, path: parentPath ? `${parentPath}/${name}` : raw, type: 'file' };
  }
  const r = rec(raw);
  const path = str(r.path);
  const name = str(r.name, path ? (path.split('/').filter(Boolean).pop() ?? path) : '');
  if (!path && !name) return null;
  const dirHint = str(r.type, str(r.kind, ''));
  const isDir =
    dirHint === 'dir' || dirHint === 'directory' || r.is_dir === true || Array.isArray(r.children);
  const nodePath = path || (parentPath ? `${parentPath}/${name}` : name);
  const children = list(r.children ?? r.entries)
    .map((child) => parseFileNode(child, nodePath))
    .filter((child): child is FileNode => child !== null)
    .sort(sortNodes);
  return {
    name,
    path: nodePath,
    type: isDir ? 'dir' : 'file',
    size: typeof r.size === 'number' ? r.size : undefined,
    children: isDir ? children : undefined,
  };
}

export function sortNodes(a: FileNode, b: FileNode): number {
  if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
  return a.name.localeCompare(b.name);
}

export function parseTree(raw: unknown): FileNode[] {
  const r = rec(raw);
  const source = Array.isArray(raw)
    ? raw
    : list(r.children ?? r.entries ?? r.tree ?? r.nodes ?? r.items);
  return source
    .map((item) => parseFileNode(item, str(r.path)))
    .filter((node): node is FileNode => node !== null)
    .sort(sortNodes);
}

export function parseFileContent(raw: unknown): FileContent {
  const r = rec(raw);
  return {
    path: str(r.path),
    content: str(r.content),
    hash: str(r.hash, str(r.sha, '')),
  };
}

/** Session list: v1.1 `{items:[...]}`, bare arrays still accepted (contract §11.4). */
export function parseSessionList(raw: unknown): Session[] {
  const r = rec(raw);
  const source = Array.isArray(raw) ? raw : list(r.items ?? r.sessions ?? r.data);
  return source
    .map((item) => parseSession(item))
    .filter((session): session is Session => session !== null);
}

export function parseMessagesResponse(raw: unknown): { messages: Message[]; parts: Part[] } {
  const r = rec(raw);
  const source = Array.isArray(raw) ? raw : list(r.messages ?? r.items ?? r.data);
  const messages: Message[] = [];
  const parts: Part[] = [];
  for (const item of source) {
    const message = parseMessage(item);
    if (!message) continue;
    messages.push(message);
    for (const rawPart of list(rec(item).parts)) {
      const part = parsePart(rawPart, message.id);
      if (part) parts.push(part);
    }
  }
  for (const rawPart of list(r.parts)) {
    const part = parsePart(rawPart);
    if (part) parts.push(part);
  }
  return { messages, parts };
}

export function parseDiff(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  const r = rec(raw);
  return str(r.diff, str(r.patch, str(r.text)));
}

/** `GET /api/sessions/{id}/snapshot` → {session, messages, last_seq[, has_more]}. */
export function parseSnapshot(raw: unknown): SessionSnapshot | null {
  const r = rec(raw);
  const session = parseSession(r.session);
  if (!session) return null;
  const { messages, parts } = parseMessagesResponse(r);
  return {
    session,
    messages,
    parts,
    last_seq: num(r.last_seq, num(r.lastSeq, 0)),
    has_more: r.has_more === true,
    oldest_seq: typeof r.oldest_seq === 'number' ? r.oldest_seq : null,
    // T725 (additive, service-side): the read could not reach the session's
    // start. Kept as `true`-only so 「没这个字段」 and 「这一段就是全部」 cannot
    // be confused. T730 turns it into the `replicas` row's 「更早的历史本机
    // 取不到」 hint.
    truncated: r.truncated === true,
  };
}

/** `GET /api/sessions/{id}/messages?limit=…&before=…` → one page + cursor. */
export function parseMessagePage(raw: unknown): {
  messages: Message[];
  parts: Part[];
  has_more: boolean;
  oldest_seq: number | null;
} {
  const r = rec(raw);
  const { messages, parts } = parseMessagesResponse(r);
  return {
    messages,
    parts,
    has_more: r.has_more === true,
    oldest_seq: typeof r.oldest_seq === 'number' ? r.oldest_seq : null,
  };
}
