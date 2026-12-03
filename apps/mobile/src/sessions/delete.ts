/**
 * Session deletion (delete entry → confirm → physical delete on the service).
 *
 * Pure module: no React, no `react-native` import, so the node test compiles it
 * with `tsc` and drives it against a fake transport. The screens own the native
 * chrome (`ActionSheetIOS` / `Alert`) and the store owns the state; what lives
 * here is the part that must not drift:
 *
 *   - the confirm copy (idle vs. running — a running session warns that the
 *     deletion aborts the turn and clears the queue first);
 *   - the wire path `/api/sessions/{id}` and the "404 is success" rule (the row
 *     is gone either way, so a second delete from another device is not an
 *     error the user has to read);
 *   - which session the UI should show once the current one is gone.
 */

import type { Session } from '../api/types';
import { t } from '../i18n';

export interface DeleteSessionCopy {
  title: string;
  message: string;
  cancel: string;
  confirm: string;
}

/** Confirm dialog copy. `running` appends the abort-and-clear warning. */
export function deleteSessionCopy(title: string, running: boolean): DeleteSessionCopy {
  const body = t('session.deleteBody');
  return {
    title: t('session.deleteConfirm', { title: title || '—' }),
    // Two short paragraphs: what is removed, then the running-turn caveat.
    message: running ? `${body}\n\n${t('session.deleteRunning')}` : body,
    cancel: t('action.cancel'),
    confirm: t('session.deleteForever'),
  };
}

/** `DELETE /api/sessions/{id}` — encoded exactly like the other session calls. */
export function sessionDeletePath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}`;
}

function errorStatus(error: unknown): number | null {
  if (typeof error !== 'object' || error === null) return null;
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' ? status : null;
}

function errorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code ? code : null;
}

/**
 * `200/204` = deleted, `404` = already gone. Both remove the row; anything else
 * (500, offline, timeout) is a failure the caller must report.
 */
export function isDeleteAccepted(status: number | null, code?: string | null): boolean {
  if (status === 404 || code === 'not_found') return true;
  return status !== null && status >= 200 && status < 300;
}

export type DeleteOutcome =
  | { ok: true; /** The service answered 404: nothing to delete any more. */ missing: boolean }
  | { ok: false; error: unknown };

/** The slice of `NiniClient` the delete call needs (easy to fake in tests). */
export interface SessionDeleteClient {
  transport: {
    request<T = unknown>(method: string, path: string, body?: unknown): Promise<T>;
  };
}

/**
 * Ask the service to physically delete the session.
 *
 * A 404 is folded into success on purpose: the row has to disappear from the
 * list whether this device deleted it now or another client deleted it a second
 * earlier. Transport failures stay failures so the UI can say "not deleted".
 */
export async function deleteSessionOnServer(
  client: SessionDeleteClient,
  sessionId: string,
): Promise<DeleteOutcome> {
  try {
    await client.transport.request<void>('DELETE', sessionDeletePath(sessionId));
    return { ok: true, missing: false };
  } catch (error) {
    if (isDeleteAccepted(errorStatus(error), errorCode(error))) {
      return { ok: true, missing: true };
    }
    return { ok: false, error };
  }
}

/**
 * What to show after `deletedId` is gone.
 *
 * `sessions` is the list the UI renders (newest first). The current session is
 * kept when it survived; otherwise the newest remaining session is opened, or
 * `null` when the list is now empty (the caller falls back to the list screen).
 */
export function nextSessionIdAfterDelete(
  sessions: readonly Session[],
  deletedId: string,
  currentId: string | null,
): string | null {
  const remaining = sessions.filter((session) => session.id !== deletedId);
  if (currentId && currentId !== deletedId) {
    if (remaining.some((session) => session.id === currentId)) return currentId;
  }
  return remaining.length > 0 ? remaining[0].id : null;
}

/** Message shown when the delete request failed (never a bare `HTTP 500`). */
export function deleteFailureMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  const message =
    typeof error === 'object' && error !== null
      ? (error as { message?: unknown }).message
      : undefined;
  return typeof message === 'string' && message ? message : t('session.deleteFailed.body');
}
