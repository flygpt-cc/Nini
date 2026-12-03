/**
 * Read-only selectors + display formatting.
 */

import type { PermissionRequest, Session } from '../api/types';
import { t } from '../i18n';
import { PINNED_LIMIT } from '../sessions/pin';
import type { ChatState, MessageView } from './reducer';

function timestamp(session: Session): number {
  const value = Date.parse(session.updated_at || session.created_at || '');
  return Number.isNaN(value) ? 0 : value;
}

export function sortedSessions(state: ChatState): Session[] {
  return Object.values(state.sessions).sort((a, b) => timestamp(b) - timestamp(a));
}

function pinTimestamp(session: Session): number {
  const value = Date.parse(session.pinned_at || '');
  return Number.isNaN(value) ? 0 : value;
}

/**
 * Pinned rows in contract §32 order (`pinned_at DESC, updated_at DESC`). Every
 * pinned session is in `state.sessions` because both the first page's `pinned`
 * block and later `session.updated` events upsert it; unpinning clears
 * `pinned_at`, so the row simply falls back into its calendar-day group.
 *
 * The group is capped at `PINNED_LIMIT` (the same 50 the service keeps in
 * `pinned[]`). An overflow pin the service left in `items` is therefore *not*
 * rendered twice: `groupSessionsByDay` only excludes the rows this returns, so
 * the older overflow row shows up in its own day group instead of disappearing.
 */
export function pinnedSessions(state: ChatState): Session[] {
  return Object.values(state.sessions)
    .filter((session) => typeof session.pinned_at === 'string' && session.pinned_at !== '')
    .sort((a, b) => {
      const pinDelta = pinTimestamp(b) - pinTimestamp(a);
      if (pinDelta !== 0) return pinDelta;
      const updateDelta = timestamp(b) - timestamp(a);
      if (updateDelta !== 0) return updateDelta;
      if (a.id === b.id) return 0;
      return a.id < b.id ? 1 : -1;
    })
    .slice(0, PINNED_LIMIT);
}

export function getSession(state: ChatState, sessionId: string | null): Session | null {
  if (!sessionId) return null;
  return state.sessions[sessionId] ?? null;
}

export function messagesFor(state: ChatState, sessionId: string | null): MessageView[] {
  if (!sessionId) return [];
  return state.messages[sessionId] ?? [];
}

export function permissionsFor(state: ChatState, sessionId: string | null): PermissionRequest[] {
  if (!sessionId) return state.permissions;
  return state.permissions.filter((item) => item.session === sessionId);
}

export function sessionStatusLabel(status: Session['status']): string {
  if (status === 'running') return t('status.session.running');
  if (status === 'error') return t('status.session.error');
  return t('status.session.idle');
}

function pad(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** "14:07" for today, "12/01 14:07" otherwise. */
export function formatStamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (date.toDateString() === now.toDateString()) return clock;
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${clock}`;
}

/** Combine text parts of an assistant message (used for previews). */
export function messagePreview(message: MessageView): string {
  const text = message.parts
    .filter((part) => part.type === 'text' || part.type === 'reasoning')
    .map((part) => part.text ?? '')
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text) return text;
  const tools = message.parts.filter((part) => part.type === 'tool').length;
  if (tools > 0) return t('mobile.preview.toolCalls', { count: tools });
  return '';
}
