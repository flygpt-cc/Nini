/**
 * `/consolelog` — the draggable developer window's pure half (2026-12-08).
 *
 * Dependency-free on purpose so node's type stripping can pin it
 * (`scripts/console-log.test.mjs`): command parsing, the cache-hit badge copy,
 * token formatting, the tolerant wire parser, the drag/resize math, the
 * localStorage round-trip and the transcript join.
 *
 * Content boundary (important): a console record holds **metrics only** —
 * request counts, provider usage, the prefix fingerprint and response counts.
 * The response text itself lives in `messages`/`parts`; `transcriptTextByTurn`
 * joins it by `turn`, so history is never copied into the console log.
 */

export const CONSOLE_LOG_CAPABILITY = 'console.log';
/** What the composer matches: `/consolelog` exactly, nothing else. */
export const CONSOLE_LOG_COMMAND = '/consolelog';
/** Window event the composer dispatches; the window toggles on it. */
export const CONSOLE_LOG_EVENT = 'nini:toggle-console-log';
/** One localStorage key for both position and size. */
export const CONSOLE_LOG_STORAGE_KEY = 'nini.consolelog.box';
export const CONSOLE_LOG_LIMIT = 50;
export const CONSOLE_LOG_PAGE_MAX = 200;
/** The list truncates a response to this many characters (expand shows all). */
export const CONSOLE_LOG_TEXT_LIMIT = 200;

export interface ConsoleLogBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ConsoleLogViewport {
  width: number;
  height: number;
}

export const CONSOLE_LOG_MIN_WIDTH = 360;
export const CONSOLE_LOG_MIN_HEIGHT = 240;

/* ------------------------------------------------------------------ command */

/** True for the one local command the composer owns: `/consolelog`. */
export function isConsoleLogCommand(text: string): boolean {
  return text.trim() === CONSOLE_LOG_COMMAND;
}

export interface ConsoleLogCommandHost {
  dispatchEvent(event: Event): boolean;
}

/** One event object that works in the browser and in node's test runtime. */
export function consoleLogEvent(): Event {
  const Ctor =
    typeof globalThis.CustomEvent === 'function' ? globalThis.CustomEvent : globalThis.Event;
  return new Ctor(CONSOLE_LOG_EVENT);
}

/**
 * The composer's submit gate. Returns `true` when the draft was a local command
 * and must **not** reach `sendPrompt`; it only dispatches the toggle event.
 * Anything else returns `false` and the normal send path runs untouched.
 */
export function handleConsoleLogSubmit(text: string, host: ConsoleLogCommandHost): boolean {
  if (!isConsoleLogCommand(text)) return false;
  host.dispatchEvent(consoleLogEvent());
  return true;
}

/* ------------------------------------------------------------------ numbers */

/** `12345` → `12.3k`, `9000` → `9.0k`, `678` → `678`, `1_200_000` → `1.2m`. */
export function formatTokens(value: number | null | undefined): string {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return '0';
  const abs = Math.abs(n);
  const oneDecimal = (scaled: number) => (Math.round(scaled * 10) / 10).toFixed(1);
  if (abs >= 1_000_000) return `${oneDecimal(n / 1_000_000)}m`;
  if (abs >= 1_000) return `${oneDecimal(n / 1_000)}k`;
  return String(Math.trunc(n));
}

export type CacheTone = 'good' | 'warn' | 'bad' | 'none';

/**
 * `≥80%` green, `40–80%` yellow, `<40%` red, unknown grey.
 *
 * The thresholds are inclusive at the bottom of each band (0.8 is green, 0.4
 * is yellow) so the badge copy and the colour never disagree on a boundary.
 */
export function cacheTone(rate: number | null | undefined): CacheTone {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return 'none';
  if (rate >= 0.8) return 'good';
  if (rate >= 0.4) return 'warn';
  return 'bad';
}

export interface CacheHitCopy {
  text: string;
  tone: CacheTone;
}

/** `0.729` → `{text:'72.9%', tone:'warn'}`; `null` → `{text:'—', tone:'none'}`. */
export function formatCacheHit(rate: number | null | undefined): CacheHitCopy {
  const tone = cacheTone(rate);
  if (tone === 'none') return { text: '—', tone };
  const pct = Math.round(Math.max(0, Number(rate)) * 1000) / 10;
  return { text: `${pct.toFixed(1)}%`, tone };
}

