/**
 * Mid-turn delivery chips (ADR-0007 §4.3 / §8) — pure, no React, no
 * `react-native` import.
 *
 * A `delivery:"steer"` message lands in the transcript as a user row that the
 * model may read at the *next* boundary. The phone must never let that row look
 * like an ordinary turn (it did not open one), so the wire row is hidden and a
 * chip is drawn on the user message that *did* open the turn (`data.steer_of`).
 * The chip's state is `messages.data.steer_state`, or the authoritative
 * `turn.steered` / `turn.steer_dropped` / `turn.broken` events:
 *
 *   pending  / inflight  → 已受理 · 等待投递点            (one visual state)
 *   consumed             → 已插话 · 第 N 步读到
 *   queued               → 已转排队 · 第 N 位
 *   discarded            → 未送达 · 已撤回
 *   broken               → 已打断 · 保留已完成的工作      (break, 200)
 *   broken_queued        → 已打断 · 回合退场后立即发送（第 N 位）  (break, 202)
 *   break_failed         → 打断失败 · …（消息没有发送）
 *
 * The client only renders what the service reported: there is **no local
 * timeout** (the 90 s rule belongs to the service — §4.3 rule 3). `pending`
 * seconds are ticked by the screen from `acceptedAt`; this module never changes
 * a state on its own.
 *
 * `retractChip` is local-only on purpose: stage 3's contract has no client
 * retract verb (TUI does the same), so a withdrawn chip is remembered in a
 * retracted set and a later `message.updated` replay cannot resurrect it.
 */

/** The five §4.3 steer states plus the three break outcomes (§6.5.5). */
export type SteerChipState =
  | 'pending'
  | 'inflight'
  | 'consumed'
  | 'queued'
  | 'discarded'
  | 'broken'
  | 'broken_queued'
  | 'break_failed';

export type SteerOrigin = 'steer' | 'break';

/** One visible delivery status, keyed by the steer / break `message_id`. */
export interface SteerChip {
  messageId: string;
  /** `data.steer_of` — the user message that opened the turn (break: ''). */
  turnId: string;
  /** The body the user typed, kept so 撤回 can put it back in the composer. */
  text: string;
  state: SteerChipState;
  /** Step the steer was read at (consumed) or submitted at (pending, tools). */
  step: number | null;
  /** 1-based queue place after the layout settled (`queued` / `broken_queued`). */
  position: number | null;
  /** Queue row id from `turn.steer_dropped` — lets 撤回 DELETE the row. */
  queueId: string | null;
  reason: string;
  origin: SteerOrigin;
  /** Epoch ms; the screen ticks `pending` seconds from here (never a timeout). */
  acceptedAt: number;
}

/** `pending` and `inflight` share one visible state (§4.3: no fifth visual). */
export function chipPendingVisible(chip: SteerChip): boolean {
  return chip.state === 'pending' || chip.state === 'inflight';
}

