/**
 * Session rename — the pure part (contract §35).
 *
 * The service owns the truth: `PATCH /api/sessions/{id}` with `{title}` answers
 * `{"session": {...}}` and touches nothing else (`updated_at`, `pinned_at`,
 * `status`). The app only mirrors that:
 *
 *   - the capability `sessions.rename` decides whether the entry exists at all
 *     (an older service simply hides 重命名);
 *   - `normalizeSessionTitle` is the one rule the sheet and the request share
 *     (strip, 1..200 characters — the range the service enforces), so a blank
 *     title can never be submitted;
 *   - `withSessionTitle` is the optimistic step; rolling back is the same call
 *     with the previous title, and **`updated_at` is never touched**, so a
 *     rename cannot reorder the list or move a pinned row.
 *
 * Dependency-free (no React, no `react-native`) so the node test compiles it
 * with `tsc` and drives it against a fake transport.
 */

import { t } from '../i18n';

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

/** Does `/api/info` advertise the rename endpoint? (`false` ⇒ hide the entry). */
export function hasRenameCapability(capabilities: unknown): boolean {
  return Array.isArray(capabilities) && capabilities.some((item) => item === RENAME_CAPABILITY);
}

/** `PATCH /api/sessions/{id}`, encoded exactly like the pin/delete calls. */
export function sessionRenamePath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}`;
}

/**
 * The title as it goes on the wire, or `null` when it cannot be submitted.
 * `null` covers a whitespace-only value (the 保存 button stays disabled) and one
 * longer than the service accepts.
 */
export function normalizeSessionTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim();
  if (clean.length === 0 || clean.length > SESSION_TITLE_MAX) return null;
  return clean;
}

/** The sheet's 保存-button state. */
export function canSubmitSessionTitle(raw: unknown): boolean {
  return normalizeSessionTitle(raw) !== null;
}

/**
 * One optimistic transition: replace the title, copy the row.
 * `updated_at` / `pinned_at` / `status` and every other field stay untouched.
 */
export function withSessionTitle<T extends RenameSessionLike>(session: T, title: string): T {
  return { ...session, title };
}

/**
 * The authoritative row from a `PATCH` acknowledgement. The service answers
 * `{"session": {...}}`; a bare session object is accepted too, and anything
 * without an id is "no row" so the optimistic title stands.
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
 * `normalizeSessionTitle` never reaches the wire. Transport errors are thrown
 * so the store can roll back and toast.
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
  const message = typeof record?.message === 'string' && record.message ? record.message : '';
  return message || t('session.renameFailed');
}
