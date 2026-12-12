/**
 * T730 / C6 — saying out loud that a row is **a copy**.
 *
 * ADR `docs/nini/local-db/20261212-t694-agent-sessions-local-db-adr.md` §8.1 /
 * §8.4 / §v2.1-3: a local session row has a two-state `local_state`
 * (`live` | `replicas`) plus the orthogonal `truncated` fact. This module is the
 * only place that turns those into **words**. Kept dependency-free apart from
 * the copy layer (`./i18n`) so a node test can assert every branch without a
 * browser, a store or a database (`apps/web/scripts/local-state-ui.test.mjs`).
 *
 * Three rules the renderer must be able to trust:
 *
 *   1. **`replicas` is the only thing that makes a badge.** A missing / unknown
 *      `local_state` (every wire row, every pre-T727 database row) renders
 *      nothing — the console never guesses that a row is stale (§v2.1-3: the
 *      conservative direction is 「an over-stale live」, never a false copy).
 *   2. **`truncated` alone renders nothing either.** It qualifies the copy hint
 *      (「更早的历史本机取不到」) and is meaningless without `replicas` — a live
 *      session's window is just pagination, and saying 「history is missing」
 *      there would be wrong.
 *   3. **A gone session is said in words, not in HTTP.** `session_missing`
 *      (409, bridge) and a 404 on a session read both mean 「the authority does
 *      not hold this id any more」; the user gets a sentence plus what is still
 *      readable, never `…（HTTP 409）`.
 */

import { t } from './i18n';

/** The two states the ADR kept (`stale` was deleted, §8.1). */
export type LocalCopyState = 'live' | 'replicas';

/** The loose row shape these helpers read (a `Session` satisfies it). */
export interface CopyAwareRow {
  local_state?: unknown;
  truncated?: unknown;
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
  /** The tooltip: 「这是本机保存的副本，可能不是最新」. */
  title: string;
}

/** The sidebar row's pill, or `null` when the row is live / unknown. */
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
 * bridge sends `session_missing` (`nini_acp_bridge/bridge.py`), the service's
 * own 404s use `not_found`, and the adapters carry the rest.
 */
const GONE_CODES = new Set([
  'session_missing',
  'session_not_found',
  'unknown_session',
  'not_found',
]);

/** Same statement when it only survives in a message (relay RPC, adapter text). */
const GONE_TEXT_RE =
  /session[\s_-]*(?:missing|not[\s_-]*found|gone|unknown)|no such session|会话不存在|会话已(?:经)?(?:不在|删除)/i;

function fieldOf(error: unknown, key: 'status' | 'code'): unknown {
  if (!error || typeof error !== 'object') return undefined;
  return (error as Record<string, unknown>)[key];
}

function messageOf(error: unknown): string {
  if (!error || typeof error !== 'object') return typeof error === 'string' ? error : '';
  const message = (error as { message?: unknown }).message;
  if (typeof message === 'string') return message;
  return '';
}

/**
 * Classify 「this session is gone」 into readable copy, or `null` when the
 * failure is something else (the caller then keeps its own path).
 *
 * `strict404` exists because a bare 404 is only conclusive on a **session**
 * route: a `404` on `/api/agents` means 「this daemon has no such route」, and
 * telling the user their conversation was deleted would be a lie. Callers that
 * are already inside a session-scoped read pass `strict404: false` (the
 * default).
 */
export function sessionGoneCopy(
  error: unknown,
  options: { strict404?: boolean } = {},
): SessionGoneCopy | null {
  const status = fieldOf(error, 'status');
  const codeRaw = fieldOf(error, 'code');
  const code = typeof codeRaw === 'string' ? codeRaw.toLowerCase() : '';
  const message = messageOf(error);
  const strict = options.strict404 === true;
  // In `strict` mode a bare 404 and the service's generic `not_found` are NOT
  // conclusive: they say 「no such route / no such resource」, which is not the
  // same claim as 「this conversation was deleted」. Only a session-specific code
  // or wording counts.
  const codeGone =
    GONE_CODES.has(code) && !(strict && code === 'not_found');
  const gone = codeGone || (status === 404 && !strict) || GONE_TEXT_RE.test(message);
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
 * message still reaches the log/toast path, which is where a developer needs it.
 */
export function historyFailureText(error: unknown): string {
  const gone = sessionGoneCopy(error);
  return gone ? gone.line : t('chat.firstFrame.failed');
}
