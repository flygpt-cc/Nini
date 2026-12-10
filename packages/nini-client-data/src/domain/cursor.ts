import type { CursorDoc, CursorMode } from './types';
import { STREAM_ID } from './types';

/**
 * Single global cursor (§5.2). `applied_seq` is the only input to gap and
 * duplicate detection; `persisted_seq` is the durability watermark and is
 * always `<= applied_seq` (I5).
 */
export interface CursorState {
  applied_seq: number;
  persisted_seq: number;
  rebuild_epoch: number;
  mode: CursorMode;
  server_id: string | null;
  epoch: string | null;
}

export function createCursorState(init: Partial<CursorState> = {}): CursorState {
  return {
    applied_seq: init.applied_seq ?? 0,
    persisted_seq: init.persisted_seq ?? 0,
    rebuild_epoch: init.rebuild_epoch ?? 0,
    mode: init.mode ?? 'live',
    server_id: init.server_id ?? null,
    epoch: init.epoch ?? null,
  };
}

export type SeqPosition = 'expected' | 'gap' | 'stale';

/** The whole gap rule from §5.3, as one pure function. */
export function classifySeq(appliedSeq: number, seq: number): SeqPosition {
  if (seq <= appliedSeq) return 'stale';
  if (seq === appliedSeq + 1) return 'expected';
  return 'gap';
}

export function emptyCursorDoc(now: string): CursorDoc {
  return {
    stream_id: STREAM_ID,
    applied_seq: 0,
    persisted_seq: 0,
    rebuild_epoch: 0,
    mode: 'live',
    server_id: null,
    gap_from: null,
    gap_to: null,
    updated_at: now,
  };
}

/**
 * I7: the event batch and `persisted_seq` are written by one `commitEvents`
 * call. `upToSeq` therefore never lowers either watermark, and the pair stays
 * consistent even when two flushes race (the second one is a no-op).
 */
export function advanceCursorDoc(
  previous: CursorDoc | undefined,
  upToSeq: number,
  now: string,
): CursorDoc {
  const base = previous ?? emptyCursorDoc(now);
  const applied = Math.max(base.applied_seq, upToSeq);
  return {
    ...base,
    applied_seq: applied,
    persisted_seq: Math.max(base.persisted_seq, upToSeq),
    gap_from: null,
    gap_to: null,
    // A flush never invents a mode transition: `live / recovering / rebuilding`
    // is owned by the applier and written through `setCursor` when it changes.
    mode: base.mode,
    updated_at: now,
  };
}

/** Keep the I5 relation (`persisted_seq <= applied_seq`) after an anchor move. */
export function clampCursorDoc(doc: CursorDoc, now: string): CursorDoc {
  const applied = Math.max(0, Math.trunc(doc.applied_seq));
  return {
    ...doc,
    stream_id: STREAM_ID,
    applied_seq: applied,
    persisted_seq: Math.min(Math.max(0, Math.trunc(doc.persisted_seq)), applied),
    updated_at: now,
  };
}
