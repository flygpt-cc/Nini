/**
 * The echo-engine line above the composer (T826).
 *
 * The visitor area's default engine is `echo`: the service stores the prompt and
 * calls no model (`nini_service.core_agent` — "echo": store the question, never
 * call a provider). That is **the default behaviour, not a failure**, so a guest
 * must read one sentence that says so — before and after they type:
 *
 *   - before: 「这条会话使用回声引擎…不会有模型回复。需要主机开启模型回复。」
 *   - after a message: 「消息已送出，主机需要开启模型回复。」
 *
 * The distinction matters: without it the empty transcript after sending reads
 * as a broken connection, and a user who thinks it is broken will keep
 * re-sending (or report a bug) instead of asking the host to enable a model.
 *
 * Pure and dependency-free so `scripts/pairing-visitor.test.mjs` can compile it.
 */

const ECHO_ENGINE = 'echo';

/**
 * Which line to show, or `null` when the session is not echo.
 *
 * `sentAny` is "this session has at least one user message" — computed from the
 * transcript by the caller, because whether a message is a *user* message is
 * already decided there (`transcript/entries.ts`).
 */
export function echoNoticeKey(engine: unknown, sentAny: boolean): string | null {
  if (typeof engine !== 'string' || engine !== ECHO_ENGINE) return null;
  return sentAny ? 'mobile.visitor.echoSent' : 'mobile.visitor.echoHint';
}

/** A transcript entry is a user message when its role says so. */
export function hasUserMessage(messages: readonly { role?: unknown }[] | null | undefined): boolean {
  if (!Array.isArray(messages)) return false;
  return messages.some((message) => Boolean(message) && message.role === 'user');
}
