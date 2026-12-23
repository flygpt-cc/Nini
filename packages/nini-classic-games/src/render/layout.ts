import type { Rect } from './types.ts';
import { HUD_HEIGHT } from './types.ts';

/** The playfield under the HUD. */
export function playfield(width: number, height: number): Rect {
  return { x: 0, y: HUD_HEIGHT, w: width, h: Math.max(0, height - HUD_HEIGHT) };
}

export function contains(rect: Rect, x: number, y: number): boolean {
  return x >= rect.x && x < rect.x + rect.w && y >= rect.y && y < rect.y + rect.h;
}

/** Scale a logical viewport into a container while keeping the aspect ratio. */
export function fitViewport(
  logicalW: number,
  logicalH: number,
  containerW: number,
  containerH: number,
): { scale: number; offsetX: number; offsetY: number } {
  if (!(logicalW > 0) || !(logicalH > 0) || !(containerW > 0) || !(containerH > 0)) {
    throw new RangeError('fitViewport: every dimension must be > 0');
  }
  const scale = Math.min(containerW / logicalW, containerH / logicalH);
  return {
    scale,
    offsetX: (containerW - logicalW * scale) / 2,
    offsetY: (containerH - logicalH * scale) / 2,
  };
}

/** Container (CSS px) → logical viewport coordinates; the inverse of `fitViewport`. */
export function toLogical(
  logicalW: number,
  logicalH: number,
  containerW: number,
  containerH: number,
  px: number,
  py: number,
): { x: number; y: number } {
  const { scale, offsetX, offsetY } = fitViewport(logicalW, logicalH, containerW, containerH);
  return { x: (px - offsetX) / scale, y: (py - offsetY) / scale };
}
