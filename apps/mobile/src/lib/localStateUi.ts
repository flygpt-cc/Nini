/**
 * T730 parity — saying out loud that a row is **a copy** (mobile).
 *
 * The Web console owns the reference implementation
 * (`apps/web/src/lib/localStateUi.ts`); the phone cannot import it (different
 * app, different copy table), so the *same rules* are restated here, not
 * approximated:
 *
 *   1. **`replicas` is the only thing that makes a badge.** A missing / unknown
 *      `local_state` (every wire row, every pre-T727 local row) renders
 *      nothing — the phone never guesses that a row is stale (ADR §v2.1-3: the
 *      conservative direction is 「an over-stale live」, never a false copy).
 *   2. **`truncated` alone renders nothing either.** It qualifies the copy hint
 *      (「更早的历史本机取不到」) and is meaningless without `replicas` — a live
 *      session's window is just pagination.
 *   3. **A gone session is said in words, not in HTTP.** `session_missing`
 *      (bridge) and a 404 on a session read both mean 「the authority does not
 *      hold this id any more」; the user gets a sentence plus what is still
 *      readable, never `…（HTTP 404）`.
 *
 * Dependency-free apart from the copy layer (`../i18n`, which imports nothing),
 * so `scripts/local-state-ui.test.mjs` compiles both to CJS and asserts every
 * branch in node — no device, no React Native renderer.
 */

import { t } from '../i18n';

/** The two states the ADR kept (`stale` was deleted, §8.1). */
export type LocalCopyState = 'live' | 'replicas';

/** The loose row shape these helpers read (a `Session` satisfies it). */
export interface CopyAwareRow {
  local_state?: unknown;
  truncated?: unknown;
  [key: string]: unknown;
}

/** Is this row a copy the authority no longer lists? (`false` for anything else.) */
export function isLocalReplica(row: CopyAwareRow | null | undefined): row is CopyAwareRow & {
  local_state: 'replicas';
} {
  return row?.local_state === 'replicas';
}

export interface ReplicaBadgeCopy {
  /** The pill in the row (`仅本地副本`). */
  label: string;
  /** The tooltip / screen-reader line:「可能不是最新」. */
  title: string;
}

/** The session row's pill, or `null` when the row is live / unknown. */
export function replicaBadgeCopy(
  row: CopyAwareRow | null | undefined,
): ReplicaBadgeCopy | null {
  if (!isLocalReplica(row)) return null;
  return {
    label: t('session.replica.badge'),
    title: t('session.replica.title'),
  };
}

export interface ReplicaNoticeCopy {
  /** The banner headline (`这是本机副本，可能不是最新`). */
  title: string;
  /** The truncated half, or `null` when the stored body reaches the start. */
  truncated: string | null;
}

/** The conversation-page status bar, or `null` when the row is live / unknown. */
export function replicaNoticeCopy(
  row: CopyAwareRow | null | undefined,
): ReplicaNoticeCopy | null {
  if (!isLocalReplica(row)) return null;
  return {
    title: t('chat.replica.banner'),
    // Only `true` counts: an absent flag means 「no such claim」 (see §8.1 table).
    truncated: row.truncated === true ? t('chat.replica.truncated') : null,
  };
}

/* ------------------------------------------------------- gone sessions */

export interface SessionGoneCopy {
  title: string;
  body: string;
  /** One-line form for a toast / an inline placeholder. */
  line: string;
}

/**
 * Codes that mean 「the authority does not hold this session any more」. The
 * bridge sends `session_missing`, the service's own 404s use `not_found`, the
 * SDK transport stamps `http_404`, and the adapters carry the rest.
 */
const GONE_CODES = new Set([
  'session_missing',
  'session_not_found',
  'unknown_session',
  'not_found',
  'http_404',
]);

/** Same statement when it only survives in a message (relay RPC, adapter text). */
const GONE_TEXT_RE =
  /session[\s_-]*(?:missing|not[\s_-]*found|gone|unknown)|no such session|会话不存在|会话已(?:经)?(?:不在|删除)/i;

const SESSION_PATH_RE = /\/api\/sessions(\/|\?|$)/;

function fieldOf(error: unknown, key: 'status' | 'code' | 'path'): unknown {
  if (!error || typeof error !== 'object') return undefined;
  return (error as Record<string, unknown>)[key];
}

function messageOf(error: unknown): string {
  if (!error || typeof error !== 'object') return typeof error === 'string' ? error : '';
  const message = (error as { message?: unknown }).message;
  return typeof message === 'string' ? message : '';
}

/** Does the failure itself name a session route? (`/api/sessions/…`) */
export function isSessionRoute(error: unknown): boolean {
  const path = fieldOf(error, 'path');
  if (typeof path === 'string' && SESSION_PATH_RE.test(path)) return true;
  return SESSION_PATH_RE.test(messageOf(error));
}

/**
 * Classify 「this session is gone」 into readable copy, or `null` when the
 * failure is something else (the caller then keeps its own path).
 *
 * `strict404` exists because a bare 404 is only conclusive on a **session**
 * route: a `404` on `/api/agents` means 「this daemon has no such route」, and
 * telling the user their conversation was deleted would be a lie. `strict` is
 * the default so a global error handler is always honest; the session-scoped
 * reads (snapshot / older history) pass `strict404: false`.
 */
export function sessionGoneCopy(
  error: unknown,
  options: { strict404?: boolean } = {},
): SessionGoneCopy | null {
  const status = fieldOf(error, 'status');
  const codeRaw = fieldOf(error, 'code');
  const code = typeof codeRaw === 'string' ? codeRaw.toLowerCase() : '';
  const strict = options.strict404 !== false;
  // In `strict` mode a bare 404 and the service's generic `not_found` are NOT
  // conclusive: they say 「no such route / no such resource」, which is not the
  // same claim as 「this conversation was deleted」.
  const codeGone =
    GONE_CODES.has(code) &&
    !(strict && (code === 'not_found' || code === 'http_404'));
  const gone =
    codeGone ||
    (status === 404 && !strict) ||
    (strict && status === 404 && isSessionRoute(error)) ||
    GONE_TEXT_RE.test(messageOf(error));
  if (!gone) return null;
  const title = t('chat.sessionMissing.title');
  const body = t('chat.sessionMissing.body');
  return { title, body, line: `${title}：${body}` };
}

/**
 * What the transcript's `failed` placeholder prints.
 *
 * A gone session gets its own sentence; every other failure keeps the neutral
 * 「加载失败」 instead of leaking `…（HTTP 500）` into the page. The detailed
 * message still reaches the log / banner path for the non-gone cases.
 */
export function historyFailureText(error: unknown): string {
  const gone = sessionGoneCopy(error, { strict404: false });
  return gone ? gone.line : t('mobile.chat.firstFrame.failed');
}