/** Shared by the badge and the top summary (`0.729` → `72.9%`, `null` → `—`). */
export function formatRate(rate: number | null | undefined): string {
  return formatCacheHit(rate).text;
}

/* -------------------------------------------------------------------- parse */

export type ConsoleReason =
  | 'first_call'
  | 'model_changed'
  | 'provider_changed'
  | 'system_changed'
  | 'tools_changed'
  | 'history_trimmed'
  | 'message_inserted'
  | 'provider_cache_miss'
  | 'none';

export interface ConsoleLogRequest {
  messages: number;
  chars: number;
  tools: number;
  roles: Record<string, number>;
}

/** Counts only — the text is joined from the transcript by `turn`. */
export interface ConsoleLogResponse {
  text_chars: number;
  tool_calls: number;
}

export interface ConsoleLogUsage {
  input: number;
  output: number;
  cached: number;
  reasoning: number;
}

export interface ConsolePrefix {
  system_hash: string;
  tools_hash: string;
  message_ids?: string[];
  message_hashes?: string[];
  common_prefix: number | null;
  diverged_at: number | null;
  reason: ConsoleReason;
}

export interface ConsoleLogRecord {
  id: string;
  at: string;
  started_at?: string;
  finished_at?: string;
  turn: string;
  model: string;
  status?: 'running' | 'done';
  source?: 'db' | 'memory' | 'live';
  request: ConsoleLogRequest;
  prefix?: ConsolePrefix;
  response: ConsoleLogResponse;
  usage: ConsoleLogUsage;
  cache_hit_rate: number | null;
  duration_ms: number;
  error?: string;
}

const REASONS: ReadonlySet<string> = new Set<ConsoleReason>([
  'first_call',
  'model_changed',
  'provider_changed',
  'system_changed',
  'tools_changed',
  'history_trimmed',
  'message_inserted',
  'provider_cache_miss',
  'none',
]);

