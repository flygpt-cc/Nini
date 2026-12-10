import type { TimerPort } from '../application/write-behind';
import { SYSTEM_TIMER } from '../application/write-behind';

/**
 * Shadow-mode sampler, minimal §11.2 gate.
 *
 * A window is sampled only when the event stream has been quiet for
 * `quietMs` (default 500ms) **and** the write-behind queue is flushed. Samples
 * collected mid-event or before the flush would compare a row the old store has
 * not landed yet, so they are not evidence — the design forbids them.
 *
 * Counting rules, copied verbatim from §11.2:
 *   - the unit is `(entity_id, field, sample_point)`;
 *   - `uncomparable` (entity only on one side, type mismatch, missing value,
 *     flush still pending) **counts as fail**, never as pass;
 *   - a window passes only with `mismatch = 0`, `uncomparable = 0` and
 *     `compared >= minCompared`. There is no "average < 0.1%" shortcut;
 *   - a mismatch is recorded (desensitised by the caller) for a later repair,
 *     never auto-adopted.
 */

export interface FieldSample {
  /** e.g. `session:s1`, `message:m9`, `session_runtime:s1`. */
  entity: string;
  /** Primary key of the entity. */
  id: string;
  /** Compared field, e.g. `title`, `parts_text_hash`, `phase`. */
  field: string;
  left: unknown;
  right: unknown;
}

export interface MismatchSample {
  entity: string;
  id: string;
  field: string;
  left: unknown;
  right: unknown;
}

export interface UncomparableSample {
  entity: string;
  id: string;
  field: string;
  reason: 'missing' | 'type-mismatch' | 'unserialisable' | 'flush-pending';
}

export interface ShadowWindow {
  window: number;
  quiet_ms: number;
  flushed: boolean;
  compared: number;
  mismatch: number;
  uncomparable: number;
  mismatch_ratio: number;
  /** `mismatch === 0 && uncomparable === 0 && compared >= minCompared && flushed`. */
  passed: boolean;
  mismatches: MismatchSample[];
  uncomparables: UncomparableSample[];
}

export interface ShadowSamplerOptions {
  sample: (window: number) => FieldSample[] | Promise<FieldSample[]>;
  /** §11.2: quiet window. Default 500ms. */
  quietMs?: number;
  timer?: TimerPort;
  /** `false` while write-behind still has queued mutations. */
  isFlushed?: () => boolean;
  /** Called before sampling to drain the queue. */
  flush?: () => Promise<unknown> | unknown;
  /** §11.2 gate M. Default 1 (the production gate wires 1000). */
  minCompared?: number;
  onWindow?: (window: ShadowWindow) => void;
}

export interface ShadowSamplerStats {
  windows: number;
  passed: number;
  compared: number;
  mismatch: number;
  uncomparable: number;
  running: boolean;
}

export class ShadowSampler {
  readonly #sample: ShadowSamplerOptions['sample'];
  readonly #quietMs: number;
  readonly #timer: TimerPort;
  readonly #isFlushed?: () => boolean;
  readonly #flush?: () => Promise<unknown> | unknown;
  readonly #minCompared: number;
  readonly #onWindow?: (window: ShadowWindow) => void;

  readonly #windows: ShadowWindow[] = [];
  #timerHandle: unknown = null;
  #dirty = false;
  #running = false;
  #inflight: Promise<void> | null = null;

  constructor(options: ShadowSamplerOptions) {
    this.#sample = options.sample;
    this.#quietMs = options.quietMs ?? 500;
    this.#timer = options.timer ?? SYSTEM_TIMER;
    this.#isFlushed = options.isFlushed;
    this.#flush = options.flush;
    this.#minCompared = options.minCompared ?? 1;
    this.#onWindow = options.onWindow;
  }

  get running(): boolean {
    return this.#running;
  }

  get windows(): readonly ShadowWindow[] {
    return this.#windows;
  }

  get stats(): ShadowSamplerStats {
    let compared = 0;
    let mismatch = 0;
    let uncomparable = 0;
    let passed = 0;
    for (const window of this.#windows) {
      compared += window.compared;
      mismatch += window.mismatch;
      uncomparable += window.uncomparable;
      if (window.passed) passed += 1;
    }
    return {
      windows: this.#windows.length,
      passed,
      compared,
      mismatch,
      uncomparable,
      running: this.#running,
    };
  }

  start(): void {
    this.#running = true;
  }

  stop(): void {
    this.#running = false;
    this.#dirty = false;
    if (this.#timerHandle !== null) {
      this.#timer.clearTimeout(this.#timerHandle);
      this.#timerHandle = null;
    }
  }

