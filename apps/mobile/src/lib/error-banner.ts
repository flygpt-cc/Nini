/**
 * T703 — what the error banner says, in one place (pure, no React Native).
 *
 * ## Why this module exists
 *
 * `reportError()` in `store/StoreProvider.tsx` used to flatten whatever it was
 * handed with `String(error)`. That is correct for an `Error` but produces
 * `[object Object]` for everything else — and the store *is* handed non-Errors:
 * the SDK's socket layer forwards the platform's WebSocket error **event**
 * (`http-transport.ts` → `options.onError?.(event)`), which is a plain object.
 * A transport that answers a 404 with a plain-text body (an older daemon, a
 * stub) instead hands over the string `NOT_FOUND /api/sessions/<id>/messages`,
 * which is just as unreadable in a banner.
 *
 * So the banner has two layers:
 *
 *   - **title** — one short, localized sentence for the *family* of failure
 *     (connection lost / session gone / service error / unknown). A message
 *     that is already a human sentence (e.g. 「未连接 service，无法发送消息」)
 *     stays the title, because it is more specific than any family label.
 *   - **detail** — the raw `code` / `status` / `path` / `message`, shown only
 *     when the user expands the banner. It is never `[object Object]`: an
 *     object without the known fields is rendered as JSON (or its keys), never
 *     via `String(value)`.
 *
 * No imports from React Native on purpose: `scripts/error-banner.test.mjs`
 * compiles this file with `tsc` and drives it in node, for both languages.
 */

import { t as translate } from '../i18n';

/** The sentence families the banner knows how to name. */
export type ErrorFamily = 'connection' | 'sessionGone' | 'server' | 'unknown' | 'permission';

/** `t(key, params)` — narrow so a test can pin copy without the i18n runtime. */
export type Translate = (key: string, params?: Record<string, string | number>) => string;

/** Structural shape only: SDK errors are `Error`s that *also* carry these. */
export interface ErrorLike {
  message?: unknown;
  code?: unknown;
  status?: unknown;
  path?: unknown;
  detail?: unknown;
  body?: unknown;
  capability?: unknown;
}

export interface ErrorBannerCopy {
  family: ErrorFamily;
  /** The folded sentence — never raw code / path / `[object Object]`. */
  title: string;
  /**
   * T1217: the one-line follow-up a capability refusal needs (which permission
   * the host has to enable). Rendered under the title, never hidden behind
   * 「详情」 — the guest needs it to know what to ask the host for.
   */
  hint?: string;
  /** The folded-away technical line (`code` / `status` / `path` / message). */
  detail: string;
}

/**
 * T1217 — contract §43 capability refusal, the phone copy.
 *
 * Same two shapes as the web console (`apps/web/src/lib/errorCopy.ts`):
 *
 *   - `code === 'agent_tools_denied'` (T1141): a session that executes host
 *     tools, said in the guest's words (A);
 *   - any other `403` carrying `capability`: 「缺少权限：<capability>」 (B), so a
 *     new capability bit does not need a client release.
 */
export interface CapabilityDeniedCopy {
  capability: string;
  title: string;
  hint: string;
}

export interface CapabilityDeniedInput {
  code?: string;
  status?: number | null;
  capability?: string;
  body?: unknown;
}

export function capabilityDeniedCopy(
  input: CapabilityDeniedInput,
  t: Translate = translate,
): CapabilityDeniedCopy | null {
  const body =
    input.body && typeof input.body === 'object'
      ? (input.body as Record<string, unknown>)
      : ({} as Record<string, unknown>);
  const capability = textOf(input.capability) || textOf(body.capability);
  const code = textOf(input.code) || textOf(body.code);
  if (code === 'agent_tools_denied') {
    const named = capability || 'agents.tools';
    return {
      capability: named,
      title: t('error.agentToolsDenied.title'),
      hint: t('error.agentToolsDenied.body', { capability: named }),
    };
  }
  // `capability` only appears on a §43 refusal; when a caller passed a status it
  // must be the 403 (a 200/500 body never becomes 「缺少权限」).
  const denied =
    input.status === null ||
    input.status === undefined ||
    input.status === 403 ||
    code === 'guest_forbidden';
  if (!denied || !capability) return null;
  return {
    capability,
    title: t('error.capabilityDenied.title', { capability }),
    hint: t('error.capabilityDenied.body', { capability }),
  };
}

/** The capability a refusal names, whether on the error or inside its body. */
export function errorCapability(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const record = error as ErrorLike;
  const direct = textOf(record.capability);
  if (direct) return direct;
  const body = record.body;
  if (!body || typeof body !== 'object') return '';
  return textOf((body as ErrorLike).capability);
}