function count(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function optionalNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function parsePrefix(raw: unknown): ConsolePrefix {
  const row = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const reason = text(row.reason);
  const ids = Array.isArray(row.message_ids)
    ? row.message_ids.filter((item): item is string => typeof item === 'string')
    : [];
  const hashes = Array.isArray(row.message_hashes)
    ? row.message_hashes.filter((item): item is string => typeof item === 'string')
    : [];
  return {
    system_hash: text(row.system_hash),
    tools_hash: text(row.tools_hash),
    message_ids: ids,
    message_hashes: hashes,
    common_prefix: optionalNumber(row.common_prefix),
    diverged_at: optionalNumber(row.diverged_at),
    reason: (REASONS.has(reason) ? reason : 'none') as ConsoleReason,
  };
}

export function parseConsoleRecord(entry: unknown): ConsoleLogRecord | null {
  if (!entry || typeof entry !== 'object') return null;
  const row = entry as Record<string, unknown>;
  const request = (row.request && typeof row.request === 'object' ? row.request : {}) as Record<
    string,
    unknown
  >;
  const response = (row.response &&
    typeof row.response === 'object' ? row.response : {}) as Record<string, unknown>;
  const usage = (row.usage && typeof row.usage === 'object' ? row.usage : {}) as Record<
    string,
    unknown
  >;
  const roles: Record<string, number> = {};
  if (request.roles && typeof request.roles === 'object') {
    for (const [role, n] of Object.entries(request.roles as Record<string, unknown>)) {
      roles[role] = count(n);
    }
  }
  const started = text(row.started_at) || text(row.at);
  const record: ConsoleLogRecord = {
    id: text(row.id) || `call_${Math.random().toString(36).slice(2, 8)}`,
    at: text(row.at) || started,
    started_at: started,
    finished_at: text(row.finished_at) || undefined,
    turn: text(row.turn),
    model: text(row.model),
    status: row.status === 'running' ? 'running' : 'done',
    request: {
      messages: count(request.messages),
      chars: count(request.chars),
      tools: count(request.tools),
      roles,
    },
    prefix: parsePrefix(row.prefix),
    // No `preview` here on purpose: the response text comes from the transcript.
    response: {
      text_chars: count(response.text_chars),
      tool_calls: count(response.tool_calls),
    },
    usage: {
      input: count(usage.input),
      output: count(usage.output),
      cached: count(usage.cached),
      reasoning: count(usage.reasoning),
    },
    cache_hit_rate: optionalNumber(row.cache_hit_rate),
    duration_ms: count(row.duration_ms),
  };
  if (typeof row.source === 'string' && ['db', 'memory', 'live'].includes(row.source)) {
    record.source = row.source as 'db' | 'memory' | 'live';
  }
  if (typeof row.error === 'string' && row.error) record.error = row.error;
  return record;
}

export interface ConsoleLogPage {
  items: ConsoleLogRecord[];
  hasMore: boolean;
  nextBefore: string | null;
  source: 'db' | 'memory';
}

/** Tolerant page parser: an older service without paging degrades gracefully. */
export function parseConsoleLogPage(raw: unknown): ConsoleLogPage {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(body.items)
      ? body.items
      : [];
  const items = list
    .map((entry) => parseConsoleRecord(entry))
    .filter((item): item is ConsoleLogRecord => item !== null);
  return {
    items,
    hasMore: body.has_more === true,
    nextBefore: typeof body.next_before === 'string' ? body.next_before : null,
    source: body.source === 'memory' ? 'memory' : 'db',
  };
}

/** The legacy single-shot form (tests / an older service). */
export function parseConsoleLog(raw: unknown): ConsoleLogRecord[] {
  return parseConsoleLogPage(raw).items;
}

/* ---------------------------------------------------------------- transport */

export interface ConsoleLogTransport {
  transport: {
    request<T>(
      method: string,
      path: string,
      body?: unknown,
      options?: { signal?: AbortSignal; cache?: boolean },
    ): Promise<T>;
  };
}

export function consoleLogPath(
  sessionId: string,
  limit = CONSOLE_LOG_LIMIT,
  before?: string | null,
): string {
  const query = new URLSearchParams({ limit: String(limit) });
  if (before) query.set('before', before);
  return `/api/sessions/${encodeURIComponent(sessionId)}/console-log?${query.toString()}`;
}

/** Read-only: `GET …/console-log` → one page (tolerant). */
export async function fetchConsoleLogPage(
  client: ConsoleLogTransport,
  sessionId: string,
  limit = CONSOLE_LOG_LIMIT,
  before?: string | null,
  signal?: AbortSignal,
): Promise<ConsoleLogPage> {
  const raw = await client.transport.request<unknown>(
    'GET',
    consoleLogPath(sessionId, limit, before),
    undefined,
    { cache: false, ...(signal ? { signal } : {}) },
  );
  return parseConsoleLogPage(raw);
}

export async function fetchConsoleLog(
  client: ConsoleLogTransport,
  sessionId: string,
  limit = CONSOLE_LOG_LIMIT,
  signal?: AbortSignal,
): Promise<ConsoleLogRecord[]> {
  return (await fetchConsoleLogPage(client, sessionId, limit, null, signal)).items;
}

/** `501 console_log_unsupported` (an ACP agent has no per-call ring). */
export function isConsoleLogUnsupported(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  const status = (error as { status?: unknown }).status;
  return code === 'console_log_unsupported' || status === 501;
}

/* --------------------------------------------------- transcript join by turn */

/**
 * `turn` → assistant text, straight from `GET …/snapshot` (or a messages page).
 *
 * The console log stores counts only; this is where the real response text is
 * read. A call whose message is gone (deleted / trimmed) simply has no entry —
 * the UI then says so instead of inventing text.
 */
export function transcriptTextByTurn(raw: unknown): Record<string, string> {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const looseParts = Array.isArray(body.parts) ? body.parts : [];
  const partsByMessage: Record<string, string[]> = {};
  for (const part of looseParts) {
    if (!part || typeof part !== 'object') continue;
    const row = part as Record<string, unknown>;
    if (row.type !== 'text') continue;
    const messageId = text(row.message_id);
    if (!messageId) continue;
    (partsByMessage[messageId] ??= []).push(text(row.text));
  }
  const out: Record<string, string> = {};
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const row = message as Record<string, unknown>;
    if (row.role !== 'assistant') continue;
    const data = (row.data && typeof row.data === 'object' ? row.data : {}) as Record<
      string,
      unknown
    >;
    const turn = text(row.turn) || text(data.turn);
    if (!turn) continue;
    const inline = Array.isArray(row.parts)
      ? row.parts
          .filter((part): part is Record<string, unknown> => Boolean(part) && typeof part === 'object')
          .filter((part) => part.type === 'text')
          .map((part) => text(part.text))
      : [];
    const fromLoose = partsByMessage[text(row.id)] ?? [];
    const joined = [...inline, ...fromLoose].filter(Boolean).join('\n');
    if (joined) out[turn] = joined;
  }
  return out;
}

