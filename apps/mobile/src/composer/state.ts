/**
 * Composer state ladder (`docs/brand/COMPOSER.md` §States) — the app port of
 * the web's `composerVisual` (apps/web/src/lib/composerState.ts).
 *
 * One accent (indigo), one weight ladder:
 *
 *   idle  →  focus  →  has-text  →  running        (offline is a side exit)
 *
 *   rail      hidden → grows     → stays   → 1.2s pulse
 *   bottom    edge   → brand     → brand   → brand
 *   send      dim    → dim       → filled  → filled ■ (stop)
 *   label     输入   → 输入中     → 输入中  → 输入
 *
 * The screen reads this and maps it onto `Animated` + `StyleSheet`; keeping the
 * decisions here means the ladder is unit-testable without a device and stays
 * byte-for-byte the same shape as web/TUI.
 *
 * Pure module: no React, no `react-native` import.
 */

export type ComposerState = 'idle' | 'focus' | 'has-text' | 'running' | 'offline';

/** Which action owns the filled send slot (`steer` = tap steers the turn). */
export type ComposerPrimary = 'send' | 'stop' | 'steer';

/** `stop` is the filled error square; `dim` is the empty outline. */
export type ComposerTone = 'dim' | 'filled' | 'stop';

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
  /** Rail lit: focus / draft / running. Offline is faint, not lit. */
  railActive: boolean;
  /** Rail painted at all (idle hides it with `scaleY: 0`). */
  railVisible: boolean;
  /** Slow 1.2s opacity pulse — only while a turn runs. */
  railPulse: boolean;
  /** Offline: rail stays full height but in the quiet `line` colour. */
  railFaint: boolean;
  /** Bottom hairline turns brand for focus / draft / running. */
  bottomBrand: boolean;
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

export function composerVisual(input: ComposerInput): ComposerVisual {
  const state = composerState(input);
  const railActive = state === 'focus' || state === 'has-text' || state === 'running';
  // ADR-0007 §8: with a draft and the capability, the running slot steers; the
  // header Stop (and this slot with nothing typed) is what breaks the turn.
  const steerSlot = state === 'running' && input.steer === true && input.hasText === true;
  const primary: ComposerPrimary = state === 'running' ? (steerSlot ? 'steer' : 'stop') : 'send';
  return {
    state,
    railActive,
    railVisible: railActive || state === 'offline',
    railPulse: state === 'running',
    railFaint: state === 'offline',
    bottomBrand: railActive,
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
 * Rail `scaleY` target: 1 when it should be on screen (lit or faint), 0 at
 * idle. Exposed so the screen can skip the 120ms grow when the OS asks for
 * reduced motion (it snaps instead of animating).
 */
export function railTarget(input: ComposerInput): number {
  return composerVisual(input).railVisible ? 1 : 0;
}

/** Pulse opacity frozen point for `prefers-reduced-motion` (doc: 70%). */
export const REDUCED_MOTION_RAIL_OPACITY = 0.7;
