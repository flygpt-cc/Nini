/**
 * T1284 / EVAL-20261214-002 — the Web visitor's echo notice (App T826 parity).
 *
 * The echo engine stores the prompt and calls no model (`runtime.py` echo
 * branch). That is the default visitor-area behaviour, not a failure, so a
 * guest must read one sentence that says so before and after they type:
 *
 *   - before: 「这条会话使用回声引擎：消息会保存下来，但不会有模型回复。…」
 *   - after a message: 「消息已送出，主机需要开启模型回复。」
 *
 * Only a paired guest (`member` / `admin`, or a pre-`actor_role` relay
 * connection) sees the line: the host can enable model replies themselves and
 * must not be told that “the host” needs to do anything. A real engine (nini
 * or another agent) never shows it.
 *
 * Pure so the node test can compile it directly.
 */

import { isEchoEngine, sessionEngine } from './engine';

export type EchoNoticeKey = 'chat.echoHint' | 'chat.echoSent';

export interface EchoNoticeSessionLike {
  engine?: unknown;
  agent?: unknown;
  model?: unknown;
  [key: string]: unknown;
}

/** `member` / `admin` are paired visitors; `host` is the machine owner. */
export function isGuestRole(value: unknown): boolean {
  return value === 'member' || value === 'admin';
}

/**
 * Which notice line to show, or `null` when the session is not an echo session
 * or the caller is the host.
 *
 * `hasUserMessage` is derived from the transcript (a local optimistic row or a
 * stored `role: "user"` message both count), exactly like the App's
 * `hasUserMessage(messages)`.
 */
export function echoNoticeKey(input: {
  session: EchoNoticeSessionLike | null | undefined;
  actorRole?: unknown;
  connectionMode?: string | null;
  /** T1304: `/api/info.effective.source` — "host" marks a host-level pairing. */
  effectiveSource?: unknown;
  hasUserMessage: boolean;
}): EchoNoticeKey | null {
  if (!isEchoEngine(sessionEngine(input.session))) return null;
  const roleKnown = input.actorRole !== undefined && input.actorRole !== null;
  const guest =
    input.effectiveSource !== 'host' &&
    (isGuestRole(input.actorRole) || (!roleKnown && input.connectionMode === 'relay'));
  if (!guest) return null;
  return input.hasUserMessage ? 'chat.echoSent' : 'chat.echoHint';
}