export const TRANSCRIPT_SNAPSHOT_LIMIT = 200;

/** `GET …/snapshot?limit=200` → turn → text (the only source of response text). */
export async function fetchTranscriptTurns(
  client: ConsoleLogTransport,
  sessionId: string,
  signal?: AbortSignal,
): Promise<Record<string, string>> {
  const raw = await client.transport.request<unknown>(
    'GET',
    `/api/sessions/${encodeURIComponent(sessionId)}/snapshot?limit=${TRANSCRIPT_SNAPSHOT_LIMIT}`,
    undefined,
    { cache: false, ...(signal ? { signal } : {}) },
  );
  return transcriptTextByTurn(raw);
}

/* ------------------------------------------------------- drag / resize math */

export function defaultConsoleLogBox(viewport: ConsoleLogViewport): ConsoleLogBox {
  const w = Math.min(560, Math.max(CONSOLE_LOG_MIN_WIDTH, viewport.width - 32));
  const h = Math.min(460, Math.max(CONSOLE_LOG_MIN_HEIGHT, viewport.height - 96));
  return clampConsoleLogBox(
    {
      x: Math.max(0, viewport.width - w - 40),
      y: Math.max(0, Math.round(viewport.height * 0.14)),
      w,
      h,
    },
    viewport,
  );
}

/** Keep the whole window inside the viewport (a huge box pins to 0,0). */
export function clampConsoleLogBox(
  box: ConsoleLogBox,
  viewport: ConsoleLogViewport,
): ConsoleLogBox {
  const w = Math.max(0, Math.min(box.w, viewport.width));
  const h = Math.max(0, Math.min(box.h, viewport.height));
  const x = Math.max(0, Math.min(box.x, viewport.width - w));
  const y = Math.max(0, Math.min(box.y, viewport.height - h));
  return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
}

/**
 * Pointer-drag: `pointermove` at `pointer` with the pointer having gone down at
 * `start`, moving the window by the same delta and clamping it into the viewport.
 */
export function moveConsoleLogBox(
  origin: ConsoleLogBox,
  start: { x: number; y: number },
  pointer: { x: number; y: number },
  viewport: ConsoleLogViewport,
): ConsoleLogBox {
  return clampConsoleLogBox(
    {
      ...origin,
      x: origin.x + (pointer.x - start.x),
      y: origin.y + (pointer.y - start.y),
    },
    viewport,
  );
}

/** Bottom-right resize: width/height follow the pointer, clamped to the viewport. */
export function resizeConsoleLogBox(
  origin: ConsoleLogBox,
  start: { x: number; y: number },
  pointer: { x: number; y: number },
  viewport: ConsoleLogViewport,
): ConsoleLogBox {
  const maxW = Math.max(CONSOLE_LOG_MIN_WIDTH, viewport.width - origin.x);
  const maxH = Math.max(CONSOLE_LOG_MIN_HEIGHT, viewport.height - origin.y);
  return clampConsoleLogBox(
    {
      ...origin,
      w: Math.min(Math.max(CONSOLE_LOG_MIN_WIDTH, origin.w + (pointer.x - start.x)), maxW),
      h: Math.min(Math.max(CONSOLE_LOG_MIN_HEIGHT, origin.h + (pointer.y - start.y)), maxH),
    },
    viewport,
  );
}

/* ---------------------------------------------------------------- persistence */

export interface ConsoleLogStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function finiteBox(value: unknown): value is ConsoleLogBox {
  if (!value || typeof value !== 'object') return false;
  const box = value as Record<string, unknown>;
  return ['x', 'y', 'w', 'h'].every((key) => Number.isFinite(Number(box[key])));
}

/** The saved position/size, or `null` when absent/corrupt (caller uses default). */
export function loadConsoleLogBox(
  storage: ConsoleLogStorage | null | undefined,
): ConsoleLogBox | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(CONSOLE_LOG_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return finiteBox(parsed) ? (parsed as ConsoleLogBox) : null;
  } catch {
    return null;
  }
}

