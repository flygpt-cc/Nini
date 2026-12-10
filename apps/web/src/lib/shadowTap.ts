/**
 * Shadow data layer — the frame tap the store talks to.
 *
 * This module exists for exactly one reason: `useStore.handleEvent` must be able
 * to publish the console's frames **without** pulling the data layer's types
 * into every program that type-checks the store (24 scripts in
 * `apps/web/scripts` compile `store/useStore.ts` with a minimal tsconfig that
 * knows only `@nini/sdk-ts`). It therefore imports nothing but the pure rules
 * module and holds no layer state.
 *
 * Three behaviours, no more:
 *
 *   1. **Off is one branch.** With the switch off the tap never buffers, never
 *      forwards and never touches `localStorage` again after load.
 *   2. **Arming happens at load, attaching happens at boot.** The switch is read
 *      once when this module is first imported (before the socket exists), so
 *      frames that arrive between "connected" and the boot effect are *held*,
 *      not dropped — a dropped frame is a seq hole, and the layer cannot repair
 *      one without a rebuild callback.
 *   3. **Attach is owned by `./shadowBoot`.** Tests inject their own sink, so the
 *      hold-and-drain path is exercised without a browser.
 */

import { shadowRequested, type ShadowFlagStore } from './shadowFrame';

/**
 * Frames held while the boot is still importing / opening IndexedDB. A connect
 * handshake produces a handful; 500 is far above that and still bounds a page
 * whose boot never lands.
 */
const HOLD_LIMIT = 500;

export type ShadowTapSink = (event: unknown) => void;

/** Read once, at module load (the switch is documented as load-time). */
const armed = shadowRequested(defaultStore());

let sink: ShadowTapSink | null = null;
let held: unknown[] = [];
let forwarded = 0;
let dropped = 0;
let enabled = armed;

/** True when the switch was on at load. */
export function shadowTapArmed(): boolean {
  return armed;
}

/**
 * The store's only call into the shadow machinery. Never throws, never awaits.
 */
export function publishShadowFrame(event: unknown): void {
  if (sink) {
    forwarded += 1;
    sink(event);
    return;
  }
  if (!enabled) return;
  if (held.length >= HOLD_LIMIT) {
    held.shift();
    dropped += 1;
    return;
  }
  held.push(event);
}

/** Install the layer's sink and drain whatever was held. Called by the boot. */
export function attachShadowSink(next: ShadowTapSink): void {
  sink = next;
  enabled = true;
  const queued = held;
  held = [];
  for (const event of queued) {
    forwarded += 1;
    next(event);
  }
}

/** Silence the tap and release the held frames (boot failed / stopped). */
export function detachShadowTap(): void {
  sink = null;
  enabled = false;
  held = [];
}

/** Diagnostics (covered by `scripts/shadow-boot.test.mjs`). */
export function shadowTapStats(): {
  armed: boolean;
  attached: boolean;
  held: number;
  forwarded: number;
  dropped: number;
} {
  return { armed, attached: sink !== null, held: held.length, forwarded, dropped };
}

function defaultStore(): ShadowFlagStore | null {
  // `typeof window` first: Node exposes a `localStorage` getter that warns (and
  // returns undefined) unless the process was started with `--localstorage-file`.
  if (typeof window === 'undefined') return null;
  try {
    return (globalThis as { localStorage?: ShadowFlagStore }).localStorage ?? null;
  } catch {
    return null;
  }
}
