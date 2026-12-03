/**
 * Session-delete copy + outcome classification.
 *
 * Kept dependency-free (only `i18n`) so the node tests can import this file
 * directly through type stripping, and so the dialog never re-implements the
 * wording inline.
 */

import { t } from './i18n';

export interface SessionDeleteTarget {
  title: string;
  status: string;
}

export interface SessionDeleteCopy {
  /** `删除会话「<title>」？` — the dialog heading. */
  title: string;
  /** What is destroyed (messages, tool records, approvals, events). */
  body: string;
  /** Extra warning line for a running session, `null` otherwise. */
  running: string | null;
}

/** All copy for one delete confirmation, already interpolated. */
export function sessionDeleteCopy(session: SessionDeleteTarget): SessionDeleteCopy {
  return {
    title: t('session.deleteTitle', { title: session.title }),
    body: t('session.deleteBody'),
    running: session.status === 'running' ? t('session.deleteRunning') : null,
  };
}

/**
 * A `404` on `DELETE /api/sessions/{id}` means the row is already gone (another
 * client deleted it, or a retry after a lost response). That is success, not a
 * failure — the caller must remove it locally and never surface an error.
 *
 * Structural check on purpose: the SDK error class is not imported here.
 */
export function isSessionGoneError(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return status === 404;
}