/** Persist the box; a disabled/private-mode storage is a silent no-op. */
export function saveConsoleLogBox(
  storage: ConsoleLogStorage | null | undefined,
  box: ConsoleLogBox,
): void {
  if (!storage) return;
  try {
    storage.setItem(CONSOLE_LOG_STORAGE_KEY, JSON.stringify(box));
  } catch {
    /* private mode / quota: the window still moves, it just forgets */
  }
}

/* ------------------------------------------------------------------- display */

function two(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * Local time, with the date when it is not today: a history that spans a
 * restart (or days) must never render two different days as `10:04:03`.
 */
export function formatCallDateTime(at: string, now = new Date()): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '—';
  const time = `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) return time;
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${time}`;
}

/** The last 6 characters of a turn id (the readable tail of `turn_…`). */
export function shortTurn(turn: string): string {
  const value = turn.trim();
  if (!value) return '—';
  return value.length <= 6 ? value : value.slice(-6);
}

/** First 6 chars of a 12-char prefix hash (the UI's old→new comparison). */
export function shortHash(hash: string | null | undefined): string {
  const value = String(hash ?? '');
  return value ? value.slice(0, 6) : '—';
}


/* ------------------------------------------------------------- live state */

export interface ConsoleCallLive extends ConsoleLogRecord {
  status: 'running' | 'done';
  session?: string;
  /** Last ≤200 chars of `part.delta` while the call is streaming (UI only). */
  live: string;
}

export interface ConsoleLogLiveState {
  calls: Record<string, ConsoleCallLive>;
  order: string[];
}

export const EMPTY_CONSOLE_LOG: ConsoleLogLiveState = { calls: {}, order: [] };

const EMPTY_REQUEST: ConsoleLogRequest = { messages: 0, chars: 0, tools: 0, roles: {} };
const EMPTY_RESPONSE: ConsoleLogResponse = { text_chars: 0, tool_calls: 0 };
const EMPTY_USAGE: ConsoleLogUsage = { input: 0, output: 0, cached: 0, reasoning: 0 };

function startedKey(record: ConsoleLogRecord): string {
  return record.started_at || record.at || '';
}

function sortedOrder(calls: Record<string, ConsoleCallLive>, ids: string[]): string[] {
  return [...new Set(ids)].sort((a, b) => {
    const left = startedKey(calls[a]);
    const right = startedKey(calls[b]);
    if (left === right) return 0;
    return left < right ? 1 : -1; // newest first
  });
}

function toLive(record: ConsoleLogRecord, session?: string): ConsoleCallLive {
  return {
    ...record,
    status: record.status === 'running' ? 'running' : 'done',
    session,
    live: '',
  };
}

/** `console.call.started` → insert (or refresh) the running card. */
export function applyStarted(state: ConsoleLogLiveState, data: unknown): ConsoleLogLiveState {
  const raw = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  const callId = String(raw.call_id ?? '');
  if (!callId) return state;
  const existing = state.calls[callId];
  const prefix = parsePrefix(raw.prefix);
  if (existing) {
    return {
      ...state,
      calls: {
        ...state.calls,
        [callId]: {
          ...existing,
          model: String(raw.model ?? existing.model),
          turn: String(raw.turn ?? existing.turn),
          session: typeof raw.session === 'string' ? raw.session : existing.session,
          request: parseRequest(raw.request) ?? existing.request,
          prefix: prefix.system_hash || prefix.tools_hash ? prefix : existing.prefix,
          // Never downgrade a card that already finished (a replayed start).
          status: existing.status,
        },
      },
    };
  }
  const record: ConsoleLogRecord = {
    id: callId,
    at: String(raw.started_at ?? ''),
    started_at: String(raw.started_at ?? ''),
    turn: String(raw.turn ?? ''),
    model: String(raw.model ?? ''),
    status: 'running',
    request: parseRequest(raw.request) ?? { ...EMPTY_REQUEST },
    prefix,
    response: { ...EMPTY_RESPONSE },
    usage: { ...EMPTY_USAGE },
    cache_hit_rate: null,
    duration_ms: 0,
  };
  const call = toLive(record, typeof raw.session === 'string' ? raw.session : undefined);
  return { calls: { ...state.calls, [callId]: call }, order: [callId, ...state.order] };
}

