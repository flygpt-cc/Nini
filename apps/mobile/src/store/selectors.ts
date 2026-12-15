/**
 * Read-only selectors + display formatting.
 */

import type { PermissionRequest, Session } from '../api/types';
import { t } from '../i18n';
import { PINNED_LIMIT } from '../sessions/pin';
import type { ChatState, MessageView } from './reducer';

// Timestamps / numbers live in a protocol-free module so they can be unit-tested
// without the SDK types; re-exported here because screens already import them
// from the selectors.
export { formatDayKey, formatNumber, formatRelative, formatStamp } from '../format/time';

function timestamp(session: Session): number {
  const value = Date.parse(session.updated_at || session.created_at || '');
  return Number.isNaN(value) ? 0 : value;
}

export function sortedSessions(state: Pick<ChatState, 'sessions'>): Session[] {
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

/**
 * 回合态（2026-12-08）：这次会话已提交、`turn.started` 还没到。
 *
 * 停止按钮跟它走（`turnIsRunning`），而不是跟「请求在飞」走 —— `sendPrompt`
 * 一返回请求态就结束了，中间这段空窗里按钮不能消失。
 */
export function pendingTurnFor(state: ChatState, sessionId: string | null): boolean {
  if (!sessionId) return false;
  return state.pendingTurn?.[sessionId] === true;
}

export function permissionsFor(state: ChatState, sessionId: string | null): PermissionRequest[] {
  if (!sessionId) return state.permissions;
  return state.permissions.filter((item) => item.session === sessionId);
}

/** Contract §34: this session's recent checkpoints (newest last, max 20). */
export function checkpointsFor(state: ChatState, sessionId: string | null) {
  if (!sessionId) return [];
  return state.checkpoints[sessionId] ?? [];
}

/** Contract §34: set only while the last turn ended at the continuation cap. */
export function checkpointExhaustedFor(state: ChatState, sessionId: string | null) {
  if (!sessionId) return null;
  return state.checkpointExhausted[sessionId] ?? null;
}

/**
 * Design §7 / contract §25: this session's background shell jobs (the tail
 * `background` row's input). Empty until the store's puller answers, and empty
 * for good on a daemon without `shell.background`.
 */
export function jobsFor(state: ChatState, sessionId: string | null) {
  if (!sessionId) return [];
  return state.jobs[sessionId] ?? [];
}

export function sessionStatusLabel(status: Session['status']): string {
  if (status === 'running') return t('status.session.running');
  if (status === 'error') return t('status.session.error');
  return t('status.session.idle');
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