const FAMILY_KEYS: Record<ErrorFamily, string> = {
  connection: 'mobile.errorBanner.family.connection',
  sessionGone: 'mobile.errorBanner.family.sessionGone',
  server: 'mobile.errorBanner.family.server',
  unknown: 'mobile.errorBanner.family.unknown',
  // Never read: a permission refusal returns its own copy before the family
  // lookup (the title carries the capability, so it cannot be a static key).
  permission: 'mobile.errorBanner.family.unknown',
};

/** Codes the SDK / transports use for "the link, not the request, failed". */
const CONNECTION_CODES = new Set([
  'socket',
  'stream',
  'connect',
  'connection',
  'network',
  'network_error',
  'timeout',
  'rpc_timeout',
  'rpc_offline',
  'rpc_disconnected',
  'websocket',
  'websocket_unavailable',
  'relay',
  'relay_error',
  'relay_fatal',
  'relay_closed',
  'offline',
  'econnrefused',
  'enotfound',
  'econnreset',
  'etimedout',
]);

/** Codes the SDK / service use for "this session is not there (any more)". */
const GONE_CODES = new Set([
  'not_found',
  'http_404',
  'session_not_found',
  'project_not_found',
  'queue_item_not_found',
]);

const SERVER_CODES = new Set([
  'internal',
  'server_error',
  'internal_error',
  'bad_gateway',
  'service_unavailable',
  'upstream_error',
  'invalid_response',
  'conflict',
  'unauthorized',
  'validation_error',
]);

/** `NOT_FOUND /api/sessions/<id>/messages` — a plain-text body from a route. */
const CODE_PATH_MESSAGE = /^[A-Z][A-Z0-9_]*\s+\/api\//;
const CONNECTION_MESSAGE =
  /(ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|Network request failed|fetch failed|Failed to fetch|Unable to resolve host|websocket|socket|连接(失败|断开|被关闭)|无法连接|超时|timed?\s?out)/i;
const SESSION_PATH = /\/api\/sessions(\/|\?|$)/;

function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function statusOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function keysOf(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  try {
    return Object.keys(value as Record<string, unknown>).join(', ');
  } catch {
    return '';
  }
}

/** JSON when possible; keys otherwise. Never `String(object)`. */
export function safeStringify(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  try {
    const json = JSON.stringify(value);
    if (typeof json === 'string' && json.length > 0 && json !== '{}') return json;
  } catch {
    // Circular (or otherwise unserialisable): fall through to the key list.
  }
  const keys = keysOf(value);
  return keys ? `{${keys}}` : '{}';
}

/** The message to show when there is no more specific sentence: '' when none. */
export function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message || error.name || '';
  if (typeof error === 'string') return error.trim();
  if (error && typeof error === 'object') {
    const message = textOf((error as ErrorLike).message);
    if (message) return message;
    return '';
  }
  if (error === null || error === undefined) return '';
  return String(error);
}

/**
 * The raw technical line: `message`, then `code=…`, `status=…`, `path=…`.
 *
 * Every segment is optional; an object with none of the known fields falls back
 * to JSON. Capped so one pathological payload cannot grow the banner.
 */
export function errorDetail(error: unknown, maxLength = 400): string {
  const lines: string[] = [];
  const push = (line: string): void => {
    const trimmed = line.trim();
    if (trimmed) lines.push(trimmed);
  };

  const message = errorMessageOf(error);
  const eventType =
    error && typeof error === 'object'
      ? textOf((error as { type?: unknown }).type) || textOf((error as { _type?: unknown })._type)
      : '';
  if (
    eventType &&
    error &&
    typeof error === 'object' &&
    ('isTrusted' in error || '_type' in error || 'target' in error || '_target' in error)
  ) {
    // A platform event (the WebSocket `onerror` payload): its JSON is a pile of
    // `_defaultPrevented` / `_timeStamp` internals, so name it instead.
    push(`event: ${eventType}`);
    return lines.join('\n');
  }
  if (error instanceof Error) {
    push(`${error.name || 'Error'}: ${error.message || ''}`);
  } else if (typeof error === 'string') {
    push(error);
  } else if (error && typeof error === 'object') {
    const record = error as ErrorLike;
    const nested =
      record.body && typeof record.body === 'object'
        ? (record.body as ErrorLike)
        : undefined;
    if (message) push(`message: ${message}`);
    const code = textOf(record.code) || textOf(nested?.code);
    const status = statusOf(record.status) ?? statusOf(nested?.status);
    const path = textOf(record.path) || textOf(nested?.path);
    const detail = textOf(record.detail);
    if (code) push(`code: ${code}`);
    if (status !== null) push(`status: ${status}`);
    if (path) push(`path: ${path}`);
    if (detail) push(`detail: ${detail}`);
    if (lines.length === 0) push(safeStringify(error));
  } else if (error !== null && error !== undefined) {
    push(String(error));
  }

  const joined = lines.join('\n').trim();
  return joined.length > maxLength ? `${joined.slice(0, maxLength)}…` : joined;
}