/** A state the service never walks back from (consumed/discarded/break exits). */
export function chipTerminal(chip: SteerChip): boolean {
  return (
    chip.state === 'consumed' ||
    chip.state === 'discarded' ||
    chip.state === 'broken' ||
    chip.state === 'broken_queued' ||
    chip.state === 'break_failed'
  );
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asStep(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : null;
}

function asPosition(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : null;
}

/** Only the wire names are accepted; anything else is "no opinion". */
function asState(value: unknown): SteerChipState | null {
  switch (value) {
    case 'pending':
    case 'inflight':
    case 'consumed':
    case 'queued':
    case 'discarded':
    case 'broken':
    case 'broken_queued':
    case 'break_failed':
      return value;
    default:
      return null;
  }
}

/** The slice of a wire message a steer row needs (REST or WS). */
export interface SteerRow {
  id: string;
  role?: string;
  data?: unknown;
  parts?: Array<{ text?: string | null }> | null;
}

/** `{turnId, state, step}` for a steer row; `null` for anything else. */
export function steerRowInfo(message: SteerRow): {
  turnId: string;
  state: SteerChipState;
  step: number | null;
} | null {
  const data = asRecord(message.data);
  const turnId = asString(data.steer_of);
  const state = asState(data.steer_state);
  if (!turnId && !state) return null;
  // `steer_of` is required by §5.2 (a steer row without it cannot exist); a
  // bare `steer_state` is still treated as a steer row so a partially-filled
  // event cannot fall back to "normal user turn".
  if (message.role && message.role !== 'user') return null;
  return { turnId, state: state ?? 'pending', step: asStep(data.step) };
}

/** Join a row's text parts (what the user typed). */
export function steerTextOf(message: SteerRow): string {
  const parts = Array.isArray(message.parts) ? message.parts : [];
  const text = parts.map((part) => part?.text ?? '').join('');
  return text.trim();
}

/**
 * A steer row is **never** a normal user turn: the chip on its parent is the
 * only representation, so the transcript skips the row itself.
 */
export function isSteerRow(message: { data?: unknown; role?: string }): boolean {
  const data = asRecord(message.data);
  if (!asString(data.steer_of) && !asState(data.steer_state)) return false;
  return !message.role || message.role === 'user';
}

/** A chip built from a wire steer row (snapshot / `message.updated`). */
export function chipFromRow(message: SteerRow, acceptedAt: number): SteerChip | null {
  const info = steerRowInfo(message);
  if (!info) return null;
  return {
    messageId: message.id,
    turnId: info.turnId,
    text: steerTextOf(message),
    state: info.state,
    step: info.step,
    position: null,
    queueId: null,
    reason: '',
    origin: 'steer',
    acceptedAt,
  };
}

/** The chip a `delivered:"steer"` receipt opens (§4.3: accepted ≠ read). */
export function chipAccepted(
  messageId: string,
  turnId: string,
  text: string,
  acceptedAt: number,
): SteerChip {
  return {
    messageId,
    turnId,
    text,
    state: 'pending',
    step: null,
    position: null,
    queueId: null,
    reason: '',
    origin: 'steer',
    acceptedAt,
  };
}

/** The chip a `delivery:"break"` receipt opens (200 = broken, 202 = queued). */
export function chipBroken(
  messageId: string,
  text: string,
  queuedNext: boolean,
  acceptedAt: number,
): SteerChip {
  return {
    messageId,
    turnId: '',
    text,
    state: queuedNext ? 'broken_queued' : 'broken',
    step: null,
    position: queuedNext ? 1 : null,
    queueId: null,
    reason: '',
    origin: 'break',
    acceptedAt,
  };
}

/* ------------------------------------------------------------- event patches */

export interface SteerEventLike {
  type: string;
  session?: string | null;
  data?: unknown;
}

/** A transition named by one event, applied by `applySteerPatch`. */
export interface SteerPatch {
  messageId: string;
  turnId?: string;
  state?: SteerChipState;
  step?: number | null;
  position?: number | null;
  queueId?: string | null;
  reason?: string;
  origin?: SteerOrigin;
}

/** `turn.steered` / `turn.steer_dropped` / `turn.broken` / `turn.break_failed`. */
export function steerPatchFromEvent(event: SteerEventLike): SteerPatch | null {
  const data = asRecord(event.data);
  const messageId = asString(data.message_id);
  if (!messageId) return null;
  const turnId = asString(data.turn_id) || asString(data.steer_of);
  switch (event.type) {
    case 'turn.steered':
      return { messageId, turnId: turnId || undefined, state: 'consumed', step: asStep(data.step) };
    case 'turn.steer_dropped': {
      const queued = asString(data.outcome) === 'queued';
      return {
        messageId,
        turnId: turnId || undefined,
        state: queued ? 'queued' : 'discarded',
        position: queued ? asPosition(data.position) : null,
        queueId: asString(data.queue_id) || null,
        reason: asString(data.reason),
      };
    }
    case 'turn.broken': {
      const queuedNext = data.queued_next === true;
      return {
        messageId,
        turnId: turnId || undefined,
        state: queuedNext ? 'broken_queued' : 'broken',
        position: queuedNext ? (asPosition(data.position) ?? 1) : null,
        origin: 'break',
      };
    }
    case 'turn.break_failed':
      return {
        messageId,
        turnId: turnId || undefined,
        state: 'break_failed',
        reason: asString(data.reason) || 'turn_stuck',
        origin: 'break',
      };
    default:
      return null;
  }
}

function mergeChip(chip: SteerChip, patch: SteerPatch): SteerChip {
  const next: SteerChip = { ...chip };
  if (patch.turnId) next.turnId = patch.turnId;
  if (patch.origin) next.origin = patch.origin;
  if (patch.reason !== undefined) next.reason = patch.reason;
  if (patch.step !== undefined) next.step = patch.step;
  if (patch.position !== undefined) next.position = patch.position;
  if (patch.queueId !== undefined) next.queueId = patch.queueId;
  // A terminal state never walks back (§4.3 "consumed 与 discarded 不可回退").
  // `queued` is not terminal but must not regress to a waiting state either.
  if (patch.state) {
    const waiting = patch.state === 'pending' || patch.state === 'inflight';
    if (!chipTerminal(chip) && !(chip.state === 'queued' && waiting)) next.state = patch.state;
  }
  return next;
}

/** Insert or patch one chip; retracted ids are never resurrected. */
export function upsertChip(
  chips: SteerChip[],
  incoming: SteerChip,
  retracted: readonly string[] = [],
): SteerChip[] {
  if (!incoming.messageId || retracted.includes(incoming.messageId)) return chips;
  const index = chips.findIndex((chip) => chip.messageId === incoming.messageId);
  if (index < 0) return [...chips, incoming];
  const current = chips[index];
  // Keep the first acceptance stamp so pending seconds never jump backwards;
  // a non-empty text / turn id from either side wins over an empty one.
  const merged = mergeChip(current, {
    messageId: incoming.messageId,
    turnId: incoming.turnId || current.turnId,
    state: incoming.state,
    step: incoming.step ?? current.step,
    position: incoming.position ?? current.position,
    queueId: incoming.queueId ?? current.queueId,
    reason: incoming.reason || current.reason,
    origin: incoming.origin || current.origin,
  });
  merged.text = incoming.text || current.text;
  merged.acceptedAt = current.acceptedAt || incoming.acceptedAt;
  const next = chips.slice();
  next[index] = merged;
  return next;
}

/**
 * Apply one event to the chip list. A chip the service knows but the client has
 * not painted yet is created from the event (a replay may deliver the event
 * before the message row).
 */
export function applySteerPatch(
  chips: SteerChip[],
  patch: SteerPatch,
  retracted: readonly string[] = [],
  now = 0,
): SteerChip[] {
  if (!patch.messageId || retracted.includes(patch.messageId)) return chips;
  const index = chips.findIndex((chip) => chip.messageId === patch.messageId);
  if (index < 0) {
    const created: SteerChip = {
      messageId: patch.messageId,
      turnId: patch.turnId ?? '',
      text: '',
      state: patch.state ?? 'pending',
      step: patch.step ?? null,
      position: patch.position ?? null,
      queueId: patch.queueId ?? null,
      reason: patch.reason ?? '',
      origin: patch.origin ?? 'steer',
      acceptedAt: now,
    };
    return [...chips, created];
  }
  const next = chips.slice();
  next[index] = mergeChip(chips[index], patch);
  return next;
}

/** `turn.finished.steers_evicted` → count (0 when absent / invalid). */
export function evictedFrom(data: unknown): number {
  const value = asRecord(data).steers_evicted;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/* ------------------------------------------------------------------ retraction */

export interface RetractResult {
  chips: SteerChip[];
  /** The body to put back in the composer ('' when the chip was unknown). */
  text: string;
}

/**
 * Take one chip out of the visible list (TUI parity: local-only, no verb on the
 * wire in stage 3). The caller must remember the id in its retracted set; every
 * upsert here already refuses a retracted id, so a replayed `message.updated`
 * cannot bring the chip back.
 */
export function retractChip(chips: SteerChip[], messageId: string): RetractResult {
  const found = chips.find((chip) => chip.messageId === messageId);
  if (!found) return { chips, text: '' };
  return { chips: chips.filter((chip) => chip.messageId !== messageId), text: found.text };
}

/** Chips that belong under one user message (its `steer_of` children). */
export function chipsForParent(chips: SteerChip[], parentId: string): SteerChip[] {
  if (!parentId) return [];
  return chips.filter((chip) => chip.origin === 'steer' && chip.turnId === parentId);
}

/** The break chip keyed by the takeover message itself (no `steer_of`). */
export function chipForMessage(chips: SteerChip[], messageId: string): SteerChip | null {
  return chips.find((chip) => chip.messageId === messageId) ?? null;
}

/** Any chip still waiting for a delivery point → the screen ticks seconds. */
export function hasPendingChip(chips: SteerChip[]): boolean {
  return chips.some(chipPendingVisible);
}

/** Whitespace-collapsed snippet for the chip's second line. */
export function chipSnippet(text: string, max = 60): string {
  const flat = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  const points = Array.from(flat);
  return points.length <= max ? flat : `${points.slice(0, max).join('')}…`;
}

/** Chips may be dismissed by the user only while they are still in flight. */
export function chipActionable(chip: SteerChip): boolean {
  if (chip.origin !== 'steer') return false;
  return chip.state === 'pending' || chip.state === 'inflight' || chip.state === 'queued';
}

/** `queued` can be moved back to "steer now" (remove row, resend as steer). */
export function chipCanSwitchToSteer(chip: SteerChip): boolean {
  return chip.origin === 'steer' && chip.state === 'queued';
}
