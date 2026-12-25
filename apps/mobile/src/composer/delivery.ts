/**
 * Mid-turn delivery from the phone composer (ADR-0007 §8) — pure, no React, no
 * `react-native` import.
 *
 * The App has no `ctrl` key, so the same three intents are spread over two
 * gestures and one button:
 *
 *   running + tap send (with a draft)   → `delivery:"auto"`   (Enter on TUI;
 *                                          2026-12-25 收口：服务端按回合计
 *                                          阶段解析成 steer 或 queue)
 *   running + long-press send            → `delivery:"queue"`  (ctrl+Enter)
 *   Stop (with a draft)                  → `delivery:"break"`  (esc)
 *   Stop (nothing typed)                 → today's abort
 *
 * Everything here is gated on the `prompt.steer` capability: **without it the
 * composer behaves byte for byte like before** — no `delivery` key on the body,
 * no chips, no new affordances (`abort` on Stop, `priority` on long-press).
 * That is why the gate lives in one function instead of being scattered through
 * the screen: the byte-identity test drives the same function the screen uses.
 */

/** Contract §36 body values; `undefined` = send the pre-§36 body untouched. */
export type DeliveryMode = 'auto' | 'queue' | 'steer' | 'break';

/** `true` only when `/api/info.capabilities` advertises the wire contract. */
export function steerCapable(capabilities: readonly string[] | null | undefined): boolean {
  return Array.isArray(capabilities) && capabilities.includes('prompt.steer');
}

/** What the send slot does on release. */
export type ComposerAction = 'send' | 'priority' | 'steer' | 'queue' | 'break' | 'abort';

export interface ComposerGesture {
  /** `prompt.steer` advertised (see `steerCapable`). */
  capable: boolean;
  /** The session's server status is `running`. */
  running: boolean;
  /** Non-empty draft (whitespace trimmed). */
  hasDraft: boolean;
  /** The press was held past the long-press delay. */
  longPress?: boolean;
  /**
   * `prompt.queue` for this agent (`sessions/agentCaps.ts`). Omitted = yes
   * (pre-feature callers). `false` turns a long-press back into the plain
   * action instead of sending `delivery:"queue"` to an agent that cannot queue.
   */
  queueCapable?: boolean;
}

/**
 * The send slot's action for one press.
 *
 * While running, the slot is the steer button when there is something to steer
 * with (`↵`), and the Stop square when there is not (`■`). Long-press is the
 * queue escape hatch; without a draft there is nothing to queue, so it keeps
 * today's inert behaviour.
 */
export function composerAction(input: ComposerGesture): ComposerAction {
  // No queue for this agent: a hold is just a normal press (no false promise).
  const longPress = input.longPress === true && input.queueCapable !== false;
  if (!input.capable) {
    if (input.running) return 'abort';
    return longPress ? 'priority' : 'send';
  }
  if (!input.running) return longPress ? 'priority' : 'send';
  if (longPress) return input.hasDraft ? 'queue' : 'abort';
  return input.hasDraft ? 'steer' : 'abort';
}

/** The header Stop button (and the empty-draft `■`): break when there is text. */
export function stopAction(input: { capable: boolean; hasDraft: boolean }): 'break' | 'abort' {
  return input.capable && input.hasDraft ? 'break' : 'abort';
}

/** Body mode for an action; `undefined` keeps the pre-§36 body. */
export function deliveryForAction(action: ComposerAction): DeliveryMode | undefined {
  switch (action) {
    case 'steer':
      // 2026-12-25 收口：客户端只表达意图，`auto` 由服务端按回合阶段解析。
      return 'auto';
    case 'queue':
      return 'queue';
    case 'break':
      return 'break';
    default:
      return undefined;
  }
}

/** Accessibility label key for the send slot (Stop / steer / send). */
export function sendActionLabelKey(input: {
  capable: boolean;
  running: boolean;
  hasDraft: boolean;
}): string {
  if (input.running) {
    return input.capable && input.hasDraft ? 'mobile.steer.send' : 'action.stop';
  }
  return 'action.send';
}