/**
 * Does this message read like transport/technical output rather than a sentence?
 *
 * Those are folded into the family title; a real sentence (e.g. 「未连接 service，
 * 无法发送消息」) is kept verbatim because it is more specific than any family.
 */
function looksTechnical(message: string): boolean {
  if (!message) return true;
  if (message.includes('[object Object]')) return true;
  if (CODE_PATH_MESSAGE.test(message)) return true;
  if (message.includes('/api/')) return true;
  if (CONNECTION_MESSAGE.test(message)) return true;
  if (/^HTTP \d{3}\b/.test(message)) return true;
  if (/(^|\s)(TypeError|RangeError|SyntaxError|NiniApiError|AbortError)\b/.test(message)) return true;
  // A stack trace leaked into `.message`.
  if (/\n\s+at\s+\S+/.test(message)) return true;
  // One bare token (`aborted`, `not_found`, `teapot`) is a code, not a sentence.
  if (/^[a-z0-9_.:-]+$/i.test(message)) return true;
  return false;
}

function familyOf(input: {
  code: string;
  message: string;
  status: number | null;
  path: string;
}): ErrorFamily {
  const code = input.code.toLowerCase();
  const haystack = `${input.message} ${input.path}`;
  if (
    input.status === 0 ||
    CONNECTION_CODES.has(code) ||
    CONNECTION_MESSAGE.test(input.message)
  ) {
    return 'connection';
  }
  const isGone =
    input.status === 404 ||
    GONE_CODES.has(code) ||
    (CODE_PATH_MESSAGE.test(input.message) && SESSION_PATH.test(haystack)) ||
    (code === 'not_found' && (!input.path || SESSION_PATH.test(haystack)));
  if (isGone) return 'sessionGone';
  if (
    SERVER_CODES.has(code) ||
    /^http_\d{3}$/.test(code) ||
    (input.status !== null && input.status >= 400)
  ) {
    return 'server';
  }
  return 'unknown';
}

function readInput(input: unknown): {
  code: string;
  message: string;
  status: number | null;
  path: string;
  detail: string;
  capability: string;
  body: unknown;
} {
  if (input instanceof Error) {
    const record = input as Error & ErrorLike;
    return {
      code: textOf(record.code),
      message: textOf(record.message),
      status: statusOf(record.status),
      path: textOf(record.path),
      detail: '',
      capability: textOf(record.capability),
      body: record.body,
    };
  }
  if (typeof input === 'string') {
    return {
      code: '',
      message: input.trim(),
      status: null,
      path: '',
      detail: '',
      capability: '',
      body: undefined,
    };
  }
  if (input && typeof input === 'object') {
    const record = input as ErrorLike;
    return {
      code: textOf(record.code),
      message: textOf(record.message),
      status: statusOf(record.status),
      path: textOf(record.path),
      detail: textOf(record.detail),
      capability: textOf(record.capability),
      body: record.body,
    };
  }
  return {
    code: '',
    message: '',
    status: null,
    path: '',
    detail: '',
    capability: '',
    body: undefined,
  };
}

function withoutTechnicalSuffix(message: string): string {
  // A plain-text route error (`NOT_FOUND /api/...`) is technical, not a sentence.
  return CODE_PATH_MESSAGE.test(message) ? '' : message;
}

/**
 * `{title, detail}` for one failure.
 *
 * `input` may be the raw thrown value (`Error`, a plain `{code,path,status}`,
 * a WebSocket event object, a string) or the banner's flattened props
 * (`{message, code, detail}`). Unknown shapes still produce a readable title
 * and a JSON detail — never `[object Object]`.
 */
export function errorBannerCopy(
  input: unknown,
  t: Translate = translate,
): ErrorBannerCopy {
  const read = readInput(input);
  const detail = read.detail || errorDetail(input);
  // T1217: a §43 capability refusal names the permission it was denied, in
  // the guest's own language — never fold it into 「未知错误」 / 「服务端错误」
  // or let the server's Chinese sentence win on an English phone.
  const denied = capabilityDeniedCopy(
    { code: read.code, status: read.status, capability: read.capability, body: read.body },
    t,
  );
  if (denied) {
    return { family: 'permission', title: denied.title, hint: denied.hint, detail };
  }
  const family = familyOf(read);
  const familyTitle = t(FAMILY_KEYS[family]);
  const readable = withoutTechnicalSuffix(read.message);
  // A known family wins over its message: the family is the sentence a user
  // needs ("连接失败"), the raw text belongs in the detail. Only an *unknown*
  // failure falls back to its message, and only when that message reads like a
  // sentence (an unknown `Error('boom')` keeps "boom"; `NOT_FOUND /api/…` does not).
  const title =
    family !== 'unknown'
      ? familyTitle
      : readable && !looksTechnical(readable)
        ? readable
        : familyTitle;
  return { family, title, detail };
}
