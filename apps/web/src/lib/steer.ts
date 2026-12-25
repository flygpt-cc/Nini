/**
 * Mid-turn delivery (ADR-0007 / design §4.3 + §8) — pure, dependency-free.
 *
 * This module owns the *rules* the composer and the transcript share, so they
 * can be asserted without a browser or a store:
 *
 *   1. which delivery a keystroke asks for (`resolveComposerEnter`), and that a
 *      runtime without the `prompt.steer` capability asks for **nothing** — the
 *      request body then keeps today's exact shape (no `delivery` key);
 *   2. what the Stop button does (`break` on a steer-capable runtime, `abort`
 *      otherwise — `abort` clears the FIFO, `break` does not);
 *   3. the exact §8 chip copy for every `steer_state` (the client only renders
 *      what the service reported, never infers a timeout);
 *   4. the `POST /prompt` body, built here so the byte-identical claim can be
 *      tested against a literal.
 *
 * Nothing in here reads React, the store, or the network.
 */

/** The five states the service writes to `messages.data.steer_state` (§4.3). */
export type SteerState = 'pending' | 'inflight' | 'consumed' | 'queued' | 'discarded';

/**
 * The `delivery` dimension (contract §36). `auto` is the default intent: the
 * client says "deliver this" and the server decides steer vs queue from the
 * turn phase and what the agent can do — the policy lives in one place.
 */
export type Delivery = 'auto' | 'steer' | 'queue' | 'break';

/** Turn phase the client tracks to pick the `tools` suffix (§4.3). */
export type TurnPhase = 'idle' | 'thinking' | 'tools' | 'generating';

/** `prompt.steer` is the capability bit that gates every new behaviour (§5). */
export function supportsSteer(capabilities: readonly string[] | null | undefined): boolean {
  return Array.isArray(capabilities) && capabilities.includes('prompt.steer');
}

/** `pending` and `inflight` share one visible state (no fifth visual state). */
export function isPendingVisible(state: SteerState | undefined): boolean {
  return state === 'pending' || state === 'inflight';
}

/** Only a still-pending steer can be taken back into the input box. */
export function isRetractable(state: SteerState | undefined): boolean {
  return isPendingVisible(state);
}

/** One key press, as the composer sees it. */
export interface ComposerKeyInput {
  key: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  /** A turn is running right now (`sending` or `session.status === 'running'`). */
  busy: boolean;
  /** `prompt.steer` is advertised by `/api/info`. */
  supportsSteer: boolean;
  /**
   * `prompt.queue` for **this agent** (`lib/agentCaps.ts`). Omitted means "yes"
   * (pre-feature callers and the daemon default). When the agent cannot queue,
   * `ctrl/⌘/Alt+Enter` falls back to a steer instead of promising a queue.
   */
  supportsQueue?: boolean;
}

export interface ComposerKeyDecision {
  /** `none` = leave the key to the browser (newline / menu navigation). */
  action: 'none' | 'submit';
  /** Omitted on an ordinary turn; the body then keeps today's shape. */
  delivery?: Delivery;
  /** Alt/⌘+Enter asks the service to jump the FIFO (contract §28 `priority`). */
  priority?: boolean;
}

/**
 * Enter semantics (§8 Web column, 2026-12-25 收口到服务端):
 *
 * - no `prompt.steer` capability: the existing send, byte for byte, no
 *   `delivery` key (an old runtime cannot resolve it);
 * - capable + plain `Enter`: `delivery:"auto"` **whatever `busy` says** — the
 *   server picks steer (tools/streaming) or queue (subagent / busy-but-no-steer
 *   / an agent that cannot steer) or an ordinary turn (idle). The client no
 *   longer guesses the strategy from a client-side `busy` flag, which is what
 *   made a busy-vs-idle race on the phone mean "409 and my message vanished";
 * - `ctrl+Enter` (`prompt.queue`): explicit `delivery:"queue"` — the override;
 * - `Alt/⌘+Enter`: explicit queue + §28 `priority` (jump the FIFO). `delivery`
 *   wins over `queue`/`priority` on the wire, so it is sent as `queue`.
 *
 * `Shift+Enter` and non-Enter keys return `none` so the caller's default
 * (newline, menu navigation) still runs.
 */
