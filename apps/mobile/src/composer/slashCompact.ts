/**
 * `/compact` on the phone — fold the older transcript into a summary.
 *
 * Same contract as the web/TUI command, kept dependency-free so the mobile test
 * compiles it with the workspace `tsc`:
 *
 *   - `/compact`        → `POST /api/sessions/{id}/compact {"keep": 6}`
 *   - `/compact 12`     → `{"keep": 12}` (the service clamps into 2..40)
 *   - `/compact x`      → **no request**, one usage line
 *
 * A compaction is never a prompt (`send()` routes it here before the POST) and
 * it never deletes messages: the summary only changes the *request window*, so
 * the transcript on screen stays exactly as it was.
 *
 * Refusals are mapped to one readable sentence each — 409 (`turn_running` /
 * `compact_running`), 400 (`nothing_to_compact`), 501 (`compact_unsupported`)
 * — instead of leaking a bare HTTP status.
 */

/** What the composer matches: the head token of the draft. */
export const COMPACT_COMMAND = '/compact';

/** `/api/info.capabilities` entry that advertises the endpoint (core daemons). */
export const COMPACT_CAPABILITY = 'context.compact';

/** The engine default when the body carries no `keep`. */
export const COMPACT_DEFAULT_KEEP = 6;

/** Service-side clamp (`COMPACT_KEEP_MIN/MAX` in the service routes). */
export const COMPACT_KEEP_MIN = 2;
export const COMPACT_KEEP_MAX = 40;

/** i18n keys, one per notice — copy lives in `src/i18n.ts`, never inline here. */
export const COMPACT_NOTICE_KEYS = {
  done: 'mobile.compact.done',
  running: 'mobile.compact.running',
  busy: 'mobile.compact.busy',
  unsupported: 'mobile.compact.unsupported',
  unsupportedAgent: 'mobile.compact.unsupportedAgent',
  nothing: 'mobile.compact.nothing',
  invalid: 'mobile.compact.invalid',
  notConnected: 'mobile.compact.notConnected',
  failed: 'mobile.compact.failed',
} as const;

/** `true` only when `/api/info.capabilities` advertises the endpoint. */
export function compactCapable(capabilities: readonly string[] | null | undefined): boolean {
  return Array.isArray(capabilities) && capabilities.includes(COMPACT_CAPABILITY);
}

/**
 * True for every draft this module owns — `/compact` and `/compact N`. The
 * screen uses it to intercept *before* `sendPrompt`; the parse below decides
 * whether the argument is usable.
 */
export function isCompactCommand(text: string): boolean {
  const head = (typeof text === 'string' ? text.trim() : '').split(/\s+/)[0];
  return head === COMPACT_COMMAND;
}

export type CompactParse =
  | { kind: 'not' }
  | { kind: 'invalid' }
  | { kind: 'keep'; keep: number };

function clampKeep(value: number): number {
  return Math.max(COMPACT_KEEP_MIN, Math.min(COMPACT_KEEP_MAX, Math.trunc(value)));
}

/** `/compact` → 6; `/compact 12` → 12; `/compact 999` → 40; `/compact x` → invalid. */
export function parseCompactCommand(text: string): CompactParse {
  const parts = (typeof text === 'string' ? text.trim() : '').split(/\s+/).filter(Boolean);
  if (parts[0] !== COMPACT_COMMAND) return { kind: 'not' };
  if (parts.length === 1) return { kind: 'keep', keep: COMPACT_DEFAULT_KEEP };
  if (parts.length > 2) return { kind: 'invalid' };
  if (!/^\d+$/.test(parts[1])) return { kind: 'invalid' };
  return { kind: 'keep', keep: clampKeep(Number(parts[1])) };
}

export interface CompactRequest {
  method: 'POST';
  path: string;
  body: { keep: number };
}

/** The one request `/compact` may send. `null` when the session id is empty. */
export function planCompactRequest(sessionId: string, keep: number): CompactRequest | null {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!id) return null;
  return {
    method: 'POST',
    path: `/api/sessions/${encodeURIComponent(id)}/compact`,
    body: { keep: clampKeep(keep) },
  };
}

export interface CompactStats {
  /** Older messages folded into the summary (`dropped_messages`). */
  dropped: number;
  /** Characters the summary occupies (`summary_chars`). */
  summary: number;
  /** Newest messages left verbatim (`kept_messages`). */
  kept: number;
  /** How many compactions this session has had (`count`). */
  count: number;
}

