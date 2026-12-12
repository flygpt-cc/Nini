/**
 * Camera capture gate — pure, no React / `react-native` import.
 *
 * `docs/UPLOADS.md` (Client expectations → Mobile) names both entries: *photo
 * library / camera*. A photo is an image like any other — it goes through
 * `pickedFromAsset` → `prepareImage` → the same upload chain — so the two
 * entries must share every rule, and the only thing worth a separate decision
 * is *whether the capture may start at all*:
 *
 *   1. demo mode never uploads → `unavailable` (readable notice, never faked);
 *   2. a photo takes a slot from the same `maxImages` budget as a picked file
 *      (direct 4, relay 2) → `too_many` when the prompt is already full;
 *   3. the camera permission is the only new native permission → `permission`
 *      when the user said no (the caller prints the Settings route).
 *
 * The order is the order the user hits them: demo first, budget second (it is
 * known without any native call), permission last. `granted: null` means the
 * platform has no permission API — the camera itself decides, exactly like the
 * library path's `catch` branch.
 */

export type CameraBlock = 'unavailable' | 'too_many' | 'permission';

export interface CameraGateInput {
  /** `unavailable` from the hook (demo mode). */
  unavailable: boolean;
  /** Slots left under `maxImages`; see `remainingSlots` in `limits.ts`. */
  remaining: number;
  /** `null` = no permission API on this platform (let the camera decide). */
  granted: boolean | null;
}

/** The first reason a capture cannot start, or `null` when it can. */
export function cameraGate({ unavailable, remaining, granted }: CameraGateInput): CameraBlock | null {
  if (unavailable) return 'unavailable';
  if (!Number.isFinite(remaining) || remaining <= 0) return 'too_many';
  if (granted === false) return 'permission';
  return null;
}
