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
 * Label copy key — the second, colour-independent focus signal (the doc's
 * accessibility requirement: `输入` → `输入中`, never brand colour alone).
 */
export function composerLabelKey(input: ComposerInput): string {
  const state = composerState(input);
  if (state === 'offline') return 'mobile.composer.label.offline';
  if (input.focused) return 'mobile.composer.label.typing';
  return 'mobile.composer.label';
}

/**
 * Right-hand key hint key. `null` = paint nothing (offline: no fake key).
 * Phones show the compact `⏎`; wide screens show `⏎ 发送`.
 */
export function composerHintKey(input: ComposerInput, compact: boolean): string | null {
  const state = composerState(input);
  if (state === 'offline') return null;
  if (state === 'running')
    return input.steer && input.hasText ? 'mobile.steer.hint' : 'mobile.composer.hint.stop';
  return compact ? 'mobile.composer.hint.sendCompact' : 'mobile.composer.hint.send';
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