export function resolveComposerEnter(input: ComposerKeyInput): ComposerKeyDecision {
  if (input.key !== 'Enter' || input.shiftKey) return { action: 'none' };
  const canQueue = input.supportsQueue !== false;
  if (input.supportsSteer) {
    if (input.ctrlKey && canQueue) return { action: 'submit', delivery: 'queue' };
    if ((input.metaKey || input.altKey) && canQueue) {
      return { action: 'submit', delivery: 'queue', priority: true };
    }
    return { action: 'submit', delivery: 'auto' };
  }
  // Today's behaviour, untouched: no `delivery` key on the wire.
  return {
    action: 'submit',
    ...(input.metaKey || input.altKey ? { priority: true } : {}),
  };
}

/**
 * Stop semantics (§8): a steer-capable runtime breaks the turn so the message
 * takes over; `abort` would clear the FIFO (contract §28.5) and is only kept for
 * runtimes without `prompt.steer`.
 */
export function resolveComposerStop(supportsSteerCapability: boolean): 'break' | 'abort' {
  return supportsSteerCapability ? 'break' : 'abort';
}

/** The exact `POST /prompt` body. `delivery` is appended **last** and only when asked. */
export interface PromptBodyInput {
  text: string;
  attachments?: readonly unknown[] | undefined;
  priority?: boolean;
  delivery?: Delivery | undefined;
  clientRequestId: string;
}

export function buildPromptBody(input: PromptBodyInput): Record<string, unknown> {
  const body: Record<string, unknown> = {
    text: input.text,
    ...(input.attachments && input.attachments.length > 0
      ? { attachments: input.attachments }
      : {}),
    client_request_id: input.clientRequestId,
    queue: true,
    ...(input.priority ? { priority: true } : {}),
  };
  // Appended last on purpose: without a delivery the serialised body is exactly
  // the pre-§36 shape (same keys, same order) — that is the byte-identical test.
  if (input.delivery) body.delivery = input.delivery;
  return body;
}

/** The inputs the chip copy needs; all optional beyond `state`. */
export interface SteerChipInput {
  state: SteerState;
  /**
   * Submitted step (`data.step`). Kept on the input (the wire still carries it)
   * but no longer rendered: 2026-12-07 removed every 「第 N 步」 from the UI.
   */
  step?: number | undefined;
  /** Confirmed step (`turn.steered.step`) — data only, not shown. */
  confirmedStep?: number | undefined;
  /** 1-based queue position (`turn.steer_dropped.position`). */
  position?: number | undefined;
  /** Locally ticking seconds since acceptance (pending/inflight only). */
  elapsedSeconds?: number | undefined;
  /** Turn phase; only `tools` appends the read suffix (§4.3), never a step number. */
  phase?: TurnPhase | string | undefined;
}

export interface SteerChipText {
  /** i18n key of the base line. */
  key: string;
  params?: Record<string, string | number>;
  /** Optional i18n key appended to the base line (tools suffix). */
  suffixKey?: string;
  suffixParams?: Record<string, string | number>;
}

/**
 * Map a chip to its copy. The *state* always comes from the service; this
 * function never decides that a pending steer has timed out.
 */
export function steerChipText(input: SteerChipInput): SteerChipText {
  const { state } = input;
  if (isPendingVisible(state)) {
    const seconds = Math.max(0, Math.floor(input.elapsedSeconds ?? 0));
    const copy: SteerChipText = { key: 'steer.chip.pending', params: { seconds } };
    // `tools` is still the only phase where the read promise makes sense (§4.3)，
    // but the copy no longer names a step number (2026-12-07).
    if (input.phase === 'tools' && input.step !== undefined && input.step > 0) {
      copy.suffixKey = 'steer.chip.pendingTools';
    }
    return copy;
  }
  if (state === 'consumed') {
    return { key: 'steer.chip.consumed' };
  }
  if (state === 'queued') {
    return { key: 'steer.chip.queued', params: { position: input.position ?? 1 } };
  }
  return { key: 'steer.chip.discarded' };
}