function integer(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

/** Read the numbers the success notice prints; a short body degrades to zeros. */
export function compactStats(raw: unknown): CompactStats {
  const body = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    dropped: integer(body.dropped_messages),
    summary: integer(body.summary_chars),
    kept: integer(body.kept_messages),
    count: integer(body.count),
  };
}

export type CompactOutcome =
  | 'ignored'
  | 'done'
  | 'running'
  | 'busy'
  | 'unsupported'
  | 'nothing'
  | 'invalid'
  | 'not_connected'
  | 'failed';

function errorCode(error: unknown): string {
  const record =
    typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : null;
  if (typeof record?.code === 'string' && record.code) return record.code;
  const body =
    record && typeof record.body === 'object' && record.body !== null
      ? (record.body as Record<string, unknown>)
      : null;
  return typeof body?.code === 'string' ? body.code : '';
}

function errorStatus(error: unknown): number | null {
  const record =
    typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : null;
  const status = record?.status ?? record?.status_code;
  return typeof status === 'number' ? status : null;
}

/** 409 / 400 / 501 → the sentence that unblocks the user; anything else → retry. */
export function compactFailure(error: unknown): { kind: CompactOutcome; key: string } {
  const code = errorCode(error);
  const status = errorStatus(error);
  if (code === 'turn_running' || code === 'compact_running' || status === 409) {
    return { kind: 'busy', key: COMPACT_NOTICE_KEYS.busy };
  }
  if (code === 'nothing_to_compact' || status === 400) {
    return { kind: 'nothing', key: COMPACT_NOTICE_KEYS.nothing };
  }
  // The bit was on (the daemon *can* compact), but this session's agent keeps
  // its own context: an ACP agent answers 501 `compact_unsupported`. Saying
  // "this daemon does not support it" here would be false.
  if (code === 'compact_unsupported' || status === 501) {
    return { kind: 'unsupported', key: COMPACT_NOTICE_KEYS.unsupportedAgent };
  }
  return { kind: 'failed', key: COMPACT_NOTICE_KEYS.failed };
}

export interface CompactClient {
  transport: {
    request<T = unknown>(method: string, path: string, body?: unknown): Promise<T>;
  };
}

export interface CompactDeps {
  /** The draft `send()` matched (`/compact` or `/compact N`, trimmed). */
  text: string;
  sessionId: string;
  /** `turnIsRunning(...)` — the same input as the ■ stop button. */
  running: boolean;
  /** `compactCapable(capabilities)` from this module. */
  capable: boolean;
  /** `api` — `null` while the transport is not connected yet. */
  client: CompactClient | null;
  /** Show one notice; `params` fills the `{dropped}` / `{summary}` holes. */
  notice: (kind: CompactOutcome, key: string, params?: Record<string, string | number>) => void;
}

/**
 * Run `/compact`. Exactly one request on success, **zero** requests for the
 * invalid / running / unsupported / disconnected branches — the caller treats
 * the returned outcome as the branch it took.
 */
export async function runCompactCommand(deps: CompactDeps): Promise<CompactOutcome> {
  const parsed = parseCompactCommand(deps.text);
  if (parsed.kind === 'not') return 'ignored';
  if (parsed.kind === 'invalid') {
    deps.notice('invalid', COMPACT_NOTICE_KEYS.invalid);
    return 'invalid';
  }
  // Compaction folds the transcript; a live turn is still growing it. The
  // service answers 409, but the local check keeps the request off the wire.
  if (deps.running) {
    deps.notice('running', COMPACT_NOTICE_KEYS.running);
    return 'running';
  }
  if (!deps.capable) {
    deps.notice('unsupported', COMPACT_NOTICE_KEYS.unsupported);
    return 'unsupported';
  }
  const plan = planCompactRequest(deps.sessionId, parsed.keep);
  if (!deps.client || !plan) {
    deps.notice('not_connected', COMPACT_NOTICE_KEYS.notConnected);
    return 'not_connected';
  }
  try {
    const raw = await deps.client.transport.request<unknown>(plan.method, plan.path, plan.body);
    const stats = compactStats(raw);
    deps.notice('done', COMPACT_NOTICE_KEYS.done, {
      dropped: stats.dropped,
      summary: stats.summary,
    });
    return 'done';
  } catch (error) {
    const failure = compactFailure(error);
    deps.notice(failure.kind, failure.key);
    return failure.kind;
  }
}
