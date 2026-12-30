/**
 * Wire row → the slice `group()` needs (the phone's version of the store-side
 * projection the Web console does in `ChatView`).
 *
 * Kept out of `ChatScreen` so it is a pure, testable step: `group()` reads
 * `error` / `notice` from `message.data` (§2.2), never the raw envelope. An
 * older service that omits `data` projects to `null`s and adds no blocks.
 */

import type { Part } from '../api/types';
import type { PartLike, TranscriptMessage, TurnNotice } from './blocks';

/** The fields the projection reads; a `MessageView` is assignable to this. */
export interface MessageRowLike {
  id: string;
  role?: string;
  created_at?: string;
  status?: unknown;
  data?: unknown;
  parts?: Part[] | null;
}

const NOTICES: readonly TurnNotice[] = ['empty', 'tools_only', 'max_iterations'];

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** `message.data.notice` → the closed set; anything else is not a notice. */
export function messageNoticeOf(row: MessageRowLike): TurnNotice | null {
  const notice = asRecord(row.data).notice;
  return NOTICES.includes(notice as TurnNotice) ? (notice as TurnNotice) : null;
}

/** `message.data.error` — the failure code that earns an `error` block. */
export function messageErrorOf(row: MessageRowLike): string | null {
  const error = asRecord(row.data).error;
  return typeof error === 'string' && error.trim() ? error : null;
}

/**
 * `message.data.error` codes that mean "paused at the §34 checkpoint ceiling",
 * not "the turn failed". The engine writes the prose notice on the message and
 * the phone shows the 「继续」 bar; treating these as errors drew a red
 * 「失败 · checkpoint_exhausted」 row (or 「本轮失败」 when there was no prose).
 */
export const CHECKPOINT_PAUSE_CODES: readonly string[] = ['checkpoint_exhausted', 'max_iterations'];

/** True when `code` is a §34 checkpoint pause (never a failure). */
export function isCheckpointPauseCode(code: string | null | undefined): boolean {
  return typeof code === 'string' && CHECKPOINT_PAUSE_CODES.includes(code.trim());
}

/**
 * `2026-12-07T02:00:00Z` → a `group()` entry.
 *
 * `role` is narrowed defensively (an unknown role is treated as assistant
 * content rather than dropped: dropping would silently lose a turn), and
 * `status` is passed through as-is so `'streaming'` keeps its own row.
 *
 * ADR-0007: a steer / break row is `user` + `steer_of` / `steer_state`. It
 * never renders a bubble, but it still **ends the tool run** — so it must reach
 * `group()` (do not filter it out before this point).
 */
export function toTranscriptMessage(row: MessageRowLike): TranscriptMessage {
  const role = row.role === 'user' || row.role === 'system' ? row.role : 'assistant';
  const data = asRecord(row.data);
  const steerOf = typeof data.steer_of === 'string' ? data.steer_of : '';
  const steerState = typeof data.steer_state === 'string' ? data.steer_state : '';
  return {
    id: row.id,
    role,
    created_at: row.created_at,
    status: typeof row.status === 'string' ? row.status : undefined,
    error: messageErrorOf(row),
    notice: messageNoticeOf(row),
    steer: role === 'user' && Boolean(steerOf || steerState),
    parts: (row.parts ?? []) as PartLike[],
  };
}