  /** Every applied frame (business or shared) restarts the quiet window. */
  noteEvent(): void {
    if (!this.#running) return;
    this.#dirty = true;
    if (this.#timerHandle !== null) this.#timer.clearTimeout(this.#timerHandle);
    this.#timerHandle = this.#timer.setTimeout(() => {
      this.#timerHandle = null;
      void this.#runWindow();
    }, this.#quietMs);
  }

  /** Wait for the window that is currently armed (tests / graceful shutdown). */
  async drain(): Promise<void> {
    while (this.#running && (this.#dirty || this.#inflight)) {
      if (this.#inflight) await this.#inflight;
      else await this.#runWindow();
    }
  }

  async #runWindow(): Promise<void> {
    if (!this.#running || !this.#dirty) return;
    if (this.#inflight) return this.#inflight;
    const run = this.#sampleWindow();
    this.#inflight = run;
    try {
      await run;
    } finally {
      this.#inflight = null;
    }
  }

  async #sampleWindow(): Promise<void> {
    if (this.#timerHandle !== null) {
      this.#timer.clearTimeout(this.#timerHandle);
      this.#timerHandle = null;
    }
    // New events arrived while a flush was in flight: that data is mid-write,
    // so this window is thrown away and the next quiet period samples instead.
    this.#dirty = false;

    let flushed = this.#isFlushed ? this.#isFlushed() : true;
    if (!flushed && this.#flush) {
      await this.#flush();
      flushed = this.#isFlushed ? this.#isFlushed() : true;
    }

    const windowNumber = this.#windows.length + 1;
    const samples = await this.#sample(windowNumber);
    const window: ShadowWindow = {
      window: windowNumber,
      quiet_ms: this.#quietMs,
      flushed,
      compared: 0,
      mismatch: 0,
      uncomparable: 0,
      mismatch_ratio: 0,
      passed: false,
      mismatches: [],
      uncomparables: [],
    };

    for (const sample of samples) {
      if (!flushed) {
        window.uncomparables.push({ ...keyOf(sample), reason: 'flush-pending' });
        continue;
      }
      const verdict = compareSample(sample);
      if (verdict.kind === 'compared') {
        window.compared += 1;
        if (!verdict.equal) {
          window.mismatch += 1;
          window.mismatches.push(identity(sample));
        }
      } else {
        window.uncomparables.push({ ...keyOf(sample), reason: verdict.reason });
      }
    }
    window.uncomparable = window.uncomparables.length;
    window.mismatch_ratio = window.compared === 0 ? 0 : window.mismatch / window.compared;
    window.passed =
      flushed &&
      window.mismatch === 0 &&
      window.uncomparable === 0 &&
      window.compared >= this.#minCompared;

    this.#windows.push(window);
    this.#onWindow?.(window);
    // Events that arrived during sampling get their own quiet window.
    if (this.#running && this.#dirty) this.noteEvent();
  }
}

type Verdict =
  | { kind: 'compared'; equal: boolean }
  | { kind: 'uncomparable'; reason: UncomparableSample['reason'] };

function compareSample(sample: FieldSample): Verdict {
  const { left, right } = sample;
  if (left === undefined || right === undefined) {
    return { kind: 'uncomparable', reason: 'missing' };
  }
  if (typeof left !== typeof right) {
    return { kind: 'uncomparable', reason: 'type-mismatch' };
  }
  if (left === null || right === null) {
    return { kind: 'compared', equal: left === right };
  }
  if (typeof left !== 'object') {
    return { kind: 'compared', equal: Object.is(left, right) };
  }
  const leftText = stableSerialize(left);
  const rightText = stableSerialize(right);
  if (leftText === null || rightText === null) {
    return { kind: 'uncomparable', reason: 'unserialisable' };
  }
  return { kind: 'compared', equal: leftText === rightText };
}

/** Key-sorted JSON, so `{a,b}` and `{b,a}` compare equal. */
function stableSerialize(value: unknown): string | null {
  try {
    return JSON.stringify(sortValue(value));
  } catch {
    return null;
  }
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) sorted[key] = sortValue(record[key]);
    return sorted;
  }
  return value;
}

function keyOf(sample: FieldSample): Pick<FieldSample, 'entity' | 'id' | 'field'> {
  return { entity: sample.entity, id: sample.id, field: sample.field };
}

function identity(sample: FieldSample): MismatchSample {
  return { ...keyOf(sample), left: sample.left, right: sample.right };
}
