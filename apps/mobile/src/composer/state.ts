/**
 * Composer state ladder (`docs/brand/COMPOSER.md` §States) — the app port of
 * the web's `composerVisual` (apps/web/src/lib/composerState.ts).
 *
 * One accent (indigo), one weight ladder:
 *
 *   idle  →  focus  →  has-text  →  running        (offline is a side exit)
 *
 *   border    edge   → brand     → brand    → brand + 2.4s breath
 *   send      dim    → dim       → filled   → filled ■ (stop)
 *   label     输入   → 输入中     → 输入中  → 输入
 *
 * 2026-12-08: the left rail is gone. The card now carries **one border around
 * all four sides** (idle edge / active indigo / offline faint), the same
 * semantics as Web and the TUI box. The screen maps this onto `Animated` +
 * `StyleSheet`; keeping the decisions here means the ladder is unit-testable
 * without a device and stays byte-for-byte the same shape as web/TUI.
 *
 * Pure module: no React, no `react-native` import.
 */

export type ComposerState = 'idle' | 'focus' | 'has-text' | 'running' | 'offline';

/** Which action owns the filled send slot (`steer` = tap steers the turn). */
export type ComposerPrimary = 'send' | 'stop' | 'steer';

/** `stop` is the filled error square; `dim` is the empty outline. */
export type ComposerTone = 'dim' | 'filled' | 'stop';

/**
 * The whole card border: `edge` (idle hairline), `brand` (focus / draft /
 * running) or `faint` (offline — a dimmed line, never an accent).
 */
export type ComposerBorderTone = 'edge' | 'brand' | 'faint';

export interface ComposerInput {
  /** No session, or the socket is down. Wins over every other state. */
  offline?: boolean;
  /** A turn is running on this session (server `status: running`). */
  running?: boolean;
  /** Non-empty draft. */
  hasText?: boolean;
  /** The text input has keyboard focus. */
  focused?: boolean;
  /**
   * The send action is actually allowed right now (connected, nothing in
   * flight). Defaults to true; `false` keeps the empty square dim even with a
   * draft so the button never promises a press it would refuse.
   */
  sendable?: boolean;
  /**
   * ADR-0007 §8: the daemon advertises `prompt.steer`. A tap on the slot then
   * steers a running turn (filled `↵`) instead of stopping it; an empty draft
   * keeps the `■`. Absent/false = today's ladder, byte for byte.
   */
  steer?: boolean;
  /**
   * The daemon can steer, but **this session's agent** cannot (opencode /
   * workbuddy, ADR-0006). The send then queues, so the hint has to say that
   * instead of promising a steer that will never land.
   */
  steerUnavailable?: boolean;
}

export interface ComposerVisual {
  state: ComposerState;
  /** The one border around the whole card: edge at idle, indigo when lit. */
  border: ComposerBorderTone;
  /** Border lit: focus / draft / running. */
  borderActive: boolean;
  /** Slow 2.4s glow breath — only while a turn runs (static under reduceMotion). */
  borderBreathe: boolean;
  /** Empty outline, brand fill, or error `■`. */
  tone: ComposerTone;
  /** Which action the send slot performs. */
  primary: ComposerPrimary;
  /** False when the row should look disabled (offline, no session). */
  disabled: boolean;
}

export function composerState(input: ComposerInput): ComposerState {
  if (input.offline) return 'offline';
  if (input.running) return 'running';
  if (input.hasText) return 'has-text';
  if (input.focused) return 'focus';
  return 'idle';
}

/** State → the one border tone: edge (idle) → brand (lit) → faint (offline). */
export function composerBorderTone(input: ComposerInput): ComposerBorderTone {
  return composerVisual(input).border;
}

export function composerVisual(input: ComposerInput): ComposerVisual {
  const state = composerState(input);
  const borderActive = state === 'focus' || state === 'has-text' || state === 'running';
  // ADR-0007 §8: with a draft and the capability, the running slot steers; the
  // header Stop (and this slot with nothing typed) is what breaks the turn.
  const steerSlot = state === 'running' && input.steer === true && input.hasText === true;
  const primary: ComposerPrimary = state === 'running' ? (steerSlot ? 'steer' : 'stop') : 'send';
  return {
    state,
    // One border for every state: never a second edge, never a left rail.
    border: state === 'offline' ? 'faint' : borderActive ? 'brand' : 'edge',
    borderActive,
    borderBreathe: state === 'running',
    // While a turn runs the filled slot steps back to stop; only a real draft
    // with an allowed send turns the outline into a brand fill.
    tone:
      state === 'running'
        ? steerSlot && input.sendable !== false
          ? 'filled'
          : 'stop'
        : state === 'has-text' && input.sendable !== false
          ? 'filled'
          : 'dim',
    primary,
    disabled: state === 'offline',
  };
}

/**
 * Key hint for a *running* turn — `null` the rest of the time.
 *
 * The phone has no `ctrl`, so the two mid-turn intents live on the send slot:
 * tap steers (with a draft) and hold queues. That sentence is painted at the
 * tail of the context row only while it is true; a standing hint line under
 * the input was noise (2026-12-07). Without `prompt.steer` a tap aborts, so the
 * copy must say stop, never promise a steer.
 */
export function composerHintKey(input: ComposerInput): string | null {
  if (composerState(input) !== 'running') return null;
  // An agent that cannot be steered: say *why* the send will queue, before the
  // user taps it (the missing steer otherwise reads as a dead button).
  if (input.steerUnavailable) return 'mobile.steer.unavailableHint';
  return input.steer && input.hasText ? 'mobile.steer.hint' : 'mobile.composer.hint.stop';
}

/**
 * Freeze point for `prefers-reduced-motion` (doc: 70%). Shared by the running
 * mark's pulse and the composer border breath so both snap to the same value.
 */
export const REDUCED_MOTION_OPACITY = 0.7;
