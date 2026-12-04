/**
 * Session rename — the pure part (contract §35).
 *
 * The service owns the truth: `PATCH /api/sessions/{id}` with `{title}` answers
 * `{"session": {...}}` and leaves every other column alone (`updated_at`,
 * `pinned_at`, `status`). The console only mirrors that:
 *
 *   - the capability `sessions.rename` decides whether the entry exists at all
 *     (an older service simply hides 重命名);
 *   - `withSessionTitle` is the optimistic step; rolling back is the same call
 *     with the previous title — **`updated_at` is never touched**, so a rename
 *     cannot reorder the timeline or invalidate a paging cursor;
 *   - `normalizeSessionTitle` is the one rule both the dialog and the request
 *     share (strip, 1..200 characters — the same range the service enforces),
 *     which is what keeps a blank title from ever being submitted.
 *
 * Dependency-free (only `i18n`) so the node test imports it directly.
 */

import { t } from './i18n';

/** `/api/info.capabilities` entry that advertises `PATCH /api/sessions/{id}`. */
export const RENAME_CAPABILITY = 'sessions.rename';

/** Contract §35: a title is `strip()`ed to 1..200 characters. */
export const SESSION_TITLE_MAX = 200;

/** The fields a rename touches; the SDK `Session` is structurally compatible. */
export interface RenameSessionLike {
  id: string;
  title: string;
  [key: string]: unknown;
}

/** Does `/api/info` advertise the rename endpoint? (absent ⇒ hide the entry) */
export function hasRenameCapability(capabilities: unknown): boolean {
  return Array.isArray(capabilities) && capabilities.some((item) => item === RENAME_CAPABILITY);
}

/** `PATCH /api/sessions/{id}`, encoded exactly like the other session calls. */
export function sessionRenamePath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}`;
}

/**
 * The title as it goes on the wire, or `null` when it cannot be submitted.
 *
 * `null` = after trimming the value is empty (the 保存 button stays disabled) or
 * longer than the service accepts. Whitespace-only input is rejected here, so
 * an accidental Enter can never blank a session's name.
 */
export function normalizeSessionTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim();
  if (clean.length === 0 || clean.length > SESSION_TITLE_MAX) return null;
  return clean;
}

/** The dialog's confirm-button state. */
export function canSubmitSessionTitle(raw: unknown): boolean {
  return normalizeSessionTitle(raw) !== null;
}

/**
 * One optimistic transition: replace the title, copy the row.
 * `updated_at` / `pinned_at` / `status` and every other field are left alone.
 */
export function withSessionTitle<T extends RenameSessionLike>(session: T, title: string): T {
  return { ...session, title };
}

/**
 * The authoritative row from a `PATCH` acknowledgement. The service answers
 * `{"session": {...}}`; a bare session object is accepted too, and anything
 * without an id is "no row" so the optimistic value stands.
 */
export function sessionFromRenameResponse(raw: unknown): RenameSessionLike | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const candidate = record.session ?? raw;
  if (!candidate || typeof candidate !== 'object') return null;
  const session = candidate as Record<string, unknown>;
  if (typeof session.id !== 'string' || !session.id) return null;
  return candidate as RenameSessionLike;
}

/** The slice of `NiniClient` the rename call needs (easy to fake in tests). */
export interface SessionRenameClient {
  transport: {
    request<T = unknown>(method: string, path: string, body?: unknown): Promise<T>;
  };
}

/**
 * `PATCH /api/sessions/{id}` with `{"title": <normalized>}`.
 *
 * Resolves with the acknowledged row, or `null` when the service answered
 * without one (the caller keeps its optimistic title). A title that fails
 * `normalizeSessionTitle` never reaches the wire — the promise resolves `null`
 * so the caller keeps the old title. Transport errors are thrown so the store
 * can roll back and toast.
 */
export async function renameSessionOnServer(
  client: SessionRenameClient,
  sessionId: string,
  title: string,
): Promise<RenameSessionLike | null> {
  const clean = normalizeSessionTitle(title);
  if (clean === null) return null;
  const raw = await client.transport.request<unknown>('PATCH', sessionRenamePath(sessionId), {
    title: clean,
  });
  return sessionFromRenameResponse(raw);
}

/** A readable line for the failure toast (never a bare `HTTP 422`). */
export function renameFailureMessage(error: unknown): string {
  const record =
    typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : null;
  const code = typeof record?.code === 'string' ? record.code : '';
  if (code === 'invalid_title') return t('session.renameInvalid');
  if (code === 'not_found' || record?.status === 404) return t('session.renameMissing');
  if (code === 'rename_unsupported') return t('session.renameUnsupported');
  const message = typeof record?.message === 'string' ? record.message : '';
  return message || t('session.renameFailedFallback');
}
