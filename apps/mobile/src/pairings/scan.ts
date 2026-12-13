/**
 * B's scanner, as a pure decision (T826).
 *
 * `CameraView.onBarcodeScanned` fires **many times per second** for one code
 * (iOS especially). Two things therefore have to be decided outside the
 * component, and both are here so they can be tested without a camera:
 *
 *   1. **What this frame means.** A phone camera in a café sees Wi-Fi stickers,
 *      menus and shop QR codes. Only `nini://pair…` should stop the scanner;
 *      everything else is ignored quietly (a red error card for the last
 *      stranger's QR would make the scanner look broken).
 *   2. **When to stop reading.** The first accepted *pair* link latches the
 *      screen (`stop`); before that, the same string is not re-processed inside
 *      a short window, so a flickering decode cannot dial twice — the second
 *      dial would spend a code that is `single_use`.
 *
 * Dependency-free so `scripts/pairing-scan.test.mjs` compiles it alone.
 */

import { PAIR_LINK_COPY, looksLikePairLink, parsePairLink, type PairPayload } from './link';

/** A camera frame, classified. */
export type ScanOutcome =
  /** A usable pairing link: connect with it. */
  | { kind: 'pair'; payload: PairPayload }
  /** Some other QR. Keep scanning, say nothing. */
  | { kind: 'ignored' }
  /** It *is* a pairing link, but this build cannot honour it — say why. */
  | { kind: 'error'; reason: string; detail: string; copyKey: string; headlineKey: string };

/**
 * Classify one frame.
 *
 * `error` is only ever returned for a string that is shaped like our link: that
 * keeps "这不是配对二维码" reserved for a link we recognised and could not use
 * (a `v=2` from a newer A), while a random QR stays silent.
 */
export function scanOnce(text: string): ScanOutcome {
  if (!looksLikePairLink(text)) return { kind: 'ignored' };
  const parsed = parsePairLink(text);
  if (parsed.ok) return { kind: 'pair', payload: parsed.payload };
  // The copy table lives next to the parser that defines its keys.
  const copyKey = PAIR_LINK_COPY[parsed.reason] ?? 'mobile.scan.notPair';
  return {
    kind: 'error',
    reason: parsed.reason,
    detail: parsed.detail,
    copyKey,
    headlineKey: 'mobile.scan.notUsable',
  };
}

/** How long the same string is ignored after a refusal (ms). */
export const SCAN_REPEAT_WINDOW_MS = 1500;

/**
 * One-shot gate for repeated frames.
 *
 * `accept` returns `false` for the same payload inside {@link SCAN_REPEAT_WINDOW_MS}
 * and — once a link was accepted — for everything afterwards, because the screen
 * has already navigated away. `{}` state is kept by the caller, so this stays a
 * plain function (no React, no timers).
 */
export interface ScanGateState {
  /** Last *accepted-for-processing* text. */
  text: string;
  /** When it was accepted. */
  at: number;
  /** A pairing link was used: the scanner is done. */
  done: boolean;
}

export function newScanGate(): ScanGateState {
  return { text: '', at: 0, done: false };
}

export function acceptFrame(state: ScanGateState, text: string, nowMs: number): boolean {
  if (state.done) return false;
  const value = (text ?? '').trim();
  if (!value) return false;
  if (value === state.text && nowMs - state.at < SCAN_REPEAT_WINDOW_MS) return false;
  state.text = value;
  state.at = nowMs;
  return true;
}

/** Latch the scanner once a link was handed to `connect`. */
export function latchScanGate(state: ScanGateState, text: string, nowMs: number): void {
  state.done = true;
  state.text = (text ?? '').trim();
  state.at = nowMs;
}

/** The line above the viewfinder: says what to point at, in one sentence. */
export const SCAN_HINT_KEY = 'mobile.scan.hint';