function parseRequest(value: unknown): ConsoleLogRequest | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  const roles: Record<string, number> = {};
  if (row.roles && typeof row.roles === 'object') {
    for (const [role, n] of Object.entries(row.roles as Record<string, unknown>)) {
      const count = Number(n);
      roles[role] = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
    }
  }
  const n = (v: unknown) => {
    const parsed = Number(v ?? 0);
    return Number.isFinite(parsed) ? Math.max(0, Math.trunc(parsed)) : 0;
  };
  return { messages: n(row.messages), chars: n(row.chars), tools: n(row.tools), roles };
}

function parseUsage(value: unknown): ConsoleLogUsage {
  if (!value || typeof value !== 'object') return { ...EMPTY_USAGE };
  const row = value as Record<string, unknown>;
  const n = (v: unknown) => {
    const parsed = Number(v ?? 0);
    return Number.isFinite(parsed) ? Math.max(0, Math.trunc(parsed)) : 0;
  };
  return {
    input: n(row.input),
    output: n(row.output),
    cached: n(row.cached),
    reasoning: n(row.reasoning),
  };
}

function parseResponse(value: unknown): ConsoleLogResponse {
  if (!value || typeof value !== 'object') return { ...EMPTY_RESPONSE };
  const row = value as Record<string, unknown>;
  const n = (v: unknown) => {
    const parsed = Number(v ?? 0);
    return Number.isFinite(parsed) ? Math.max(0, Math.trunc(parsed)) : 0;
  };
  return { text_chars: n(row.text_chars), tool_calls: n(row.tool_calls) };
}

/** `console.call.finished` → complete the same `call_id`; never a second card. */
export function applyFinished(state: ConsoleLogLiveState, data: unknown): ConsoleLogLiveState {
  const raw = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  const callId = String(raw.call_id ?? '');
  if (!callId) return state;
  const existing = state.calls[callId];
  const rate = typeof raw.cache_hit_rate === 'number' ? raw.cache_hit_rate : null;
  const duration = Number(raw.duration_ms ?? 0);
  const error = typeof raw.error === 'string' && raw.error ? raw.error : undefined;
  const prefix =
    raw.prefix && typeof raw.prefix === 'object' ? parsePrefix(raw.prefix) : existing?.prefix;
  const finishedAt = new Date().toISOString();
  if (existing) {
    return {
      ...state,
      calls: {
        ...state.calls,
        [callId]: {
          ...existing,
          status: 'done',
          usage: parseUsage(raw.usage),
          response: parseResponse(raw.response),
          cache_hit_rate: rate,
          duration_ms: Number.isFinite(duration) ? Math.max(0, Math.trunc(duration)) : 0,
          finished_at: finishedAt,
          ...(prefix ? { prefix } : {}),
          ...(error ? { error } : {}),
        },
      },
    };
  }
  // A finished frame with no start (the window opened mid-call, or a dropped
  // start): insert it so the call is not lost, with the fields we do have.
  const record: ConsoleLogRecord = {
    id: callId,
    at: finishedAt,
    started_at: finishedAt,
    finished_at: finishedAt,
    turn: '',
    model: '',
    status: 'done',
    request: { ...EMPTY_REQUEST },
    prefix,
    response: parseResponse(raw.response),
    usage: parseUsage(raw.usage),
    cache_hit_rate: rate,
    duration_ms: Number.isFinite(duration) ? Math.max(0, Math.trunc(duration)) : 0,
    ...(error ? { error } : {}),
  };
  return {
    calls: { ...state.calls, [callId]: toLive(record) },
    order: [callId, ...state.order],
  };
}

/**
 * `part.delta` → append to the newest **running** card of that session.
 *
 * Only the tail is kept (default 200 chars), so a long reasoning stream cannot
 * grow the window's memory. The text/reasoning distinction is not on the wire;
 * either is useful as "what the model is producing right now".
 */
