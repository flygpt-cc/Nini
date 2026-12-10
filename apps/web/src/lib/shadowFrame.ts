/**
 * Shadow data layer — frame rules, boot switch and metrics sheet (pure).
 *
 * Slice 6 of `docs/arch-design/architecture/20261210-client-data-architecture.md`
 * (§11.1 P0). Slice 5 wired the §11.2 compare gate + §11.3 switch into
 * `createWebDataLayer`, but nothing in `apps/web` instantiated it: the package
 * was green and dead. This module is the part of the boot that can be proven
 * without a browser — the switch, the frame mapping and the metrics sheet.
 * `./shadowBoot.ts` does the wiring; this file imports nothing at all, so a
 * `node --test` run can execute it verbatim (no bundler, no DOM).
 *
 * Three decisions live here and nowhere else:
 *
 *   1. **The switch is opt-in and exact** (`SHADOW_FLAG_KEY` = `'on'`). Absent,
 *      `'off'`, `'1'`, `'true'` are all off — a shadow layer that starts because
 *      someone typed `?shadow=1` once in a URL is not a shadow layer.
 *   2. **The frame mapping is a whitelist**, one row per field, and it mirrors
 *      `domain/events.ts#validateFrame` instead of trusting the producer. Every
 *      row below states where it comes from; nothing is inferred.
 *   3. **The metrics sheet never invents a number.** A window that was never
 *      sampled reports `window_index: 0` and the verdict the pure
 *      `promotionVerdict()` gives for zero windows (`'continue'`, "还没有任何
 *      静默窗口"), never a green one.
 */

/* ------------------------------------------------------------------- switch */

/** `localStorage`-like; narrow on purpose so a fake is one method. */
export interface ShadowFlagStore {
  getItem(key: string): string | null;
}

/**
 * `localStorage['nini.shadowDataLayer'] === 'on'` — the only way in.
 *
 * Chosen over `?shadow=1` because the flag must survive a reload (an IDB-backed
 * shadow is useless if it resets every navigation) and because a URL that
 * carries it would be pasted into issues and enable the layer on machines its
 * author never thought about. Turning it on:
 *
 *     localStorage['nini.shadowDataLayer'] = 'on'; location.reload()
 *     localStorage.removeItem('nini.shadowDataLayer')            // off
 */
export const SHADOW_FLAG_KEY = 'nini.shadowDataLayer';

/**
 * Optional override for the account suffix of the shadow database name.
 *
 * Without it the key is `sha256('<server_id>:web').slice(0, 16)` — the
 * `AccountScope` formula (`domain/types.ts`) with `user_id = 'web'`, because the
 * console is authenticated by a service token and has no per-user identity to
 * read. The override exists so an operator can pin a name while debugging.
 */
export const SHADOW_ACCOUNT_KEY = 'nini.shadowAccount';

/** `user_id` half of the account scope on the web (`AccountScope.user_id`). */
export const SHADOW_USER_ID = 'web';

/** Where the metrics sheet is published (`window.__niniShadow`). */
export const SHADOW_METRICS_KEY = '__niniShadow';

/**
 * Only the exact string `on` (surrounding whitespace ignored) enables the
 * shadow layer. A `localStorage` read can throw (Safari private mode, disabled
 * storage); that is "off", never an error that reaches the app.
 */
export function shadowRequested(store: ShadowFlagStore | null | undefined): boolean {
  if (!store) return false;
  try {
    return store.getItem(SHADOW_FLAG_KEY)?.trim() === 'on';
  } catch {
    return false;
  }
}