/** Render the chip line (§8 copy, `▸` included) through the i18n lookup. */
export function steerChipLabel(
  input: SteerChipInput,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  const copy = steerChipText(input);
  const base = t(copy.key, copy.params);
  const suffix = copy.suffixKey ? t(copy.suffixKey, copy.suffixParams) : '';
  return `▸ ${base}${suffix}`;
}

/** `turn.broken` / the break response, normalised for the transcript line. */
export interface BreakInfo {
  queuedNext: boolean;
  /** 1-based head position on a 202 exit (always 1 by construction). */
  position?: number | undefined;
  keptPartial?: boolean | undefined;
}

/** The §8 break line (200 = kept work; 202 = sends after the turn exits). */
export function breakLineLabel(
  info: BreakInfo,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  if (info.queuedNext) {
    return `▸ ${t('steer.chip.brokenQueued', { position: info.position ?? 1 })}`;
  }
  return `▸ ${t('steer.chip.brokenKept')}`;
}

/** `turn.finished.steers_evicted > 0` closes the turn with one muted line. */
export function evictedLineLabel(
  count: number,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  return `▸ ${t('steer.chip.evicted', { n: count })}`;
}

/* -------------------------------------------------------------------------- */
/* §4.1 chip anchoring — who owns which chip                                  */
/* -------------------------------------------------------------------------- */

/** The minimum a store row must expose to be anchored (order = row order). */
export interface SteerAnchorRow {
  id: string;
  role?: string | undefined;
  data?: { steer_of?: string | null; steer_state?: string | null } | null | undefined;
}

export interface SteerAnchorResult {
  /** anchor message id → the steer rows whose chips hang under it (row order). */
  children: Map<string, string[]>;
  /** Steers whose block is not in the loaded window at all (rendered at the tail). */
  orphan: string[];
}

/** ADR-0007: a mid-turn delivery row (it owns no block of its own). */
export function isSteerRow(row: SteerAnchorRow): boolean {
  return row.role === 'user' && Boolean(row.data?.steer_of || row.data?.steer_state);
}

/**
 * Resolve every steer chip to the message block it hangs under.
 *
 * `steer_of` names the message that opened the turn (contract §36.5). Two
 * shapes legitimately miss that target and must not make the chip disappear:
 *
 *   - **legacy rows** written before the fix — `steer_of` holds a `turn_…` id,
 *     which no message carries (contract §36.5: the id is the opener msg id);
 *   - **a paged-out opener** — the window starts mid-turn, so the opener is not
 *     loaded yet.
 *
 * Both fall back to the nearest preceding non-steer user message (the opener of
 * the turn the steer was sent in). Only when the window holds no user message
 * before the steer does it become an `orphan` (the view renders it at the tail
 * instead of dropping it). `anchorable` is the set of message ids that own a
 * block able to carry a chip — a `steer_of` pointing at an assistant message
 * that got folded into a tool run falls back the same way, never vanishes.
 */
export function steerAnchors(
  rows: readonly SteerAnchorRow[],
  anchorable: ReadonlySet<string>,
): SteerAnchorResult {
  const children = new Map<string, string[]>();
  const orphan: string[] = [];
  let opener: string | null = null;
  for (const row of rows) {
    if (isSteerRow(row)) {
      const parent = row.data?.steer_of;
      const anchor =
        parent && anchorable.has(parent)
          ? parent
          : opener && anchorable.has(opener)
            ? opener
            : null;
      if (!anchor) {
        orphan.push(row.id);
        continue;
      }
      const list = children.get(anchor);
      if (list) list.push(row.id);
      else children.set(anchor, [row.id]);
      continue;
    }
    if (row.role === 'user') opener = row.id;
  }
  return { children, orphan };
}