export function applyDelta(
  state: ConsoleLogLiveState,
  session: string | undefined,
  delta: string,
  cap = CONSOLE_LOG_TEXT_LIMIT,
): ConsoleLogLiveState {
  if (!delta) return state;
  const callId = state.order.find(
    (id) => state.calls[id]?.status === 'running' && state.calls[id]?.session === session,
  );
  if (!callId) return state;
  const current = state.calls[callId];
  const live = (current.live + delta).slice(-Math.max(1, cap));
  return {
    ...state,
    calls: { ...state.calls, [callId]: { ...current, live } },
  };
}

/**
 * Merge a page (seed / older history / reconnect) by `call_id`.
 *
 * Existing live cards are kept: a running call is not in the database yet, and
 * a finished one must not lose its live tail. Ordering is always newest-first by
 * `started_at`.
 */
export function mergeItems(
  state: ConsoleLogLiveState,
  items: ConsoleLogRecord[],
  session?: string,
): ConsoleLogLiveState {
  if (items.length === 0) return state;
  const calls = { ...state.calls };
  for (const item of items) {
    const existing = calls[item.id];
    if (existing) {
      calls[item.id] = {
        ...existing,
        ...item,
        status: existing.status === 'running' ? 'running' : (item.status ?? 'done'),
        // The text was joined from the transcript, never from history rows.
        live: existing.live,
        session: existing.session ?? session,
      };
    } else {
      calls[item.id] = toLive(item, session);
    }
  }
  return { calls, order: sortedOrder(calls, [...state.order, ...items.map((item) => item.id)]) };
}

export interface ConsoleSummary {
  total: number;
  /** Mean cache hit rate over calls that reported usage; `null` when none did. */
  hitRate: number | null;
  /** Mean over the newest five rated calls. */
  recent5: number | null;
  /** Calls whose hit rate is below 40 %. */
  low: number;
  /** Most frequent break reason (none / first_call excluded). */
  topReason: { reason: ConsoleReason; count: number } | null;
}

export function consoleSummary(state: ConsoleLogLiveState): ConsoleSummary {
  const done = state.order.map((id) => state.calls[id]).filter(Boolean);
  const rated = done
    .map((call) => call.cache_hit_rate)
    .filter((rate): rate is number => rate !== null && Number.isFinite(rate));
  const mean = (values: number[]) =>
    values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
  const counts = new Map<ConsoleReason, number>();
  for (const call of done) {
    const reason = call.prefix?.reason;
    if (!reason || reason === 'none' || reason === 'first_call') continue;
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  let top: { reason: ConsoleReason; count: number } | null = null;
  for (const [reason, count] of counts) {
    if (!top || count > top.count) top = { reason, count };
  }
  return {
    total: done.length,
    hitRate: mean(rated),
    recent5: mean(rated.slice(0, 5)),
    low: rated.filter((rate) => rate < 0.4).length,
    topReason: top,
  };
}

export const REASON_FILTERS: ReadonlyArray<ConsoleReason | 'all'> = [
  'all',
  'system_changed',
  'tools_changed',
  'history_trimmed',
  'message_inserted',
  'model_changed',
  'provider_cache_miss',
];

/** Filter by the (settled) break reason; `all` keeps everything. */
export function filterCalls(
  state: ConsoleLogLiveState,
  reason: ConsoleReason | 'all',
): ConsoleCallLive[] {
  const calls = state.order.map((id) => state.calls[id]).filter(Boolean);
  if (reason === 'all') return calls;
  return calls.filter((call) => call.prefix?.reason === reason);
}

/**
 * Whether the body should stick to the bottom. The window only auto-scrolls
 * while the user is already at the bottom; scrolling up pins the view where the
 * user left it until they return.
 */
export function shouldFollowScroll(metrics: {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}): boolean {
  const distance = metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight;
  return distance <= 8;
}

/** A reconnect (`status` not connected → connected) refetches history once. */
export function reconnectRefetch(previous: string, next: string): boolean {
  return previous !== 'connected' && next === 'connected';
}

/** Parse a raw record with the shared tolerant parser (used by node tests). */
export function recordFrom(raw: unknown): ConsoleCallLive | null {
  const record = parseConsoleRecord(raw);
  return record ? toLive(record) : null;
}

/**
 * Keeping the reading position when an older page is prepended: the new scroll
 * offset is the old one plus however much the content grew above the viewport.
 */
export function scrollAfterPrepend(
  pending: { height: number; top: number },
  scrollHeight: number,
): number {
  return pending.top + Math.max(0, scrollHeight - pending.height);
}
