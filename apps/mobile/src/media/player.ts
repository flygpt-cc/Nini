/**
 * The audio player's state machine — pure math, no `expo-audio` import.
 *
 * The component owns the native player; this module owns every decision that
 * can go wrong without a device:
 *
 *  - a seek is always clamped: a negative target is 0, a target past the end is
 *    the duration, a non-finite clock never moves the thumb;
 *  - `±15s` is the same clamp applied to `position + delta`;
 *  - speed is a four-stop cycle (0.5 → 1 → 1.5 → 2), and an unknown speed
 *    re-enters at 1 instead of producing `NaN`;
 *  - a finished track is a distinct phase, and pressing play again rewinds to 0
 *    rather than sitting on `ended`;
 *  - errors are classified into three readable kinds (missing file / service
 *    without Range / undecodable stream), because the UI must not print one
 *    generic "failed" for all three.
 *
 * Dependency-free so `scripts/media.test.mjs` drives it with the workspace tsc.
 */

/** The minimum tap target (Apple HIG / Material, and the app's own rail size). */
export const MEDIA_TOUCH_TARGET = 44;

/** How far the two skip buttons move the playhead, in seconds. */
export const SEEK_STEP_SECONDS = 15;

/** Playback speeds offered by the cycle button. */
export const PLAYBACK_SPEEDS = [0.5, 1, 1.5, 2] as const;

export type PlayerPhase = 'idle' | 'loading' | 'ready' | 'playing' | 'paused' | 'ended' | 'error';

/** Three readable failure kinds (+ `unknown` for anything else). */
export type MediaErrorKind = 'not_found' | 'range_unsupported' | 'decode' | 'unknown';

export interface PlayerState {
  phase: PlayerPhase;
  /** Playhead in seconds, always clamped to `[0, duration]`. */
  position: number;
  /** Track length in seconds; 0 until the container reports it. */
  duration: number;
  speed: number;
  error: MediaErrorKind | null;
}

export type PlayerAction =
  | { type: 'load' }
  | { type: 'loaded'; duration: number }
  | { type: 'play' }
  | { type: 'pause' }
  | { type: 'seek'; position: number }
  | { type: 'tick'; position: number }
  | { type: 'speed' }
  | { type: 'ended' }
  | { type: 'fail'; error: MediaErrorKind }
  | { type: 'retry' };

export function initialPlayerState(): PlayerState {
  return { phase: 'idle', position: 0, duration: 0, speed: 1, error: null };
}

/** `target` pulled into `[0, duration]`; a bad duration collapses to 0. */
export function clampSeek(target: number, duration: number): number {
  const end = Number.isFinite(duration) && duration > 0 ? duration : 0;
  if (!Number.isFinite(target)) return 0;
  if (target <= 0) return 0;
  return target >= end ? end : target;
}

/** `position ± 15s`, clamped at both ends. */
export function seekBy(position: number, delta: number, duration: number): number {
  const from = Number.isFinite(position) ? position : 0;
  const step = Number.isFinite(delta) ? delta : 0;
  return clampSeek(from + step, duration);
}

/** Next stop in the speed cycle; an unknown current speed re-enters at 1. */
export function nextSpeed(speed: number): number {
  const index = (PLAYBACK_SPEEDS as readonly number[]).indexOf(speed);
  if (index === -1) return 1;
  return PLAYBACK_SPEEDS[(index + 1) % PLAYBACK_SPEEDS.length];
}

export function playerReducer(state: PlayerState, action: PlayerAction): PlayerState {
  switch (action.type) {
    case 'load':
      return { ...state, phase: 'loading', position: 0, error: null };
    case 'loaded': {
      const duration =
        Number.isFinite(action.duration) && action.duration > 0 ? action.duration : 0;
      return { ...state, phase: 'ready', duration, position: clampSeek(state.position, duration) };
    }
    case 'play': {
      if (state.phase === 'error') return state;
      // Pressing play on a finished track rewinds — a player that "plays" while
      // sitting at the end is the classic dead button.
      const position = state.phase === 'ended' ? 0 : clampSeek(state.position, state.duration);
      return { ...state, phase: 'playing', position };
    }
    case 'pause':
      return state.phase === 'playing' ? { ...state, phase: 'paused' } : state;
    case 'seek':
      return { ...state, position: clampSeek(action.position, state.duration) };
    case 'tick':
      return { ...state, position: clampSeek(action.position, state.duration) };
    case 'speed':
      return { ...state, speed: nextSpeed(state.speed) };
    case 'ended':
      return { ...state, phase: 'ended', position: clampSeek(state.duration, state.duration) };
    case 'fail':
      return { ...state, phase: 'error', error: action.error };
    case 'retry':
      return { ...state, phase: 'loading', position: 0, error: null };
    default:
      return state;
  }
}

/** Dragging is offered only with a real duration *and* a Range-capable service. */
export function canSeek(state: PlayerState, rangeSupported: boolean): boolean {
  if (!rangeSupported) return false;
  if (!(state.duration > 0)) return false;
  return state.phase !== 'loading' && state.phase !== 'error' && state.phase !== 'idle';
}

/**
 * Classify a playback failure. Order matters: an explicit HTTP status wins over
 * a missing `Accept-Ranges`, which wins over a decode-looking message.
 */
export function classifyMediaError(input: {
  status?: number;
  rangeSupported?: boolean;
  message?: string | null;
}): MediaErrorKind {
  const status = typeof input.status === 'number' ? input.status : 0;
  if (status === 404 || status === 410) return 'not_found';
  if (status === 416) return 'range_unsupported';
  if (input.rangeSupported === false) return 'range_unsupported';
  const message = (input.message ?? '').toLowerCase();
  if (/decode|unsupported|invalid|corrupt|format/.test(message)) return 'decode';
  return 'unknown';
}

/** Copy key per failure kind — three distinct lines, never one generic line. */
export function errorKey(kind: MediaErrorKind): string {
  if (kind === 'not_found') return 'mobile.media.error.notFound';
  if (kind === 'range_unsupported') return 'mobile.media.error.range';
  if (kind === 'decode') return 'mobile.media.error.decode';
  return 'mobile.media.error.unknown';
}

/** `m:ss` (minutes are not capped: a 1h podcast reads `60:00`). */
export function formatClock(seconds: number): string {
  const value = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const minutes = Math.floor(value / 60);
  const rest = value % 60;
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

/**
 * `Accept-Ranges` → draggable? Only the token `bytes` counts; `none`, a missing
 * header, or junk all mean the thumb stays fixed.
 */
export function rangeSupportedFrom(header: string | null | undefined): boolean {
  if (typeof header !== 'string') return false;
  return header
    .toLowerCase()
    .split(',')
    .map((part) => part.trim())
    .includes('bytes');
}