/** The override, trimmed; `null` when absent/empty/unreadable. */
export function shadowAccountOverride(store: ShadowFlagStore | null | undefined): string | null {
  if (!store) return null;
  try {
    const value = store.getItem(SHADOW_ACCOUNT_KEY)?.trim();
    return value ? value : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------- frames */

/**
 * The wire frame `feed()` accepts — a structural mirror of
 * `packages/nini-client-data/src/domain/events.ts#RawFrame`. Duplicated rather
 * than imported so this module stays dependency-free (the node test loads it
 * directly); `shadowBoot.ts` passes the result straight into `layer.feed()` and
 * `tsc` checks the compatibility there, so the copy cannot drift silently.
 */
export interface ShadowFrame {
  v?: number;
  seq: number;
  ts?: string;
  type: string;
  session?: string | null;
  data?: Record<string, unknown>;
}

export type ShadowFrameReject =
  'not-object' | 'bad-version' | 'bad-type' | 'bad-seq' | 'bad-session' | 'bad-data' | 'bad-ts';

export type ShadowFrameResult =
  { ok: true; frame: ShadowFrame } | { ok: false; reason: ShadowFrameReject };

/** `validateFrame`'s rule: only `server.hello` may carry `seq: 0`. */
const HELLO_FRAME_TYPE = 'server.hello';

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * `NiniEvent` (`= EventEnvelope`, `apps/web/src/lib/types.ts`) → `ShadowFrame`.
 *
 * Field map — every row is a copy, no rename, no synthesis:
 *
 * | `client.events()` envelope (`packages/nini-sdk-ts/src/types.ts#EventEnvelope`) | `feed()` frame (`domain/events.ts#RawFrame`) | rule |
 * | --- | --- | --- |
 * | `v` | `v` | copied; must be `1` when present (the SDK stamps 1) |
 * | `seq` | `seq` | copied; integer, `>= 1`, or `0` for `server.hello` |
 * | `ts` | `ts` | copied when a string (ISO timestamp) |
 * | `type` | `type` | copied; non-empty string |
 * | `session` | `session` | copied when a string or `null` (console events carry `null`) |
 * | `data` | `data` | copied when a plain object |
 * | anything else (`machine`, …) | — | dropped: the layer never reads it |
 *
 * Rejections are **counted, not repaired**: a fabricated field would land in the
 * shadow DB as data the daemon never sent. The cost of a rejection is a seq
 * hole, which the layer reports as an unrecoverable gap — that is a visible
 * degradation (`shadowBoot.ts` stops and warns), not a silent one.
 */
export function toShadowFrame(event: unknown): ShadowFrameResult {
  if (!isRecord(event)) return { ok: false, reason: 'not-object' };

  if (event.v !== undefined && event.v !== 1) return { ok: false, reason: 'bad-version' };

  const type = event.type;
  if (typeof type !== 'string' || type === '') return { ok: false, reason: 'bad-type' };

  const minSeq = type === HELLO_FRAME_TYPE ? 0 : 1;
  const seq = event.seq;
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < minSeq) {
    return { ok: false, reason: 'bad-seq' };
  }

  if (event.session !== undefined && event.session !== null && typeof event.session !== 'string') {
    return { ok: false, reason: 'bad-session' };
  }

  if (event.data !== undefined && !isRecord(event.data)) return { ok: false, reason: 'bad-data' };
  if (event.ts !== undefined && typeof event.ts !== 'string')
    return { ok: false, reason: 'bad-ts' };

  const frame: ShadowFrame = { seq, type };
  if (typeof event.v === 'number') frame.v = event.v;
  if (typeof event.ts === 'string') frame.ts = event.ts;
  if (event.session === null || typeof event.session === 'string') frame.session = event.session;
  if (isRecord(event.data)) frame.data = event.data;
  return { ok: true, frame };
}

/* ------------------------------------------------------------------ metrics */

/** `shadow-compare.ts#PromotionVerdict`, copied for the same reason as above. */
export type ShadowVerdict = 'promotable' | 'continue' | 'rollback';

/**
 * `window.__niniShadow` — the manual read-out (§12 metrics exit).
 *
 * The first five keys are the ones the runbook asks for; the rest is the context
 * needed to interpret them honestly (`anchor_seq` says where this database
 * started, `fed`/`rejected` say whether events actually reached it, `degraded`
 * says why it is not running).
 */
export interface ShadowMetricsDoc {
  /** 1-based index of the last sampled window; `0` = nothing sampled yet. */
  window_index: number;
  /** `shadow_compared` — `(entity_id, field, sample_point)` units compared. */
  compared: number;
  /** `shadow_mismatch`. */
  mismatch: number;
  /** `shadow_uncomparable` — a fail, never a pass (§11.2). */
  uncomparable: number;
  verdict: ShadowVerdict;
  /* ---------------------------------------------------------- diagnostics */
  mode: 'shadow' | 'off';
  /** `nini-shadow-<accountKey>` — never the production database (§11.1). */
  database: string;
  /** Stream position the shadow DB was anchored at when it was created. */
  anchor_seq: number;
  applied_seq: number;
  persisted_seq: number;
  /** Frames accepted and handed to `feed()`. */
  fed: number;
  /** Frames `feed()` declined (kill switch off / mode off). */
  skipped: number;
  /** Frames dropped by `toShadowFrame` (they leave a seq hole — see above). */
  rejected: number;
  /** Non-null once the layer stopped itself; the reason it gave up. */
  degraded: string | null;
  updated_at: string;
}

export interface ShadowMetricsInput {
  mode: 'shadow' | 'off';
  database: string;
  anchor_seq: number;
  applied_seq: number;
  persisted_seq: number;
  fed: number;
  skipped: number;
  rejected: number;
  degraded: string | null;
  verdict: ShadowVerdict;
  window_index: number;
  compared: number;
  mismatch: number;
  uncomparable: number;
  now: string;
}

/** The sheet a boot writes before a single window exists (§11.2 "no evidence"). */
export function createShadowMetrics(input: ShadowMetricsInput): ShadowMetricsDoc {
  return {
    window_index: input.window_index,
    compared: input.compared,
    mismatch: input.mismatch,
    uncomparable: input.uncomparable,
    verdict: input.verdict,
    mode: input.mode,
    database: input.database,
    anchor_seq: input.anchor_seq,
    applied_seq: input.applied_seq,
    persisted_seq: input.persisted_seq,
    fed: input.fed,
    skipped: input.skipped,
    rejected: input.rejected,
    degraded: input.degraded,
    updated_at: input.now,
  };
}

/** Same sheet, without its provenance (the parts a window can move). */
export function shadowExitFields(exit: {
  window_index: number;
  compared: number;
  mismatch: number;
  uncomparable: number;
  verdict: ShadowVerdict;
}): Pick<ShadowMetricsDoc, 'window_index' | 'compared' | 'mismatch' | 'uncomparable' | 'verdict'> {
  return {
    window_index: exit.window_index,
    compared: exit.compared,
    mismatch: exit.mismatch,
    uncomparable: exit.uncomparable,
    verdict: exit.verdict,
  };
}
