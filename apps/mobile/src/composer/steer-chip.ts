/**
 * Chip copy for mid-turn delivery (ADR-0007 §4.3 / §8) — pure, no React, no
 * `react-native` import.
 *
 * The status line is **verbatim** §8 copy (the TUI renders the same strings):
 * the client only paints the state the service reported, and never decides on
 * its own that a steer "should have been read by now". `pending` seconds are
 * computed from `acceptedAt` on every paint, so the wait is visible without a
 * local timeout and without a network poll.
 */

import { t } from '../i18n';
import { chipPendingVisible, chipSnippet, type SteerChip } from '../store/steers';

/** Whole seconds a chip has been waiting (never negative). */
export function pendingSeconds(chip: SteerChip, now: number): number {
  if (!Number.isFinite(now) || !Number.isFinite(chip.acceptedAt)) return 0;
  return Math.max(0, Math.floor((now - chip.acceptedAt) / 1000));
}

/**
 * The one status line for a chip, `▸` included (the glyph is part of the copy
 * in §8, not a decoration the caller adds).
 */
export function steerChipLabel(chip: SteerChip, now = 0): string {
  if (chip.origin === 'break') {
    if (chip.state === 'break_failed') {
      return `▸ ${t('mobile.steer.breakFailed', { reason: chip.reason || 'turn_stuck' })}`;
    }
    if (chip.state === 'broken_queued') {
      return `▸ ${t('mobile.steer.brokenQueued', { position: chip.position ?? 1 })}`;
    }
    return `▸ ${t('mobile.steer.brokenKept')}`;
  }
  if (chipPendingVisible(chip)) {
    let label = t('mobile.steer.pending');
    // `tools` phase: the steer is read right after the step already running.
    if (chip.step !== null) label += t('mobile.steer.pendingTools', { step: chip.step });
    return `▸ ${label} (${pendingSeconds(chip, now)}s)`;
  }
  if (chip.state === 'consumed') {
    return `▸ ${t('mobile.steer.consumed', { step: chip.step ?? 0 })}`;
  }
  if (chip.state === 'queued') {
    return `▸ ${t('mobile.steer.queued', { position: chip.position ?? 1 })}`;
  }
  return `▸ ${t('mobile.steer.discarded')}`;
}

/** Second line: what the user actually typed ('' hides it). */
export function steerChipDetail(chip: SteerChip): string {
  return chipSnippet(chip.text);
}

/** Colour group the screen maps onto the palette. */
export type SteerChipTone = 'waiting' | 'consumed' | 'queued' | 'discarded' | 'break' | 'failed';

export function steerChipTone(chip: SteerChip): SteerChipTone {
  if (chip.origin === 'break') {
    return chip.state === 'break_failed' ? 'failed' : 'break';
  }
  if (chipPendingVisible(chip)) return 'waiting';
  if (chip.state === 'consumed') return 'consumed';
  if (chip.state === 'queued') return 'queued';
  return 'discarded';
}

/**
 * `turn.finished.steers_evicted > 0` → the details sheet line (§8: the phone
 * shows it there and never interrupts the transcript for it). `null` = nothing.
 */
export function steerEvictedText(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  return t('mobile.steer.evicted', { count: Math.floor(count) });
}
