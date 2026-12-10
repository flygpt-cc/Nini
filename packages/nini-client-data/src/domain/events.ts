/**
 * Frame classification + dedupe key (§5.1, §5.2, §5.6 I2).
 *
 * Pure domain rules only: no storage, no timers, no platform API. The applier
 * (application layer) consumes these to decide apply / duplicate / gap.
 */

/** One decoded wire frame. `seq` is the service's single global sequence. */
export interface RawFrame {
  v?: number;
  seq: number;
  ts?: string;
  type: string;
  session?: string | null;
  /**
   * Optional routing hint: the host this frame came from. Absent on a
   * single-host wire; when present, an `EventApplier` bound to another host
   * rejects the frame instead of applying it to the wrong partition.
   */
  host?: string | null;
  data?: unknown;
}

export const HELLO_FRAME = 'server.hello';

/**
 * Shared frames reuse the current `stream.seq`, may arrive several times with
 * the same `seq`, and must never advance the cursor nor enter the dedupe table
 * (§5.2, P1-8).
 */
export const SHARED_FRAME_TYPES = ['server.heartbeat', 'ack', 'error'] as const;
export type SharedFrameType = (typeof SHARED_FRAME_TYPES)[number];

export type FrameClass = 'business' | 'shared' | 'hello';

export function isSharedFrame(type: string): type is SharedFrameType {
  return (SHARED_FRAME_TYPES as readonly string[]).includes(type);
}

export function classifyFrame(type: string): FrameClass {
  if (type === HELLO_FRAME) return 'hello';
  if (isSharedFrame(type)) return 'shared';
  return 'business';
}

export interface DedupeParts {
  serverId: string | null;
  epoch: string | null;
  rebuildEpoch: number;
  seq: number;
  type: string;
}

/**
 * I2: business events are unique on `(server_id, epoch, rebuild_epoch, seq,
 * type)`. `rebuild_epoch` is in the key so a global rebuild cannot be blocked
 * by a stale entry from the previous epoch (§5.2 N4).
 */
export function dedupeKey(parts: DedupeParts): string {
  return [
    parts.serverId ?? '',
    parts.epoch ?? '',
    String(parts.rebuildEpoch),
    String(parts.seq),
    parts.type,
  ].join('\u0000');
}

/**
 * `epoch = server_id + boot_id`; a daemon restart changes `boot_id` and must
 * force a global rebuild (§5.2). Without a `boot_id` the `server_id` alone is
 * the epoch — never the connection count.
 */
export function epochFor(serverId: string | null, bootId?: string | null): string | null {
  if (!serverId) return null;
  return bootId ? `${serverId}:${bootId}` : serverId;
}

export type ValidationResult =
  | { ok: true; frame: RawFrame }
  | { ok: false; reason: string };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * §5.1 validate step. A bad frame is quarantined (diagnostics only) and never
 * moves the cursor; it is also never allowed to throw into the socket loop.
 */
export function validateFrame(input: unknown): ValidationResult {
  const frame = asRecord(input);
  if (!frame) return { ok: false, reason: 'not-object' };
  if (frame.v !== undefined && frame.v !== 1) return { ok: false, reason: 'bad-version' };
  if (typeof frame.type !== 'string' || !frame.type) return { ok: false, reason: 'bad-type' };

  const type = frame.type;
  const minSeq = type === HELLO_FRAME ? 0 : 1;
  if (typeof frame.seq !== 'number' || !Number.isInteger(frame.seq) || frame.seq < minSeq) {
    return { ok: false, reason: 'bad-seq' };
  }
  if (
    frame.session !== undefined &&
    frame.session !== null &&
    typeof frame.session !== 'string'
  ) {
    return { ok: false, reason: 'bad-session' };
  }
  if (frame.data !== undefined && !asRecord(frame.data)) {
    return { ok: false, reason: 'bad-data' };
  }
  if (frame.ts !== undefined && typeof frame.ts !== 'string') {
    return { ok: false, reason: 'bad-ts' };
  }
  // A host claim that is not a non-empty string cannot be routed; quarantine it
  // rather than guessing which partition it meant.
  if (frame.host !== undefined && frame.host !== null) {
    if (typeof frame.host !== 'string' || !frame.host) {
      return { ok: false, reason: 'bad-host' };
    }
  }
  return { ok: true, frame: frame as unknown as RawFrame };
}

export { asRecord };
