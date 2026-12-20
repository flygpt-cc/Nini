/**
 * Message share links (T1337) — the pure half of the console's 「分享链接」.
 *
 * Wire contract (daemon side T1335, host transport `client.transport.request`):
 *
 *   POST   /api/share         { session_id, message_id }
 *     → 200 { id, url, kind: "message", title, expires_at }
 *     → 503  share_not_configured   (TOS not configured)
 *     → 502  share_upload_failed    (upload to TOS failed)
 *     → 404  session_not_found / message_not_found
 *   DELETE /api/share/{id}    (no body)
 *     → 200 { ok: true, id }
 *
 * Everything here is dependency-free (`./i18n` and `./externalLinks` are pure
 * too), so `apps/web/scripts/share-link.test.mjs` compiles it and drives it in
 * node. The component never builds a URL or translates an error code by hand.
 *
 * After the POST the console shows the public page in a new tab
 * (`openSharePage`): that page is what the recipient sees, so there is nothing
 * to render inline — the compact bar stays for copy / revoke, and it is the
 * whole fallback when the popup blocker refuses the tab.
 */

import { t } from './i18n';
import { hasSystemOpener, openExternal } from './externalLinks';

/** The parsed 200 envelope, with optional daemon fields degraded. */
export interface ShareLink {
  id: string;
  url: string;
  kind: string;
  title: string;
  expiresAt: string | null;
}

/** One `transport.request(method, path, body)` plan. */
export interface ShareRequest {
  method: 'POST' | 'DELETE';
  path: string;
  body?: Record<string, string>;
}

/** The error codes the share routes are known to return. */
export const SHARE_ERROR_CODES = [
  'share_not_configured',
  'share_upload_failed',
  'session_not_found',
  'message_not_found',
  'unauthorized',
] as const;

/** `POST /api/share` for one message of the active session. */
export function shareCreateRequest(sessionId: string, messageId: string): ShareRequest {
  return {
    method: 'POST',
    path: '/api/share',
    body: { session_id: sessionId, message_id: messageId },
  };
}

/** `DELETE /api/share/{id}` — no body, the id is the path segment. */
export function shareRevokeRequest(id: string): ShareRequest {
  return { method: 'DELETE', path: `/api/share/${encodeURIComponent(id)}` };
}

/**
 * Show the public page for a freshly created link in a new page.
 *
 * The link points at the public `/s/<id>` page — the very page the recipient
 * opens — so the console hands it to a new tab (desktop webview: the OS
 * browser through the opener bridge) instead of rendering it inline.
 *
 * Returns `false` when no page was opened: the browser's popup blocker
 * refused `window.open` (it returns `null`), or the environment has no tabs.
 * The caller keeps the inline bar (copy / revoke) and says so.
 */
export function openSharePage(url: string): boolean {
  const target = url.trim();
  if (!target) return false;
  if (hasSystemOpener()) {
    openExternal(target);
    return true;
  }
  if (typeof window === 'undefined' || typeof window.open !== 'function') return false;
  let page: Window | null;
  try {
    // Deliberately without `noopener`: passing it makes window.open return
    // `null` on success too, which would hide the blocked signal. Sever the
    // handle right after instead so the page still cannot reach the console.
    page = window.open(target, '_blank');
  } catch {
    return false;
  }
  if (!page) return false;
  try {
    page.opener = null;
  } catch {
    /* a cross-origin handle may refuse — the tab itself is already open */
  }
  return true;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function httpUrl(value: string): boolean {
  return /^https?:\/\/\S+$/i.test(value);
}

/**
 * Parse the 200 body. `id` and an http(s) `url` are required (without them
 * there is nothing to show or copy); `kind` defaults to `message`, `title` to
 * `''`, `expires_at` to `null`. Junk is rejected rather than rendered.
 */
export function parseShareLink(raw: unknown): ShareLink | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const id = text(row.id);
  const url = text(row.url);
  if (!id || !url || !httpUrl(url)) return null;
  const kind = text(row.kind) || 'message';
  const title = text(row.title);
  const expires = row.expires_at;
  return {
    id,
    url,
    kind,
    title,
    expiresAt: typeof expires === 'string' && expires.trim() ? expires.trim() : null,
  };
}

interface ShareErrorLike {
  code?: unknown;
  status?: unknown;
  message?: unknown;
  body?: unknown;
}

function nestedCode(value: unknown): string {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const code = (value as ShareErrorLike).code;
    if (typeof code === 'string' && code.trim()) return code.trim();
  }
  return '';
}

function nestedMessage(value: unknown): string {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const message = (value as ShareErrorLike).message;
    if (typeof message === 'string' && message.trim()) return message.trim();
  }
  return '';
}

/** Pull the contract error code out of the shapes transports actually throw. */
export function shareErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object') {
    if (typeof error === 'string') {
      for (const code of SHARE_ERROR_CODES) if (error.includes(code)) return code;
    }
    return '';
  }
  const err = error as ShareErrorLike;
  if (typeof err.code === 'string' && err.code.trim()) return err.code.trim();
  const fromBody = nestedCode(err.body);
  if (fromBody) return fromBody;
  const message = text(err.message);
  if (message) {
    for (const code of SHARE_ERROR_CODES) if (message.includes(code)) return code;
  }
  return '';
}

/** A human detail from the error, never `[object Object]`. */
export function shareErrorDetail(error: unknown): string {
  if (!error) return '';
  if (typeof error === 'string') return error.trim();
  if (error instanceof Error) return (error.message ?? '').trim();
  if (typeof error === 'object' && !Array.isArray(error)) {
    const err = error as ShareErrorLike;
    const message = text(err.message);
    if (message) return message;
    return nestedMessage(err.body);
  }
  return '';
}

/**
 * One readable sentence for any share failure: the known codes first, then
 * the HTTP status, then the raw message (surfaced, never swallowed), and a
 * generic line only when there is nothing else to say.
 */
export function shareErrorMessage(error: unknown): string {
  const code = shareErrorCode(error);
  if (code === 'share_not_configured') return t('share.error.notConfigured');
  if (code === 'share_upload_failed') return t('share.error.uploadFailed');
  if (code === 'session_not_found') return t('share.error.sessionNotFound');
  if (code === 'message_not_found') return t('share.error.messageNotFound');
  if (code === 'unauthorized') return t('share.error.unauthorized');

  const status = Number((error as ShareErrorLike | null)?.status);
  if (status === 401) return t('share.error.unauthorized');
  if (status === 503) return t('share.error.notConfigured');
  if (status === 502) return t('share.error.uploadFailed');
  if (status === 404) return t('share.error.notFound');

  const detail = shareErrorDetail(error);
  return detail ? t('share.error.failed', { message: detail }) : t('share.error.failedGeneric');
}
